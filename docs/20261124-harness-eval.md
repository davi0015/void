# Harness evaluation, 2026-11-24

A second session ran a live probe of the orchestrator against the litellm fork: an
orchestrator spawning children, children reporting verbatim timestamps, terminals
driven from the agent side. This file records what it found, which claims were checked
against this repository, and what is still open. The evaluation's own document lives with
that session; its P0-P2 requirement list, with the status of each item in this tree, is
[`20261204-harness-requirements.md`](./20261204-harness-requirements.md). Only claims that
touch code here are restated below.

**Status when this lands.** Findings 1 and 2 are fixed in the same change as this
note: `read_terminal` takes the `terminal_id` that `open_persistent_terminal` returns
and refuses an ambiguous name, and `run_persistent_command` takes `interrupt_first` to
send Ctrl-C before a command. Finding 3 is still open (its exit-status shape was never
reproduced), finding 4 was re-read on 2026-12-04 and is confirmed, with a different culprit
than the one first recorded, finding 5 was superseded by M3 (#191), where the spawn returns
a handle and children run beside the parent, and finding 6's first half now has a scenario.
The rows below record the evaluation as it stood on 2026-11-24.

## Findings, and their status here

| # | finding | status | where |
|-|-|-|-|
| 1 | `read_terminal` cannot read the terminal that `open_persistent_terminal` returned: it takes a display **name**, so the returned id is rejected, and a colliding name silently reads another terminal | **confirmed, fixed here** | `readTerminal.tool.ts:9` (param is `terminal_name`), `openPersistentTerminal.tool.ts:22` (returns `persistentTerminalId`), lookup by name at `terminalToolService.ts:490` |
| 2 | a paste mangled into a continuation prompt wedges a persistent terminal, and the only remedy is killing it | **confirmed, fixed here** - `interrupt_first` on `run_persistent_command` now sends Ctrl-C; nothing in the tree sent `\x03`; `kill_persistent_terminal` is the sole escape | |
| 3 | `run_persistent_command` reported `(exit code 0)` for a command still running | **plausible, not reproduced** - the result contract has no "still running" answer beyond `timeout`, `done` always prints a code, and a terminal exit with no recorded code becomes `0` | `runPersistentCommand.tool.ts:44`, `terminalToolService.ts:850` |
| 4 | children are told about `run_subagent` / `send_message` / `list_children` that they cannot call | **confirmed, with a different culprit than reported** - the delegation prose is gated; the shared read-only list is not. See below | `prompts.ts:359-367` |
| 5 | `run_subagent` calls in one turn run sequentially | **superseded by M3** (#191): a spawn returns a handle, so several run at once - scenario "two spawns in one turn start children that run together" | `runSubagent.tool.ts:63-71` |
| 6 | user interrupt during a synchronous spawn; a background job spanning a turn boundary | **first half covered by M3** - a user message during a child's run becomes the next turn with that child attached (scenario "a user message while a child runs carries that child in its context"); a background job spanning a turn boundary is still unmeasured | |

## Finding 4: a child was told about tools it cannot call

The probe asked a child to enumerate its callable functions and got 25: the `agent` set,
every builtin tool except the delegation set, so the step-down ran and the schema was
correct. What leaked was text.

The delegation prose is gated on `mode === 'orchestrator'` (`prompts.ts:439-450`), so the
"You have subagents" paragraph cannot reach a child that runs one rung down
(`toolAvailability.test.ts:141`). The shared read-only list is not gated: it is built from
`builtinToolNames` filtered by `approvalTypeOfBuiltinToolName[n] === undefined`
(`prompts.ts:359-367`) - approval, not availability - and all five delegation tools declare
`approvalType: undefined` (`runSubagent.tool.ts:39`, `collectSubagent.tool.ts:34`,
`cancelSubagent.tool.ts:21`, `childSteering.tool.ts:51`, `:108`). Every mode that has tools
therefore says that `run_subagent`, `collect_subagent`, `cancel_subagent`, `send_message`
and `list_children` "can be called in parallel", a child's prompt included.

That is the finding, confirmed on 2026-12-04 by quoting a child's system message: the five
names, once each, in that sentence. The earlier reading of the same observation - that the
prose had been inherited from the workspace rules or the parent's brief - was wrong. The
text is the harness's; the gate is on a different sentence.

The guard is the one the evaluation proposed, sharpened: a node test per mode, quoting every
sentence that names a tool outside that mode's callable set and requiring none. It fails
today on the read-only list, which is what makes it worth writing.

## User-facing observations, same day

Four from the user, all in the delegation row rather than in the harness:

1. A running delegation shows only "Subagent working" and the alias. The row renders a
   bare header for `running_now` (`ToolResultComponents.tsx:2028`), while the child's
   own thread - what it is doing right now - is already in `allThreads`.
2. The report arrives expanded (`defaultOpen`, `ToolResultComponents.tsx:2045` and
   `:2070`).
3. A child that pauses for approval and resumes fires "Void finished" for itself. The
   normal path is suppressed through `onRun` (`chatThreadService.ts:5122`,
   `:3805`); the three resume paths wrap unconditionally (`:3041`, `:3134`, `:3294`).
   The guard is per call site rather than per concept.
4. The only way into a child is the notification. An "Open transcript" link exists
   (`ToolResultComponents.tsx:1104`) but only inside the expanded body after the run
   ends, and the comment at `:2042` still claims there is no link. Children are hidden
   from the tab strip by design (`SidebarThreadSelector.tsx:71`), so the parent row has
   to be the door.

## Open

- Finding 4's provenance is settled (the read-only list), but its guard is not written:
  a node test that, for each mode, quotes every sentence naming a tool outside that mode's
  callable set and requires none. As written it fails today, on `prompts.ts:359-367`.
- Finding 3 needs the probe's exact command and `timeout_seconds` before it becomes a
  fix rather than a hypothesis.
- Finding 6 remains unmeasured; both scenarios need the same probe protocol.
