# Thread Storage

Two parts, deliberately separable:

- **Part 1 — upgrade and migrate.** Fixes the existing store: gets message bodies out of the renderer-mirrored database, repairs the load path and the compaction anchor, fixes image ownership, and bounds growth. Delivers value on its own and can ship without multiagent.
- **Part 2 — prepare for multiagent.** Additive policy on top of the same store: parent linkage, a shared residency budget, concurrency, and cascade deletion. Changes no format.

**Checkpoints are not part of this design.** The feature was removed, and nothing here stores checkpoint data. Checkpoints appear only as (a) the historical cause of the index drift in bugs 2 and 3 and (b) residue to delete during migration. See "Checkpoints: removed, not stored".

---

## Problem

Conversation data lives in `state.vscdb` — VS Code's application-scope key-value store — under key-per-message layout. **Twenty bugs** are catalogued in this document, numbered `bug 1` through `bug 20`. The eight sections below are the ones with a narrative and cover bugs 1–9, 15 and 16; the rest are ledger entries in [1.6 Bugs fixed in Part 1](#16-bugs-fixed-in-part-1). The first is architectural; the rest are ordinary bugs.

### Bug 1 — The renderer mirrors the entire database

`IStorageService` is not a lazy store. The renderer's `Storage` pulls **every key** into a `Map` at startup:

```ts
// base/parts/storage/common/storage.ts:124, :213
private cache = new Map<string, string>()
this.cache = await this.database.getItems()
```

`getItems()` passes no filter — it transfers all keys over IPC from the main process (`platform/storage/common/storageIpc.ts:57`). So **resident bytes equal total DB bytes**, for the whole session, for every thread; the startup IPC payload scales with total message count (the mechanism behind the 1.24 GB crash in `checkpoint-storage-refactor.md`); and **lazy message loading is only half-effective** — `_ensureMessagesLoaded` defers `JSON.parse`, but the raw strings were already loaded. It saves CPU, not memory.

This is not an edge case. Agentic coding legitimately produces thousands of messages per thread. At 300 threads × 1,500 messages the renderer holds 450,000 values as UTF-16 strings: ~450 MB at 1 KB average, ~2.2 GB at 5 KB.

**The root problem is not the key layout. It is that message bodies live in a database the renderer mirrors in full.**

### Bugs 2 and 3 — The load path renumbers the message array

`_readThread(id, true)` scans up to 100,000 keys unconditionally (`:1429`), skipping gaps and `checkpoint`-role entries, and rewrites survivors as contiguous indices (`:1438-1440`), with a second cleanup scan (`:1448`).

**Cost:** a full load costs the same for 10 messages or 10,000 — the bound is a leftover from the checkpoint era, when gaps were arbitrary. The metadata-only path is fine (5 keys, `:1398`), so startup is cheap and thread *switching* is what pays.

**Correctness:** renumbering can shrink the array while `compactionBoundaryIdx` — a positional index — stays put. The only correction is gated:

```ts
// :1467
if (oldCompactionBoundaryIdx !== undefined && checkpointsBeforeBoundary > 0) {
```

`checkpointsBeforeBoundary` counts only `role === 'checkpoint'` entries. For any migrated thread those are gone, so the gate is `0` and no remap happens. The boundary keeps its number and points at a different message. The code knows — the comment two lines above reads *"Already-migrated threads can't be remapped (checkpoints gone), but the LLM code clamps via Math.min."* The clamp (`convertToLLMMessageService.ts:1512`) turns a crash into a silently wrong prompt.

### Bug 4 — Compaction can be silently dropped entirely

```ts
// :3039 and :5486
const manualCompaction = currentThread?.compactionSummary && currentThread?.compactionBoundaryIdx
    ? { summary: ..., boundaryIdx: ... }
    : undefined
```

`0` is falsy in JavaScript. If `compactionBoundaryIdx` is `0`, **compaction is dropped while `compactionSummary` sits intact in storage.** The UI still draws the divider — it tests `!== undefined` (`SidebarChat.tsx:2042`) — so the thread looks compacted while the LLM receives the full history. No error. The remap can produce exactly zero (`oldBoundary - checkpointsBeforeBoundary`), and the guarding `boundaryIdx <= 0` check (`:5396`) runs at computation time, before the remap.

### Bug 5 — A corrected remap is discarded in memory

```ts
// :1492
const existing = this.state.allThreads[threadId]      // captured BEFORE the read
const fullThread = this._readThread(threadId, true)   // applies remap, writes it to storage
if (fullThread.messages.length > 0) {
    const updatedThread = { ...existing, messages: fullThread.messages }   // spreads stale metadata
```

Storage gets the corrected boundary; memory keeps the stale one. Wrong *during* a session, correct *after* restart — the opposite direction from bug 3, which is why the symptom reads as intermittent.

### Bugs 6, 7 and 8 — Image garbage collection is thread-local but references are not

Images are written to `<userRoamingDataHome>/voidImages/<uuid>.<ext>` — **flat, with no thread directory**, despite `chatThreadServiceTypes.ts:186` documenting `<userRoamingDataHome>/voidImages/<threadId>/<uuid>.<ext>`. Code and comment disagree (`SidebarChat.tsx:747-758`).

`_deleteOrphanedImages(removedMessages, retainedMessages)` (`:4210`) only consults the two lists it is handed — one thread's messages. But `duplicateThread` clones messages *including image selections* under a new thread id (`_storeAllMessageKeys(newId, cloned.messages)`, `:4898`), so **two threads can reference the same image URIs**. Deleting or truncating in one deletes images the other still needs. Thread deletion calls `_deleteOrphanedImages(thread.messages, [])` (`:4778`) — deleting every image the thread references, shared ones included.

### Bug 9 — Nothing bounds growth

No retention, cap, or eviction exists anywhere in the thread layer. Messages and threads accumulate forever; images have orphan cleanup, messages do not.

### Bug 15 — Writes made shortly before quitting are silently lost

`_storeThread` does not write; it queues into `_pendingThreadWrites` and schedules a flush 500 ms out (`:1209`). A shutdown hook exists (`:978`) — but it fires too late to do anything:

```ts
this._register(this._lifecycleService.onWillShutdown(() => {
    this._flushPendingThreadWrites()
}))
```

The workbench registers its own shutdown handler during startup, **before the chat service exists**, and that handler closes storage:

```ts
// workbench/electron-sandbox/desktop.main.ts:163
workbench.onWillShutdown(event => event.join(storageService.close(), { id: 'join.closeStorage', ... }))
```

`close()` calls `doClose()` synchronously, and `doClose()` sets the closed state as its first statement — before any `await`:

```ts
// base/parts/storage/common/storage.ts:339-342
private async doClose(): Promise<void> {
    this.state = StorageState.Closed;
    await this.doFlush(0)
```

And a write to closed storage is dropped **without error** (`:264-267`):

```ts
async set(key, value, external = false): Promise<void> {
    if (this.state === StorageState.Closed) {
        return; // Return early if we are already closed
    }
```

Listeners run in registration order, so storage closes first, Void's flush runs second, and everything it writes is discarded.

**The observed symptom is diagnostic:** compact a thread and quit immediately → the compaction is gone on relaunch. Compact, send one message, *then* quit → the compaction survives. Sending takes seconds, so the 500 ms flush fires long before shutdown. **The loss window is roughly the debounce interval after any write** — which is why it presents as intermittent and why it was previously misattributed to the compaction anchor itself.

