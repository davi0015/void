# Towards a Multiagent Assistant

## The bet

Today the assistant is one agent with one context window and one stream of attention. Everything it learns goes into a single append-only conversation that every subsequent request re-sends in full, and every task it is given runs to completion before the next one starts.

That is not the shape of the work it is being asked to do. Real work is parallel, hierarchical, and mostly independent — several questions can be investigated at once, most of them have nothing to do with each other, and most of what is learned along the way is scaffolding that the final answer does not need.

The bet of this document is that the assistant should be able to act as a **supervised collective** rather than a single conversationalist: a parent agent that decomposes a task, hands scoped pieces of it to child agents with their own contexts, and synthesizes bounded results back into one coherent answer — while the user watches a tree instead of reading a transcript.

The hard part is not spawning agents. Spawning agents is easy, and everyone is shipping it. The hard part is **governance**: making sure a child can never exceed its parent's authority, that autonomy cannot silently become unbounded spend, that concurrent writers cannot corrupt each other's work, that a background agent which needs approval can be answered or fails closed rather than hanging forever, and that a user supervising twelve agents can still understand what all of them are doing.

That is where the design effort belongs, and it is what this document is mostly about.

## One agent is the wrong shape for the work

The single-context agent hits three ceilings, and they are worth separating because they have different fixes.

**Context is spent on process, not on the task.** Investigating a twelve-file subsystem to make a three-line change costs twelve file bodies that persist in the conversation for the rest of the thread. The final edit is made with a context window mostly full of exploration the model no longer needs. `ThreadType`'s own comments already document the arithmetic in the existing agent loop: a turn with N tool calls fires N requests, each carrying the accumulated history, so input tokens grow O(N²) over a turn. This is not a new problem introduced by multiagent design — it is the problem that makes multiagent design attractive, and it is also the problem that a naive multiagent design makes worse.

**Independent work cannot be parallelized.** Reading eight unrelated files is serialized through one conversation because there is one conversation. Parallel *tool calls* already exist — `batchIndex`/`batchSize` on `ToolMessage`, concurrent execution in `_runConcurrentToolAndRun` — but parallel *lines of reasoning* do not. Two investigations that share no state still have to take turns.

**Attention dilutes.** A forty-thousand-token history of exploration degrades the quality of the final change independently of whether it fits in the window. There is a class of work — "find every call site of `sendLLMMessage` and report them" — whose intermediate steps have no value to the parent conversation at all. Doing it inline pollutes the parent's reasoning; doing it in a child that returns three lines of findings does not.

## What becomes possible

Three concrete shapes of work that are awkward or wasteful today:

**Parallel investigation.** "Why is the terminal test flaky?" becomes four children — one reading the test, one reading the terminal service, one checking recent history for flaky-test fixes, one running the test repeatedly — whose findings the parent synthesizes. The parent's context contains four summaries, not four file bodies and every dead end.

**Adversarial review.** The parent makes a change, then forks a reviewer child that inherits the reasoning and is asked to find what's wrong with it. The reviewer needs the parent's context, so it inherits rather than starting fresh, and its critique comes back as a bounded result that the parent can act on or reject.

**Scoped implementation.** "Add the setting to all four provider configs" becomes four children each owning a distinct file. This is the shape that requires the most care, because it introduces concurrent writers, and it is deliberately the last capability to arrive.

## The dangerous half

Every one of those capabilities has a matching failure mode, and they are the reason this is a design document rather than a feature request.

- **Cost amplification.** Delegation turns one O(N²) loop into several. A user who fans out aggressively will spend more, and if the UI does not make that visible it will feel like theft.
- **Lost updates.** Two children editing the same file concurrently lose writes. In this codebase specifically, `editCodeService` maintains DiffZones keyed by URI, globally — there is no per-agent isolation to lean on.
- **Approval deadlock.** A backgrounded child that needs approval, with nothing able to answer, hangs invisibly and holds a run open forever.
- **Unbounded autonomy.** The agent loop currently runs until the model stops calling tools. There is no cap. N children are N uncapped loops.
- **Supervision collapse.** A fan-out of twelve children must not become twelve tabs and twelve transcripts. If the user cannot see the shape of the work at a glance, the feature has made their job harder.

## The three pillars

Every design decision below is downstream of one of these. They are stated as properties because they are what the implementation must preserve, and because they are what the tests should assert.

**1. Isolation.** A child's exploration never enters the parent's context. Only its bounded summary crosses back. This is the entire point — a subagent that returns its transcript is a context amplifier, not an optimization, and it would make the O(N²) problem worse rather than better.

**2. Inheritance.** A child's authority is its parent's, copied — never more. There is no configuration, definition or prompt that widens it, and none is needed to narrow it: the only way to widen would be to create the child with a different mode than the parent's, and creation copies it. See §5.

**3. Termination.** Every child reaches an explicit terminal status, so exhaustion is always distinguishable from completion. A bound on *spend* is deliberately not part of this reduction — §8 records why, and what it costs.

## What Void becomes

The migration is described in phases in the back half of this document, but the phases are easier to read as capability milestones, because the capability is what the user gets and the phases are just how it arrives.

| Milestone | The user can | The agent can | Governance that must exist first |
|---|---|---|---|
| **1. Governed runs** | See what a run costs and why it stopped | Hit a bound and report `blocked` instead of looping | Budgets; `blocked` as a terminal status distinct from `done`. **Not scheduled** — §8 records why |
| **2. Delegation** | Hand off work and get a summary | Spawn a child with its own capability and receive a bounded result | Inheritance (§5); depth cap; result contract; `send_message` |
| **3. Parallelism** | Watch a fan-out and steer it | Run children concurrently, message and interrupt them | Approval routing; interrupt cascade |
| **4. Context inheritance** | Ask for a review of its own reasoning | Fork a child that inherits context; route a child to a cheaper model | Prefix-cache discipline; an optional model argument on the spawn call |
| **5. Scoped implementation** | Hand out parallel edits safely | Own disjoint files across children | File partitioning; worktree isolation |

Milestone 1 is deliberately not a multiagent feature — it is useful on its own — and it is also not scheduled. With spend deprioritised (§8), nothing else waits on it.

**Storage is not a prerequisite for the first delegation.** An earlier revision claimed Milestones 2–5 depend on [`thread-storage.md`](./thread-storage.md) Part 1. That is true at fan-out scale and false at the scale Milestone 2 ships: one delegation creates one thread, and child threads use the same storage path top-level threads already use. What the storage work buys is *churn* — children created and pruned per turn rather than per week — and the point at which that matters is Milestone 3, not the first child. Child retention (pruning completed children) does ship with Milestone 2, because without it children accumulate forever.

The one storage behaviour to keep in view while delegating: every child's messages join the renderer's storage cache at startup like any other thread's, and residency is unbounded because the eviction work is parked. That is the same cost the product already pays per opened thread, multiplied by however many children persist — measurable, not yet a blocker.

## Preparatory work

Some multiagent blockers are worth removing **before** multiagent work starts, because they fix a live single-agent problem at the same time. The test for inclusion is deliberately strict — a change qualifies only if **both** hold:

1. **A user hits the problem today**, with a single agent.
2. **It removes a multiagent blocker** rather than merely relocating code.

Anything satisfying only (2) is a speculative abstraction — building the shape of a feature before its consumer exists — and is deferred.

| Change | Live problem today | Multiagent blocker removed | Risk |
|---|---|---|---|
| **Storage upgrade + migration** ([`thread-storage.md`](./thread-storage.md) Part 1) | Renderer holds every message of every thread for the whole session; loading a thread costs 100k key probes; nothing bounds growth; shared images are deleted across threads | Residency, retention base, churn headroom, plus sixteen catalogued bugs | Low |
| **Explicit thread identity on the tool call** | `search_history` reads the *visible* thread rather than the executing one (`searchHistory.tool.ts`). Verified when S6 was built: it is the only **tool** that does — the "14 sites" this row first estimated were mostly legitimate readers of the visible thread (composers, workspace normalization). The thread travels as a required argument to `callTool` alone, not as a field of `ToolCtx`: only `callTool` acts on the world, and putting it on the context meant rebuilding that context per call so two functions could carry an id they never read. The adjacent case, the approval buttons in `ToolResultComponents.tsx` resolving against `state.currentThreadId`, is unreachable until a child's prompt can be shown while the parent is on screen, so it belongs to M3 | De-multiplexing — every child tool call needs it | Low |
| **Provenance on diff areas** (`editCodeService`) | With two threads open and pending edits to the same file, `acceptOrRejectAllDiffAreas({ uri })` accepts both | The hardest blocker for writer children | Medium |
| **Budgets + `blocked` terminal status** | The agent loop runs until the model stops calling tools; a runaway tool loop costs real money | Fan-out is N unbounded loops without it | Low |
| **Parameterize `_runChatAgent`** | None directly, but it reads `chatMode` and `overridesOfModel` from global settings mid-iteration (`chatThreadService.ts:3079`) | Children need their own mode and model | Low |

**Deliberately deferred.** These have no standalone justification, and their shape depends on how delegation actually behaves — so building them now means guessing: the result contract and `SubagentOutcome` types, the global concurrency governor, notification aggregation, the child tree UI, and failure-isolation semantics.

**Dropped, not deferred.** Agent definition files, the agent index injected through `aiInstructions`, `attenuateAutoApproveMode`, and budget enforcement. §1, §5 and §8 carry the reasoning; the short version is that the parent writes the task, the child inherits the parent's authority, and spend is cheap enough not to bound. Roles arrived later and are not definition files — the catalogue that §3 describes lists what `run_subagent` accepts, not who the agents are. §1 says why, and [`roles.md`](./roles.md) is their spec.

If the preparatory work lands, Milestone 2 stops being "build child threads and the storage they need" and becomes "build child threads on substrate that already handles N."

