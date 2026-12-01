// The instrumented Windows bootstrap suite also exercises the existing native
// broker tests. Other platforms run these via the regular broker suite.
if (process.platform === "win32") {
  await import("../modules/atl-jira-brokers/confluence-codex-windows.test.mts");
}
