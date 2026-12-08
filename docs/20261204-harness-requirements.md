# Harness requirements for an orchestrator, 2026-12-04

Forwarded from the orchestrator session that produced [`20261124-harness-eval.md`](./20261124-harness-eval.md).
That session keeps the probe transcript and the numbers behind each finding; this file carries the
requirement list it derived, so the repository answers what is still missing without another
conversation.

Labels are the session's: **P0** blocks the manager role, **P1** is a significant improvement,
**P2** is later. The status column is **this checkout's** (`v1.7.1`, `1cf3da0b`), not the build the
session probed, and each row names the code or the scenario that decides it.

**Status: superseded.** This file records what the orchestrator session asked for on 2026-12-04 and
what was missing then. Every P1 item has since shipped — the terminal contract (#202), and the peek,
per-child model, wake rules and standby (#203) — and the addenda's defects were fixed in #201 and
those branches. The body below is the snapshot as it was written, including its "absent" rows; the
contracts that exist now are in [wake rules](designs/wake-rules.md), [the terminal command
contract](designs/terminal-command-contract.md) and [M3.5/M4](designs/multiagent-assistant.md).

## P0 — all five ship here

| id | requirement | status | evidence |
|-|-|-|-|
| P0-1 | `run_subagent` returns a handle; `collect_subagent` joins | **ships** | `runSubagent.tool.ts:63-71` starts the run and returns `{ childThreadId, alias, status: 'running' }` without awaiting it; `collectSubagent.tool.ts:52-59` joins up to `timeout_seconds` (default 60, maximum 300, `0` reads status without waiting). Scenario: "two spawns in one turn start children that run together" |
| P0-2 | `cancel_subagent` stops a child without losing its output | **ships; file survival not asserted** | `cancelSubagent.tool.ts:32-35` calls `cancelSubagent`, which records the decision before aborting so the run reports `cancelled` (`chatThreadService.ts:3841-3853`). The scenario asserts that status on the tool result and on the child's settled record; no scenario asserts the files a cancelled child wrote are still on disk |
| P0-3 | a user interrupt preempts the conversation, never the children | **ships for spawned children; `send_message` still aborts its child** | `collectSubagent.tool.ts:55-58` gives the join a wait-only interrupt and `runSubagent.tool.ts:65-69` returns no `interruptTool` at all. `send_message` returns one (`childSteering.tool.ts:76`) and `interruptSubagent` aborts the child (`chatThreadService.ts:3892-3898`), so stopping a turn during a follow-up ends that child's run as `rejected` rather than leaving it collectable — the design's §7 says M3 removes that cascade; no scenario covers either behaviour |
| P0-4 | `read_terminal` accepts the id `open_persistent_terminal` returned | **ships** | `readTerminal.tool.ts:14-18` takes `terminal_id`; a shared `terminal_name` is refused with "reading one of them by name would be a guess" (`terminalToolService.ts:497-506`) |
| P0-5 | a way to send Ctrl-C to a persistent terminal | **ships** | `interrupt_first` on `run_persistent_command` (`runPersistentCommand.tool.ts:24`), sent at `terminalToolService.ts:882-893`. Scenario: "interrupt_first sends Ctrl-C so a command runs on a fresh prompt" |

## P1 and P2 — none ship as specified

Ids are this file's; the session's list is unnumbered below P0.

| id | requirement | status | evidence |
|-|-|-|-|
| P1-6 | background-command status is exact | **partial** | `resolveReason` separates `done` from `timeout` (`terminalToolService.ts:928-949`); the timeout is either the inactivity window (`timeout_seconds`) or a 600 s backstop (`:926`). The message reports the *configured* timeout and never the elapsed time (`runPersistentCommand.tool.ts:53-57`), which is the addendum's "timed out after 2s" after a longer wait |
| P1-7 | child progress peek | **absent** | `listChildren` returns id, alias, running, `resultStatus` and the task (`chatThreadService.ts:3945-3951`); nothing says what the child is doing now. The data exists in the child's live messages |
| P1-8 | per-child model selection | **absent** | `run_subagent` takes `alias` and `task` only (`runSubagent.tool.ts:32-35`). The design's M4 owns the argument |
| P1-9 | `last_n_commands` without shell integration | **absent** | with no command detection it throws "no commands have been detected in this terminal" (`terminalToolService.ts:529`); no scenario passes a value, only `null` |
| P1-10 | paste guard on command history | **absent** | `interrupt_first` is the manual escape and is offered only in the tool description (`runPersistentCommand.tool.ts:24`); nothing detects a paste that wrapped into a continuation prompt |
| P1-11 | declarative wake contract | **absent** | `_childrenForVolatile` writes a status line and says in its own comment that "nothing wakes the parent" (`chatThreadService.ts:3963-3976`), which is the design's §3 contract |
| P1-12 | standby visibility in the UI | **absent** | no `standby` state exists in the tree; a manager that has stopped is indistinguishable from one that is working |
| P2-13 | child priority and queueing | **absent** | there is no spawn cap to queue against (design §6) |
| P2-14 | bounded progress heartbeat from children | **absent** | |

## Addendum 2026-12-04 — the re-probe

Two observations from a second pass over the shipped harness.

**A ~10 s floor under `timeout_seconds`.** Sleeps of 8 s and 10 s at `timeout_seconds: 2` blocked
to completion; 15 s and 30 s returned early. So the effective bound was about ten seconds whatever
was asked for, and the message then reported the configured value. The requirement is an exact
contract: wait up to `timeout_seconds`, then return a running status; never block to completion past
the bound, and report the elapsed time.

This tree has a ten-second constant in the path, but not where that reading puts it.
`_waitForCommandDetectionCapability` (`terminalToolService.ts:583-602`, called at `:710-715`) waits
up to 10 s for shell integration **before** the command is sent, and only for a shell that is
injectable or not yet named. The inactivity timer is armed after the send (`:912-946`) and fires at
`timeout_seconds`. Which of those produced the probe's floor is **unverified**: it is either that
capability wait or a different build. What is not in doubt is the contract to build and test.

**Children are single-turn and unsteerable.** `send_message` to a running child is refused and
`collect_subagent` blocks until the child settles, so the only correction path is peek → cancel →
respawn. That is why the peek (P1-7) is the manager's sole early-warning surface rather than a
convenience.

**One report arrived truncated.** A child's first report came back as a single fragment ("block.")
and a `send_message` retry returned the full text. One occurrence, mechanism unknown — recorded
because a report-delivery defect would look exactly like this, and the retry hid it.

## Addendum 2026-12-04b — agent clarity

Six defects the session hit while working, and the good contracts it asked to keep. Each row is the
requirement, then what this tree does.

| requirement | what the code does here |
|-|-|
| A batch-edit failure must state the batch outcome: none of N applied, because the batch is atomic | **confirmed atomic, message ambiguous.** `_instantlyApplyEdits` resolves every replacement and throws before the single write (`editCodeService.ts:1850-1907`); the message is the one `_errContentOfInvalidStr` builds for the failing block (`:1794-1833`) and never says the batch is all-or-nothing |
| The declared `edits` schema must agree with the runtime | **not reproducible as stated.** Every provider declares every parameter `type: 'string'` (`sendLLMMessage.impl.ts:229-230` OpenAI-compatible, `:864-865` Anthropic, `:1151-1157` Gemini), and `validateEdits` demands a JSON string (`toolHelpers.ts:160`). What invites an array is the *description* — "A JSON array of edit objects" (`editFile.tool.ts:7`). The mismatch is description-to-transport |
| One parameter language across the subagent tools | **confirmed.** `collect_subagent` takes `children` (ids or aliases); `cancel_subagent` and `send_message` take `child_thread_id` or `alias`. A JSON-array *string* is split on commas, so `["a", "b"]` becomes the handles `["a"` and `"b"]` (`collectSubagent.tool.ts:36-40`) |
| A result must state what happened, with the real elapsed time, not a borrowed value | **confirmed in part.** `run_persistent_command`'s timeout line reports the configured seconds (`runPersistentCommand.tool.ts:53`) and the backstop line names 600 s without elapsed time (`:57`); `list_children` renders `task:` from `''` when a child's first message is not a user message (`chatThreadService.ts:3950`). The `(exit code 0)` for a still-running command is not reproducible by reading: a running command resolves as `timeout`, and the sentinel scenario asserts it |
| A child's prompt must match its callable tools | **confirmed, on a surface the mode gate does not cover.** The delegation *prose* is gated on `mode === 'orchestrator'` (`prompts.ts:439-450`) and a child runs one rung down (`toolAvailability.test.ts:141`), so the "You have subagents" section cannot reach a child. But the shared read-only list is built from `builtinToolNames` filtered by **approval type alone** (`prompts.ts:359-367`), and all five delegation tools declare `approvalType: undefined` (`runSubagent.tool.ts:39`, `collectSubagent.tool.ts:34`, `cancelSubagent.tool.ts:21`, `childSteering.tool.ts:51` and `:108`), so every mode with tools — a child's included — is told it may call `run_subagent`, `collect_subagent`, `cancel_subagent`, `send_message` and `list_children`. The session's verbatim audit found exactly that: all five names once each in that sentence. The list is synced to the approval table, not to the mode's toolset |
| Keep: the spawn reply, `read_terminal`'s per-command history with exit codes and durations, `cancel_subagent`'s parameter error, the per-turn subagent list with collected/not-collected | **as-is.** `runSubagent.tool.ts:74-75`, `readTerminal.tool.ts:41-48`, `cancelSubagent.tool.ts:27` |

## Acceptance tests

The session's ten checks, plus the guard its later audit added, against this tree. Scenarios in
`test/void/subagent-delegation.test.mjs` unless noted.

| # | check | here |
|-|-|-|
| 1 | two children spawned in one turn start within seconds of each other | pass — "two spawns in one turn start children that run together" (asserts under 3 s) |
| 2 | `collect(timeout_seconds: 0)` on a running child returns `running` | pass — "a collect with no timeout budget reports running instead of waiting" |
| 3 | a child cancelled mid-sleep reports `cancelled` within seconds, files intact | half — "cancelling a child stops it and reports cancelled, not rejected" asserts the status; files are not checked |
| 4 | a user message during a child's run becomes the next turn with the child attached | pass — "a user message while a child runs carries that child in its context" |
| 5 | stopping a `collect` wait ends the turn, not the child | pass — "stopping a collect ends the wait, not the child" |
| 6 | a background command reports running, not exit code 0, and its true exit code arrives later | pass for the status — `terminal-tools.test.mjs` asserts a timed-out command resolves as `timeout` and reads `running`; the later exit code is not asserted |
| 7 | a status query on a mid-run child returns its current command or tool | **absent** — no such field |
| 8 | `run_subagent(model=X)`, or an explicit rejection | **absent** — the parameter does not exist |
| 9 | `last_n_commands` on a scrollback-only terminal | **absent** |
| 10 | a paste that would wrap mid-quote is rejected, wrapped or auto-escaped | **absent** — the escape is manual (`interrupt_first`) |
| 11 | spawned child: quote every sentence in its system message that names a tool outside its callable set, and require none; run per mode | **absent** — the guard the session added after its audit found the read-only list leaking five names |

## What is left

1. **The wake contract** (P1-11). One branch: wake rules as objects with their own ids, the
   all/any/first and deadline forms, one turn per event batch, preemption-safe delivery, provenance
   on the turn, expiry and a budget. The design's M4 has the room for it; §3 has to be rewritten,
   because "nothing wakes the parent" is the contract it replaces.
2. **The peek** (P1-7) — current tool or command line on a running child, non-blocking. Small, and
   it is what makes cancel-and-respawn usable.
3. **The background-command contract** (P1-6) — bound, status and elapsed time in one message, plus
   a scenario that pins the wall clock rather than the reason enum.
4. **Per-child models** (P1-8), with M4's pipelines.
5. The clarity rows that are cheap and unambiguous: the atomic sentence, one parameter language,
   elapsed time, `task unavailable`, and the read-only list built from the tools actually passed
   rather than from the approval table.
6. The paste guard (P1-10) and `last_n_commands` on scrollback (P1-9), both terminal-side.
7. **Standby visibility** (P1-12) follows the wake contract; there is nothing to show until a
   manager can be waiting on something.