---

The remainder of this document is the engineering specification for those milestones.

## Relationship to existing systems

Delegation is assembled from primitives that already exist. This table is load-bearing: if a row starts needing a *new* subsystem rather than a change to an existing one, that is the signal the design has drifted.

| Existing system | Reused as | Change |
|---|---|---|
| `ThreadType` (`chatThreadService.ts:123`) | child thread container | + parent linkage, `alias`, result fields (no `kind` — §2) |
| `_runChatAgent` (`chatThreadService.ts:3046`) | child execution loop | parameterized by the child thread rather than by global settings |
| `ThreadStreamState` / `IsRunningType` (`:403`, `:382`) | child run state | none — `waiting_tools` already models "parked, auto-resumes" |
| `ToolDefinitionCore` (`toolTypes.ts:61`) | new delegation tools | new tool files + registry entries |
| `ThreadPermissionMode` / `effectiveAutoApproveMode` (`toolsServiceTypes.ts:96`, `:128`) | permission inheritance | copy the parent's mode at creation; union then yields the parent's own answer |
| `QueuedMessage` / `queueUserMessage` (`:395`, `:529`) | parent→child steering | reuse as-is |
| `latestUsage` / `cumulativeUsageThisThread` (`:154`, `:162`) | cost rollup | + child→parent aggregation |
| `workspaceUri` scoping / `isThreadReadOnly` (`:209`, `:357`) | child workspace scope | inherit from parent |
| `frozenAiInstructions` (`:196`) | child system-prompt stability | inherit unchanged; the persona is read per request from the child's `roleName`, which it inherits from its parent unless the spawn names a role ([`roles.md`](./roles.md)) |

## Architecture

### 1. Agents are prompt-scoped, not declared

There is no agent definition file and no catalogue for the model to choose from. A
subagent is an agent managed by another agent: it inherits the parent's workspace,
permission mode, model selection and frozen instructions, and its role is whatever the
parent writes in the task. That is the whole mechanism.

**This corrects an earlier revision**, which specified `.void/agents/<name>.md` files with
a frontmatter tool allowlist, a `permissionCeiling` and an index injected through
`aiInstructions`. Two things make that worse than nothing:

- **The parent always knows more than the declaration does.** It knows what the design
  says, what the codebase looks like, what "test this" means in this repository. No file
  can encode that, so the parent has to write it out regardless — the declaration becomes
  a second, staler copy of something the task text already contains.
- **Reduced capability makes the work impossible rather than safer.** A delegation asked
  to develop, test and review needs a terminal in all three cases. A child restricted
  below its parent cannot do the job it was created for, and a model that wants the job
  done routes around the restriction instead of complying with it.

The consequence is that a child's capability is **exactly the parent's**: same
`permissionMode`, same workspace, same model. Nothing is attenuated, because nothing
supplies a higher grant to attenuate. See §5, which is now a rule about inheritance
rather than a helper for narrowing.

Delegation landed on a fourth rung instead of widening `agent`. `ChatMode` is now
`'normal' | 'gather' | 'agent' | 'orchestrator'`: `agent` keeps every builtin tool *except*
the three delegation tools, and `orchestrator` — the only rung that can start or steer a
child — is the full list (`levelOfChatMode` and `levelOfBuiltinToolName` in
`common/toolsServiceTypes.ts`). What that buys is measured: the three delegation
descriptions are 4,546 characters, about 1.1k tokens, and they sat in the system message of
*every* agent request, where they read as an instruction to delegate even when the request
was a one-line question.

The ladder also made the gate a single comparison. `gather` ⊂ `agent` ⊂ `orchestrator` is
monotonic, so "delegation needs no approval but can write" falls out of two levels instead
of an exclusion list — the shape that had already gone wrong once, when `run_subagent`
first met the `gather` filter.

A child runs one rung down: `chatModeOfChildThread` steps the parent's mode to `agent` and
never above it, so an orchestrator's child can act but cannot delegate again (§5).

**Roles and routing shipped later, and they do not revive the definition file.** The model
argument landed with M2's spawn call (#203); #213 added `reasoning_effort` and `role`, and a
catalogue in the prompt so a parent can read what exists instead of learning it one refusal at
a time. A role is a persona and nothing else — no tool allowlist, no permission ceiling, no
model default — so both objections above still hold: it cannot narrow capability, and the
parent still writes the task. What it does change is the thing a fork could not: the voice the
child answers in, and therefore how it reads its own work. [`roles.md`](./roles.md) is the
spec; the catalogue is `formatDelegationOptions` (`common/delegationOptions.ts`), rendered only
where `run_subagent` exists, because a child one rung down cannot delegate.

### 2. Child threads

A child is a `ThreadType` with linkage fields added:

```ts
// added to ThreadType
parentThreadId?: string          // absent = top-level thread. This is the only
                                 // classification — see below; there is no `kind`
parentToolCallId?: string        // the run_subagent call that spawned it
alias?: string                   // the parent's name for it, e.g. "tester"
delegationDepth?: number         // absent on a top-level thread, which is what 0
                                 // says; `parent.delegationDepth + 1` on a child
resultSummary?: string           // the bounded string returned to the parent
resultStatus?: SubagentStatus
budget?: ThreadBudget            // deferred — see §8
```

`delegationDepth` is optional, and absent rather than `0` on a top-level thread,
so threads written before delegation existed stay byte-identical on disk. Read it
through `delegationDepthOf` (`common/childThreadLinkage.ts`), which normalizes
absent to 0 — and repairs a child that names a parent but carries no depth to
`MAX_DELEGATION_DEPTH`, since 1 is both the truth for anything this build writes
and the most restrictive reading under the cap.

**There is no `kind` field.** An earlier revision had `kind: 'user' | 'child'`, which was wrong twice over: the two values name different axes — `'user'` says whose thread it is, `'child'` says where it sits structurally — and the fact it encoded was already stored. `kind === 'child'` and `parentThreadId !== undefined` are the same statement, so two encodings could disagree, and one natural disagreement exists: a child whose parent was deleted before cascade lands. Deriving makes that state unrepresentable. "Is this a child?" is `parentThreadId !== undefined`, asked in three places — rendering, retention, and `list_children` — and answered the same way in each.

`newThreadObject` (`chatThreadService.ts`) grows an optional `parent` argument. Child creation **inherits** from the parent rather than consulting anything ambient: `workspaceUri` comes from the parent (ambient workspace resolution in a background context is a correctness hazard), `permissionMode` is copied unchanged, the model selection is the parent's, and `frozenAiInstructions` is inherited — **and then has one paragraph appended** (`subagentPreambleOf`, `common/childThreadLinkage.ts`). `roleName` is inherited too, unless the spawn names a role: it is the *name* that travels, not persona text, because the persona is re-read per request (§1, [`roles.md`](./roles.md)).

That paragraph is the one place delegation departs from "the child's system prompt is the parent's", and it is not a role. §1 removed the definition file that would have carried a role; this says who is *reading*. A child is not a second user — its entire output is one message read by an agent that cannot see any of its work — and nothing in the inherited prompt says so. The failure modes of leaving it implicit are quiet and specific: the child writes a plan and stops (the parent reads a plan as a result), or asks a clarifying question (nobody answers, and the question becomes the report), or ends on a tool call and reports nothing. So the framing says all three things — an agent is reading, it sees only your final message, do not ask questions — and asks for a report. It is appended once, at creation or at the child's first freeze, and a continuation does not repeat it.

`alias` exists because a UUID is a poor thing to hold across a long conversation. The parent coins it when it spawns the child and uses it in `send_message`, and it is what the child's card shows. It is an ergonomic name, not an identity: `childThreadId` remains the key. The framing names it too, which is how a child reading its own prompt knows which delegate it is.

**A child is never a tab.** It is not added to `pinnedThreadIds`, and that is enforced where the decision is made rather than left to callers: `switchToThread` detects a child and takes the non-pinning path, so opening one from its parent's row shows it without adding a strip entry, and the strip keeps the *parent* as the active tab while the preview is on screen. The workspace's "where I left off" stays on the parent for the same reason — a preview is not a place. Children are persisted through the existing per-thread storage path so they survive reload and are inspectable from the row that spawned them, and they are filtered out of the history list: the list is a record of what the user started, and a fan-out is not that. `_isThreadMutationBlocked` and `isThreadReadOnly` apply unchanged.

**Nothing prunes a child.** An earlier revision gave children a retention policy — prunable N days after completion — on the reasoning that they are created at machine rate. That reasoning does not survive contact with the product: user threads already accumulate forever, that has been fine, and no measurement says otherwise. A background deleter that removes conversations the user never asked to lose is a worse default than a large database, and it would be the first destructive policy in the thread layer. Children are durable like any other thread; deleting a parent takes its children with it (later work, alongside cascade), and that is a user action rather than a policy. If thread count ever becomes a measured problem, the fix is chosen from a number, not pre-built.

### 3. The delegation tools

Three tools: spawn a child, continue one, and recover the list of what exists.

**`run_subagent`** — fresh context. The child starts with an empty `messages` array and only the task text.

```ts
'run_subagent': {
  alias: string            // a short name the parent chooses, e.g. "tester"
  task: string             // the instruction; self-contained, and it *is* the child's role
  model?: string           // one of the configured models, as "provider/model"
  reasoning_effort?: string // one of the levels that model exposes
  role?: string             // a role name from .void/roles; omitted, the child inherits the parent's
}
```

`model`, `reasoning_effort` and `role` are all **refused rather than dropped** when they name something that does not exist, and the refusal lists what does — a parent routing a sweep to a cheap tier at low effort must not get a child that ran at the default effort while the spawn reported success. There is still no `agent_name` and no definition file: `role` names a persona (§1), and the `task` remains the whole instruction. The catalogue of models, levels and roles sits in the prompt wherever the tool exists.

