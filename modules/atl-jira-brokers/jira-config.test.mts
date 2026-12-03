// The Jira binding read from the environment: every refusal of a malformed
// site, project or issue-type map, and the seed and discovery halves.
// Synthetic values and reserved domains only.
import assert from "node:assert/strict";
import test from "node:test";

import { bindingFromSeed, configuredBinding, JiraConfigError, jiraBinding, jiraSeed, jiraSite, type JiraEnv } from "./jira-config.mts";

const ENV: JiraEnv = {
  KHEREP_ATL_SITE: "https://synthetic.example.com/",
  KHEREP_ATL_PROJECT_ID: "10000",
  KHEREP_ATL_PROJECT_KEY: "syn",
  KHEREP_ATL_ISSUE_TYPES: JSON.stringify({ Task: "10001", Bug: "10002" }),
};

const refused = (env: JiraEnv, message: RegExp) => assert.throws(() => jiraBinding({ ...ENV, ...env }), (error: unknown) =>
  error instanceof JiraConfigError && message.test(error.message));

test("a complete binding is trimmed, upper-cased and reduced to the site origin", () => {
  assert.deepEqual(jiraBinding({ ...ENV, KHEREP_ATL_PROJECT_ID: " 10000 " }), {
    site: "https://synthetic.example.com", projectId: "10000", projectKey: "SYN", issueTypes: { Task: "10001", Bug: "10002" },
  });
});

test("a missing, blank or malformed project id or key is refused", () => {
  refused({ KHEREP_ATL_PROJECT_ID: undefined }, /KHEREP_ATL_PROJECT_ID ist nicht gesetzt/);
  refused({ KHEREP_ATL_PROJECT_KEY: "   " }, /KHEREP_ATL_PROJECT_KEY ist nicht gesetzt/);
  refused({ KHEREP_ATL_PROJECT_ID: "10a" }, /muss numerisch sein/);
  refused({ KHEREP_ATL_PROJECT_KEY: "1SYN" }, /KHEREP_ATL_PROJECT_KEY ist ungültig/);
});

test("the site must be a credential-free HTTPS origin", () => {
  refused({ KHEREP_ATL_SITE: "not a url" }, /KHEREP_ATL_SITE ist ungültig/);
  for (const site of ["http://synthetic.example.com", "https://user@synthetic.example.com", "https://user:pw@synthetic.example.com",
    "https://synthetic.example.com/wiki", "https://synthetic.example.com/?x=1", "https://synthetic.example.com/#top"]) {
    refused({ KHEREP_ATL_SITE: site }, /credential-freier HTTPS-Origin/);
  }
});

test("the issue-type map must be a non-empty JSON object of names to numeric ids", () => {
  refused({ KHEREP_ATL_ISSUE_TYPES: "{" }, /kein gültiges JSON-Objekt/);
  for (const value of ["null", "[]", "\"Task\"", "7"]) refused({ KHEREP_ATL_ISSUE_TYPES: value }, /kein gültiges JSON-Objekt/);
  for (const value of [{}, { " ": "1" }, { Task: 1 }, { Task: "x1" }]) {
    refused({ KHEREP_ATL_ISSUE_TYPES: JSON.stringify(value) }, /ungültige Namen oder IDs/);
  }
});

test("site and seed carry only the operator's choices; a bad key is refused", () => {
  assert.equal(jiraSite({ KHEREP_ATL_SITE: "https://synthetic.example.com" }), "https://synthetic.example.com");
  assert.deepEqual(jiraSeed({ KHEREP_ATL_SITE: "https://synthetic.example.com", KHEREP_ATL_PROJECT_KEY: "syn_2" }),
    { site: "https://synthetic.example.com", projectKey: "SYN_2" });
  assert.throws(() => jiraSeed({ KHEREP_ATL_SITE: "https://synthetic.example.com", KHEREP_ATL_PROJECT_KEY: "S-1" }), /KHEREP_ATL_PROJECT_KEY ist ungültig/);
  assert.throws(() => jiraSite({}), /KHEREP_ATL_SITE ist nicht gesetzt/);
});

test("the configured binding is absent only when both discoverable values are absent", () => {
  const seedOnly = { KHEREP_ATL_SITE: ENV.KHEREP_ATL_SITE, KHEREP_ATL_PROJECT_KEY: "SYN" };
  assert.equal(configuredBinding(seedOnly), undefined);
  assert.equal(configuredBinding({ ...seedOnly, KHEREP_ATL_PROJECT_ID: " ", KHEREP_ATL_ISSUE_TYPES: "" }), undefined);
  assert.equal(configuredBinding(ENV)?.projectId, "10000");
  assert.throws(() => configuredBinding({ ...seedOnly, KHEREP_ATL_PROJECT_ID: "10000" }), /KHEREP_ATL_ISSUE_TYPES ist nicht gesetzt/);
  assert.throws(() => configuredBinding({ ...seedOnly, KHEREP_ATL_ISSUE_TYPES: ENV.KHEREP_ATL_ISSUE_TYPES }), /KHEREP_ATL_PROJECT_ID ist nicht gesetzt/);
});

test("a discovered project id and issue-type map are validated like configured ones", () => {
  const seed = { site: "https://synthetic.example.com", projectKey: "SYN" };
  assert.deepEqual(bindingFromSeed(seed, { projectId: "10000", issueTypes: { Task: "10001" } }),
    { site: seed.site, projectKey: "SYN", projectId: "10000", issueTypes: { Task: "10001" } });
  assert.throws(() => bindingFromSeed(seed, { projectId: "x", issueTypes: { Task: "10001" } }), /Ermittelte Projekt-ID/);
  assert.throws(() => bindingFromSeed(seed, { projectId: "10000", issueTypes: {} }), /ungültige Namen oder IDs/);
});
