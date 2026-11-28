#!/usr/bin/env node
import { createServer } from "node:http";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { authorizeLuna, lunaAccessToken, type LunaCallback } from "./confluence-luna-auth.mts";
import { codexModelError, LunaError } from "./confluence-luna-http.mts";
import { inferLuna, isLunaModel, LUNA_MODEL, lunaRequest, TERRA_MODEL, type LunaModel, type LunaTransport } from "./confluence-luna-responses.mts";
import { lunaPlatform, UNSUPPORTED_LUNA_STORAGE } from "./confluence-luna-platform.mts";

const callbackPath = "/auth/callback";
const callbackError = () => new LunaError("Luna authorization: loopback callback unavailable");

export const loopbackCallback = (openBrowser = lunaPlatform()?.openBrowser): LunaCallback => async (browserUrl, signal) => {
  signal.throwIfAborted();
  if (!openBrowser) throw callbackError();
  const server = createServer({
    maxHeaderSize: 16 * 1024, requestTimeout: 5_000, headersTimeout: 5_000, connectionsCheckingInterval: 1_000,
  });
  let redirect = "";
  let state = "";
  try {
    return await new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      const remove = () => signal.removeEventListener("abort", abort);
      server.once("close", remove);
      server.once("error", () => { remove(); reject(callbackError()); });
      server.on("request", (request, response) => {
        const suffix = request.url ?? "";
        if (!state || request.method !== "GET" || request.headers.host !== new URL(redirect).host ||
          !suffix.startsWith(callbackPath + "?")) {
          response.writeHead(404, { connection: "close" }).end();
          return;
        }
        const params = new URLSearchParams(suffix.slice(callbackPath.length + 1));
        if (params.getAll("state").length !== 1 || params.get("state") !== state) {
          response.writeHead(400, { "cache-control": "no-store", connection: "close" }).end();
          return;
        }
        response.writeHead(200, {
          "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
          "content-security-policy": "default-src 'none'", connection: "close",
        }).end("Return to the Kherep terminal to see the authorization result.");
        resolve({ redirect, params });
      });
      server.listen(0, "127.0.0.1", () => {
        try {
          const address = server.address();
          if (!address || typeof address === "string") throw callbackError();
          redirect = `http://127.0.0.1:${address.port}${callbackPath}`;
          const target = browserUrl(redirect);
          state = new URL(target).searchParams.get("state") ?? "";
          if (!state) throw callbackError();
          void openBrowser(target).catch(reject);
        } catch (error) {
          reject(error);
        }
      });
    });
  } finally {
    server.close();
    if (signal.aborted) server.closeAllConnections();
  }
};

const USAGE = `Usage: node modules/atl-jira-brokers/confluence-luna-cli.mts consent | probe [--model ${LUNA_MODEL}|${TERRA_MODEL}]`;
const SENTINEL = "OK-1020";

export async function probeLuna(transport: LunaTransport, now = Date.now, model: LunaModel = TERRA_MODEL) {
  const body = lunaRequest(`Reply with exactly ${SENTINEL}.`, undefined, model);
  const started = now();
  const completion = await inferLuna(body, transport);
  return {
    status: completion.text === SENTINEL ? "pass" : "unexpected-sentinel",
    model: completion.model, terminal: "response.completed", request_bytes: Buffer.byteLength(body),
    tools: 0, input_tokens: completion.inputTokens, output_tokens: completion.outputTokens, wall_ms: now() - started,
    content_type: completion.streamType, reasoning_parts: completion.reasoningParts,
  };
}

export async function runLunaCli(args: string[], probe = probeLuna): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    console.log(USAGE);
    return 0;
  }
  const [command, flag, selection] = args;
  const consent = command === "consent" && args.length === 1;
  let probeModel: LunaModel | undefined;
  if (command === "probe" && args.length === 1) probeModel = TERRA_MODEL;
  if (command === "probe" && args.length === 3 && flag === "--model" && isLunaModel(selection)) probeModel = selection;
  if (!consent && !probeModel) {
    console.error(USAGE);
    return 2;
  }
  const platform = lunaPlatform();
  if (!platform) {
    console.error("Codex authorization: " + UNSUPPORTED_LUNA_STORAGE);
    return 1;
  }
  const store = platform.store();
  try {
    if (consent) {
      if (!process.stdin.isTTY || !process.stdout.isTTY) throw new LunaError("Luna authorization: consent requires an interactive terminal");
      await platform.prepareConsent?.();
      console.log("Continue with ChatGPT in your browser and select the account and workspace for Kherep.");
      await authorizeLuna({ store, callback: loopbackCallback(platform.openBrowser) });
      console.log(`Codex authorization: granted and stored for this ${platform.account} account.`);
      return 0;
    }
    const result = await probe({ accessToken: (signal) => lunaAccessToken({ store }, signal) }, Date.now, probeModel);
    console.log(JSON.stringify(result));
    return result.status === "pass" ? 0 : 1;
  } catch (error) {
    console.error(codexModelError(error, "Codex model command failed"));
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  process.exitCode = await runLunaCli(process.argv.slice(2));
}
