import { macosCodexStore, openMacosCodexBrowser, prepareMacosCodexConsent } from "./confluence-codex-macos.mts";
import { openWindowsCodexBrowser, windowsCodexStore } from "./confluence-codex-windows.mts";

export const UNSUPPORTED_CODEX_STORAGE = "no supported ChatGPT credential store on this platform (native Windows or macOS required)";

export function codexTransportPlatform(platform: string = process.platform) {
  if (platform === "win32") return { account: "Windows", store: windowsCodexStore, openBrowser: openWindowsCodexBrowser };
  if (platform === "darwin") {
    return { account: "macOS", store: macosCodexStore, openBrowser: openMacosCodexBrowser, prepareConsent: prepareMacosCodexConsent };
  }
  return undefined;
}
