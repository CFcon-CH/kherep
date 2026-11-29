# Codex blocker advice

Kherep gives each Codex subagent the blocker advice instructions in the existing
`SubagentStart` hook. The child makes a focused attempt at its assignment first.
If a genuine blocker remains, the child can ask the next advisor once and then
report its own assessment to the assigning agent. Successful and routine work
needs no advisor.

The route is Luna → Terra → Sol → Astra. Only the immediate next family is
eligible. The hook uses the child's effective model from the native event and
checks the installed dedicated profile and its model and reasoning pair against
the Codex dispatch snapshot. A Codex CLI 0.169.0 probe matched the event model
against the child request for inherited model selection, an explicit generic
override, and a named profile overriding a conflicting request. The
[Codex hooks reference](https://developers.openai.com/codex/hooks#subagentstart)
describes how this event adds context to a child.

If the route is unavailable, the child reports the blocker to its assigning
agent. This includes an unknown effective model, a missing or inconsistent
snapshot, a missing or mismatched profile, an unsupported pair, and Astra.
The same applies when the dispatch is refused or native capacity or depth
prevents another child from starting.

The full chain needs four child levels from the root and enough concurrent
slots for the active ancestors and the advisor. On the isolated Codex CLI
0.169.0 fixture, the default one-level depth left a first-layer Luna child
without a spawn tool. The same fixture completed the chain with
`agents.max_depth = 5` and `agents.max_threads = 8`. Desktop behavior
was outside this CLI measurement.

A full Kherep install sets a floor of 5 for `agents.max_depth` and 8 for agent
concurrency. It fills absent settings and raises lower values. Existing higher
values keep their original integer spelling. The installer uses
`max_threads` when the concurrency key is absent and keeps
`max_concurrent_threads_per_session` when you already use that spelling.
The two names are [Codex configuration aliases](https://developers.openai.com/codex/config-reference).
An `[agents]` table and root dotted keys are supported. The installer wraps
only the limit lines in named managed regions at their existing TOML scope.
It adopts unmarked limit lines from earlier Kherep installs and preserves
operator tables, comments, line endings, a leading BOM and a first-line schema
directive. A fresh installation adds a plain `[agents]` table within the
managed Codex block when the operator has supplied neither a table nor root
dotted agent keys. It recovers a deleted scalar inside a valid empty capacity
region. Conflicting aliases, duplicate keys, ambiguous exact markers, inline
or array agent tables and unsupported limit values stop the managed install
before writing. The operator's `agents.enabled`
setting stays as supplied. The receipt confirms file settings. The runtime can
still withhold spawn tools, including when `agents.enabled = false`.

An intact managed block preserves extra operator settings in `[agents]`.
If Codex has split the block around trust or approval tables, a generated
capacity table with extra settings may prevent the installer from verifying
ownership. In that case it stops before writing.

Use the full installer with `--preserve-agent-limits` to keep the limits you
supplied, including absent settings. For example:

```sh
node codex/install.mts --codex-home /absolute/codex-home --workspace /absolute/workspace --preserve-agent-limits
```

Opting out persists in the parity receipt across later full installs. Pass
`--manage-agent-limits` to re-enable the floors. On Windows the PowerShell
wrapper accepts `-PreserveAgentLimits` and `-ManageAgentLimits`. The two
options are mutually exclusive. An unreadable or malformed prior receipt
requires an explicit choice before the installer can edit capacity. Keeping
lower limits may make some advisor
hops unavailable. Higher capacity can increase simultaneous model use and cost.

The full installer records `advisorCapacity` in
`orchestra/parity-receipt.json` and checks the written settings. If the
install fails, rollback restores the prior config bytes or the prior absence
of that file. A successful install keeps the prior bytes in its normal backup.

The ordinary all-scope `bootstrap/drift-check.sh` audits the selected Codex
home when it has a parity receipt. Project-only drift checks stay within the
project. You can also append `--check-advisor-capacity` to the observation-only
`--check` or routing-only `check` command. A `managed` result reports the
actual installed values when they meet both floors, including valid higher
values or a change in concurrency spelling. A prior preserve install gives
`opted-out`, and an older valid receipt without a capacity record gives
`unmanaged`. A below-floor value, malformed receipt or unreadable managed
target reports `drift` and exits nonzero. The optional flag applies to checks
only.

Use the isolation option supported by the available spawn tool
(`fork_turns: "none"` or `fork_context: false`). Pass only the safe, bounded
problem, attempted check, decisive evidence and question. Report the blocker
directly if the assignment forbids delegation, safe sharing is impossible, or
the tool offers no verified way to start with empty inherited context.
The dispatch guard requires explicit isolation for the dedicated profiles,
matches the generated native TOML against its anchored V2 output digest,
and checks the native model and reasoning pair. A reserved dispatch requires
a recognized caller model from the native event and the immediate next
family. A legacy V1 model manifest supplies no advisor proof. The native
V1 tool supports isolated advisor dispatch through `fork_context: false`. Its native
`PreToolUse` event for `spawn_agent` supplies an explicit boolean
`fork_context` in place of the wrapper fields. The normal wrapper contract
still requires `task_name` for ordinary agents. Both routes validate the message and role.

The advisor answers from the supplied evidence. A Terra or Sol advisor that
reaches its own genuine blocker may use its immediate next route once. Astra
reports a remaining blocker to its requester. Advice carries no approval,
write, or external-action authority. Codex applies the parent session's runtime
permission policy. The parity receipt records native advisor read-only
enforcement as `UNVERIFIED`. The projected `sandbox_mode` and profile
instructions describe the intended scope. See
[Codex subagent permissions](https://developers.openai.com/codex/subagents#approvals-and-sandbox-controls).
