# Wake rules: telling a manager its children have settled

**Shipped** (#203). The rule semantics are `common/wakeRules.ts`, the three tools are
`browser/tools/wake.tool.ts`, and the coordinator — batch window, delivery, budget, expiry — is in
`chatThreadService.ts`. §3 of the multiagent design now points here instead of claiming that
nothing wakes the parent.

M3 made children asynchronous and left no one to wake the parent. That was deliberate —
[§3 of the multiagent design](./multiagent-assistant.md#3-who-wakes-the-parent) records it as
"nothing does" — and it is right for a single delegation: a report that arrives while the user is
away is a turn nobody asked for, and a fan-out that wakes itself becomes a conversation with
itself.

It is wrong for a pipeline. Three children whose reports feed a fourth step cannot run end to
end: the manager stops after spawning, and the next turn is whatever the user happens to say.
The work exists but nothing resumes it, so every multi-stage job needs a human in the loop
between stages whether or not the human has anything to add.

This design replaces the "nothing wakes the parent" contract with a declarative one. A wake is a
**rule**, not a poll: the manager says what it is waiting for, the harness starts a normal turn
when that becomes true, and until then the thread is visibly on standby.

## The rule

A rule is an object the manager creates, edits and cancels, with an identity of its own:

```
wake(after: [child-a, child-c], mode: all|any|first, attach: reports|status_only, wake_id: "ac", by_seconds: 900)
```

- `after` — the children it watches, by id or alias. At least one, at most 16.
- `mode` — `all` (every watched child settled), `any` (one did), `first` (the first one to settle).
- `attach` — whether a firing carries the children's reports (`reports`, the default) or only
  their statuses (`status_only`).
- `wake_id` — the rule's own name, unique among this thread's rules. Generated if omitted
  (`wake-3`). Separate from the children on purpose: one child can be watched by several rules,
  and a rule outlives any single child.
- `by_seconds` — an optional deadline, relative to now. At that point the rule fires with whatever
  statuses exist, even if children are still running. This is the stuck-child escape: a manager
  that expects a child to take two minutes can be told at five that it has not. The requirement
  writes this as `by: T`, an absolute time; a relative number is what a model can produce without
  knowing the wall clock, and it survives a turn that takes longer than expected.

Baseline rules (no arguments beyond `after`) fire on `all`/`reports` and never on a deadline.

**Why ids are separate from children.** A pipeline needs "wake me when a AND c are done", a
reviewer pass needs "wake me on the first failure", and a deadline watchdog needs "wake me in
fifteen minutes regardless". Those are three rules over overlapping children. Folding the rule
into the child — a `notify_me` flag per spawn — cannot express the second and third.

## Scheduling

Three rules govern delivery, and they are the difference between a useful wake and a runaway.

**One turn per batch.** A rule does not fire on each settling event; the coordinator collects
settling events into a window (`WAKE_BATCH_MS`, 3000) and starts one turn per window. Two children
finishing two seconds apart produce one turn naming both, which is what a manager wants: one
decision point, one page of context. `any` and `first` are satisfied by the first child in the
batch, but the turn still names every watched child that settled inside the window, so the manager
does not learn half of what it asked about. A deadline goes through the same window, so a child
settling and a deadline expiring together produce one turn.

**Preemption-safe.** A wake never interrupts a run. If the thread is running, paused for approval,
or has a user message queued, the wake is enqueued behind it — through
`queueUserMessage` (`chatThreadService.ts:868`), the queue that already drains one message at a
time when a run ends (`:4786-4802`). A wake therefore lands after the current turn and after
anything the user sent before the batch closed, and it never preempts a run. It can still queue
ahead of a user message that arrives while it is waiting, which costs the user at most one turn —
the price of a wake being a turn at all. When the thread is idle, the wake starts immediately
through the same path a queued message takes, so there is one way a turn begins, not two.

**Merged rules, one turn.** If several rules are satisfied by the same batch, one turn names every
satisfied `wake_id`. Firing twice would spend two turns on one decision.

**Budget.** A thread may receive `WAKE_BUDGET` (20) wake turns per session. When it is spent, rules
stop firing, stay listed as `exhausted`, and the volatile block says so — a wake that silently
stopped would be indistinguishable from a wake that never fired. The budget is per thread, not
global: one fan-out cannot starve another.

## What a wake turn is

A wake turn is an ordinary turn whose input is harness-authored text, delivered as the thread's
next message. It reuses the send path (`_addUserMessageAndStreamResponse`), so the model sees the
same context it always sees, the transcript keeps the same shape, and a wake cannot run in a mode
or on a model the thread is not already using.

The message is a `<wake>` block, so the model reads it as data rather than as the user talking:

```
<wake rule="ac" mode="all" attach="reports" children="child-a,child-c">
child-a: done
<report>...</report>
child-c: done
<report>...</report>
</wake>
```

- `attach=reports` includes each settled child's report, verbatim, and marks those reports
  collected (the same bookkeeping `collect_subagent` does), so the volatile line does not tell the
  manager to collect what it has just read.
- `attach=status_only`, and every deadline firing, carries statuses and no reports. A deadline
  firing on a running child says `running` — the point of the deadline is that the manager is told
  the child has not finished, not what it has not produced.

**It is a user-role message.** That is the least-costly representation that survives everything
else: it persists, it replays, an older build reads it as an ordinary user message rather than
choking on an unknown role, and the model already knows how to answer a user turn. The cost is
that a plain transcript shows it as if the user had typed it. A **Wake** divider (rule ids,
statuses, no user bubble) is the intended presentation and is not built yet; the text is
recognisable through `isWakeMessage`, so the rendering is a presentation change only. A dedicated
message role is a storage change and is not worth one here.

## Standby

With rules armed and nothing running, the thread is **on standby**, and that is a state the user
must be able to see. Today the only states are "running" and "idle", and an agent that has stopped
but is waiting looks identical to one that is finished — which is why the user pokes it, and why
the wake contract would otherwise be invisible.

The three states, derived rather than stored:

| state | condition | what the row shows |
|---|---|---|
| running | `streamState[threadId].isRunning !== undefined` | the existing live status |
| standby | not running, at least one armed rule | a yellow dot whose tooltip names the rules and their children; expanding it into the row is not built |
| idle | not running, no armed rule | nothing |

The volatile context gains a `<wakes>` block listing armed rules, so the model also knows it is on
standby and on what: `ac: all of child-a, child-c (armed 2m ago, deadline in 13m)`. This is the
same information the row shows the user; one fact, two readers.

**Cancelling and amending do not wake anything.** The standby row offers cancel per rule and
extend-deadline; both are UI actions on the rule store, and neither starts a turn. A manager can
also call `cancel_wake` from inside a turn.

## Lifecycle

- **Collection expires the rules that watched that child.** A report already in the manager's hand
  cannot be news later. If a rule loses all its children this way it expires silently; the next
  turn's `<wakes>` block says which rule expired and why.
- **Cancellation expires the same way.** A cancelled child is not going to settle.
- **A child that errors or is interrupted settles normally** and fires rules like any other
  outcome. The rule watches settlement, not success.
- **A restart expires every rule.** A rule watches a *run*, and a run does not survive the window
  (`_runningChildIds` is in memory for exactly this reason, `chatThreadService.ts:3791`). On load
  the children read `interrupted` and the rules are gone; the first turn after a restart says so
  in `<wakes>` rather than pretending the plan still waits. Rules are therefore in memory, not in
  thread state, and nothing about them is persisted.
- **A rule fires once.** `all`, `any` and `first` all consume it: after its turn the rule is spent,
  and watching again is a new `wake` call. A mode that fired repeatedly would turn a child into a
  clock and spend the budget without a decision.

## The peek, and why a heartbeat is not needed

Requirement P1-7 asks for a non-blocking "what is it doing now" on a running child. The data
exists: `streamState[childId]` holds `{ isRunning: 'tool', toolInfo: { toolName, toolParams } }`
while a tool runs, and `isRunning: 'LLM'` while a request streams. `list_children` gains one field:

```
current: { step: "running run_command", startedAt: <iso>, elapsedMs: 42000 } | null
```

That is the manager's early-warning surface: a child on the wrong tree is visible without
collecting it, and cancel-plus-respawn becomes usable.

**It also supersedes the periodic heartbeat (P2-14).** A heartbeat exists to detect a wedged child
by silence; the peek detects the same thing better, because `elapsedMs` on the current step is the
silence, measured, and it costs no tokens and no events. The heartbeat stays unimplemented, and
the reason is recorded here rather than rediscovered later.

## `send_message` stops aborting its child

M3's contract is "stopping a turn stops the wait, never the child", and `collect_subagent`
implements it: its `interruptTool` only resolves the wait. `send_message` did not — it returns
`interruptSubagent` (`childSteering.tool.ts:76`), so a user interrupt during a follow-up kills the
child mid-run, exactly the cascade M3's §2 says is removed.

With standby and wakes, that asymmetry matters more: a follow-up is now one step of a larger plan,
and a turn stopped to answer the user must leave the step running so a rule can still fire on it.
`send_message` takes the same wait-only interrupt as `collect_subagent`: the parent's promise
resolves as interrupted, the child keeps running and stays `running` in `list_children`, and its
report is collectable later. Cancellation remains `cancel_subagent`, which is the deliberate act.

## Tools

Three, in the delegation rung (`delegationToolNames`), available to `orchestrator` only:

| tool | returns |
|---|---|
| `wake(after, mode?, attach?, wake_id?, by_seconds?)` | `{ wakeId, watching: [...] }` |
| `list_wakes()` | armed rules, their watched children and statuses, time armed, deadline remaining |
| `cancel_wake(wake_id)` | `{ wakeId, cancelled: true }` |

A new tool name needs a UI row and a description, and `.tsx` is outside the compiler's type check
(see the workspace notes) — the wake rows render through `ToolResultComponents.tsx` like any other
success row, so the entry is small but mandatory.

## What this does not include

- **A scheduler.** No priorities, no queueing beyond the existing FIFO, no preemption of one wake
  by another; the batch window is the only coordination.
- **Cross-thread wakes.** A rule watches children of its own thread. Waking a thread from another
  thread's event is a notification, not a turn.
- **Persisted rules.** See the restart rule above. If multi-day pipelines become real, this is the
  decision to revisit first.
- **A wake that pays for itself.** A rule cannot start work the manager did not plan: the turn it
  starts costs tokens, and the budget is the only bound. This is the same trade the design already
  makes for fan-out.

## Acceptance

1. Three children staggered 10 s / 20 s / 30 s, all watched by one `all` rule, produce exactly one
   turn, within the batch window of the last settling, naming all three and carrying all three
   reports.
2. A child that no rule watches produces no turn; collecting a child removes it from the rules that
   watched it, and a rule that loses every child that way expires without a turn.
3. `by_seconds` on an unfinished child fires with `status_only` at the deadline, naming it
   `running`.
4. A wake that becomes due while the thread is mid-turn is delivered after that turn; a wake and a
   user message racing are delivered as two turns, user first, never injected into a run.
5. `cancel_wake` stops the turn without touching the child; the child stays collectable.
6. A user interrupt during `send_message` leaves the child running, and a later `collect_subagent`
   returns its report.
7. A restart with two armed rules shows them expired in the next turn's `<wakes>` block and starts
   no turn on its own.