**There is no `wait` parameter.** An earlier revision specified
`wait: boolean` — `true` blocks, `false` returns a handle — and background
delegation is not what shipped in M2. In that build the call always waited,
because a child cannot be running while the parent is: tool calls run one at a
time, and nothing resumes a parent that parked on a child. Shipping the flag with
a `false` branch that did nothing would have been a lie told to the model.

**Superseded by M3** ([see below](#m3-asynchronous-children)): the call now
returns a handle unconditionally, and `collect_subagent` is the join. The flag is
still absent on purpose — waiting is a property of the collect, not of the spawn,
so there is no `false` branch to get wrong.

**Hand over by file, not by paste.** A child starts empty, so the parent has to give it
whatever it needs. When the artefact already exists — a design document, a failing test, a
diff — the task should name the file rather than inline its contents. Pasting spends the
parent's context re-typing work it already did, which is the opposite of the point; `task`
is for the instruction and the short facts, a file reference is for the artefact.

**`send_message`** — continue a child that already exists. Appends a user message to that
thread and runs it again.

```ts
'send_message': {
  childThreadId: string | null   // one of these two, not both
  alias: string | null
  message: string
}
```

Both addressing modes are real, and they fail differently: an alias is what the parent
coined and can carry in prose, while the id is what `list_children` returns after a
compaction has eaten the alias. Resolution is **scoped to the delegating thread's own
children**, which is what makes "a parent cannot message somebody else's child" a
property of the lookup rather than a check someone has to remember.

This is nearly free once children are threads: a child is a conversation that already
persists, reloads and renders like any other, so a follow-up is an ordinary turn. It is
what makes delegation iterative rather than one-shot — a parent that asks for development
and then asks the same child to fix what the tests found is holding one conversation in
two parts.

**Reuse is a policy, not just a fallback.** Because the same child can be given a second,
unrelated task, a parent can hold one as a *role* — the reviewer that reviews the fourth
file after three — and pay the exploration cost once instead of N times. The orchestrator
prompt states when: reuse when the next task is the same shape as the last, and spawn a
fresh child when an independent judgement is wanted, or when the previous attempt failed
and its mistakes would anchor the retry. That second half is the part that is easy to
lose: for a review, carrying three prior reviews *is* consistency; for a second opinion it
is contamination, and the same sentence would produce both.

**It cannot steer a child that is running** — true in M2, where a child was never
running while the parent was, and still true in M3, where a child can be: the
queue exists, but nothing reads it at a step boundary yet, so `send_message`
refuses a running child rather than silently appending to a turn that has already
started. Steering is M4; the refusal is the interim answer (§7).

**`list_children`** — derived from `parentThreadId`. It exists because the handles have to
survive the parent's own compaction: once a long conversation is summarised, the ids it
learned from earlier tool results are gone. Deriving the list from stored linkage makes
recovery always possible, so this is a correctness affordance rather than a convenience.

Each row carries the child's id, its alias, whether it is running, how its last run ended,
and **its first instruction** — `task` is in the row because an id is not something a model
can recognise, and a paraphrased task is. It takes no arguments and never waits.

All three are registered in `toolDefinitionOfToolName` (`toolRegistry.ts`) and gated to the
`orchestrator` rung — level 3 in `levelOfBuiltinToolName` (`common/toolsServiceTypes.ts`).
The level is not derived from the approval table: delegation needs no approval, so graded by
approval it would sit with the read-only tools and let `gather` start a child that can write
(§2). A level says what a tool *does*; `isToolAvailableInChatMode` compares it to the mode's
level in one tested place rather than an expression inside `availableTools`.

**`fork_subagent`** is deferred to M4. It inherits the parent's messages, so its cost scales
with whatever the parent accumulated; it belongs with the context-inheritance work, not
with basic delegation. Splitting the fresh and forked verbs rather than flagging one tool
stays deliberate: the choice is the highest-leverage decision a delegating model makes.

### 4. The result contract

The result contract is where isolation is actually enforced, so it is specified tightly.

```ts
export type SubagentStatus = 'done' | 'blocked' | 'budget_exceeded' | 'error' | 'rejected'

export type SubagentOutcome = {
  status: SubagentStatus
  summary: string           // the content of the child's `<report>` block, else its final
                            // message with text. Verbatim: nothing trims it
  filesTouched: string[]    // workspace-relative paths, from completed write tools only
  childThreadId: string     // for the UI's "open transcript" link
  usage?: LLMUsage          // the child's lifetime spend; the parent's figure gets this turn's
  error?: string
}
```

`stringOfResult` renders this as compact text — Void's convention, where `stringOfResult` returns LLM-facing prose rather than JSON. The parent never receives the child's `messages`, tool results, or reasoning.

**The report is a format, not a derivation.** The child is told, in its system prompt, to end its final message with a `<report>` block, and that block is what the parent reads (`reportedSummaryOf`, `common/childThreadLinkage.ts`). Deriving the summary from "the last thing the child said" is wrong in both directions: too much when the child spent the turn thinking out loud and the parent receives its working, too little when the run ends on a tool-only step whose text is empty and a child that answered a step earlier reports nothing. A block says what to send, where a truncation could only say how much.

A tool (`report_to_parent`) was tried first and removed: it costs an extra request per delegation, because the loop continues after a tool call, and it adds a verb, a permission story and a tool-list gate to buy a structure that a delimiter gives for free. The format is also the cheaper contract to hold — the extractor is a pure function the node tier tests, where a tool needed a running workbench.

**Nothing trims it.** An earlier revision capped the summary at 12,000 characters with the Perf 2 `[trimmed — ...]` marker, on the argument that an unbounded child result multiplies the O(N²) problem. That argument is about paying for a transcript on every turn, and a report is not a transcript: the child writes it for the parent, and the framing asks for exactly what that reader needs. Trimming it would mean a deliberate answer is silently cut — worse than a long one, because the parent cannot tell what it lost. The cost is real and accepted: whatever the child reports is re-sent on each of the parent's later turns.

Falling back is deliberate: a child that omits the block, or leaves it empty, has its whole final message passed on rather than nothing. A formatting slip should not become a delegation that reported nothing.

The composed outcome is recorded on the child as `resultSummary`/`resultStatus`, which is what a reader sees after a reload. Nothing is held in memory between the run and the outcome, because the report *is* the run's last message.

A run that did not finish leads with why — `blocked`, `error`, `rejected` — and the child's own words follow it, so a delegation that stopped cannot read as one that completed.

### 5. Permissions are inherited, not attenuated

A child's permission mode **is** its parent's. There is no third input and no helper to
compute a minimum, because nothing supplies a child with a higher grant than its parent
already has — see §1, which removes the definition file that used to carry a
`permissionCeiling`.

`effectiveAutoApproveMode` (`toolsServiceTypes.ts:128`) combines global config with a
thread's `ThreadPermissionMode` via `combineAutoApproveModes` (`:121`), returning the more
permissive of the two. Union semantics are correct here and need no dual: a child holding
the parent's mode unions to the same answer the parent unions to, so child and parent are
neither more nor less permissive than one another. The earlier revision added an
`attenuateAutoApproveMode` minimum of three inputs; with the ceiling gone it would compute
that same answer, so it is not written.

Three properties still have to hold, and none of them is about narrowing:

- **Delegation must not widen.** A child created with a default mode instead of the
  parent's would be the bug the helper above would have hidden. Child creation copies
  `permissionMode` from the parent; that copy is the whole enforcement.
- **A child runs one rung down.** `chatModeOfChildThread` (`common/toolsServiceTypes.ts`)
  steps the parent's mode to `agent` and no further, so the fourth rung does not inherit:
  an orchestrator's child can act but cannot delegate again. It is the one thing delegation
  deliberately does not copy from its parent, and because it narrows rather than widens it
  does not weaken the rule above. The depth cap in `callTool` (§7) is the second lock on
  the same door.
- **A child never auto-approves merely because it is backgrounded.** If a child needs
  approval while the parent runs unattended, the parent parks in `waiting_tools` and the
  approval surfaces on the child thread through the existing notification path
  (`_notifyAwaitingApproval`, `:3734`). If nothing can answer, the call fails closed.
- `delegationDepth` gates nesting. Milestone 2 ships depth 1: a child may not delegate
  further. Enforced in **`callTool`**, not in `validateParams` as an earlier revision said.
  `validateParams` is never given the executing thread, so it cannot see the parent's
  depth; `childThreadSeedOf` refuses inside `callTool`, and the refusal reaches the model
  as an ordinary tool error it can act on. The point that mattered — a check, not a
  sentence — is unchanged; the check simply cannot live where it was first written.

**The known sharp edge, stated rather than guarded.** Because a child can do anything its
parent can, a child can write — and two children running at once can write to the same
file. File partitioning and worktree isolation are M5. Until then the safe use is
delegation whose work is disjoint, sequential, or read-only, and the tool description says
so: the model does the partitioning, and it can only do that if it knows the hazard exists.

### 6. Fan-out and concurrency

Void already streams parallel tool calls and runs them concurrently (`_concurrentRunningCountOfThreadId`, `_fireConcurrentTerminal`, `_waitForConcurrentTools`). Delegation rides that machinery rather than introducing a scheduler: a model that emits three `run_subagent` calls in one assistant turn gets three children running concurrently, joined by the existing batch-drain path (`_tryDrainPendingBatch`, `:2124`). Nothing needs building for the parallel case — it is what the tool loop already does with any parallel call.

**No count cap in M2.** An earlier revision specified four configurable caps here. Three were cost bounds, and cost is not worth building a limiter for (§8): a runaway is cheaper than the machinery that prevents it. The fourth, a count cap, has no measured justification either — the reference implementation this design is checked against has no run budget and no spawn limit at all, and models self-limit to a handful in practice.

The one structural limit that stays is **`delegationDepth: 1`**, and it is a shape rather than a cap: nesting is where capability stops being explainable, so M2 forbids it in `validateParams`.

Caps get revisited with M3, where concurrency is first-class and there is something to measure — specifically the 500 ms write-coalescing window, where N children flushing at once is an IPC burst that can be *observed* rather than predicted. Measure it there; do not pre-build the limiter.

The hazard that does need saying, because it is not about cost: **concurrent children can write to the same file.** §5 carries it, the tool description carries it, and the fix — partitioning, worktrees — is M5. Until then the model partitions by choosing disjoint work, which is exactly the judgement a delegating agent is being asked to exercise.

A declarative **batch** call — "run these N tasks, join, return all results" — is not
what M3 shipped. The substrate it predicted is what shipped instead: `run_subagent`
returns a handle, several in one turn run concurrently, and `collect_subagent` takes a
list and joins them — so the batch is a convenience a model can already express, rather
than a second way to say the same thing. It stays on the table for the case §6 was
written about — models that lose track of children turn by turn — and M3 makes it
measurable whether they do.

### 7. Steering and lifecycle

A child that can only be fire-and-forget is a function call. A child that can be steered is a collaborator. The substrate already exists: `QueuedMessage` and `queueUserMessage` (`:395`, `:529`) capture text plus selections plus model override, and the queued head auto-sends when the current run ends. Parent→child messaging is therefore a queued message on the child thread, with no new mechanism.

Exposed to the parent as:

- `send_message(child_thread_id | alias, message)` — **ships as "start a turn on an idle
  child"**. Steering a running child at its next step boundary is the half that needs
  parallelism: in this build a child is never running while the parent is, so there is
  nothing to steer.
- `interrupt_child(child_thread_id)` — **shipped as an internal cascade in M2, and as a
  tool in M3**. M2's cascade existed so a cancelled run could not orphan a child burning
  tokens; M3 removes it, because a child is now supposed to outlive the turn that started
  it, and adds `cancel_subagent` as the deliberate act (§M3). A cancelled child reports
  `cancelled`, which is distinguishable from `rejected` on purpose.
- `list_children()` — live status snapshot. Not a polling mechanism: the parent is notified
  when a child settles, consistent with how the rest of Void's concurrent tools resolve. In
  M3 nothing *wakes* the parent — the next turn's volatile context carries the child
  statuses, and a parent that wants to wait calls `collect_subagent` at the point it needs
  the reports.

`_interruptConcurrentTools` (`:2601`) extends to cascade into children on parent abort, so
cancelling the parent does not leave orphaned children burning tokens. **Implemented**, via
the `interruptTool` the `run_subagent` and `send_message` calls return: stopping the parent
calls it, and that is what resolves the promise the parent's tool call is holding.

### 8. Budgets, context pressure, and the blocked state

Void's agent loop runs until the model stops calling tools, with no bound. Delegation multiplies exactly the quantity that makes this dangerous, so a bound is a precondition for everything else — but the two halves of that sentence turned out to have different fates.

**Context pressure is implemented** (§8.1). It is a live single-agent defect, it needs no decision about what a run may *spend*, and the compaction work it builds on has already landed.

**Budgets and `blocked` are deprioritised, not deferred** (§8.2). They are not in any milestone. LLM spend is low enough that a runaway loop costs less than the machinery to prevent one, and the reference implementation this design is checked against carries no run budget at all. What remains load-bearing is the *ordering constraint* in §8.2, which no longer binds anything because nothing is scheduled behind it.

The consequence is worth stating plainly: **nothing bounds a run.** A delegated child inherits that, so a looping child is bounded only by its provider's own limits. That is an accepted trade rather than an oversight, and it is the first thing to revisit if spend ever becomes visible to users.

#### 8.1 Context pressure relief

Relief is a ladder, cheapest first: prune tool-result bodies (no model call, request image only, stored messages untouched), and summarise the oldest legal span only if pruning did not bring the request under the threshold. What is implemented is the first rung — written, switched off, with its policy table beside it — plus the reaction to a provider-confirmed overflow:

| Step | Behaviour |
|---|---|
| **Classify** | A provider error is tested for the phrasings that mean "this does not fit" (`common/contextOverflow.ts`). Until now every failure was retried identically, so an overflow was sent three times (`CHAT_RETRIES`), 2.5 s apart (`RETRY_DELAY`), each attempt guaranteed to fail the same way |
| **Relieve** | The request is rebuilt through `_compactToolResultsForRequest` with its size gate forced, trimming old tool-result bodies to a head, a marker and a tail. No model call, no stored message touched |
| **Retry once** | Only if the rebuild actually trimmed something. If it did not, a second attempt would be the same request again, so the run skips straight to the error |
| **Otherwise** | The run stops with the provider's message *and* a line saying what to do about it (`CONTEXT_OVERFLOW_MESSAGE`) |

**The trigger is the provider, not a pre-flight estimate.** Two size valves already exist in `convertToLLMMessageService.ts` and both are switched off with their reasons written beside them — the Light-tier tool-body pruner (`:244`) and the emergency message trim (`:674`). The first is off because trimming breaks the provider's prefix cache at the trim point, and at 500k+ the miss costs more than the saving; the second because "silently truncating messages … loses context without the user's knowledge. Better to let the request fail so the user can manually compact or start a new thread." Both arguments are about paying a price on a request that *works*. Neither survives a request the provider has already rejected: there is no warm cache to protect, and the failure the user would otherwise be handed is the thing the trim prevents. So relief fires on a confirmed overflow and on nothing else — which also keeps the second comment's intent, since bodies are trimmed with the marker and tooltip the pruner already produces, while no message is dropped and no summary is silently substituted.

Relief is remembered for the rest of the run: once the thread is known not to fit, later requests in that run are built relieved, because history only grows within a run and each iteration would otherwise buy a failed request to rediscover it. Nothing is persisted, so the next turn starts from an unrelieved request.

Measured on the fixture in `test/void/context-overflow-relief.test.mjs` — eight turns of four `read_file` calls, a provider that rejects every request — against unpatched code: three attempts of 131,803 chars and no relief. With the change: two attempts, 131,803 then 100,223, and a run that stops with the explanation instead of only the provider's text.

Two rungs of the original ladder are **not** implemented, and both belong to §8.2: summarising the oldest legal span automatically, and the `blocked` outcome for a run that cannot be relieved. Until then an unrelievable overflow ends as an error — which is what the disabled emergency trim's own comment asks for.

**The reference implementation.** DeepSeek Harness checks pressure from a listener on `agent/pre-step`, so it runs before every request in the loop — a twenty-tool turn gets twenty chances to condense, though a tool already running is never interrupted. Its shipped policy (`@deepseek-ai/dsh-compaction-basic`): condense at `thresholdRatio` 0.8 of the routed model's context window and keep the newest `retainRatio` 0.16 verbatim, or an absolute `retainTokens`; per-model overrides validated at load. The free rung runs first — `dsh-compaction-tool-result-pruner` rewrites any tool result over 8,192 chars to a 4,096-char head, a marker and a 1,024-char tail, and summarisation is skipped entirely when that relieves the pressure. Then one extra condensation attempt, and a second listener on `agent/request-error` that reacts to a provider-confirmed overflow by condensing maximally and retrying once — the shape §8.1 implements. The summarisation call replays the system prompt, tool schemas and shadowed messages verbatim, so only its trailing instruction is cache-cold. A selected span must be balanced — never splitting a step's tool-call/result pair — and never shadows the system message. Condensed content stays in the session log: condensation is a surface replacement, not a deletion, and a replayed session reproduces the exact conversation.

The proactive trigger point, the summarisation rung, and the log-as-truth and per-model retention policies are what remain unimplemented; the last two wait for the message store in S10.

**A boundary must be a legal cut.** Compaction replaces `[0, boundaryIdx)` with a summary, so the boundary decides what the model loses. Two defects met in that one index:

- `_computeManualCompactionBoundary` returned `max(turnBoundary, messages.length − protectMessages)`. The turn rule already means what the slider says — the start of the N-th-from-last user message — but a `max` on the boundary is a `min` on retention, so the fixed `protectMessages: 10` capped the verbatim tail at ten array entries whatever the user chose. In an agent thread, where one step is `1 + N` entries, that cap always won: "keep last 3 turns" delivered about one and a half steps. The dialog never passed the value; it is a copy of the trim path's protection rule (`convertToLLMMessageService.ts:207`), where trimming bodies has no such consequence.
- Cutting by position meant the boundary could land inside an assistant message's tool batch. Half the results were summarised away together with the assistant that made the calls — its own text and reasoning included — and the survivors arrived verbatim, where the projection's synthetic acknowledgement (`convertToLLMMessageService.ts:1531`, "Understood. Continuing with the context above.") is now the nearest preceding assistant, so `prepareMessages_openai_tools` (`:358`) attached the rebuilt `tool_calls` to *it*. The request stayed well-formed, so this was never a malformed-request bug; it was a request claiming the model called tools it has no record of calling, over a summary that also described some of the same results. Measured against unpatched code: a 22-message thread whose last turn made twelve tool calls compacted to `kept 10/22`, with the kept tail opening on a tool result and ten calls declared by that acknowledgement.

The boundary is therefore a legal cut by construction: the start of the N-th-from-last turn, whole turns only. When those turns exceed `retentionTokens`, a fallback fills the verbatim tail newest-first at **group** granularity — an assistant message plus the results it requested, never split — so a turn with a hundred tool calls is still compactable and its newest steps survive. `planCompaction` (`common/compactionBoundary.ts`) returns the boundary together with what it keeps and drops; the compaction, the dialog's preview and the re-planning of a stored boundary all call it, so the preview cannot drift from the outcome and boundaries already stored by the old rule are re-planned into a legal cut when they are used.

#### 8.2 Budgets and `blocked` (not scheduled)

Two kinds of limit, checked at the same point — once per loop iteration in `_runChatAgent`, before the next request is prepared:

| Limit | Measured against | Outcome | Status |
|---|---|---|---|
| Context pressure | the size of the request about to be sent | **relieve**, then continue | reactive relief shipped (§8.1); the pre-flight check is not |
| Rounds, tokens, wall clock | spend so far in this run | **stop** as `blocked`, with the reason that tripped | not implemented |

```ts
// The planned shape. Not implemented: no field of this type exists in the tree.
export type ThreadBudget = {
  maxRounds: number
  maxTokens: number
  maxWallClockMs: number
  retentionTokens: number   // how much history stays verbatim
  spentRounds: number
  spentTokens: number
  startedAt: number
}
```

`IsRunningType` (`chatThreadService.ts:360`) already contains `waiting_tools` — "parked: batch drained, background concurrent tools still running (auto-resumes, nothing to approve)" — which is precisely the parent-waiting-on-children state. What is missing is `blocked` and its reason. Three sites currently read `undefined` as "over" and would have to tell "finished" from "stopped at a bound": the unread dot (`:3524`), the queued-message drain (`:3534`), and the completion notification (`_shouldNotify('done')`, `:3731`).

**What the reference implementation does not have.** Reading DSH's installed packages rather than its compaction behaviour alone changes the argument for deferring: it has no run budget at all. Its delegation tool takes `description`, `prompt`, optional `provider` / `model` / `reasoning_effort`, and `run_in_background` — nothing about spend. `dsh-agent-loop` is `while (true)`, and `maxSteps`, `maxRounds`, `maxTurns`, `stepLimit` and `roundLimit` do not appear anywhere in the installed tree. What bounds a run there is context, through compaction; what answers a looping model is `dsh-repeat-tool-reminder`, advisory reminders at 3, 5 and 8 consecutive identical calls that explicitly never veto; and the only wall clock is a per-**tool-call** deadline from `dsh-tool-call-timeout-policy`. Its retry policy — which the overflow work here follows — lists `EMPTY_RESPONSE`, `RATE_LIMIT`, `SERVER`, `TIMEOUT` and `TRANSPORT` as retryable, and deliberately not a context overflow.

That is evidence for deferring, not permission to skip. The plausible homes for a budget are not equivalent — a global setting caps the user's own runs, a thread property needs the user to think about limits at thread creation, and a spawn argument needs the delegation call to exist — and the reference implementation's answer (none of the above; bound the context, steer the loop, show the spend) is a design position this document has not taken yet. Two shapes worth choosing between when it does: a *hard* cap that ends a run as `blocked`, or *visible spend with an explicit stop*, which is closer to what DSH does and closer to what a user with one runaway loop actually wants.

**The ordering constraint is retired.** It read: nothing may spawn a child before a budget exists, because N children are N loops. With budgets unscheduled, that constraint binds nothing — and reversing it deliberately is the point: the loop being unbounded is a cost exposure rather than a correctness bug, and the cost is accepted (§8). If spend ever becomes visible to users, the constraint comes back with it, and it comes back *before* fan-out, not after.

### 9. Cost rollup

`latestUsage` and `cumulativeUsageThisThread` (`:154`, `:162`) are per-thread. Child spend must roll up into the parent's cumulative figure, or a user's bill will not match the thread they were watching.

When a child settles, add its `usage` into the parent's cumulative counters and into the
currently-active turn baseline (`_cumulativeThisTurnBaselineOfThreadId`). The
`TokenUsageRing` then reflects true delegation cost, and per-child spend stays visible on
the child thread itself.

**Implemented, with one unit that matters.** What rolls up is the child's *this-turn*
cumulative, not its lifetime one: a child continued three times has already been rolled up
for each earlier turn, and adding its lifetime total again would count those turns twice.
Each run on a child is one turn, because the send path resets the turn counter — so two
turns cost 2× the per-turn spend, which is what the end-to-end test pins. Both *baselines*
move rather than the visible totals: `_setLatestUsage` recomputes every total as
baseline + in-flight request on each stream tick, so a written total would be erased by the
parent's next token.

### 10. UI and observability

Void's existing UI — tabs, pinned threads, unread badges, notifications, the approval flow — is an advantage here, so children should not be hidden behind a private channel.

- Child threads render as real threads with an agent badge and a parent indicator; the parent's tool call renders a nested, collapsed child card with live status, mirroring how concurrent terminal tools already render.
- A transcript link on every `run_subagent` result jumps to the child thread, so delegation is always explainable — you can see why a child concluded what it did without that reasoning occupying the parent's context.
- A parent→children tree in the sidebar makes fan-out legible at a glance.
- Child runs use the existing notification path, subject to `notifyOnApproval` / `notifyOnDone` and the notification-sound settings.

**What shipped, and what the rest is waiting for.** The badge, the parent indicator and the
transcript link are in: a delegation row ends with "Open transcript", the child opens as an
ordinary thread (opening pins it a tab; *spawning* does not, so a fan-out is not a strip of
tabs), and a banner above the child's messages names it by alias and links back to the
parent. Children are also filtered out of the history list — a subagent thread is not a
conversation the user started, and it is reachable from the row that spawned it.

Three parts are still open, and the first is the one that matters: **the row has no live
status**, because nothing is running after it returns; **there is no nested child card**,
because a nested card is a rendering of a child that is still going; and **there is no
parent→children tree**, because a tree of one-child-per-row is a tree the history filter
already renders better. All three are properties of *concurrent* children, which is M3.
Child runs already use the existing notification path, with one deliberate omission: a
child's completion does not fire the "Void finished" notification, since the parent's tool
result is the answer and the child is a thread the user never opened. A child that parks
for approval still surfaces through the existing approval notification, because something
does need the user.

**M3 moves where the report lives.** The spawn row keeps its name, its `View` control and
the child's current step while it runs, and loses its body: the reports render on the
`collect_subagent` row, which is the row that carries them now. That is also where the
"still running" count sits, so a fan-out is legible from the transcript without a separate
tree — which is one of the three parts above that M3 was expected to need, and it turned
out the row plus the collect already says it. What M3 does *not* add is the nested live
card, and the tree stays in M3.5 with the rest of the surface work.

## Design decisions

- **A child is a `ThreadType`, not a new execution engine.** Reusing `_runChatAgent` means approvals, cancellation, compaction, telemetry, and persistence are inherited rather than reimplemented. A second loop would drift from the first within two releases. Cost: `_runChatAgent` must be parameterized — it currently reads `chatMode` and `overridesOfModel` from global settings at `chatThreadService.ts:3079` — which is a contained refactor.

- **The result contract is bounded and structured; the transcript never crosses.** This is the difference between delegation that reduces context pressure and delegation that multiplies it. Given that `ThreadType`'s comments already document O(N²) input growth, an unbounded result contract would turn one bad property into a worse one.

- **Inheritance, not attenuation.** `combineAutoApproveModes`' union is correct for a child that holds its parent's mode: it lands on the same answer the parent lands on, so a child is never more permissive than its parent and no minimum helper is needed. The safety property is enforced at creation — copy `permissionMode` from the parent — and that copy is the whole of it.

- **Capability is not the safety boundary; provenance is.** A child can do what its parent can, and that is deliberate (§1). What *is* unsafe about writers is not their permission but the lack of provenance: `editCodeService` keys DiffZones by URI globally, so two children editing one file is a lost-update race, and diff areas carry no thread attribution — `acceptOrRejectAllDiffAreas({ uri })` accepts every pending change at that URI regardless of which child produced it. Separately, the `edits` auto-approve tier justifies itself on reversibility (`toolsServiceTypes.ts:26-29` — "edit_file always revertable via checkpoint") and checkpoints have been removed, so that premise is currently false. This is why **parallel writers** wait for Milestone 5, not why children are restricted: a single child writing, or several writing disjoint files, is no more dangerous than the parent doing it.

- **Spend is not bounded, deliberately.** Fan-out is N unbounded loops, and the earlier revision answered that with budgets before fan-out. LLM cost is low enough that the limiter costs more than the runaway it prevents, so budgets are unscheduled (§8) and the risk is accepted and recorded rather than mitigated.

- **Distinct verbs for fresh and forked delegation.** The fresh/fork distinction has opposite cost profiles and is the highest-leverage choice the model makes, so each deserves its own name and description rather than a boolean in a schema. `fork_subagent` arrives with M4, where context inheritance is the subject.

- **Declarative batch before a workflow engine.** A JS-sandboxed orchestration language captures a lot of power and a lot of surface area. A single-call declarative fan-out captures most of the practical value at a fraction of the complexity, and keeps orchestration inside the tool-call protocol the model already understands.

- **Children inherit workspace scope, never ambient scope.** `isThreadReadOnly` (`:357`) already gives a principled answer for cross-workspace threads; a child should not be able to resolve a different workspace than its parent.

- **Nesting is capped in validation, not in prose.** Instructions to "don't recurse" are advisory; `validateParams` is not.

## Files to change

All within `src/vs/workbench/contrib/void` unless noted. **This table is what the plan
predicted; the right-hand column records where the build diverged**, because a plan whose
predictions are quietly overwritten stops being evidence of anything.

| File | Change |
|---|---|
| `common/voidSettingsTypes.ts` | Add `SubagentStatus`, `SubagentOutcome` types, and the child linkage fields on `ThreadType`. **Landed elsewhere**: the types live in `common/childThreadLinkage.ts`, beside the rules that compute them, and the `ThreadType` fields are on the type where it is declared, in `browser/chatThreadService.ts` |
| `common/toolsServiceTypes.ts` | Add `run_subagent`, `send_message` and `list_children` params + results to the two type maps — **plus `delegationToolNames` and `isToolAvailableInChatMode`**, because `gather` must not delegate and that rule needed to be testable without a workbench. **Later**: the rule became a ladder (`levelOfBuiltinToolName`, `levelOfChatMode`, `chatModeOfChildThread`) when delegation moved to its own mode (§2) |
| `common/prompt/prompts.ts` | Add the delegation tool definitions to `chat_systemMessage`, including the concurrent-writer caveat (§5). **Not needed**: descriptions come from each tool's own file via the registry, so the only change here is three names in `builtinToolNames` |
| `browser/tools/runSubagent.tool.ts` | **New** — spawn a fresh-context child; enforce depth 1. Depth is checked in `callTool` (see §5) |
| `browser/tools/childSteering.tool.ts` | **New** — `send_message`, `list_children` |
| `browser/tools/toolRegistry.ts` | Register new tools; gate them in `availableTools`. Done by delegating the rule to `isToolAvailableInChatMode`, and **later** by the rung comparison — which also moved the MCP gate from `=== 'agent'` to "at or above `agent`" |
| `browser/chatThreadService.ts` | Child-thread creation with inherited context; `_runChatAgent` parameterization; usage rollup; child cascade on interrupt; retention. **Four corrections**: the loop needed no parameterization for the model (it already takes `modelSelection`), and once `orchestrator` existed the mode needed one line at the top of the loop rather than a parameter on every call; the cascade is the tool's `interruptTool` calling `abortRunning`, not a rework of `_interruptConcurrentTools`; **nothing retains or prunes a child**, which §2 already decided; and the mode is the one thing a child does not inherit |
| `browser/convertToLLMMessageService.ts` | Agent index appended to the `aiInstructions` path alongside the skills index. **Dropped** with agent definitions (§1) |
| `browser/react/src2/sidebar-tsx/` | Child thread cards, parent/child tree, transcript link, agent badge. **Landed in `react/src/`**, not `src2/` (which is generated), and only partly: transcript link and badge yes, tree and live status are M3 (§10) |
| `common/childThreadLinkage.ts` | **New, unplanned** — the linkage and inheritance rules, extracted so the node tier can test them (a rule in `browser/` cannot be tested at all) |
| `common/delegationService.ts` | **New, unplanned** — the seam that lets a tool reach the chat loop without closing a dependency cycle (`chatThreadService` is built with `IToolsService`, which dispatches the tool) |
| `docs/designs/multiagent-assistant.md` | This document |

## Delivery sequence

**Execution is a single sequential list: S1 → S10, then M1 → M5.** Each entry ships and is accepted on its own before the next begins.

Serial execution is a deliberate choice. It keeps each acceptance gate meaningful — there is one variable in flight at a time — and it lands the riskiest change (S10, a format migration over real user data) last, on ground where the correctness bugs are already fixed and the dead scaffolding is gone. The cost is that multiagent lands later than a parallel schedule would; that is accepted.

This sequence is *execution order*. The capability milestones in the table earlier describe what the user gets; the two are related but not the same list.

Bug numbers are canonical across both documents — see [`thread-storage.md` §1.6](./thread-storage.md#16-bugs-fixed-in-part-1).

| ID | Ships | Acceptance gate |
|---|---|---|
| **S1** | Durable writes on quit — pending writes are persisted, so a compaction can no longer be lost by quitting immediately (bug 15) | Compact → quit within 500 ms → relaunch → compaction intact |
| **S2** | Compaction and context accounting — never silently dropped when the boundary is `0`; the corrected boundary reaches memory; the context ring reports one number (bugs 4, 5, 16) | Ring identical live and after reopen; a compacted thread still sends its summary |
| **S3** | Residue and cleanup — `CheckpointEntry`, the 65 `// checkpoint disabled` markers and the dead helpers they guard, and `filesWithUserChanges` removed; `state.mountedInfo` stripped before persist; stale doc and comment claims corrected (bugs 11, 12, 13, 14). The checkpoint **read and cleanup** path is deliberately retained — see below | No `checkpoint disabled` markers remain; a thread containing legacy checkpoint keys still loads; no persisted metadata carries `mountedInfo` |
| **S4** | Value-size caps — `read_file` results and `Terminal.text` snapshots bounded at write time (bug 9, caps half) | An oversized result is stored under the cap with no agent-visible regression |
| **S5** | Image ownership — thread-owned image directories, copy-on-duplicate, move off the roaming profile (bugs 6, 7, 8). Governs images written from here on; the files already in `voidImages/` are left alone and migrate in S10 | Duplicate a thread with images, delete one, the other's images still render |
| **S6** | Thread identity — tools act on the executing thread rather than the viewed one | A tool invoked on a non-visible thread reads that thread's conversation |
| **S7** | Diff provenance — diff areas carry their originating thread; accept, reject and interrupt are scoped to it | Two threads with pending edits to one file: accepting in one leaves the other pending |
| **S8** | Context pressure relief — a request the provider rejects for exceeding the context window is classified as an overflow rather than retried unchanged, rebuilt with old tool-result bodies trimmed (request image only), and retried once; when nothing is trimable the run stops after one attempt and says what to do. **Split by review:** budgets, `blocked` and the proactive per-iteration check moved to M2, where a spawn call decides their shape — see §8 | A thread whose request does not fit is relieved and continues; an unrelievable overflow stops once with an explanation, instead of three identical attempts |
| **S9** | Loop parameterization — *ships inside S8*, listed separately only to keep this sequence aligned with the numbering used during review. **Deferred with the budget half**: children need a parameterized loop, nothing before them does | Behaviour byte-identical |
| **S10** | Message store, migration, and bounded residency — message bodies leave the mirrored database; memory scales with active threads; load cost scales with thread size; per-thread lazy migration with a read fallback; **the image migration S5 defers** — the flat `voidImages/` directory attributed to its threads and reclaimed (bugs 1, 2, 3, 10, and the legacy half of 6, 7, 8) | Renderer memory no longer scales with total message count; a 5,000-message thread opens within budget; threads created before the change still open; after a pass over a profile holding flat images, `voidImages/` holds none and every image still renders |
| **M1** | **Folded into M2.** Was agent definitions and attenuation; both are dropped (§1, §5), and what remained had no consumer before a child exists. Budgets were deferred out of S8 and are now deprioritised entirely (§8) | — |
| **M2** | Delegation — child threads with parent linkage, `alias` and full inheritance of the parent's context; `run_subagent`; `send_message` and `list_children`, so delegation is iterative and recoverable; depth-1 in `validateParams`; bounded result contract; cost rollup; child rendering with a transcript link. **No roles as of M2** (they landed afterwards, persona-only, in #213 — [`roles.md`](./roles.md)), **no attenuated permissions, and nothing prunes a child** — a child's capability is its parent's and its data is as durable as a user thread's (§1, §2). **Shipped** — see the note below for the five deviations | Design, develop, test and review a feature through children, and the parent's peak context stays below what doing the same work inline needs |
| **M3** | **Asynchronous children** — a spawn that returns a handle instead of a report, `collect_subagent` as the join, `cancel_subagent` as the escape, and the interrupt cascade removed so stopping a turn stops the *wait* rather than the child. `cancelled` and `interrupted` join the result contract; the volatile context lists children by status. See [M3](#m3-asynchronous-children) for the contract and the tests. **Split:** the tree UI, aggregate status, approval routing for non-visible children and failure isolation move to M3.5, and the shared residency budget stays with [`thread-storage.md`](./thread-storage.md) §2.2. Caps are still measured, not pre-built (§6); M3 is what makes the IPC burst measurable | Two children spawned in one turn start within seconds of each other; `collect` with a 0 s timeout returns `running`; a cancelled child's files survive; a user message during a child's run is answered without losing the report; stopping a turn leaves the child running |
| **M3.5** | The orchestration surface — parent→child tree, aggregate status per fan-out, approval routing for children the user cannot see, and the failure-isolation affordances that make one bad child obvious without reading each report. See [M3.5](#m35-the-orchestration-surface) | A fan-out of a dozen children is legible from the parent row alone; a child needing approval is reachable in one click |
| **M4** | Context inheritance and routing — `fork_subagent`; an optional model argument on the spawn call, so a parent can route a child to a cheaper model. **Pipelines are wake rules, not a DSL** — see [M4](#m4-routing-and-inheritance). **Model argument shipped (#203), as did `reasoning_effort` and `role` (#213); fork not built** | A fork inherits the parent's compaction state consistently, not raw pre-boundary messages |
| **M5** | Scoped implementation — writer children with explicit file partitioning; worktree-per-child isolation; optional JS orchestration sandbox | Deleting a parent removes children and their images; parallel writers do not lose updates |

**M2 shipped, with five deviations.** None of them changes the capability; each is a place
the plan was wrong about how the capability would be built.

1. **No `wait`.** The call always blocks (§3). Background delegation needs a parent that can
   park and be resumed, which is parallelism, so the flag would have had a `false` branch
   that did nothing.
2. **Depth is checked in `callTool`, not `validateParams`** (§5), because `validateParams`
   is never given the executing thread and therefore cannot see the parent's depth.
3. **The loop needed no parameterization.** The plan budgeted a refactor so a child could
   run with its own mode and model. It already takes `modelSelection` as an argument, so
   that half was done, and the mode needed one line at the top of the loop rather than a
   parameter on every call. When this shipped, `chatMode` was global and a child's copy
   resolved to the same value — the fourth rung is what made the step-down necessary (§2).
4. **`send_message` cannot steer a running child**, and `interrupt_child` shipped as an
   internal cascade rather than a tool (§7), for the same reason as (1): nothing runs
   concurrently, so there is nothing to steer and nothing to interrupt while a tool waits.
5. **A fourth mode.** `agent` lost the delegation tools to a new top rung, `orchestrator`,
   after the milestone had shipped: 4,546 characters of delegation description — about
   1.1k tokens — were going into the system message of every agent request, where they read
   as an instruction to delegate. The capability is unchanged; only the rung it sits on is,
   and the gate became a level comparison as it moved (§2, §3).

Two smaller ones are recorded where they belong: the badge/indicator/transcript link shipped
but the live status, nested card and tree did not (§10), and the agent-index injection
never happened because agent definitions were dropped (§1).

**One branch, by the way.** The work landed as a single reviewable branch rather than one
per letter of the sequence, and that is the better reading of "each accepted on its own" for
this milestone: a child-thread container with no consumer, or a spawn tool with no way to
continue the child, ships nothing a user or a reviewer can observe. The *commits* are still
separable — container, spawn, steering, rendering — which is what a reviewer needs; the
branch boundary is about delivery, not construction.

**Scope correction in S3.** S3 removes the checkpoint *writing* residue. It deliberately keeps the read and cleanup path — the two `role === 'checkpoint'` skips in the load loops, the `checkpointsBeforeBoundary` remap, and the `CHECKPOINT_KEY_PREFIX` cleanup loops — because S3's own gate requires that a thread containing legacy checkpoint records still loads, and because the remap *is* the bug-3 fix. Removing them here would load checkpoint records into the conversation, leave the compaction boundary off by the number of records in front of it, and partially undo S2. Those four sites move to S10, where the message store renumbers indices and the tolerance stops being reachable. See [`thread-storage.md`](./thread-storage.md#checkpoints-removed-not-stored).

**A pre-S8 fix ships on its own branch.** The manual compaction boundary was capped at ten messages and cut by position, so it could slice an assistant message's tool batch in half: part of the batch was summarised together with the assistant's own text and reasoning, and the surviving results reached the next request attached to the projection's synthetic acknowledgement rather than to the assistant that made the calls. It is **not** an S8 deliverable — no budgets, no `blocked`, and it is not the automatic trigger §8.1 later added — and it is not covered by S8's gate. It rode on `fix/compaction-turns-not-messages` (#138) because the summarisation rung §8.2 still owes is built on the same primitive: a boundary that is a legal cut, planned by `planCompaction`. A reader wondering why a compaction fix appears in the multiagent sequence should find this paragraph rather than infer it from §8. See [`thread-storage.md`](./thread-storage.md) §1.6 for the log-growth defect found alongside it.

**An independent defect shipped on S5's branch.** Bug 18 — the selector's Duplicate persisted no message keys, so its copies came back empty after a restart — is **not** part of image ownership and is not covered by S5's gate. It rides on S5 only because S5 hands that method the copy-on-duplicate treatment and copies image bytes for it, and bytes written for a conversation that will not survive a restart are only leaked. It is recorded as its own ledger row in [`thread-storage.md`](./thread-storage.md) §1.6, with its own acceptance scenario, and should be read and reviewed as a separate change: it alters what Duplicate persists, which no image path depends on. A reader looking for why S5's branch touches `duplicateThread` should find this paragraph rather than infer it from the row above.

## M3: asynchronous children

M2 built the shape it could build: a spawn that waits. Everything a manager needs from
delegation beyond "one child, then read its report" is blocked on that one decision, and
the evaluation of the shipped build names the consequences in order:

1. **Children serialize.** A turn with three `run_subagent` calls runs them one after
   another, because each holds the tool call. The loop already dispatches parallel tool
   calls concurrently — `run_command` in the same batch proves it — so the serialization
   is the tool's, not the loop's.
2. **Nothing can be cancelled.** A child that turned out to be unnecessary keeps burning
   tokens until it finishes, because the parent is inside its call and the only thing that
   can stop a child is stopping the parent.
3. **A user message waits.** The message queues behind the parent's run, and the parent's
   run is behind the child. Answering the user costs the child's remaining runtime.
4. **A child cannot be looked at while it works.** There is no status beyond alive/done,
   so a manager cannot redirect a child that is searching the wrong tree.

The fix is one decision — *a spawn returns a handle instead of a report* — and a great deal
follows from it, so this section is the contract, the loop changes, and the lifecycle.

### 1. The tools

```ts
'run_subagent': { alias: string, task: string, model?: string, reasoning_effort?: string, role?: string }
  -> { childThreadId, alias, status: 'running' }              // returns immediately

'collect_subagent': { children?: string[], timeout_seconds?: number }
  -> { results: [{ childThreadId, alias, status, summary?, filesTouched? }] }

'cancel_subagent': { child_thread_id?: string, alias?: string }
  -> { childThreadId, status: 'cancelled' }
```

**`run_subagent` returns the handle and nothing else.** The child is created, its thread
stored, and its run started before the call returns — so the id is real and the work is
underway. What it no longer returns is the report.

**`collect_subagent` is the join.** It takes one or more handles (ids or aliases, resolved
against the delegating thread's own children like `send_message`), waits up to
`timeout_seconds` for them to settle, and returns each child's status with the report for
the settled ones. Default timeout 60 s, maximum 300, and `0` returns the current status
without blocking — which is the primitive a manager uses to peek at a fan-out rather than
sit on it. Omitting `children` is not allowed: "everything uncollected" needs a delivered
flag to be well defined, and a hidden flag is a way for a report to be read twice or lost.

**`cancel_subagent` is the escape.** It stops a running child through `abortRunning`, the
same primitive the interrupt cascade uses, and the files it already wrote stay on disk.
The result is a distinct `cancelled` status rather than reusing `rejected`: `rejected` means
"a stop we did not ask for" and is worth reading; `cancelled` means "the manager decided".

**`send_message` is unchanged**, and gains one guard: a running child is refused with
"It is still running; collect it or cancel it first." Steering a child *between* its tool
calls is a different feature — it needs the queue to be visible to the child's loop at a
step boundary, and it is not worth half-building here (M4).

### 2. The loop

Almost nothing changes, and that is the point of `interruptTool`.

- `run_subagent`'s `callTool` returns a resolved result, so the loop continues in the same
  turn. Parallel calls in one batch now spawn in parallel, which is what §6 predicted.
- `collect_subagent`'s `callTool` awaits its join and returns `interruptTool: () => {}` for
  the wait only. **Stopping the parent's turn stops the wait, never the children** — the
  requirement that "user interrupts preempt the conversation, not the children", expressed
  as the absence of a cascade.
- The old cascade is removed: `run_subagent` no longer returns
  `interruptTool: () => interruptSubagent(childThreadId)`. A cancelled parent turn leaves
  its children running, which is the whole point, and `cancel_subagent` is the deliberate
  act that stops them.

### 3. Who wakes the parent

**Superseded by [wake rules](./wake-rules.md), shipped in #203.** In M3 nothing did: a child
that settled while the parent was idle updated state and started no turn, because a report
nobody asked for spends the user's tokens and turns a fan-out into a conversation with
itself. That remains the behaviour when no rule is armed, and it is right for a single
delegation.

It was wrong for a pipeline, where a stage boundary has no user message to trigger it. A
manager can now declare what it is waiting for with `wake`, and the harness starts one turn
when that becomes true. The paragraphs below describe the M3 behaviour that still applies
with no rule armed.

Instead the *next* turn knows. The volatile context gains one line per child of the current
thread: alias, status, and — for a settled one — whether its report has been collected
since. That is what makes `list_children` unnecessary for the common case, and it is cheap:
a handful of short lines, only on orchestrator threads.

`collect_subagent` with a long timeout is the way to wait for work inside a turn. A parent
that wants to wait for a fan-out calls collect once, at the point it needs the reports, and
that is a normal blocking tool call — the loop already supports those.

### 4. Lifecycle and the window

A child's *thread* is durable (§2). A child's *run* is not: it lives in the renderer, and
closing the window ends every in-flight child, exactly as it ends any other run.

That leaves one state the design must name rather than discover: a child marked `running`
in its stored linkage whose process is gone. On load, any child of the loading thread that
is not actually running is read as **`interrupted`** — a status meaning "started, never
reported, the window closed". `collect_subagent` returns it like any other terminal status,
with the summary it managed to store before the run ended, so a manager can decide whether
to re-run the task or take what is there. Nothing is deleted; nothing is retried
automatically.

### 5. Result contract

`SubagentStatus` gains `cancelled` and `interrupted`:

| status | meaning | manager's move |
|---|---|---|
| `done` | finished, reported | read the report; verify it |
| `blocked` | stopped on an approval nothing could answer | narrow the task, or approve in its transcript |
| `error` | the run failed | read the error; re-run narrower |
| `cancelled` | the manager stopped it | none — its files are on disk |
| `interrupted` | the window closed mid-run | re-run, or take the partial summary |
| `rejected` | stopped by something other than an explicit cancel | read the summary |

### 6. What M3 does not include

The delivery table's M3 row was written before M2 shipped and lists more than the
concurrency substrate. This section is the substrate; the rest keeps its place:

- **Steering a running child** (a queued message the child's loop reads at a step
  boundary) — M4, with `send_message`'s guard as the interim answer.
- **The tree UI, aggregate status, approval routing for non-visible children, failure
  isolation** — the row now labelled M3.5, one surface over a substrate that already works.
  Failure isolation is partly true already: one child failing returns `error` for that
  child, and its siblings are untouched.
- **Caps.** §6 says measure before building one. The measurement M3 makes possible is the
  500 ms write-coalescing window under a fan-out: N children flushing at once is an IPC
  burst, observable in the e2e harness with a counter, not predictable from the source.
- **The shared residency budget and eviction cascade** ([`thread-storage.md`](./thread-storage.md)
  §2.2) — unchanged, unstarted, and belonging to the storage sequence rather than to
  delegation.

### 7. Acceptance tests

The first two are the ones the evaluation asked for, in its words:

1. Two children spawned in one turn start within seconds of each other, not one full
   runtime apart — verbatim timestamps from each child.
2. `collect_subagent(timeout_seconds: 0)` on a running child returns `running` without
   blocking.
3. Cancel a child mid-`sleep`; `list_children` shows `cancelled` within seconds, and the
   files it wrote before cancellation still exist.
4. While a child sleeps, a user message becomes the parent's next turn with the child's
   status in its context, and the child's report still arrives at a later collect.
5. Stop during a `collect_subagent` wait: the turn ends, the child keeps running, and a
   later collect returns its report.
6. A child that finished before a restart is collectable after it, from its stored report.

### 8. Why this is one branch and several commits

`run_subagent` returning a handle breaks every caller that expects a report, so the tool
contract, the loop's interrupt handling, `collect`, `cancel`, the volatile-context line and
the statuses cannot land independently and be useful. The commits separate as: contract
change, collect, cancel and interrupts, lifecycle (load-time `interrupted`), context line.
Reviewing them in that order is reviewing one decision and its consequences.

## M3.5: the orchestration surface

**Status: not built, except the peek.** `list_children` carries `current` — the phase, the tool, the
argument and the elapsed time (#203) — so a manager already has the early-warning surface. The row's
live step, the aggregate, approval routing, failure isolation and the tree are future work.

M3 made children concurrent, and that moved the problem: a fan-out is now three to a dozen runs
the user cannot see, and the only place it is legible is the parent's delegation row. §10 promised
that row a live status; M3 left it a bare header with the alias. The rest of the surface is the
same paragraph, one milestone later.

**Six parts, in the order they pay off.**

1. **The live step.** What the child is doing right now — the current tool name and a clipped
   argument, or "waiting for the model" — read from `streamState[childId]` (which holds
   `toolInfo` while a tool runs). The row says `run_command: npm test`, not "Subagent working".
   This is the same state [the peek](./wake-rules.md) hands the model, so the user and the manager
   never disagree about what a child is doing.
2. **The aggregate.** One line on the parent row: `2 running · 1 done · 1 error`. A fan-out is a
   decision the manager made, and its shape should be readable without opening six reports. The
   collect row already says "N settled"; the spawn row is where a fan-out begins and currently says
   nothing.
3. **The peek as data.** `list_children` gains `current` (`{ step, startedAt, elapsedMs }`), so a
   manager can redirect a child that is on the wrong tree without collecting it. Defined in the wake
   design; listed here because it is the same read the row renders.
4. **Approval routing.** A child parked on a permission request must be reachable from the parent's
   row: "needs permission: `run_command`" with one click that opens the child's transcript focused
   on the approval. Today the `blocked` status surfaces only inside a collected report, and the
   notification is the only door — which fails exactly when the user is not watching.
5. **Failure isolation.** An errored child is marked on the row, named, and does not fail its
   siblings or the parent's turn. The last two are already true (one child's outcome is one value);
   the first is not, and "one of five failed" is currently invisible until the reports are read.
6. **The tree.** Children indent under the spawn row they came from — `parentToolCallId` is already
   stored — one level deep, and only over rows that exist in the transcript. Not a sidebar tree: the
   history list excludes children by design (§2), and the transcript is where the parent's work is
   read.

**What it is not.** No nested card that renders the child's transcript inline: the row plus its
`View` control already reaches it, and inlining a second conversation inside the first is how a
parent's context gets spent on a child's. No tab per child: spawning must not turn a fan-out into a
strip of tabs (§2).

**Rendering.** `.tsx` is outside the compiler's type check, so the new fields and states are
invisible to `gulp compile` and every state assertion passes while the row renders nothing. The
row entries (`builtinToolNameToComponent`, `toolNameToDesc`) and the render itself need an
end-to-end assertion, not just a type check.

**Acceptance.** A fan-out of a dozen children is legible from the parent row alone — how many run,
how many are done, which failed; a child that needs permission is reachable and approvable in one
click, from the parent row, without a notification; the live step changes as the child works.

## M4: routing and inheritance

**Status: partially built.** The `model` argument shipped in #203 — resolved before the child exists,
refused with the available list when it does not resolve, recorded as `lastRunModel`. `fork_subagent`
is not built. Pipelines need no further code: [wake rules](./wake-rules.md) are the mechanism, and
they shipped in the same PR.

Two capabilities, both about what a child *is* rather than what it does: the model it runs on, and
the context it starts with.

### Per-child model

`run_subagent` gains an optional `model` (`"provider/model"`). Absent, the child inherits the
parent's selection, which is what happens today and stays the default (`chatThreadService.ts:3765`
passes it into the child's `draftModelSelection`). Present, it overrides that one field and nothing
else — the child's mode stays one rung down, its permissions stay the parent's, its context stays
empty.

- **Validated at spawn.** The model must be in `modelService.getModels()` and routable. A refusal
  names the models that exist; a silent no-op is the failure this requirement calls out, because a
  manager would route a sweep to a cheap model, get an expensive one, and never know.
- **Recorded.** The child stores what it last ran on (`lastRunModel`), so a later turn or a restart
  can say it, and the delegation row shows it. Model is a fact about the run, like `resultStatus`.
- **Failure belongs in the parent's turn.** A model with no key fails at spawn, where the manager
  can choose another, not at the child's first request where nothing can react.

Not included: per-child reasoning effort, temperature, or any other per-run setting. The model is
the axis this costs little and pays most; the others are guesses until someone measures them.

### `fork_subagent`

A child that starts with the parent's context instead of an empty array. The use is narrow and real:
a reviewer that must see the change and the conversation that produced it, or a second pass that
continues the parent's reasoning rather than re-deriving it from files.

The invariants:

- **It copies the projection, not the log.** A compacted parent forks from the summary plus the
  post-boundary messages — the same thing the parent's next request would carry. Forking from raw
  pre-boundary messages would hand the child what the parent itself no longer sends, which is how a
  fork's conclusions stop matching the parent's.
- **It cannot mutate the parent.** A fork is a new `ThreadType` with copied messages; editing it,
  compacting it, or deleting it leaves the parent untouched.
- **It is opt-in and visible.** A `fork: true` on the spawn, a line in the child's prompt saying
  what it inherited, and a badge on its row. A child that believes it was briefed but was not — or
  the reverse — writes a report the manager misreads.

### Pipelines are wake rules, not a DSL

The delivery table's M4 row also listed "declarative pipeline and parallel stages". With handles
plus `collect_subagent` (M3) and [wake rules](./wake-rules.md), a pipeline is expressible in the
tools the model already has: spawn the stage, register `wake(after: [...], mode: all)`, and the
wake turn spawns the next stage. A pipeline DSL would be a second way to say that, with its own
persistence, failure semantics and UI, and no capability the pair lacks.

**Dropped**, then, and the condition to reopen it is a measurement: models failing to express a
two-stage fan-out through handles and wakes often enough that the second way earns its
maintenance. That is the same rule this document applied to the declarative batch in §6, and it
turned out right there.

**Acceptance.** `run_subagent(model: X)` produces a child whose report names X, or is refused with
the list of models; a fork of a compacted parent sees the summary and not the pre-boundary
messages; a two-stage pipeline runs to completion with no user turn between stages.

## Non-goals

- **A second execution engine.** One loop, parameterized.
- **A JS orchestration sandbox.** Deferred; the declarative batch must prove insufficient first.
- **Purpose-built fresh-agent iteration loops.** The workspace is already durable memory; the gap is budget bounds, not a new loop type.
- **Full child transcripts returned to the parent.** Never, by construction.
- **Auto-approval inside background children.** Never.
- **Recursive delegation beyond depth 1.** Not without evidence that it pays for itself.
- **N agents in one git worktree by default.** Not without explicit partitioning.

## Risks

- **Cost amplification.** Delegation turns one O(N²) loop into several. **Accepted rather than mitigated**: budgets are unscheduled (§8), so the remaining bounds are the bounded result contract and cost rollup — the latter only makes spend *visible*, it does not cap it. The honest position is that aggressive fan-out costs more, and the UI must show that rather than surprise anyone.

- **Concurrent writes to the same file.** DiffZones are keyed by URI; two writers on one file lose updates, and diff areas carry no thread provenance, so approving one child's edits approves any other child's at the same URI. Children are not restricted below their parent (§1), so this is managed by the model partitioning its own work until Milestone 5 builds the isolation. The tool description says so explicitly.

- **Weak-model orchestration.** Weaker models already show unreliable behavior with parallel reads and skills; delegation asks more of them. Consistent with existing Void philosophy (`skills.md`, "Model compliance"), the expectation is that strong models use it well and weak ones mostly won't. The failure mode is benign — a model that never delegates behaves exactly as today.

- **Approval deadlock.** An unattended child that needs approval must fail closed rather than hang. Requires the parent to park in a state the UI surfaces and the notification path to fire; if neither happens, the child hangs invisibly.

- **Prefix-cache disruption on fork.** A forked child that appends anything to an inherited `frozenAiInstructions` changes the prefix, so its first request is cache-cold. Acceptable once per child; unacceptable per request, so any such append must happen once at child creation. Basic delegation is unaffected — a `run_subagent` child starts empty and inherits nothing.

- **Persistence and migration.** New `ThreadType` fields are optional and must hydrate cleanly from existing persisted threads, following the established backward-compat convention (`emergencyTrimmedCount?`, `finishReason?`, and similar). Child threads created by an older build are top-level threads, which is a correct and harmless degradation.

- **Supervision collapse.** A fan-out of twelve children must not produce twelve tabs. Children belong in a tree, not the pin strip; `pinnedThreadIds` is a user-facing tab concept and children must not be auto-pinned. This is the risk that decides whether the feature feels like leverage or like noise.
