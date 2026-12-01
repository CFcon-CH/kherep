#!/usr/bin/env node
import { createServer } from "node:http";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { authorizeCodexTransport, codexAccessToken, type CodexConsentCallback } from "./confluence-codex-auth.mts";
import { codexModelError, CodexTransportError } from "./confluence-codex-http.mts";
import { inferCodexResponses, isCodexTransportModel, LUNA_MODEL, codexResponsesRequest, TERRA_MODEL, type CodexTransportModel, type CodexResponsesTransport } from "./confluence-codex-responses.mts";
import { codexTransportPlatform, UNSUPPORTED_CODEX_STORAGE } from "./confluence-codex-platform.mts";

const callbackPath = "/auth/callback";
const callbackError = () => new CodexTransportError("Codex authorization: loopback callback unavailable");

export const loopbackCallback = (openBrowser = codexTransportPlatform()?.openBrowser): CodexConsentCallback => async (browserUrl, signal) => {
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

const USAGE = `Usage: node modules/atl-jira-brokers/confluence-codex-cli.mts consent | probe [--model ${LUNA_MODEL}|${TERRA_MODEL}]`;
const SENTINEL = "OK-1020";

export async function probeCodexTransport(transport: CodexResponsesTransport, now = Date.now, model: CodexTransportModel = TERRA_MODEL) {
  const body = codexResponsesRequest(`Reply with exactly ${SENTINEL}.`, undefined, model);
  const started = now();
  const completion = await inferCodexResponses(body, transport);
  return {
    status: completion.text === SENTINEL ? "pass" : "unexpected-sentinel",
    model: completion.model, terminal: "response.completed", request_bytes: Buffer.byteLength(body),
    tools: 0, input_tokens: completion.inputTokens, output_tokens: completion.outputTokens, wall_ms: now() - started,
    content_type: completion.streamType, reasoning_parts: completion.reasoningParts,
  };
}

export async function runCodexTransportCli(args: string[], probe = probeCodexTransport): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    console.log(USAGE);
    return 0;
  }
  const [command, flag, selection] = args;
  const consent = command === "consent" && args.length === 1;
  let probeModel: CodexTransportModel | undefined;
  if (command === "probe" && args.length === 1) probeModel = TERRA_MODEL;
  if (command === "probe" && args.length === 3 && flag === "--model" && isCodexTransportModel(selection)) probeModel = selection;
  if (!consent && !probeModel) {
    console.error(USAGE);
    return 2;
  }
  const platform = codexTransportPlatform();
  if (!platform) {
    console.error("Codex authorization: " + UNSUPPORTED_CODEX_STORAGE);
    return 1;
  }
  const store = platform.store();
  try {
    if (consent) {
      if (!process.stdin.isTTY || !process.stdout.isTTY) throw new CodexTransportError("Codex authorization: consent requires an interactive terminal");
      await platform.prepareConsent?.();
      console.log("Continue with ChatGPT in your browser and select the account and workspace for Kherep.");
      await authorizeCodexTransport({ store, callback: loopbackCallback(platform.openBrowser) });
      console.log(`Codex authorization: granted and stored for this ${platform.account} account.`);
      return 0;
    }
    const result = await probe({ accessToken: (signal) => codexAccessToken({ store }, signal) }, Date.now, probeModel);
    console.log(JSON.stringify(result));
    return result.status === "pass" ? 0 : 1;
  } catch (error) {
    console.error(codexModelError(error, "Codex model command failed"));
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  process.exitCode = await runCodexTransportCli(process.argv.slice(2));
}
