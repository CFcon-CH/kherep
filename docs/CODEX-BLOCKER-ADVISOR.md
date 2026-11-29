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
An `[agents]` table and root dotted keys are supported. Conflicting aliases,
duplicate keys, inline tables, array tables and unsupported limit values cause
the managed install to stop before writing. The operator's `agents.enabled`
setting stays as supplied. The receipt confirms file settings. The runtime can
still withhold spawn tools, including when `agents.enabled = false`.

Use the full installer with `--preserve-agent-limits` to keep the limits you
supplied, including absent settings. For example:

```sh
node codex/install.mts --codex-home /absolute/codex-home --workspace /absolute/workspace --preserve-agent-limits
```

Opting out keeps your own limit on nested work and may make some advisor hops
unavailable. Higher capacity can increase simultaneous model use and cost.

The full installer records `advisorCapacity` in
`orchestra/parity-receipt.json` and checks the written settings. If the
install fails, rollback restores the prior config bytes or the prior absence
of that file. A successful install keeps the prior bytes in its normal backup.

To inspect an existing target without writing, append
`--check-advisor-capacity` to the observation-only `--check` or routing-only
`check` command. The capacity result is `managed` when the recorded settings
match the target, `opted-out` after an explicit preserve install, or
`unmanaged` for an older receipt without a capacity record. A mismatch,
unreadable target or invalid receipt reports `drift` and exits nonzero.
Apply and rollback use their original paths and do not accept this flag.

Use the isolation option supported by the available spawn tool
(`fork_turns: "none"` or `fork_context: false`). Pass only the safe, bounded
problem, attempted check, decisive evidence and question. Report the blocker
directly if the assignment forbids delegation, safe sharing is impossible, or
the tool offers no verified way to start with empty inherited context.

The advisor answers from the supplied evidence. A Terra or Sol advisor that
reaches its own genuine blocker may use its immediate next route once. Astra
reports a remaining blocker to its requester. Advice carries no approval,
write, or external-action authority. Codex applies the parent session's runtime
permission policy, so the projected `sandbox_mode` and profile instructions
describe the intended scope. See
[Codex subagent permissions](https://developers.openai.com/codex/subagents#approvals-and-sandbox-controls).
