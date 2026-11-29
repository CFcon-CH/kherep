import { macosLunaStore, openMacosLunaBrowser, prepareMacosLunaConsent } from "./confluence-luna-macos.mts";
import { openLunaBrowser, windowsLunaStore } from "./confluence-luna-windows.mts";

export const UNSUPPORTED_LUNA_STORAGE = "no supported ChatGPT credential store on this platform (native Windows or macOS required)";

export function lunaPlatform(platform: string = process.platform) {
  if (platform === "win32") return { account: "Windows", store: windowsLunaStore, openBrowser: openLunaBrowser };
  if (platform === "darwin") {
    return { account: "macOS", store: macosLunaStore, openBrowser: openMacosLunaBrowser, prepareConsent: prepareMacosLunaConsent };
  }
  return undefined;
}