This affects all three pending maps: `_pendingThreadWrites` (metadata, including `compactionSummary` and `compactionBoundaryIdx`), `_pendingMessageKeyWrites` (message bodies), and `_pendingUsageWrites`. A message appended inside the window is lost as well, which presents as "the model lost context after I reopened."

**Fix (implemented in S1).** Two changes, because they cover different failure modes:

1. **The shutdown flush moves to `onBeforeShutdown`.** Reordering listeners within `onWillShutdown` is not a fix: storage legitimately closes last, and the workbench registers its close listener during startup, before this service exists. `onBeforeShutdown` is a strictly *earlier* lifecycle phase — the main process sends `vscode:onBeforeUnload` and waits for the veto round-trip before it sends `vscode:onWillUnload`. A flush there lands while storage is still open, and `close()`'s own final `doFlush(0)` (which, unlike the public `flush()`, does not check the closed state) persists the inserts it accumulated.

   The old `onWillShutdown` flush was then **removed rather than kept as a fallback**, because it cannot succeed in either workbench: storage is closed from a listener the workbench registers during startup — `electron-sandbox/desktop.main.ts:163` on desktop, and `onWillShutdownDisposables` for web (`browser/web.main.ts:250`, holding `storageService.close()` at `:543`) — so any later listener writes to a closed store. It cannot cover writes queued between the two phases either, for the same reason. Keeping it would have been unreachable code that read as a backstop.

2. **Compaction writes through immediately** — `_storeThreadDurably`, called at the end of `compactCurrentThread`. This hands the write to the storage layer when it completes rather than at shutdown, so it no longer depends on shutdown ordering: the workbench's own close path persists whatever storage has pending. It is not a synchronous write to disk — the storage layer debounces its own handoff (100 ms in the renderer, then again in the main process before the SQLite write), so a hard kill inside that ~200 ms window is still lost, the same exposure every other persisted setting has. What it removes is the much larger window in which a completed compaction existed only in memory.

Confirmed by driving the real app, with the debounce cancelled so that only the shutdown path could persist the write: on unmodified code the shutdown flush runs, calls `store`, and the value never lands (it is discarded by the closed-store early return); after the fix the same write lands. The same write survives an unhurried quit on unmodified code because the 500 ms debounce fires first — which is exactly why the symptom presented as intermittent.

Regression test: `test/void/durable-writes-on-quit.test.mjs`, run with `npm run test-void` — end-to-end against the real app; see `test/void/README.md`.

### Bug 16 — The restored usage value never reaches disk

After a compaction the code deliberately restores the user's last real turn's usage, so the ring does not report the internal summarization request (`:5739-5742`):

```ts
if (preCompactionLatestUsage) {
    updatedThread.latestUsage = preCompactionLatestUsage
    this.latestUsageOfThreadId[threadId] = preCompactionLatestUsage
}
```

But that only reaches memory. Nothing writes it back to the usage key, and the flush actively prefers the other source (`:1421-1431`): when a usage write is pending for a thread, metadata is written from the thread object and the **usage key is written from `_pendingUsageWrites` instead**. That map was populated by `_setLatestUsage` during the compaction stream (`:5634`, `:5637`) with the **compaction request's** usage — the full conversation plus the summarization prompt.

So the usage key ends up holding the compaction request's token count, while the live window displays the restored pre-compaction value. The two differ, and neither is the real post-compaction prompt size.

**Symptom:** the context-length ring reports one number in the live window and a different number after a reopen — in either direction, which is what makes it read as "the context length jumped" rather than as a consistent error.

**Fixed in S2** — the success and failure paths both drop the queued usage write (`chatThreadService.ts:5746`, `:5789`), so the flush no longer lands the compaction request's count over the restored value.

Its severity until then was display-only, because both client-side trim paths are off: emergency trim is explicitly off (`convertToLLMMessageService.ts:674-678`), and the Light tier runs only under `overflowRelief` — a request the provider has already rejected for size — where its size gate is forced and this estimate is never consulted ([`multiagent-assistant.md`](./multiagent-assistant.md) §8.1). `prepareMessages` takes `priorContentTokens` and does not read it. It becomes a correctness bug the moment a trim path consults this value without forcing that gate, since `priorContentTokens` is derived from it.

---

## Data model

### The split

**`state.vscdb` keeps only small scalars. Everything list-shaped, unbounded, or derived moves to a per-thread store on disk.**

```
<globalStorageHome>/void/threads/<threadId>/
  messages.jsonl      — append-only message records
  images/<uuid>.<ext> — thread-owned image bytes
```

A main-process service behind a `void-channel-threads` channel owns the store — the pattern Void already uses six times (`-llmMessage`, `-embedding`, `-fetchUrl`, `-scm`, `-update`, `metricsMainService`).

### What `state.vscdb` holds

| Key | Value | Class | Verdict |
|---|---|---|---|
| `void.chatThreadIndex` | `string[]` of thread ids | small, grows with thread count | **keep** |
| `void.chatThread.<id>` | thread metadata (see below) | mixed; contains bulk and junk | **split** |
| `void.chatUsage.<id>` | 6 usage fields, written ~5 Hz | small | **keep as-is** |
| `void.chatMsg.<id>.<n>` | one `ChatMessage` per key | bulk | **remove → `messages.jsonl`** |
| `void.chatCheckpoint.<id>.<n>` | unused | dead | **delete (residue)** |
| `void.chatPinnedThreadsI` | pins per workspace | small | keep; children never included |
| `void.chatLastActiveThreadByWorkspaceI` | `Record<workspaceUri, threadId>` | small | keep |
| `void.pendingDiffsI` | pending diff zones | medium, no thread provenance | keep (see Non-goals) |
| `void.terminalAutoApproveI` | command-prefix allowlist | small | keep |
| `void.settingsServiceStorageII` | settings | small | keep |

Usage fields are split into their own key precisely because they change at ~5 Hz during streaming; that separation already works and is unchanged.

### Thread metadata, field by field

`_splitThreadForStorage` (`:1171`) sends everything except `messages`, `title`, and `_USAGE_FIELDS` to the metadata key. `_USAGE_FIELDS` (`:1151`) is `latestUsage`, `cumulativeUsageThisThread`, `latestCompaction`, `cumulativeCompactionThisThread`, `compactionSavedTokens`, `lastModified`. Everything else lands in metadata:

| Field | Class | Notes | Destination |
|---|---|---|---|
| `id`, `createdAt` | small | | DB |
| `customTitle` | small | | DB |
| `workspaceUri`, `workspaceLabel` | small | | DB |
| `permissionMode` | small | | DB |
| `chatMode` | small | the thread's mode; absent = follow the window's Chat setting | DB |
| `lastUsedModelSelection` | small | | DB |
| `importedFromWorkspaceUri`, `importedFromThreadId`, `importedAt` | small | | DB |
| `compactionBoundaryIdx`, `compactionPercent` | small | anchor stays a number | DB |
| `directorySnapshot` | **bulk** | every path in the workspace | **store** (or per-workspace) |
| `compactionSummary` | **bulk** | bakes in a full directory listing | **store** |
| `frozenAiInstructions` | **bulk** | global instructions + `.voidrules` + `rulesPaths` + skills index | **store**, on the first send and rewritten at each compaction (#212) |
| `lastAppliedRules` | medium | snapshot of `.voidrules` at last send | **store** |
| `filesWithUserChanges` | **dead + junk** | `Set<string>`; `JSON.stringify(Set)` → `{}`, and no reviver handles it (`_storageReviver` only revives URIs). Never read anywhere — declared and initialized only. **Deleted in S3** | gone |
| `state.stagingSelections` | small | staged URIs for the composer | DB |
| `state.focusedMessageIdx` | small | UI | DB |
| `state.linksOfMessageIdx` | UI, **index-keyed** | `Record<messageIdx, {name: CodespanLocation}>` — positional, so it has the same fragility class as the compaction anchor | DB, flagged |
| `state.mountedInfo` | **junk** | holds a `Promise`, a resolver function, and a ref. Persisted wholesale inside `state`, so `JSON.stringify` wrote `{"whenMounted":{},"mountedIsResolvedRef":{"current":false}}`. **Stripped in S3** — still live at runtime, excluded by `_splitThreadForStorage` | runtime only |
| `title` | ephemeral | already skipped | not persisted |

Three findings worth stating plainly, since none were previously documented:

1. **`filesWithUserChanges` was dead code that wrote `{}` into every thread's metadata.** It was a `Set`, there is no Set reviver, and nothing read it. Deleted in S3.
2. **`state.mountedInfo` is ephemeral runtime state that was being serialized as junk** into every thread's metadata, because `state` is persisted wholesale. It is *live* state — `focusCurrentChat`, `blurCurrentChat` and scroll-to-bottom all await it — so S3 strips it at serialization time rather than deleting it.
3. **`state.linksOfMessageIdx` is keyed by message index** — the same positional-identity pattern behind the compaction bugs (4 and 5).

### The message log format

`threads/<threadId>/messages.jsonl` — one JSON object per line, LF-terminated, UTF-8.

```jsonl
{"i":0,"m":{"role":"user","content":"…","displayContent":"…","selections":null,"state":{…}}}
{"i":1,"m":{"role":"assistant","displayContent":"…","reasoning":"…","anthropicReasoning":null}}
{"i":2,"m":{"role":"tool","id":"call_a","name":"read_file","type":"tool_request","params":{…}}}
```

Every record is exactly:

```ts
type LogRecord = {
  i: number          // message index within the thread
  m: ChatMessage     // the message, verbatim
}
```

`i` is the load-bearing part and is why the format works:

1. **Every write is an append.** New message, tool state transition, correction — all appends. No in-place rewrite, no read-modify-write of neighbours.
2. **The trailing-batch mutation becomes an append.** Verified: conversation data is never mutated — `editUserMessageAndStreamResponse` replaces at index K and deletes everything after K (`:4177-4182`) — and the only in-place update in the entire service is `_updateLatestTool` filling reserved `tool_request` placeholders in the trailing parallel-tool batch, the single caller of `_editMessageInThread` (`:2044`). A superseding record handles that natively.
3. **Reading cannot renumber.** The index comes from the record, not from position, so bug 3 is removed at the root rather than compensated for.

**Read semantics: fold by index, last record wins.** Duplicate `i` values are expected and correct.

**Truncation rewrites, it does not simply truncate.** The obvious implementation is `ftruncate` at the byte offset of the first record with `i >= K`. That is wrong in one case: superseding records for indices *below* K can appear later in file order than records for indices at or above K (a batch appends placeholders `3,4,5`, then supersedes `3`, `4`, `5`). Cutting at the first `i >= K` would discard a supersede for `i < K` and revert that message to an earlier state. Since truncation happens only on a user action and the thread is loaded in memory at that moment, the correct implementation is to **rewrite the file with the winning record for each `i < K`**. `ftruncate` is a valid optimisation only when no superseding record for `i < K` follows the cut point.

**Compaction of the log** — rewritten with only winning records when duplicates accumulate — is **not implemented**. Superseding records (a tool placeholder filled in) stay in the file until the thread is converted again, which never happens. The file can therefore hold more records than messages; a thread that uses parallel tools holds roughly two records per tool result. Bounded by the message count times a small constant, not unbounded, but the design's threshold belongs on the follow-up list with `readRange`.

**Version:** `storeFormatVersion` in thread metadata, so the log stays pure data. Its value is `2`; a thread without the field is key-backed.

**`messageCount` was not added.** The design wanted it as the authoritative file length for pagination, which is exactly what was deferred. The risk it would have covered — a conversion that writes a log shorter than its source and looks like a shorter conversation — is handled inside the conversion instead: the file is read back and its record count compared before the thread is marked converted.

**Operations**, as shipped: `append`, `readAll` (returns the file's text), `writeAll`, `truncateFrom`, `deleteThread`. `readRange` and `onDidChange` were not built — the first is the deferred pagination work, the second is multi-window invalidation, still the open risk below.

### Message shapes

The `ChatMessage` union has four roles. Fields are classified as **durable** (needed to rebuild the LLM prompt), **UI-only** (decoration, never sent), or **bulk**.

**user**

```ts
{
  role: 'user'
  content: string          // durable — LLM-facing; volatile context (directory listing,
                           // active file) is baked in at send time and immutable after
  displayContent: string   // durable for display; what the user typed
  selections: StagingSelectionItem[] | null   // durable — attachment chips
  state: { stagingSelections: StagingSelectionItem[]; isBeingEdited: boolean }  // UI-only
  rulesChangedBefore?: boolean                // UI-only — explicitly never sent to the LLM
}
```

**assistant**

```ts
{
  role: 'assistant'
  displayContent: string                       // durable
  reasoning: string                            // durable — replayed for reasoning models
  anthropicReasoning: AnthropicReasoning[] | null          // durable — provider replay
  finishReason?: string                        // durable — provider stop reason; UI warns on 'length'
  responsesReasoning?: ResponsesReasoningRef | null        // durable — opaque Responses API replay payload
}
```

**tool** — role `'tool'`, with a discriminated union on `type`:

```ts
{
  role: 'tool'
  id: string                    // tool-call id, from the provider stream
  name: ToolName
  content: string               // durable, BULK — the LLM-facing rendering
  rawParams: RawToolParamsObj            // durable — replay
  rawParamsStr?: string         // durable — original serialized args, for byte-identical
                                // replay that preserves the provider's prefix cache
  mcpServerName: string | undefined
  batchIndex?: number; batchSize?: number   // UI-only — renders "(1/2)" grouping
} & (
  | { type: 'invalid_params';    result: null }
  | { type: 'tool_request';      result: null;   params: ToolCallParams<T> }   // transient
  | { type: 'running_now';       result: null;   params: ToolCallParams<T> }   // transient
  | { type: 'tool_error';        result: string; params: ToolCallParams<T> }
  | { type: 'success';           result: ToolResult<T>;  params: ToolCallParams<T> }
  | { type: 'rejected';          result: null;   params: ToolCallParams<T> }
)
```

Two points of rigour here:

- **`tool_request` and `running_now` are transient states**, not content. They exist so a pending approval survives a window reload (since `streamState` is explicitly not persisted). A `running_now` record is never meaningful after a restart — nothing is running — and should be treated as `tool_request` on read.
- **Deliberate redundancy.** `content` duplicates what `stringOfResult(params, result)` computes, and `rawParamsStr` duplicates `rawParams`. Both are stored on purpose: `content` is what gets replayed, and `rawParamsStr` keeps the provider's prefix cache warm across turns. Any future "normalisation" that drops them will cost either correctness or cost-per-turn.

**interrupted_streaming_tool** — decorative, UI-only:

```ts
{ role: 'interrupted_streaming_tool'; name: ToolName; mcpServerName: string | undefined }
```

Marks a tool call cancelled mid-stream. Never sent to the LLM; carries no content.

**Selections** (`StagingSelectionItem`), carried on user messages:

| Variant | Bulk? | Payload |
|---|---|---|
| `File` | no | `uri`, `language`, `state` |
| `CodeSelection` | no | `uri`, `range: [start, end]`, `language` |
| `Folder` | no | `uri` |
| `Terminal` | **yes** | `uri` (`void-terminal:/snapshot/<uuid>`), `language: 'shellscript'`, **`text`** (terminal output), `command?`, `cwd?`, `exitCode?`, `label` |
| `Image` | no | `uri` (file on disk), `mimeType`, `fileName`, `cachedDescription?` |

Note the asymmetry: **image bytes are files, but terminal snapshot text is stored inline in the message.** `Terminal.text` is a second source of bulk payload in the log and belongs in the same size-capping policy as tool results.

### Sizes and caps

| Source | Cap today | Where |
|---|---|---|
| `read_file` result | `MAX_FILE_CHARS_PAGE = 500_000` chars | `prompts.ts:25` |
| `read_terminal` output | `MAX_TERMINAL_CHARS = 100_000` chars | `prompts.ts:30` |
| tool `content` | inherits the above | message payload |
| `Terminal.text` selection | bounded at capture | `sidebarActions.ts` (see note) |
| `directorySnapshot` | unbounded — every workspace path | thread metadata |
| `compactionSummary` | unbounded — includes a directory listing | thread metadata |
| `frozenAiInstructions` | unbounded — all rules + skills index | thread metadata |

`chatThreadServiceTypes.ts:173` states terminal text "is already truncated to `TERMINAL_SNIPPET_MAX_BYTES` at capture time" — **that constant is defined nowhere in `src/`**. Truncation does happen, in `sidebarActions.ts`: `truncateTerminalText` caps at `TERMINAL_SNIPPET_MAX_CHARS` (32 KiB), middle-out with a tail bias, and the line count is used only for the chip label. The comment named a constant that does not exist, in the wrong unit. The comment was stale, not the behaviour.

### Checkpoints: removed, not stored

**Nothing in this design stores checkpoint data, and nothing here assumes checkpoints exist.**

The previous design failed because checkpoint entries were written **interleaved between chat messages** with each one copying whole file contents. In one observed thread that was 1,426 checkpoints totalling 905 MB of a 1.24 GB database, which crashed the renderer at startup. The feature was removed.

Checkpoints appear in this document for exactly two reasons:

1. **As the historical cause of bugs 2 and 3.** Because checkpoint entries occupied real indices in `messages[]`, removing them shifted every subsequent index — which is why the load path has a remap at all, and why that remap's gate is now dead code.
2. **As residue to delete.** See the checklist below.

Residue to remove as part of Part 1. The split between the two tables is not
cosmetic: the read path has to keep tolerating legacy threads until the message
store renumbers indices, so the second group can only go once loading no longer
shifts positions.

**Removed in S3 — writing residue, nothing reads it:**

| Residue | Location |
|---|---|
| `CheckpointEntry` type | `common/chatThreadServiceTypes.ts` |
| Commented-out checkpoint blocks, dead helpers and `// checkpoint disabled` markers (65 sites: 39 in `chatThreadService.ts`, 13 each in `react/src/` and the generated `react/src2/`) | `chatThreadService.ts`, `react/src/sidebar-tsx/SidebarChat.tsx` |
| `_editCodeService` injection, which existed only for the checkpoint methods | `chatThreadService.ts` constructor |
| Forward-looking "checkpoint redesign" sections | `docs/designs/checkpoint-storage-refactor.md` |

**Deferred to S10 — the legacy read and cleanup path:**

| Residue | Location | Why it must wait |
|---|---|---|
| `role === 'checkpoint'` skip in the read loops | `chatThreadService.ts:1492`, `:1551` | Threads written before the removal still carry these records in their message keys. Without the skip they load as real messages and are sent to the model |
| `checkpointsBeforeBoundary` remap | `chatThreadService.ts:1542–1587` | It needs the checkpoint records still readable to compute the shift. It is also the fix for bug 3, so removing it early re-breaks the boundary S2 corrected |
| `CHECKPOINT_KEY_PREFIX` and the two cleanup loops that use it | `common/storageKeys.ts:37`, `chatThreadService.ts:1322–1325`, `:1577–1580` | The only thing that ever deletes `void.chatCheckpoint.*`. Removing the cleaner while keeping the reader leaves those keys orphaned forever |

The S3 acceptance gate requires that *a thread containing legacy checkpoint
records still loads*, which is what fixes this boundary. `test/void/legacy-storage-compat.test.mjs`
holds that as a control scenario: it passes before and after S3, and it is what
stops the cleanup from over-deleting.

**Removing a field from the type does not remove it from stored threads.** Every
`_readThread` return path spreads the parsed metadata into the thread, so a key an
older build wrote rides into memory, and `_splitThreadForStorage` — which
serializes every key it does not explicitly skip — writes it straight back out.
The field is resurrected on every write and never converges. Removal therefore
needs a drop at the read parse point as well, which is what
`ChatThreadService._dropLegacyThreadFields` is for. This was found by querying a
real database rather than a fixture: all 46 thread rows still carried
`filesWithUserChanges` and 40 carried `state.currCheckpointIdx`, long after both
had left the type — including rows written by the build that removed them.

The general fix is an allowlist serializer that writes only declared fields; that
is what the explicit record format in S10 provides. Until then, any field removed
from `ThreadType` needs a matching entry in `_dropLegacyThreadFields`.

If undo/revert returns as a feature, it is a separate design with its own storage decision. The one constraint this document places on it: **do not interleave snapshot records with message records again.** That single choice is what created the index drift, the dead remap, and the storage blow-up.

---

# Part 1 — Upgrade and migrate

## 1.1 Working set and residency

The renderer holds only what is active:

- `_loadedMessageThreadIds` becomes an **LRU**, not a load-once set.
- Load on activate; evict when the thread is neither viewed nor running.
- **Never evict** a thread in `running`, `awaiting_user`, or `waiting_tools` — the agent loop reads `state.allThreads[threadId].messages` each iteration; eviction mid-run breaks it. Checkable from `streamState`.
- Writes batch through the existing 500 ms coalescing (`_pendingMessageKeyWrites` → `_flushPendingThreadWrites`), so a flush becomes one channel call and one append per message.

**This requires auditing every reader of `thread.messages`.** One is already confirmed to break: `_getAllSeenFileURIs(threadId)` (`:4228`) reads the in-memory array for `@`-file MRU completion and returns `[]` for an evicted thread, silently degrading the feature. Every such reader must force-load or be reimplemented over the store. **This audit is a deliverable of Part 1, not a follow-up** — the failure mode is silent degradation, not an error.

**Honest limit:** this bounds residency *across* threads, not the size of one active thread's context. A single 1,000-message thread still occupies memory while it runs; that is what compaction is for.

## 1.2 Compaction anchoring

The prefix `[0, boundary)` is **immutable by an existing invariant**: `editUserMessageAndStreamResponse` refuses to touch anything before the boundary (`:4165`). A positional index is therefore a legitimate durable anchor *under that invariant*. The bugs are that loading violates it (bug 3) and that `0` is treated as absent (bug 4).

Fixes, smallest first:

1. **Truthiness → `!== undefined`** at `:3039` and `:5486`, plus a post-remap clamp.
2. **Adopt corrected metadata in memory** at `:1505` — spread `fullThread`, not `existing`.
3. **Make loading index-preserving** — automatic once indices come from records.

If (3) holds, the anchor stays a number and no format migration is needed for it.

## 1.3 Images

Images become **thread-owned**, fixing the GC bug by construction:

- Path becomes `threads/<threadId>/images/<uuid>.<ext>` — matching what the comment already claims.
- **Delete thread → delete the thread directory.** Messages and images in one operation, no reference scan.
- **Truncate → sweep the removed messages' images** against the retained prefix. The thread is loaded, so this is in-memory and cheap.
- **`duplicateThread` copies image files** into the new thread's directory rather than sharing URIs.
- **Eviction must never trigger image GC.** Only deletion and truncation may. An evicted thread has `messages: []`, so a scan-based GC would conclude its images are unreferenced and delete them all. Directory ownership removes the possibility rather than guarding against it.
- **A sweep only ever touches files inside the thread's own image directory.** Truncation and duplication both walk a thread's image selections, and after S5 some of those still point at the flat directory — a legacy file that another thread may render. Deleting or moving one would be bug 6 walking back in through the door this section closes. The invariant is *no code path deletes a file it does not own*.
- **Files already in the flat directory are not migrated here.** Attributing them needs a global view and belongs to §1.5 step 4; until that runs, a thread in use since before S5 holds messages pointing at both locations and both must render.

Also: **move out of `userRoamingDataHome`** — it is the roaming profile, settings-sync territory, the wrong place for large binaries; `globalStorageHome` is correct. `cachedDescription` stays in the message payload: small text, must survive eviction.

## 1.4 Retention for user threads

| Lever | Rationale |
|---|---|
| **Cap individual tool results and `Terminal.text` at write time** | The real driver of value size. Perf 2 compaction trims *older* results; capping at write bounds all of them |
| **Global store budget** | Warn before deleting; evict children first |
| **No message-count cap** | Agentic threads are legitimately long. Capping them destroys work |

## 1.5 Migration

Lazy and per-thread; no giant startup migration.

1. On first load under the new version, read `void.chatMsg.<id>.*`, write `messages.jsonl`, then delete the old keys. Idempotent and resumable.
2. **Strip `state.mountedInfo`** and **drop `filesWithUserChanges`** as threads are rewritten.
3. **Delete checkpoint residue** per the checklist above, including `void.chatCheckpoint.*` keys.
4. **Images:** flat `voidImages/<uuid>.<ext>` files are attributed by scanning messages. Because duplicates may share a file, attribution **copies rather than moves** when more than one thread references the same URI, and the flat original is deleted only once no thread references it any more.

   This step belongs here rather than to S5, and it cannot be pulled earlier. S5 changes where new images are written and stops the delete path touching a file it does not own, so from S5 onward a legacy file is simply never deleted — a leak, which is the safe direction. What S5 cannot do is *attribute* one: move-versus-copy needs to know whether any other thread references the same URI, and no per-thread path can answer that without scanning every thread.

   Two consequences to carry into the implementation:

   - **A two-location window is normal until this runs.** A thread in use since before S5 carries messages pointing at `voidImages/` alongside messages pointing at `threads/<threadId>/images/`. Both render, because nothing reconstructs the path on read — the URI is in the message.
   - **This must be part of the startup pass, not the read path.** The files it collects include those leaked by threads deleted during the window, which no read path will ever visit again; a lazy implementation leaves them forever.
5. **`compactionBoundaryIdx` carries across unchanged** — the log's explicit indices make the old numbering valid as-is.

**Lazy is a choice about *latency*, not about *reach*.** Everything above runs inside `_readThread(id, true)`, which only `_ensureMessagesLoaded` calls — so it runs when the user opens a thread and never otherwise. Startup reads every thread metadata-only (`_readThread(id, false)` in `chatThreadService.ts`) and returns before the migration loop, which is deliberate: it keeps launch cheap. The consequence is that residue in a thread the user never reopens is never cleared, and per-thread cleanup converges to whatever the user happens to visit rather than to a fixed point.

That was measured on a real profile while fixing bug 17. 287 checkpoint records across 23 threads, and 43,691 stored codespan failures, were all still present; they reached zero only when every thread was read in full and written back. The threads holding them were old ones — the largest, 4.5 MB of metadata and 61% of everything reclaimable, had last been opened eleven weeks earlier — which is exactly the kind of thread a read-path fix never reaches.

Two rules follow, and they apply to the S10 format migration rather than to the caches here:

- **A format migration must be a pass over all threads at startup, not a read-path side effect.** It has to complete without the user's cooperation. The offset table and per-thread log are what make that affordable, and residue a user could carry forever is a correctness bug rather than untidiness.
- **Reclaiming space is a separate, one-shot step.** SQLite frees pages inside the file rather than returning them to the OS, so deleting rows does not shrink `state.vscdb`: after removing 287 rows and 48,090 cache entries the file was still its original size, with ~12 MB of free pages. A migration that intends to give space back must `VACUUM` once at the end.

**Acceptance gate:** renderer memory no longer scales with total message count; a compaction anchor survives a restart on a thread that previously drifted; no thread metadata contains `mountedInfo` or `filesWithUserChanges`.

## 1.6 Bugs fixed in Part 1

**This is the canonical bug numbering for this document.** Every `bug N` reference in this document and in [`multiagent-assistant.md`](./multiagent-assistant.md) means the row numbered `N` below.

| # | Bug | Fixed by |
|---|---|---|
| 1 | Renderer mirrors all message bodies | Messages leave `IStorageService` |
| 2 | 100k-key load scan | No key scan; offset table |
| 3 | Load path renumbers indices | Explicit `i` per record |
| 4 | Compaction silently dropped when boundary is `0` | `!== undefined` + clamp |
| 5 | Corrected remap discarded in memory | Spread `fullThread` |
| 6 | Cross-thread image deletion | Thread-owned image directories |
| 7 | Image path contradicts its own comment | Thread directory, as documented |
| 8 | Images in the roaming profile | Moved to `globalStorageHome` |
| 9 | Unbounded growth | Tool-result and `Terminal.text` caps + budget |
| 10 | `_getAllSeenFileURIs` breaks under eviction | Reader audit |
| 11 | `filesWithUserChanges` dead field serialized as `{}` | Deleted |
| 12 | `state.mountedInfo` persisted as junk | Stripped before persist |
| 13 | `TERMINAL_SNIPPET_MAX_BYTES` comment cites a non-existent constant | Comment corrected |
| 14 | Stale claims in `checkpoint-storage-refactor.md` | Corrected alongside |
| 15 | Writes within the ~500 ms debounce of quitting are silently dropped (compaction, messages, usage) | Flush on `onBeforeShutdown`, which precedes the workbench's storage close; compaction additionally writes through immediately |
| 16 | Restored post-compaction usage never written to the usage key; ring differs between live and reopened windows | Write the restored value back, or clear the thread's pending usage write before `_storeThread` |
| 17 | A failed codespan resolution was stored as `null` and read back as a cache hit, so a span that failed once — cold language server, unready index, file not yet mentioned — stayed dead for the life of the thread; the dead entries were never reclaimed either | Failures held for the session in `_failedCodespanLinks` and never written; `common/codespanLinkCache.ts` decides what counts as a hit, and drops unresolved and out-of-range entries on write |
| 18 | A thread duplicated from the thread selector came back **empty after a restart**. `duplicateThread` called `_storeThread`, which persists thread metadata only — messages live under their own `void.chatMsg.*` keys — and then marked the copy loaded, so the session that created it rendered the whole conversation from memory and nothing was ever read back. Unrelated to images, and not covered by S5's gate | `_storeAllMessageKeys` for the copy. Shipped on S5's branch because S5 gives that same method copy-on-duplicate image handling and copies bytes for it; see the note under the delivery table in [`multiagent-assistant.md`](./multiagent-assistant.md) |
| 19 | Every manual compaction wrote the **full conversation transcript** to `voidRequestLogs/` under the **roaming** data home (`_writeCompactionLog`, `chatThreadService.ts:5820`), one markdown file per compaction, and nothing ever reclaims them. Same class as bugs 6–8: conversation content accumulating in a profile that syncs, growing without bound. Found while tracing the compaction boundary defect in [`multiagent-assistant.md`](./multiagent-assistant.md) §8; unrelated to it | Reclaimed and moved out of the roaming profile in S10, alongside the image migration |
| 20 | A request the provider rejected for exceeding the context window was retried **unchanged** `CHAT_RETRIES` (3) times, 2500 ms apart: `prepareLLMChatMessages` runs once per loop iteration, outside the retry loop, so each attempt re-sent the identical oversized request and every one failed the same way. Not a storage bug — recorded here because the symptom is a thread that outgrows its window, and this is the ledger a reader checks. Found while splitting S8, and fixed on its pressure branch, [`multiagent-assistant.md`](./multiagent-assistant.md) §8.1 | `common/contextOverflow.ts` classifies the overflow; the request is rebuilt with old tool-result bodies trimmed (request image only, nothing persisted) and retried once, or the run stops after a single attempt with an explanation instead of three identical failures |

---

# Part 2 — Prepare for multiagent

Part 2 changes **no format**. It adds policy, fields, and lifecycle on top of Part 1's store.

## 2.1 Thread linkage and the policy layer

There is no `kind` field. A thread is a child when `parentThreadId` is set — one stored fact, one meaning — and that is what policy reads. The store does not care either way, and a thread whose parent was deleted before cascade landed stays unambiguously a child, because the link is still there.

| Concern | top-level | child |
|---|---|---|
| Retention | Durable, no message cap | **Durable too** — see below |
| Eviction priority | Last | First, once eviction exists at all |
| Pinned tab strip | Eligible | Excluded — `pinnedThreadIds` is a UI concept |
| Working set | Normal | Shared budget with parent, once a budget exists |
| Sealing | On close | On completion |

**Nothing prunes a child.** An earlier revision gave children a retention window — prunable N days after completion — reasoning that they are created at machine rate rather than human rate. That does not survive contact with the product: user threads already accumulate forever, that has been fine, and nothing measures otherwise. A background deleter that removes conversations the user never asked to lose is a worse default than a large database, and it would be the first destructive policy in this layer. Children are as durable as any thread. If thread count ever becomes a measured problem, the policy gets chosen from that number.

## 2.2 Shared residency budget

Part 1's LRU is per-thread. A fan-out runs the parent plus several children at once, so the budget becomes **global with a priority order**:

```
viewed thread  >  running parent  >  running children  >  idle children
```

Never evict anything in `running`, `awaiting_user`, or `waiting_tools`. A completed child drops to the lowest priority immediately.

## 2.3 Eviction and GC stay absolutely separate

Under single-agent an eviction/GC mix-up is latent. Under multiagent it is routine: children are created, completed, and evicted constantly, and an evicted thread has `messages: []`.

**Eviction drops memory. Only deletion and truncation delete bytes.** Directory ownership makes accidental image deletion structurally impossible, but any future scan-based GC reintroduces it. This is the most important invariant in Part 2.

## 2.4 Concurrency and churn

- **One writer per log.** The main process serializes per thread; concurrent children never contend on a file. No locking.
- **Bound concurrent channel calls.** A fan-out of 12 children each flushing on the 500 ms tick produces an IPC burst. Backpressure or a coalescing window is required, not optional.
- **Directory sharding.** Thousands of child directories in one parent degrades filesystem operations. Shard by id prefix (`threads/<id[0:2]>/<id>/`) if counts grow past a few thousand — cheap now, awkward to retrofit.
- **Cheap create/delete is a requirement.** A fan-out creates and destroys many directories per turn.

## 2.5 Linkage, cascade, and traversal

Linkage fields are small scalars in `state.vscdb` metadata, which is already fully mirrored — so **no new index is needed**:

- `parentThreadId`, `parentToolCallId`, `delegationDepth` — and **no `kind`**, because a child is exactly a thread with `parentThreadId` set (§2.1).
- **Cascade deletion:** deleting a parent deletes its children's directories. Child lookup is a metadata scan, bounded by thread count.
- **Tree traversal for the UI:** parent → children, again from metadata.
- **Pruning sweeper — not scheduled.** A sweeper could select children by metadata timestamps alone, without opening a single log, and that property is real. It is also not being built: nothing prunes a child (§2.1), so this is a description of what stays cheap if retention is ever justified by a measurement, not a piece of the plan.

That metadata-only property is what keeps Part 2 cheap.

## 2.6 Cost rollup

Child spend rolls into the parent's cumulative counters and the active turn baseline (`_cumulativeThisTurnBaselineOfThreadId`, `:1825`). Both live in `state.vscdb`, so rollup is unaffected by eviction and needs no store access.

## 2.7 What does not change

- The log format, the service, and the channel.
- The image layout — a child's images live in the child's directory by the same rule.
- The working-set mechanism — extended with a global budget, not replaced.
- The compaction anchor — a number, per Part 1.
- Migration — nothing to migrate; `kind` and linkage are new optional fields, and existing threads are `user` threads by definition.

**Acceptance gate:** a fan-out of 12 children creates, runs, seals, and prunes without unbounded renderer growth, and deleting the parent removes children and their images.

---

## Design decisions

- **A log, not a database.** The verified data model is append-only with suffix truncation and a bounded trailing-batch fill, which a log matches exactly. SQLite in main was the leading candidate; it was rejected because its strongest argument — cross-thread image reference queries — is removed by making images thread-owned. It also has no in-repo precedent (exactly one `CREATE TABLE` exists, in the base storage layer) and would need a schema migration each time the `ChatMessage` union grows, which it has repeatedly.

- **The log is the source of truth; indexes are derived.** Cross-thread search, if wanted, becomes a rebuildable sidecar over the logs — not a reason to make the log a database.

- **The log logic is a pure module, not a service.** Parsing, folding by index, truncation, the offset table, and the migration transforms belong in a dependency-free module that the main-process channel merely wraps. This is a testability decision as much as a structural one: it puts the riskiest logic — truncation with superseding records below K, fold-by-index semantics, retention arithmetic — under plain-Node unit tests (`npm run test-node`, which runs mocha with no Electron and no display), leaving the channel as a thin adapter. The alternative — logic living inside services that need a running app to exercise — is why the current compaction bugs (4 and 5) were only found by reading.

- **Explicit index per record.** Load-bearing: every mutation becomes an append, and renumbering becomes impossible rather than merely avoided.

- **Transient tool states are stored, not derived.** `tool_request` is persisted so a pending approval survives reload, since `streamState` is not persisted. `running_now` is stored but meaningless after restart and read as `tool_request`.

- **Redundancy in tool messages is deliberate.** `content` and `rawParamsStr` are derivable in principle, but dropping them costs replay fidelity and prefix-cache warmth.

- **Thread-owned images.** Copy-on-duplicate converts an unsolvable cross-thread reference problem into a directory deletion.

- **Eviction and GC separated absolutely.** See 2.3.

- **Two parts, one format.** Part 2 adds policy without touching the format, so it can follow independently.

- **No message-count cap for user threads.** Retention is expressed as value-size and child-window policy, not length caps.

## Files to change

| File | Part | Change |
|---|---|---|
| `common/threadStoreService.ts` | 1 | **New** — `IThreadStoreService`, channel client |
| `electron-main/threadStoreChannel.ts` | 1 | **New** — log append/read/truncate/delete in main |
| `browser/chatThreadService.ts` | 1 | Store-backed I/O; LRU working set; compaction fixes; image ownership; strip `mountedInfo`; drop `filesWithUserChanges`; remove checkpoint residue |
| `common/chatThreadServiceTypes.ts` | 1 | Delete `CheckpointEntry`; correct the `TERMINAL_SNIPPET_MAX_BYTES` comment |
| `common/storageKeys.ts` | 1 | Deprecate `MESSAGE_KEY_PREFIX`, remove `CHECKPOINT_KEY_PREFIX` |
| `browser/tools/searchHistory.tool.ts` | 1 | Read from the store, not the ambient thread |
| `browser/react/src2/sidebar-tsx/SidebarChat.tsx` | 1 | Image write path; partial render |
| `docs/designs/checkpoint-storage-refactor.md` | 1 | Correct stale claims; drop the redesign section |
| `common/chatThreadServiceTypes.ts` | 2 | `kind`, `parentThreadId`, `parentToolCallId`, `delegationDepth` |
| `browser/chatThreadService.ts` | 2 | Global working-set budget; cascade deletion; child pruning; cost rollup |
| `browser/react/src2/sidebar-tsx/` | 2 | Child threads in a tree, not the pin strip |

## Delivery

Execution order is a single sequential list — S1 → S10, then the multiagent milestones — maintained in [`multiagent-assistant.md`](./multiagent-assistant.md#delivery-sequence). It is not duplicated here.

This document's work maps onto that sequence as follows:

| Step | Covers | Part |
|---|---|---|
| **S1** | Bug 15 (shutdown durability) | 1 |
| **S2** | Bugs 4, 5, 16 (compaction anchoring and context accounting) | 1 |
| **S3** | Checkpoint residue; bugs 11, 12, 13, 14 (dead field, junk field, stale comments and doc) | 1 |
| **S4** | Bug 9, caps half (value-size caps) | 1 |
| **S5** | Bugs 6, 7, 8 (cross-thread deletion, path, location) | 1 |
| **S10** | Bugs 1, 2, 3, 10 (the store, the load path, the reader audit), the startup migration pass, and the flat-image attribution S5 defers | 1 |

Bug numbers are canonical in both documents — see [1.6 Bugs fixed in Part 1](#16-bugs-fixed-in-part-1).

S6–S9 are not storage work; they are cross-cutting preparation recorded in the program sequence.

Part 2 is not a separate delivery step, but it is also **not** part of S10 — the earlier revision of this table said it was, and that was wrong. Every row of its policy layer presupposes children: `kind: 'user' | 'child'` is a distinction with one value until `run_subagent` exists, child retention counts days after a child completes, eviction priority is "children first", pinned tabs exclude children, sealing happens on child completion, and the shared budget is ordered `viewed > running parent > running children > idle children`. Shipping that alongside Part 1 would mean writing branches no thread can take — the speculative abstraction the program sequence rejects by name. S10 is Part 1.

The policy layer therefore lands with its consumers: linkage and sealing with **M2**, where the first child exists; the shared residency budget and eviction priority with **M3**, where there are several. Retention is not on that list — nothing prunes a child (§2.1). What makes that affordable is unchanged — Part 2 changes no format, so it can be added to a step that already has the store rather than needing a step of its own. If it turns out to need a format change, that is the signal Part 1's design was wrong.

### S10 in four steps

S10 is one row in the sequence and too large for one branch. The order was chosen so that residency is the ground the rest stands on and the format change lands last, on ground where the correctness bugs are already fixed.

**Status, 2026-11-20.** S10c **shipped** (#144); S10b **shipped** as 1.5.0. S10a stays **parked** as a whole-thread LRU: the memory case for it did not survive measurement, and S10b removed the larger term eviction could not touch — the raw strings in `Storage.cache`. A narrower residency policy now applies to **finished child threads**: an unviewed settled child's `messages` array is dropped while its report, status, task and touched files remain on the thread; a viewed child is pinned until the user leaves it. Sending on a resident suffix or a previously evicted child loads from `max(0, latest compactionBoundaryIdx)` rather than from message 0, so the summary window is explicit rather than relying on whole-thread residency. A full-history upgrade merges the read prefix with the live resident suffix rather than replacing it: the suffix stays authoritative through its end, so messages appended while the read is in flight survive and messages removed in that window are not resurrected. Readers that store positions (external-chat scan floors, codespan link caches, title/turn metadata, file-link history and sidebar labels, counts and the compaction divider) use global indices or the persisted title. S10d remains open.

S10b shipped in a shape this document did not describe, and the differences are deliberate:

- **The mirrored keys are converted, then hidden — not deleted.** A startup pass (`threadLogMigration.ts`) writes a log for every key-backed thread before the renderer's mirror is built, and the storage channel then omits `void.chatMsg.*` from that mirror. The rows stay in SQLite, so a downgrade still reads them and a bad log is recoverable; what goes away is the transfer, which measurement put at ~6.4 ms/MB (160 MB: 1,018 ms).
- **The read path parses in the renderer.** `readAll` returns the file's *text*: messages carry `$mid` URIs that only a reviver in the renderer can turn back into `URI` instances, and IPC strips the prototype again on the way over.
- **`readRange` is not implemented, but `readChunk` is.** Opening a viewed thread still consumes the whole log, now in bounded pages over IPC (`readChunk` with an opaque cursor, newline-aligned and UTF-8 safe). A continuation read may pass `fromIndex`: the main process scans the prefix and transfers only records at or after the compaction boundary, without pretending random access exists — there is still no byte-offset index. A page snapshot ignores appends that arrive mid-load and reports `restart` on a replacement or truncation. When a full read finishes over a thread that already has a resident suffix, the snapshot's prefix is merged with that suffix, which stays authoritative for its indices.
- **The parse is walked, not revived, and the load is chunked.** `decodeLog` parses with plain `JSON.parse` and then walks the result, calling the reviver for object-valued properties only (`parseWithReviver`, `common/threadLog.ts`); `decodeLogAsync` does the same across macrotasks, yielding every 250 lines, and is what `_loadLogMessages` uses per page. A parser reviver re-enters JavaScript for every property of every value, which cost about 20 s of blocked window on a 17 MB log holding 5,271 messages — and the load that triggered it was an inbound external-chat message on a thread the user had not opened (#209). Each page is decoded before the window can paint again, and a partial load's window start keeps its array indices exact when new records are appended.

**Wall-clock, measured 2026-11-19** (dev build, this repository, `test/void/startup-cost.test.mjs`, six launches of 40×2,500 seeded messages, medians of three). A profile holding 100,000 stored messages — 395 MB in `state.vscdb` — launches in **8.7 s against 5.9 s** for an empty profile: **+2.9 s for 100,000 messages, ~29 ms per 1,000, ~7 ms per MB**. Every sampled message value is resident in `Storage.cache` after launch although no seeded thread was opened, which is bug 1 observed rather than inferred. At 10,000 messages (40 MB) the delta was 0.4 s, inside the launch-to-launch spread. Two consequences: the empty-profile baseline dominates until the store passes roughly 50 MB, so a few seconds of launch time cannot be attributed to conversation volume without reading the store's size first; and the design's memory argument has a wall-clock counterpart of the same shape, so S10b is the step that moves both. Knobs: `VOID_STARTUP_THREADS`, `VOID_STARTUP_MESSAGES`, `VOID_STARTUP_RUNS`.

| Step | What ships | Why here |
|---|---|---|
| **S10a** | Residency — `_loadedMessageThreadIds` (`chatThreadService.ts:1173`) becomes an LRU: load on activate, evict when a thread is neither viewed nor running. **Never evict** a thread in `running`, `awaiting_user` or `waiting_tools`: the agent loop reads `state.allThreads[threadId].messages` every iteration. The step's other deliverable is the audit of every reader of `thread.messages` | No format change, and eviction is what makes reloading real rather than theoretical — so it comes first. **Parked**, per the status above; it is the prerequisite for M3's shared residency budget rather than for anything earlier |
| **S10b** | The per-thread message log: message bodies leave the mirrored `void.chatMsg.*` keys. **Shipped** — see the status above | The riskiest change, so it landed after the ground was fixed. `compactionBoundaryIdx` carries across unchanged, because the log's indices are explicit. The offset table was **not** built: nothing reads a range yet |
| **S10c** | The startup migration pass over every thread — idempotent, resumable, with a read fallback — covering checkpoint residue, `mountedInfo`, `filesWithUserChanges` and `voidRequestLogs` ([`multiagent-assistant.md`](./multiagent-assistant.md) bug 19 in the ledger), then one `VACUUM` | It has to complete without the user reopening anything. A read-path migration converges to whatever the user happens to visit: measured on a real profile, 287 checkpoint records across 23 threads and 43,691 stored codespan failures were still present, in threads last opened weeks earlier |
| **S10d** | Flat-image attribution: files in `voidImages/` attributed to their threads by scanning messages, **copying** rather than moving when more than one thread references the same URI, and deleting the flat original only once nothing references it | It closes the two-location window S5 deliberately opened. It needs a global view, so it belongs to the startup pass rather than to any per-thread path |

**Bug 3 was fixed before the log, and the log removes its cause.** The loader packed message keys `0..100000` into contiguous indices while remapping `compactionBoundaryIdx` by counting `role === 'checkpoint'` records only, so a gap left by a deleted *real* message shifted every later message without moving the anchor. `test/void/compaction-gap.test.mjs` measured keys `0,1,3,4` with an anchor of `4`: the tail message ended up below the anchor, outside the verbatim tail and not described by the summary, and disappeared from the prompt. #148 fixed it by counting every key that produces no message, whatever the reason.

The startup conversion repeats that arithmetic (`droppedBeforeBoundary` in `threadLogMigration.ts`), because it is what turns a key range with gaps and checkpoint records into a contiguous log. Its node tests cover a checkpoint below the boundary and a deleted key below the boundary, and `compaction-gap.test.mjs` now exercises the conversion rather than the loader. With the log written, the explicit `i` means a reader cannot renumber anything again.

**The file-link reader was the known break, and it now force-loads.** `_getAllSeenFileURIs` reads the in-memory message array for `@`-file MRU completion; a suffix or evicted transcript lacks files from the prefix. It awaits the full history before scanning, and external-chat scans keep global indices across a suffix-to-full upgrade so history is not replayed.

**How S10a's gate is measured.** The gate above ("renderer memory no longer scales with total message count") is not assertable as written, and the measurement is part of the work. The signal is the count of message objects the renderer still retains after opening N threads, read in the page; `process.memoryUsage()`'s heap is corroboration rather than the signal, because it moves with garbage-collection timing. The measurement is built and red, and it is what produced the parked decision — including the finding that the strings dominate, which the gate as written does not distinguish.

**The migration was not avoidable, and dual-read did not make it so.** A thread's format is a property of the thread, so dual-read was the right shape for the read path — and it is what makes an interrupted conversion safe and a failed one recoverable. But it converts nothing: a thread the user never opens keeps its keys in the mirror, and the mirror is rebuilt on every launch, so the cost is paid again every time. S10c measured exactly that with checkpoint residue: 287 records across 23 threads last opened weeks earlier. So the startup pass runs, and the per-thread flag is what lets it be interrupted, resumed, and fall back to the keys.

## Non-goals

- **A second database.** The log plus `state.vscdb` is the whole storage layer.
- **Cross-thread search.** Per-thread is what the product does; a global index is a separate, rebuildable concern.
- **Message-count caps on user threads.**
- **Image bytes in messages.** They are files and stay files.
- **Checkpoint storage.** Removed, and not reinstated here.
- **Fixing `void.pendingDiffsI` thread provenance.** Diffs are stored globally with no thread attribution, which blocks review of concurrent writers — but it is an `editCodeService` concern, tracked with the multiagent design, not a storage-format concern.
- **Compressing the log.** Measure first; value caps are the better lever.
- **A format change in Part 2.** If Part 2 needs one, Part 1's design was wrong.

## Risks

- **Reader audit is load-bearing.** Any code deriving state from `thread.messages` breaks silently under eviction. `_getAllSeenFileURIs` is one confirmed instance; the audit must be exhaustive.
- **Eviction/GC interaction.** The most dangerous path, routine under multiagent.
- **Log growth from duplicate records.** Tool batches append superseding records. Compaction on seal bounds it; a thread that never seals can grow. Needs a threshold, not just a trigger.
- **Truncation correctness.** Naive `ftruncate` can revert a superseded message below K; truncation must rewrite the winning prefix.
- **Migration on real data.** Two migrations touching every thread, with duplication making image attribution non-trivial. Both must be idempotent and resumable.
- **Multi-window invalidation.** `onDidChangeItemsExternal` no longer covers messages; the channel must provide an equivalent.
- **Losing `IStorageService` guarantees.** Atomic per-key writes and cross-window sync come free today; the log must supply atomic appends, explicit change broadcast, and — the guarantee actually being lost today — **durability at shutdown**. Any new store must not inherit the current failure mode where a write inside the debounce window is discarded without error when the window closes.
- **Partial reads need offsets.** Reading a tail window needs the offset table, which needs a read. A footer index or a byte-length hint in metadata avoids the first full parse.
- **IPC burst under fan-out.** The most likely source of jank once multiagent ships.
