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
`agents.max_depth = 5` and `agents.max_threads = 8`. These are measured
fixture settings. Kherep uses the operator's existing limits. Desktop behavior
was outside this CLI measurement.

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
