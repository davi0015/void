/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { Disposable } from '../../../../base/common/lifecycle.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { registerSingleton, InstantiationType } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';

import { URI } from '../../../../base/common/uri.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { ILLMMessageService } from '../common/sendLLMMessageService.js';
import { builtinToolNames, chat_userMessageContent, isABuiltinToolName, visionHelper_systemMessage, visionHelper_userMessage, type VolatileSubagent } from '../common/prompt/prompts.js';
import { getModelCapabilities } from '../common/modelCapabilities.js';
import type { ImageMimeType } from '../common/imageFileTypes.js';
import { CompactionPlan, planCompaction, RETENTION_MIN_CHARS, RETENTION_RATIO } from '../common/compactionBoundary.js';
import { AUTO_COMPACT_PERCENT, AUTO_COMPACT_PROTECT_TURNS, liveViewChars, shouldCompactProactively, usedTokensForTrigger } from '../common/compactionTrigger.js';
import { isContextOverflowError } from '../common/contextOverflow.js';
import { AnthropicReasoning, getErrorMessage, type LLMUsage, RawToolCallObj, RawToolParamsObj, ResponsesReasoningRef } from '../common/sendLLMMessageTypes.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { ChatMode, FeatureName, ModelSelection, ModelSelectionOptions } from '../common/voidSettingsTypes.js';
import { IVoidSettingsService } from '../common/voidSettingsService.js';
import { mergeRecordWrites } from '../common/storageMerge.js';
import { approvalIsWorkspaceScoped, approvalTypeOfBuiltinToolName, BuiltinToolCallParams, chatModeOfChildThread, CollectedSubagent, delegationToolNames, effectiveAutoApproveMode, isToolAvailableInChatMode, normalizeThreadPermissionMode, ThreadPermissionMode, ToolCallParams, ToolName, ToolResult } from '../common/toolsServiceTypes.js';
import { IToolsService } from './toolsService.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { ILanguageFeaturesService } from '../../../../editor/common/services/languageFeatures.js';
import { ChatMessage, CodespanLocationLink, CompactionInfo, StagingSelectionItem, ToolMessage } from '../common/chatThreadServiceTypes.js';
import { CodespanLinkMap, isResolvedCodespanLink, lookupCodespanLink, pruneCodespanLinks } from '../common/codespanLinkCache.js';
import { Position } from '../../../../editor/common/core/position.js';
import { IMetricsService } from '../common/metricsService.js';

import { IVoidModelService } from '../common/voidModelService.js';
import { findLast } from '../../../../base/common/arraysFind.js';
import { ITerminalToolService } from './terminalToolService.js';
import { truncate } from '../../../../base/common/strings.js';
import { workspaceRelativeSearchPattern } from '../common/codespanSearchPattern.js';
import { CHECKPOINT_KEY_PREFIX, LAST_ACTIVE_THREAD_BY_WORKSPACE_STORAGE_KEY, MESSAGE_KEY_PREFIX, PINNED_THREADS_STORAGE_KEY, THREAD_INDEX_KEY, THREAD_KEY_PREFIX, THREAD_STORAGE_KEY, USAGE_KEY_PREFIX } from '../common/storageKeys.js';
import { IConvertToLLMMessageService } from './convertToLLMMessageService.js';
import { IRequestTelemetryService } from './requestTelemetryService.js';
import { RunOnceScheduler, timeout } from '../../../../base/common/async.js';
import { IWorkspaceContextService, toWorkspaceIdentifier } from '../../../../platform/workspace/common/workspace.js';
import { basename as resourceBasename, joinPath } from '../../../../base/common/resources.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { isThreadImageUri, threadImageDir, threadImageUri } from '../common/threadImagePaths.js';
import { deepCloneWithUris } from '../common/deepCloneWithUris.js';
import { ChildThreadSeed, ChildThreadSummary, childCurrentStepOf, childThreadSeedOf, reportedSummaryOf, SubagentOutcome, SubagentStatus, isChildThread, withSubagentPreamble } from '../common/childThreadLinkage.js';
import { AddWakeRuleRequest, nextWakeIdOf, WakeMessageEntry, wakeMessageOf, WakeRule, wakeRuleFired, WakeRuleView, wakesVolatileBlockOf, WAKE_BATCH_MS } from '../common/wakeRules.js';
import { IDelegationService, CancelSubagentRequest, CollectSubagentsRequest, ContinueSubagentRequest, RunSubagentRequest, StartedSubagent } from '../common/delegationService.js';
import { IEnvironmentService } from '../../../../platform/environment/common/environment.js';
import { ILifecycleService } from '../../../services/lifecycle/common/lifecycle.js';
import { IHostService } from '../../../services/host/browser/host.js';
import { INativeHostService } from '../../../../platform/native/common/native.js';
import { IDirectoryStrService } from '../common/directoryStrService.js';
import { buildTestMessages, runSimulatedStream } from './chatThreadDevTools.js';
// Side-effect import: installs the ResizeObserver loop probe before the sidebar mounts.
import './roLoopProbe.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IMCPService } from '../common/mcpService.js';
import { RawMCPToolCall } from '../common/mcpServiceTypes.js';
import { shouldAutoApprove } from '../common/terminalAutoApprove.js';
import { IMainProcessService } from '../../../../platform/ipc/common/mainProcessService.js';
import { IChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { parseWithReviver, THREAD_STORE_FORMAT_LOG } from '../common/threadLog.js';
import { THREAD_STORE_CHANNEL_NAME } from '../common/threadStoreTypes.js';
import { ThreadMessageBackend, ThreadMessageConflictError, ThreadMessageController, ThreadMessageSnapshot } from '../common/threadMessageController.js';
import { computeThreadMessageWindow, olderWindowTarget, tailWindowStart, ThreadMessageWindow, THREAD_MESSAGE_WINDOW_INITIAL_MESSAGES, THREAD_MESSAGE_WINDOW_PAGE_SIZE } from '../common/threadMessageWindow.js';
import { ThreadLogMessageBackend } from './threadMessageBackends.js';


// related to retrying when LLM message has error
const CHAT_RETRIES = 3
const RETRY_DELAY = 2500

// One line of a provider's error, for the retry state's `reason`. The full text
// is kept for the terminal error; this is a preview of why the request is being
// repeated, rendered inline in the composer, so it is capped rather than
// wrapped over several lines.
const RETRY_REASON_MAX_CHARS = 90
const _shortErrorReason = (error: { message?: string } | undefined): string =>
	(error?.message ?? '').split('\n')[0].trim().slice(0, RETRY_REASON_MAX_CHARS)

const classifyToolError = (msg: string): string => {
	if (msg.includes('appears multiple times')) return 'not_unique'
	if (msg.includes('no match for')) return 'not_found'
	if (msg.includes('had overlap with')) return 'has_overlap'
	if (msg.includes('ENOENT')) return 'file_not_found'
	return 'unknown'
}

// ── Startup residue sweep (S10c) ────────────────────────────────────────────
// Record that the sweep has completed for this profile, so it runs once rather
// than on every launch. Written only when the pass finished, so an interrupted
// one is retried; the sweep is idempotent, which is what makes that safe.
const RESIDUE_SWEEP_KEY = 'void.residueSweepI'
const RESIDUE_SWEEP_VERSION = 1
// The sweep parses message JSON, so it is deliberately off the startup path:
// doing it during construction is the freeze the storage work exists to prevent.
const RESIDUE_SWEEP_INITIAL_DELAY_MS = 3000

// Both request-log writers put their files here, under the *roaming* data home.
// See `_reclaimRequestLogs`.
const REQUEST_LOG_DIR_NAME = 'voidRequestLogs'
// Age, not "everything at startup": these are diagnostic, and the run worth
// reading after a crash is the one immediately before this launch.
const REQUEST_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

// The serialized form of a legacy checkpoint record, as `JSON.stringify` wrote
// it. Matched as a substring against the stored value, never parsed — see
// `_messagesCarryCheckpoints`.
const CHECKPOINT_MESSAGE_MARKER = '"role":"checkpoint"'


const findStagingSelectionIndex = (currentSelections: StagingSelectionItem[] | undefined, newSelection: StagingSelectionItem): number | null => {
	if (!currentSelections) return null

	// Terminal snapshots are deliberately never deduped — each capture is a
	// distinct point in time, even if the user attaches the same `npm test` twice.
	// The synthetic URI is unique per snapshot so the fsPath check below would
	// already not match, but exit early to avoid relying on that detail.
	if (newSelection.type === 'Terminal') return null

	for (let i = 0; i < currentSelections.length; i += 1) {
		const s = currentSelections[i]

		if (s.type === 'Terminal') continue

		if (s.uri.fsPath !== newSelection.uri.fsPath) continue

		if (s.type === 'File' && newSelection.type === 'File') {
			return i
		}
		if (s.type === 'CodeSelection' && newSelection.type === 'CodeSelection') {
			if (s.uri.fsPath !== newSelection.uri.fsPath) continue
			// if there's any collision return true
			const [oldStart, oldEnd] = s.range
			const [newStart, newEnd] = newSelection.range
			if (oldStart !== newStart || oldEnd !== newEnd) continue
			return i
		}
		if (s.type === 'Folder' && newSelection.type === 'Folder') {
			return i
		}
	}
	return null
}



type UserMessageType = ChatMessage & { role: 'user' }
type UserMessageState = UserMessageType['state']
const defaultMessageState: UserMessageState = {
	stagingSelections: [],
	isBeingEdited: false,
}

// a 'thread' means a chat message history

type WhenMounted = {
	textAreaRef: { current: HTMLTextAreaElement | null }; // the textarea that this thread has, gets set in SidebarChat
	scrollToBottom: () => void;
}



export type ThreadType = {
	id: string; // store the id here too
	createdAt: string; // ISO string
	lastModified: string; // ISO string

	messages: ChatMessage[];
	/**
	 * Runtime-only transcript window for the sidebar. `messages` is the controller's
	 * committed resident snapshot (used by service paths that may need full history);
	 * the UI renders this bounded slice with durable global indices instead. Never
	 * persisted: `_splitThreadForStorage` drops it.
	 */
	messageWindow?: ThreadMessageWindow;


	// Last-seen token usage from the LLM for this thread. Persisted so the
	// context-usage ring shows a value immediately on reload (instead of only
	// after the user sends a new message).
	latestUsage?: LLMUsage;

	// Sum of `LLMUsage` across every API request ever made on this thread.
	// In an agent loop with N tool calls, the loop fires N sequential requests
	// each carrying the full history + accumulated tool results — total billed
	// tokens are O(N²) while `latestUsage` only shows the latest request (O(N)).
	// This field surfaces the real cumulative cost so the user can see actual
	// billing impact, not just the last sample. Persisted alongside latestUsage.
	cumulativeUsageThisThread?: LLMUsage;

	// Perf 2 — compaction visibility. Populated by `_recordCompaction` whenever
	// `compactToolResultsForRequest` fires for a request on this thread. `latestCompaction`
	// reflects the most recent request's trim summary (undefined if the last request
	// did not trim anything); `cumulativeCompactionThisThread` is the lifetime sum
	// so users can see how much prompt-size pressure was relieved across the whole chat.
	// Persisted alongside latestUsage so the TokenUsageRing tooltip keeps its compaction
	// badge after a reload.
	latestCompaction?: CompactionInfo;
	cumulativeCompactionThisThread?: CompactionInfo;

	// Model used to send the most recent user message on this thread — the run
	// record, and the first thing `switchToThread` restores from. Captured on
	// send and written by nothing else: a dropdown change is a pick for a
	// message that has not been sent yet, so it goes to `draftModelSelection`
	// instead. `null` means "no message was sent on this thread yet". If the
	// provider/model no longer exists or is hidden, the restore falls back to
	// the draft and then to the current global selection.
	lastUsedModelSelection?: ModelSelection | null;

	// What this chat was showing for a message that has not been sent: a pick
	// made while the chat was current, or whatever it showed when the user left
	// it. Restored only when there is no run record to restore (a new chat, or
	// one written before `lastUsedModelSelection` existed) — a chat that has run
	// keeps showing the model its last message ran with, whatever was picked or
	// visited in between. Cleared on send, where the run record takes over.
	draftModelSelection?: ModelSelection | null;

	// Snapshot of `.voidrules` content as it was at the most recent user message
	// send on this thread. Compared against the current on-disk content at send
	// time to detect rule edits between turns; when a change is detected we flag
	// the outgoing user message with `rulesChangedBefore: true` so the UI can
	// render a small chip above it. Persisted so changes made while Void is
	// closed are still detected on the next send in an existing thread. Undefined
	// before the first message is sent on a thread (no baseline → first send
	// doesn't flag, only subsequent sends can).
	lastAppliedRules?: string;
	/**
	 * Role this thread's persona comes from, from `.void/roles` or the user's home.
	 * Absent means the built-in persona, which is what every thread that never
	 * picked one uses.
	 */
	roleName?: string;
	/**
	 * When this thread was archived through `archive_subagent`. A child keeps its thread,
	 * its history and its report; it stops appearing in `list_children` unless archived
	 * children are asked for, and it is not reported back. Absent on every user thread.
	 */
	archivedAt?: number;
	/**
	 * Model-selection options this thread runs with when a send does not supply its own:
	 * `reasoningEffort` today, which is what a parent routes a subagent with. Persisted,
	 * so a continued child keeps the level it was spawned with.
	 */
	modelSelectionOptionsOverride?: ModelSelectionOptions;

	// Full combined AI instructions (globalAIInstructions + .voidrules) frozen
	// on the thread's first send. Passed to prepareLLMChatMessages on every
	// subsequent request so the system-message prefix is byte-identical across
	// turns, keeping the provider's prefix cache warm. Undefined before the
	// first send (no baseline yet).
	frozenAiInstructions?: string;

	// ===== Workspace scoping (Phase E — workspace-scoped chats) =====
	// Stable per-workspace identity captured at thread creation time. URI string
	// of the folder (single-folder workspace) or `.code-workspace` file (multi-root).
	// Used as the filter key in the default thread list — a thread is "yours"
	// when `workspaceUri === currentWorkspaceUri || workspaceUri === undefined`.
	// Undefined for: (a) legacy threads created before this field existed —
	// remain visible in every workspace's list as "unscoped" until explicitly
	// Moved (= claimed); (b) threads created with no folder open. Renaming a
	// folder will break the link (accepted edge case — recovery via Move-here
	// from the "Other workspaces" group). Storage stays APPLICATION-scoped,
	// the workspace boundary is purely a logical filter.
	workspaceUri?: string;

	// Human-readable workspace name captured at thread creation, NOT derived
	// dynamically from `workspaceUri` — that way a thread from a workspace whose
	// folder has been deleted still shows a sensible label in the "Other
	// workspaces" group instead of a raw URI. Falls back to URI basename when
	// no friendlier name is available.
	workspaceLabel?: string;

	// Provenance — set ONLY by `copyThreadToCurrentWorkspace` (Move re-tags in
	// place and leaves these undefined; the thread *is* the original, just
	// relocated). Used by the tab-strip imported-icon tooltip ("Imported from
	// workspace X on Y") and reserved for future "find original" tooling.
	// Storing both URI and the source thread id is intentional — URI tells the
	// user *where* the original lived; thread id lets us follow the link
	// programmatically later if we ever build a "trace ancestry" feature.
	importedFromWorkspaceUri?: string;
	importedFromThreadId?: string;
	importedAt?: number; // unix ms

	// ===== Manual compaction (LLM-powered summarization) =====
	// Set when the user triggers manual compaction. `compactionSummary` holds
	// the LLM-generated summary text; `compactionBoundaryIdx` is the message
	// index where the compacted region ends — messages before this index are
	// replaced by the summary in the LLM view (but still visible as bubbles
	// in the UI). Messages at/after this index are sent to the LLM as-is.
	// `compactionPercent` records the compression ratio used (e.g. 90 means
	// the summary targets ~10% of the original token count).
	// Both undefined when no compaction has been performed.
	compactionSummary?: string;
	compactionBoundaryIdx?: number;
	compactionPercent?: number;
	compactionSavedTokens?: number;


	// Snapshot of workspace file paths from the last directory listing sent to
	// the LLM. Used to compute a compact diff on subsequent turns instead of
	// repeating the full directory tree. Persisted so it survives reload.
	directorySnapshot?: string[];

	// Display label for the tab strip / history / notifications. When
	// non-empty, used everywhere; when undefined or whitespace-only, the UI
	// falls back to the first user message's `displayContent` (and finally
	// to "New Chat" for empty threads). Written two ways: by the user via
	// rename, and once by the LLM after the first turn when still empty (a
	// later manual rename simply overwrites the generated label, and
	// resetting the rename falls back to the first user message).
	// Persisted as part of the thread blob — no separate storage key.
	customTitle?: string;

	// Per-chat permission mode ('read_only' | 'workspace_write' | 'full_access'),
	// selected from the chat input box (same row as model selection). Acts as
	// an additional auto-approval source on top of the global per-tier
	// `autoApprove` config — the effective mode per tier is the more
	// permissive of config and this grant ("whichever allows access"), see
	// `effectiveAutoApproveMode` in toolsServiceTypes. 'read_only' grants
	// nothing; undefined (threads persisted before this field existed)
	// normalizes to 'read_only' so legacy behavior is unchanged.
	// Persisted as part of the thread blob.
	permissionMode?: ThreadPermissionMode;

	// Per-chat mode ('normal' | 'gather' | 'agent' | 'orchestrator'), selected from the
	// chat input box next to the permission and model dropdowns.
	//
	// Not a preference: the mode decides which builtin tools this thread may call
	// (`isToolAvailableInChatMode`), what the model is told it can do, and whether it can
	// delegate at all. So it belongs to the thread the way `permissionMode` does, and
	// absent means "follow the window's Chat setting" — which is every thread written
	// before this field existed, and what a chat that never picked a mode does. Picking
	// one writes this field and nothing else, so a choice in one tab cannot change the
	// tool surface of the tab next door.
	//
	// A child stores none of its own: it runs one rung down from its parent, derived at
	// read time by `_chatModeOfThread`.
	chatMode?: ChatMode;

	// Which store this thread's messages are in. `THREAD_STORE_FORMAT_LOG` means
	// `threads/<id>/messages.jsonl`; absent means the mirrored `void.chatMsg.*` keys,
	// which is every thread written before S10b. A thread's format is a property of the
	// thread, so the two coexist and the read path is a branch rather than a migration.
	storeFormatVersion?: number;

	// ===== Delegation (M2) =====
	// A child thread is an ordinary thread that another thread spawned. These six
	// fields are its linkage; `common/childThreadLinkage.ts` owns the rules for
	// computing them and for what the child inherits.
	//
	// `parentThreadId` is the *only* classification. There is no `kind` field,
	// because "is this a child?" is exactly "does this name a parent?" — two
	// encodings could disagree, and one disagreement is reachable (a child whose
	// parent was deleted before the cascade). Absent on a top-level thread.
	parentThreadId?: string;

	// The `run_subagent` call in the parent that spawned this thread, so the
	// parent's transcript can point at the child it created.
	parentToolCallId?: string;

	// The parent's name for this child, e.g. "tester". An ergonomic handle for
	// `send_message` and for the child's card — not an identity; `id` remains the
	// key. Unique among one parent's children, enforced where they are known.
	alias?: string;

	// 0 for a top-level thread, `parent.delegationDepth + 1` for a child. Absent on
	// top-level threads — which is what 0 says — so threads that predate this field
	// stay byte-identical on disk. Read it through `delegationDepthOf`, which
	// normalizes absent to 0 and repairs a child that carries no depth.
	delegationDepth?: number;

	// Written when the child's run settles: the bounded summary the parent received
	// back, and how the run ended. Absent while the child is running and on a child
	// that never ran. The child's `messages` never cross back to the parent — that
	// separation is the point of delegating.
	resultSummary?: string;
	resultStatus?: SubagentStatus;

	// The model this child's last run was sent with, `provider/model`. Written when the
	// run starts rather than at spawn, because a child can be continued on a different
	// model and "what did this child run on" is a question about the run. Persisted with
	// the rest of the linkage, so a restart can still answer it.
	lastRunModel?: string;

	// Ephemeral (not persisted) — computed during metadata-only reads by
	// reading the first few message keys. Used by the UI as a label fallback
	// when messages aren't loaded (lazy loading). Skipped in _splitThreadForStorage.
	title?: string;

	// this doesn't need to go in a state object, but feels right
	state: {
		stagingSelections: StagingSelectionItem[];
		focusedMessageIdx: number | undefined; // index of the user message that is being edited (undefined if none)

		linksOfMessageIdx: { // eg. link = linksOfMessageIdx[4]['RangeFunction']
			[messageIdx: number]: {
				[codespanName: string]: CodespanLocationLink
			}
		}


		mountedInfo?: {
			whenMounted: Promise<WhenMounted>
			_whenMountedResolver: (res: WhenMounted) => void
			mountedIsResolvedRef: { current: boolean };
		}


	};
}

type ChatThreads = {
	[id: string]: undefined | ThreadType;
}


export type ThreadsState = {
	allThreads: ChatThreads;
	currentThreadId: string; // intended for internal use only

	// Ordered list of thread ids shown as tabs in the chat sidebar header
	// for THIS workspace. Entirely a UI-pin concept — removing an id from
	// here does NOT delete the thread (it remains accessible via history).
	//
	// Phase E — this is a *projection* of the current workspace's bucket of
	// `_pinnedThreadIdsByWorkspace` (the source of truth). Pins are per-
	// workspace: the same thread can be pinned in workspace A and workspace
	// B independently (e.g. a thread owned by A and opened read-only in B).
	// Persisted under PINNED_THREADS_STORAGE_KEY as the full map; this
	// state field is re-derived on every mutation via
	// `_setPinsForCurrentWorkspace`.
	pinnedThreadIds: string[];

	// Phase E — current window's workspace identity. Resolved once at service
	// construction (`_getCurrentWorkspaceIdentity`) and held here so React
	// consumers can derive `isThreadInScope(thread)` without re-injecting the
	// workspace service everywhere. Undefined for empty-window startups
	// (no folder open) — those windows see only unscoped (`workspaceUri ===
	// undefined`) threads in their default list. Workspace identity is treated
	// as constant across a single window lifetime; switching workspaces opens
	// a new window with a fresh service instance.
	currentWorkspaceUri?: string;
}

// Phase E — true if this thread belongs in the current workspace's default
// list. Two cases qualify: (a) the thread was tagged with the same workspace,
// or (b) the thread is "unscoped" (legacy / pre-feature, or created in an
// empty window) — those float across workspaces until claimed by Move. Used
// by both the sidebar tab strip filter and the history list filter so the
// rule lives in exactly one place.
export const isThreadInWorkspaceScope = (thread: Pick<ThreadType, 'workspaceUri'> | undefined, currentWorkspaceUri: string | undefined): boolean => {
	if (!thread) return false
	if (!thread.workspaceUri) return true // unscoped → visible everywhere
	return thread.workspaceUri === currentWorkspaceUri
}

// Phase E — true if the thread is foreign to this window's workspace and
// therefore must not be mutated from this window. Strict counterpart to
// `isThreadInWorkspaceScope`: only fires for threads explicitly tagged to
// a *different* workspace; unscoped threads are NOT read-only (they're
// shared, claim-on-engagement re-tags them when the user sends). Read-
// only doesn't apply when the current window has no workspace (empty
// window) — there's no "foreign" reference frame to compare against.
//
// Used as the single gating predicate for every mutation entry point on
// `IChatThreadService` (send / edit / approve / reject / staging
// selections). Service-level rather than UI-level so
// the read-only invariant holds even if a future UI bug exposes a
// disabled button as still-clickable.
export const isThreadReadOnly = (thread: Pick<ThreadType, 'workspaceUri'> | undefined, currentWorkspaceUri: string | undefined): boolean => {
	if (!thread) return false
	if (!currentWorkspaceUri) return false // empty window: nothing is "foreign"
	if (!thread.workspaceUri) return false // unscoped: shared, not foreign
	return thread.workspaceUri !== currentWorkspaceUri
}

// Phase E commit 4 — true if the thread should show the "Other workspaces"
// banner. Broader than `isThreadReadOnly`: also fires for unscoped threads
// in workspaced windows so the user gets an explicit Copy/Claim affordance
// without losing edit access. The two predicates together produce four
// cases:
//   - same workspace        → banner: no,  read-only: no  (normal)
//   - foreign workspace     → banner: yes, read-only: yes (Copy / Move)
//   - unscoped + workspaced → banner: yes, read-only: no  (Copy / Claim)
//   - empty window          → banner: no,  read-only: no  (no frame)
// Used by the SidebarChat banner placement; the partition predicate in
// the history sidebar uses the same workspace-mismatch rule (`!==`).
export const shouldShowOwnershipBanner = (thread: Pick<ThreadType, 'workspaceUri'> | undefined, currentWorkspaceUri: string | undefined): boolean => {
	if (!thread) return false
	if (!currentWorkspaceUri) return false
	return thread.workspaceUri !== currentWorkspaceUri
}


export type IsRunningType =
	| 'LLM' // the LLM is currently streaming
	| 'tool' // whether a tool is currently running
	| 'awaiting_user' // paused for approval — a tool_request is actionable
	| 'waiting_tools' // parked: batch drained, background concurrent tools still running (auto-resumes, nothing to approve)
	| 'idle' // nothing is running now, but the chat should still appear like it's going (used in-between calls)
	| undefined

// Follow-ups typed while a run is streaming, in FIFO order. Captured with
// the same snapshot the send path builds (text + selections + image bytes
// + model override); the head auto-sends as the next turn when the run ends
// naturally. Appends never replace — the list UI lets the user edit,
// send-now, or delete each item.
// The message the summarisation request rejects with when the user stops it.
export const COMPACTION_ABORTED_MESSAGE = 'Compaction cancelled.'

// Prepended to a provider's context-overflow error when the loop cannot relieve
// the request, so the error the user reads says what to do about it instead of
// only quoting the provider. The provider's own text is kept below it: it names
// the limits, which is what makes the failure checkable.
export const CONTEXT_OVERFLOW_MESSAGE = 'This conversation no longer fits in the model\'s context window. Compact the thread, or start a new one to continue.'

// What a manual compaction did. `cancelled` is deliberately not a failure: the
// user pressed Stop (or Escape), the summarisation request was aborted, and the
// thread was left exactly as it was — no summary, no boundary, usage intact.
export type CompactionOutcome =
	| { status: 'compacted' }
	| { status: 'cancelled' }
	| { status: 'failed', message: string }

export type QueuedMessage = {
	id: string;
	userMessage: string;
	chatSelections: StagingSelectionItem[];
	pendingImageBytes: Map<string, Uint8Array>;
	modelSelectionOptionsOverride?: ModelSelectionOptions;
}

export type ThreadStreamState = {
	[threadId: string]: undefined | {
		isRunning: undefined;
		error?: { message: string, fullError: Error | null, };
		llmInfo?: undefined;
		toolInfo?: undefined;
		interrupt?: undefined;
		retrying?: undefined;
	} | { // an assistant message is being written, or a compaction is summarising
		isRunning: 'LLM';
		error?: undefined;
		// Set only by `compactCurrentThread`: the same busy state a run uses (so
		// input is blocked and messages queue), but with no assistant message
		// behind it. `abortRunning` must not append an empty assistant turn for
		// it, and the UI shows "compacting" instead of a writing bubble.
		compacting?: { summarisingMessages: number | null };
		retrying?: undefined;
		llmInfo: {
			displayContentSoFar: string;
			reasoningSoFar: string;
			// Ordered list of tool calls being streamed from the LLM. Most turns have
			// length 0 (pure text) or 1 (single tool call). Providers that support
			// parallel tool calling (OpenAI, Anthropic, Gemini) may emit multiple.
			// Approval-free tools run concurrently when batched; approval-gated ones pause
			// in order for the user, so the transcript rows stay in emission order.
			toolCallsSoFar: RawToolCallObj[];
		};
		toolInfo?: undefined;
		interrupt: Promise<() => void>; // calling this should have no effect on state - would be too confusing. it just cancels the tool
	} | { // a tool is being run
		isRunning: 'tool';
		error?: undefined;
		llmInfo?: undefined;
		retrying?: undefined;
		toolInfo: {
			toolName: ToolName;
			toolParams: ToolCallParams<ToolName>;
			id: string;
			content: string;
			rawParams: RawToolParamsObj;
			rawParamsStr?: string;
			mcpServerName: string | undefined;
		};
		interrupt: Promise<() => void>;
	} | {
		isRunning: 'awaiting_user';
		error?: undefined;
		llmInfo?: undefined;
		toolInfo?: undefined;
		interrupt?: undefined;
		retrying?: undefined;
	} | { // parked on background concurrent tools (auto-resumes, nothing actionable)
		isRunning: 'waiting_tools';
		error?: undefined;
		llmInfo?: undefined;
		toolInfo?: undefined;
		interrupt?: undefined;
		retrying?: undefined;
	} | {
		isRunning: 'idle';
		error?: undefined;
		llmInfo?: undefined;
		toolInfo?: undefined;
		interrupt: 'not_needed' | Promise<() => void>; // calling this should have no effect on state - would be too confusing. it just cancels the tool
		// Set only while the loop waits out `RETRY_DELAY` before re-sending a
		// request that failed transiently. The wait is ~2.5s and the run looks
		// idle throughout, so without this the retry is invisible until it
		// either succeeds or exhausts `CHAT_RETRIES` — see the composer line.
		retrying?: { attempt: number, of: number, reason: string };
	}
}

// Caller (always `chatThreadService`) is responsible for resolving workspace
// identity from `IWorkspaceContextService` and passing it in. Kept as a free
// function rather than promoted to a method so the construction shape stays
// auditable in one place — the only legitimate creators are `openNewThread`,
// `run_subagent`'s spawn path, and the Phase-E import flow once it lands. Both
// `workspaceUri` and `workspaceLabel` are intentionally optional: empty-window /
// no-folder startup leaves them undefined and the resulting thread becomes
// "unscoped" (visible in every workspace's list until explicitly Moved).
// Importantly we do NOT default to a string like "(no workspace)" — undefined is
// the load-bearing signal that distinguishes "legacy / unscoped" from "tagged".
//
// `child` is present only when a delegation is spawning this thread, and it is
// the seed `childThreadSeedOf` computed — that function has already decided what
// the child inherits and refused the cases it must not exist in. When it is
// present, `workspace` is deliberately ignored: a child spawns from a background
// run, where the ambient workspace is whatever window happens to be in front of
// the user rather than the workspace the parent is working in.
const newThreadObject = (workspace?: { uri?: string, label?: string }, child?: ChildThreadSeed) => {
	const now = new Date().toISOString()
	// Inherited fields are spread in only for a child, so a top-level thread keeps
	// exactly the keys it had before delegation existed. `frozenAiInstructions` is
	// added only when the parent has one: a parent that has never sent a message
	// has not frozen its instructions yet, and the child freezes its own on its
	// first send, the same way a new top-level thread does.
	const linkage: Partial<ThreadType> = child ? {
		parentThreadId: child.parentThreadId,
		parentToolCallId: child.parentToolCallId,
		alias: child.alias,
		delegationDepth: child.delegationDepth,
	} : {}
	// The child's copy of the prompt ends with the subagent framing — who is reading
	// this — either here, when the parent had already frozen its own, or at freeze time
	// below when it had not. Either way it is appended exactly once.
	if (child?.frozenAiInstructions !== undefined) {
		linkage.frozenAiInstructions = withSubagentPreamble(child.frozenAiInstructions, child.alias)
	}

	return {
		id: generateUuid(),
		createdAt: now,
		lastModified: now,
		messages: [],
		// New threads are born in the log format. Threads written before S10b have no
		// `storeFormatVersion` and keep reading their `void.chatMsg.*` keys until the
		// startup pass converts them.
		storeFormatVersion: THREAD_STORE_FORMAT_LOG,
		workspaceUri: child ? child.workspaceUri : workspace?.uri,
		workspaceLabel: child ? child.workspaceLabel : workspace?.label,
		// grants nothing on top of global config — out-of-the-box behavior is
		// identical to threads created before this field existed. A child copies its
		// parent's grant verbatim instead, *including* `undefined`: the field
		// normalizes to 'read_only' on read, so copying undefined copies the parent's
		// answer exactly, while substituting 'read_only' would narrow the child of a
		// thread the user had granted more.
		permissionMode: child ? child.permissionMode : 'read_only',
		...linkage,
		state: {
			stagingSelections: [],
			focusedMessageIdx: undefined,
			linksOfMessageIdx: {},
		},
	} satisfies ThreadType
}






export interface IChatThreadService {
	readonly _serviceBrand: undefined;

	readonly state: ThreadsState;
	readonly streamState: ThreadStreamState; // not persistent
	readonly latestUsageOfThreadId: { [threadId: string]: LLMUsage | undefined }; // hydrated from persisted threads on startup; updated as the model streams
	// Cumulative usage across all requests in the *current* user turn (reset
	// when a new user message is sent or a thread is opened/switched-to fresh).
	// Only lives in memory — not persisted, since "this turn" doesn't survive
	// a reload anyway.
	readonly cumulativeUsageThisTurnOfThreadId: { [threadId: string]: LLMUsage | undefined };
	// Cumulative usage across the entire thread history. Hydrated from the
	// persisted thread on startup so the user can see lifetime cost across
	// reloads.
	readonly cumulativeUsageThisThreadOfThreadId: { [threadId: string]: LLMUsage | undefined };

	// Perf 2 compaction telemetry — same shape as the usage maps above. `latest…`
	// reflects the most recent request only (undefined if it didn't compact);
	// `cumulative…` sums every compaction that fired on the thread. Consumed by
	// the TokenUsageRing tooltip to show a "compacted N results / saved ~Xk tokens"
	// badge so users can see when the prompt was shrunk server-side.
	readonly latestCompactionOfThreadId: { [threadId: string]: CompactionInfo | undefined };
	readonly cumulativeCompactionThisTurnOfThreadId: { [threadId: string]: CompactionInfo | undefined };
	readonly cumulativeCompactionThisThreadOfThreadId: { [threadId: string]: CompactionInfo | undefined };

	onDidChangeCurrentThread: Event<void>;
	/**
	 * Fires for each thread whose object in `state.allThreads` changed.
	 *
	 * `onDidChangeCurrentThread` remains the window-wide "something visible may have
	 * changed" event: it is skipped for a background child's message/tool write,
	 * which only the parent's delegation row and running chip read. Per-thread UI
	 * subscribes here, so one child's write updates that child's readers without
	 * re-rendering the visible transcript or the rest of the window.
	 */
	onDidChangeThread: Event<{ threadId: string }>;
	onDidChangeStreamState: Event<{ threadId: string }>
	onDidChangeUnreadThreads: Event<void>;
	getUnreadThreadIds(): string[];
	markThreadRead(threadId: string): void;
	onDidChangeQueuedMessage: Event<{ threadId: string }>;
	getQueuedMessages(threadId: string): QueuedMessage[];
	queueUserMessage(threadId: string, msg: Omit<QueuedMessage, 'id'>): string;
	removeQueuedMessage(threadId: string, id: string): void;
	clearQueuedMessages(threadId: string): void;

	getCurrentThread(): ThreadType;

	/**
	 * A thread with its messages in hand, loading them if this session has not
	 * opened it. Tools act on their executing thread, which is not necessarily
	 * the visible one — and the visible one is the only thread guaranteed to be
	 * loaded, because that is what opening it does.
	 */
	getThreadWithMessages(threadId: string): ThreadType | undefined;
	/**
	 * Resolves once the thread's messages are in memory. A log thread's messages are read
	 * from its file, so anything that needs the whole array must wait for this rather than
	 * call `getThreadWithMessages` and hope the thread was already open.
	 */
	ensureMessagesLoaded(threadId: string): Promise<void>;
	/**
	 * Extend the transcript's visible window by one older page. Reading is done by the
	 * thread's message controller; the caller's scroll position is preserved by the UI.
	 * Resolves true when the window gained older messages.
	 */
	loadOlderMessages(threadId: string): Promise<boolean>;
	openNewThread(): void;
	// Creates a new thread in the current workspace WITHOUT switching to it or
	// pinning it. For programmatic callers (the integration service) that manage
	// their own thread lifecycle and must not yank the user's visible thread
	// selection or tab strip. The thread appears in thread history like any
	// other. Returns the new thread's id.
	createThread(): string;
	switchToThread(threadId: string): Promise<void>;
	/**
	 * Select the role a thread's persona comes from, or `undefined` for the built-in one.
	 * Takes effect on the next request: the prompt is rebuilt per request, so a switch
	 * does not need a new chat.
	 */
	setThreadRole(threadId: string, roleName: string | undefined): void;
	/** Every role a thread or a subagent may select. */
	getAvailableRoles(): Promise<{ name: string, description: string }[]>;
	/**
	 * The mode a thread runs with: its own `chatMode`, or the window's Chat setting when
	 * it has never picked one; a child runs one rung down from its parent. The run, the
	 * compaction, the tool-availability check and the picker all resolve here, so they
	 * cannot disagree.
	 */
	getChatModeForThread(threadId: string | undefined): ChatMode;
	/**
	 * Persist a thread's mode, or `undefined` to follow the window's setting again. Only
	 * this thread changes: the mode decides the tool surface, so writing it window-wide
	 * (which is what the setting used to be driven by) made a choice in one tab switch
	 * the tools of every other tab.
	 */
	setThreadChatMode(threadId: string, chatMode: ChatMode | undefined): void;

	/**
	 * The model a thread runs with: what it last ran with, the pick waiting for its
	 * next send, or — for a thread with neither — the window's Chat setting. A run
	 * started for a thread the user is not looking at resolves here, not from the
	 * visible chat's setting.
	 */
	getModelSelectionForThread(threadId: string | undefined): ModelSelection | null;
	/**
	 * Describe an image file for an agent tool. Uses the thread's own model when it
	 * sees images; otherwise the configured Vision Helper describes it. The agent gets
	 * text, not image bytes, so the tool works for every provider and for models with
	 * no vision channel.
	 */
	describeImageForAgent(request: { threadId: string, fileName: string, mimeType: ImageMimeType, bytes: Uint8Array, question?: string }): Promise<string>;
	/**
	 * A model picked in the visible chat. It is written to the thread that made the
	 * pick, and to the setting as the default for a new chat.
	 */
	setModelSelectionForCurrentThread(modelSelection: ModelSelection): void;

	// thread selector
	deleteThread(threadId: string): void;
	duplicateThread(threadId: string): Promise<string | undefined>;

	// tab-strip pinning (does not affect existence — only the chat-header tab row)
	pinThread(threadId: string): void;
	unpinThread(threadId: string): void;

	// Reorders a pinned thread to sit immediately before/after `targetThreadId`
	// in the current workspace's tab strip. Both source and target must already
	// be pinned in this workspace; mismatched / unknown ids no-op. Returns
	// `true` when the order changed. Mirrors `reorderCustomModel` in shape.
	reorderPinnedThread(threadId: string, targetThreadId: string, position: 'before' | 'after'): boolean;

	// User-editable tab label override. Pass `undefined` (or whitespace) to
	// reset to the auto-derived first-user-message label. Gated by
	// `_isThreadMutationBlocked` — read-only foreign threads cannot be
	// renamed from this window (consistent with the rest of Phase E).
	setThreadCustomTitle(threadId: string, title: string | undefined): void;

	// Per-chat permission mode — the coarse Read Only / Workspace Write /
	// Full Access selector on the chat input box. Persists on the thread and
	// feeds `effectiveAutoApproveMode` so tool calls on this thread can be
	// auto-approved by config OR this grant, whichever allows more. Gated by
	// `_isThreadMutationBlocked` like the other thread mutations.
	setThreadPermissionMode(threadId: string, mode: ThreadPermissionMode): void;

	// Phase E commit 4 — claim a foreign thread into the current workspace.
	// Both auto-pin to this workspace's tab strip on completion.
	//   copy: clone source, reset usage counters, stamp importedFrom*. Source untouched.
	//   move: re-tag source workspaceUri to current. Source disappears from its origin workspace.
	// Both return the id the user is now looking at (new id for copy, same id for move).
	copyThreadToCurrentWorkspace(threadId: string): Promise<string | undefined>;

	/**
	 * Where a newly attached image for the current thread belongs. The composer
	 * asks rather than building the path, so the layout has one owner — see
	 * `common/threadImagePaths.ts` for why an image is owned by a directory.
	 */
	newImageUriInCurrentThread(fileName: string): URI;
	moveThreadToCurrentWorkspace(threadId: string): string | undefined;

	// exposed getters/setters
	// these all apply to current thread
	getCurrentMessageState: (messageIdx: number) => UserMessageState
	setCurrentMessageState: (messageIdx: number, newState: Partial<UserMessageState>) => void
	getCurrentThreadState: () => ThreadType['state']
	setCurrentThreadState: (newState: Partial<ThreadType['state']>) => void

	// you can edit multiple messages - the one you're currently editing is "focused", and we add items to that one when you press cmd+L.
	getCurrentFocusedMessageIdx(): number | undefined;
	isCurrentlyFocusingMessage(): boolean;
	setCurrentlyFocusedMessageIdx(messageIdx: number | undefined): void;

	popStagingSelections(numPops?: number): void;
	addNewStagingSelection(newSelection: StagingSelectionItem): void;

	dangerousSetState: (newState: ThreadsState) => void;
	resetState: () => void;

	// // current thread's staging selections
	// closeCurrentStagingSelectionsInMessage(opts: { messageIdx: number }): void;
	// closeCurrentStagingSelectionsInThread(): void;

	// codespan links (link to symbols in the markdown)
	getCodespanLink(opts: { codespanStr: string, messageIdx: number, threadId: string }): CodespanLocationLink | undefined;
	addCodespanLink(opts: { newLinkText: string, newLinkLocation: CodespanLocationLink, messageIdx: number, threadId: string }): void;
	generateCodespanLink(opts: { codespanStr: string, threadId: string }): Promise<CodespanLocationLink>;
	getRelativeStr(uri: URI): string | undefined

	// entry pts
	abortRunning(threadId: string): Promise<void>;
	dismissStreamError(threadId: string): void;

	/**
	 * Create a child thread and run it, returning the handle immediately and the
	 * outcome as a promise. Delegation's implementation lives here rather than in
	 * the tool because a child is a thread: creating it, giving it its first
	 * message and driving the loop are this service's work, and only the thin
	 * `IDelegationService` adapter knows how to forward to it.
	 */
	startSubagent(request: RunSubagentRequest): StartedSubagent;
	/**
	 * Continue a child that already exists: append the message, run the same loop,
	 * and resolve with how that turn ended.
	 */
	continueSubagent(request: ContinueSubagentRequest): StartedSubagent;
	/** The children of a thread, read from their stored linkage. */
	listChildThreads(parentThreadId: string, opts?: { includeArchived?: boolean }): ChildThreadSummary[];

	/** Stop a child's current turn. Reached from the parent's interrupt cascade. */
	interruptSubagent(childThreadId: string): void;

	/** Wait for children to settle; the returned interrupt stops the wait, not them. */
	collectSubagents(request: CollectSubagentsRequest): { promise: Promise<CollectedSubagent[]>, interrupt: () => void }

	/** Stop one child, keeping its files. Throws when it is not running. */
	cancelSubagent(request: CancelSubagentRequest): { childThreadId: string, status: SubagentStatus }

	/** Hide a settled child from `list_children`; refuses a running one. */
	archiveSubagent(request: { parentThreadId: string, childThreadId?: string, alias?: string }): { childThreadId: string, archivedAt: number }

	/** Bring an archived child back to the visible listing; anything else is a no-op. */
	unarchiveSubagent(request: { parentThreadId: string, childThreadId?: string, alias?: string }): { childThreadId: string, archived: false }

	/** Permanently remove a settled child and its thread. Refuses a running or parked one. */
	deleteSubagent(request: { parentThreadId: string, childThreadId?: string, alias?: string }): { childThreadId: string, deleted: true }

	/** Arm a wake rule; it starts a turn by itself when the watched children settle. */
	addWakeRule(request: AddWakeRuleRequest): WakeRuleView

	/** Fires with the thread id whenever its armed wake rules change. */
	onDidChangeWakeRules: Event<string>;

	/** The rules armed on a thread, with the children's current statuses. */
	listWakeRules(parentThreadId: string): WakeRuleView[]

	/** Disarm a rule. Stops the turn it would have started, never the children. */
	cancelWakeRule(parentThreadId: string, wakeId: string): { wakeId: string, cancelled: true }

	// call to edit a message
	editUserMessageAndStreamResponse({ userMessage, messageIdx, threadId }: { userMessage: string, messageIdx: number, threadId: string }): Promise<void>;

	// call to add a message
	addUserMessageAndStreamResponse({ userMessage, _chatSelections, threadId, _pendingImageBytes, modelSelectionOptionsOverride }: { userMessage: string, _chatSelections?: StagingSelectionItem[], threadId: string, _pendingImageBytes?: Map<string, Uint8Array>, modelSelectionOptionsOverride?: ModelSelectionOptions }): Promise<void>;

	// approve/reject
	approveLatestToolRequest(threadId: string): void;
	rejectLatestToolRequest(threadId: string): void;
	// Per-tool approve/reject for terminal tools (concurrent execution)
	approveToolRequest(threadId: string, toolId: string): void;
	rejectToolRequest(threadId: string, toolId: string): void;

	focusCurrentChat: () => Promise<void>
	blurCurrentChat: () => Promise<void>

	// Manual compaction — user-triggered LLM-powered summarization. Sends the
	// oldest messages (before the protection boundary) to the current model for
	// summarization at the given compression ratio. The summary replaces those
	// messages in the LLM view; the UI keeps showing the original bubbles.
	// `compactPercent` is how much to compress (e.g. 90 → summary ≈ 10% of
	// original tokens). `protectTurns` / `protectMessages` control how many
	// recent user turns / messages are kept uncompacted (defaults: 3 / 10).
	// Returns null on success, or an error message string.
	compactCurrentThread(opts: { compactPercent: number, protectTurns?: number }): Promise<CompactionOutcome>;
	// What a compaction with these settings would keep and summarise — the
	// dialog's preview reads the same plan the compaction runs.
	getCompactionPlan(opts: { turns: number }): (CompactionPlan & { charsPerToken: number }) | null;

	// Dev-only: populate the current thread with a large fake conversation
	// for performance testing.
	_populateTestThread(turns?: number, toolCallsPerTurn?: number | number[], opts?: { toolBodyRepeats?: number }): Promise<void>;
	// Dev-only: simulate a streaming LLM response through the real render
	// pipeline. Tests streaming perf (issue #3).
	_simulateStream(opts?: { charsPerChunk?: number, intervalMs?: number, includeReasoning?: boolean, repetitions?: number }): void;
}

export const IChatThreadService = createDecorator<IChatThreadService>('voidChatThreadService');
class ChatThreadService extends Disposable implements IChatThreadService {
	_serviceBrand: undefined;

	// this fires when the current thread changes at all (a switch of currentThread, or a message added to it, etc)
	private readonly _onDidChangeCurrentThread = new Emitter<void>();
	readonly onDidChangeCurrentThread: Event<void> = this._onDidChangeCurrentThread.event;

	private readonly _onDidChangeThread = new Emitter<{ threadId: string }>();
	readonly onDidChangeThread: Event<{ threadId: string }> = this._onDidChangeThread.event;

	private readonly _onDidChangeStreamState = new Emitter<{ threadId: string }>();
	readonly onDidChangeStreamState: Event<{ threadId: string }> = this._onDidChangeStreamState.event;

	// Threads whose run finished (or errored) while the user was looking
	// elsewhere — drives the green "completed, unread" tab dot. In-memory
	// only (a reload clears it); cleared when the user switches to the thread.
	private readonly _unreadThreadIds = new Set<string>();
	private readonly _onDidChangeUnreadThreads = new Emitter<void>();
	readonly onDidChangeUnreadThreads: Event<void> = this._onDidChangeUnreadThreads.event;
	getUnreadThreadIds(): string[] { return [...this._unreadThreadIds] }
	markThreadRead(threadId: string): void {
		if (this._unreadThreadIds.delete(threadId))
			this._onDidChangeUnreadThreads.fire()
	}

	// Follow-ups typed while a run is streaming (FIFO; see QueuedMessage).
	// The head auto-sends as the next turn when the run ends naturally (not
	// on approval-parked ends). Kept on abort: stopping deliberately
	// preserves the list for manual send-now. In-memory only, dropped with
	// the thread.
	private readonly _queuedMessagesOfThreadId = new Map<string, QueuedMessage[]>();
	// Wakes collected while a run is active, in arrival order. Separate from the user queue:
	// a wake is not something the user typed, so it must not appear as a removable queued
	// message, and it must not be sent ahead of a message the user queues after it. At the
	// next idle boundary the whole list rides the queued user message if there is one, or
	// starts a wake turn directly if there is not.
	private readonly _pendingWakesOfThreadId = new Map<string, WakeMessageEntry[]>();
	// A next turn starts asynchronously (the send path loads messages and builds volatile
	// context), so this marks the window in which another wake must wait behind that start.
	private readonly _startingNextTurnOfThreadId = new Set<string>();

	// When the current step of each running thread began, for the child peek. In memory
	// because it is about a run: a reload has no runs to measure, and the first state a
	// reloaded thread reaches re-arms it.
	private readonly _stepStartedAtOfThreadId = new Map<string, number>();

	// Armed wake rules, per thread. In memory on purpose: a rule watches a run, and a run
	// ends with the window (`_runningChildIds` carries the same reasoning).
	private readonly _wakeRulesOfThreadId = new Map<string, WakeRule[]>()
	private readonly _pendingWakeFlushOfThreadId = new Map<string, ReturnType<typeof setTimeout>>()
	private readonly _wakeDeadlineTimers = new Map<string, ReturnType<typeof setTimeout>>()

	// Threads already told the user they are on standby for the current rule set, so
	// switching tabs repeatedly does not stack the same notification. Cleared when a
	// run starts or the last rule leaves the thread.
	private readonly _standbyNotifiedThreadIds = new Set<string>()

	// Fired when a thread's rule set changes (armed, disarmed, expired, or spent). The
	// sidebar's standby dot reads the store through this; without it a cancelled rule would
	// leave the indicator up until the next unrelated re-render.
	private readonly _onDidChangeWakeRules = new Emitter<string>()
	readonly onDidChangeWakeRules: Event<string> = this._onDidChangeWakeRules.event
	private readonly _onDidChangeQueuedMessage = new Emitter<{ threadId: string }>();
	readonly onDidChangeQueuedMessage: Event<{ threadId: string }> = this._onDidChangeQueuedMessage.event;
	getQueuedMessages(threadId: string): QueuedMessage[] {
		return [...(this._queuedMessagesOfThreadId.get(threadId) ?? [])]
	}
	queueUserMessage(threadId: string, msg: Omit<QueuedMessage, 'id'>): string {
		if (!this.state.allThreads[threadId]) return ''
		const id = generateUuid()
		const list = this._queuedMessagesOfThreadId.get(threadId) ?? []
		list.push({ ...msg, id })
		this._queuedMessagesOfThreadId.set(threadId, list)
		this._onDidChangeQueuedMessage.fire({ threadId })
		return id
	}
	removeQueuedMessage(threadId: string, id: string): void {
		const list = this._queuedMessagesOfThreadId.get(threadId)
		if (!list) return
		const next = list.filter(m => m.id !== id)
		if (next.length === list.length) return
		if (next.length === 0) this._queuedMessagesOfThreadId.delete(threadId)
		else this._queuedMessagesOfThreadId.set(threadId, next)
		this._onDidChangeQueuedMessage.fire({ threadId })
	}
	clearQueuedMessages(threadId: string): void {
		if (this._queuedMessagesOfThreadId.delete(threadId))
			this._onDidChangeQueuedMessage.fire({ threadId })
	}

	readonly streamState: ThreadStreamState = {}
	// Per-thread latest LLM request id (from IRequestTelemetryService). Tool
	// executions triggered by that request read this map to attribute themselves
	// to the emitting rid. Ephemeral / not persisted.
	private readonly _telemetryRidByThread = new Map<string, string>()
	private readonly _pendingImageBytesByThread = new Map<string, Map<string, Uint8Array>>()
	// Two-phase merge tracking for same-file edit_file batches:
	// 1. _pendingMergeSiblingIds: maps the first tool's ID → IDs of siblings
	//    whose blocks were merged into it. Persists until the tool runs.
	// 2. _mergedEditToolOutcomes: maps sibling ID → outcome ('success' or
	//    error string). Populated after the first tool runs, consumed when
	//    _tryDrainPendingBatch encounters that sibling.
	private readonly _pendingMergeSiblingIds = new Map<string, string[]>()
	private readonly _mergedEditToolOutcomes = new Map<string, 'success' | string>()
	// Concurrent tool execution: approval-free builtin tools (read-only and delegation) and
	// auto-approved terminals start without waiting for the batch's previous tool. The counter
	// and interruptor list let abortRunning stop every tool still running.
	private readonly _concurrentRunningCountOfThreadId = new Map<string, number>()
	private readonly _concurrentInterruptorsOfThreadId = new Map<string, Promise<() => void>[]>()
	// Prevents double-resume: when a concurrent tool finishes and triggers
	// _checkAndContinueAfterConcurrentResolution, this flag ensures only one
	// _runChatAgent call is made even if multiple tools finish in rapid succession.
	private readonly _concurrentResumeStartedOfThreadId = new Set<string>()
	// Queued approval: when the user clicks Approve while a tool is still
	// running (e.g. during the 2s lint wait after edit_file), we remember the
	// intent here. When _tryDrainPendingBatch reaches the next tool that pauses
	// for approval, it consumes this flag and auto-approves instead of showing
	// the button — so the user's click isn't swallowed.
	private readonly _queuedApprovalOfThreadId = new Set<string>()
	// "Approve all" (from the notification): auto-approve every remaining tool
	// in the current batch of this thread. Cleared when the batch drains or is
	// rejected/aborted — later turns still ask for approval individually.
	private readonly _autoApproveRestOfBatchOfThreadId = new Set<string>()
	// Title generation in flight: prevents firing a second LLM title call for
	// a thread while one is already pending (e.g. a loop that ends awaiting
	// approval, then ends again after resume). Cleared on settle so a failed
	// attempt retries on the next turn.
	private readonly _titleGenInFlightOfThreadId = new Set<string>()
	readonly latestUsageOfThreadId: { [threadId: string]: LLMUsage | undefined } = {}
	readonly cumulativeUsageThisTurnOfThreadId: { [threadId: string]: LLMUsage | undefined } = {}
	readonly cumulativeUsageThisThreadOfThreadId: { [threadId: string]: LLMUsage | undefined } = {}
	readonly latestCompactionOfThreadId: { [threadId: string]: CompactionInfo | undefined } = {}
	readonly cumulativeCompactionThisTurnOfThreadId: { [threadId: string]: CompactionInfo | undefined } = {}
	readonly cumulativeCompactionThisThreadOfThreadId: { [threadId: string]: CompactionInfo | undefined } = {}
	state: ThreadsState // allThreads is persisted, currentThread is not



	constructor(
		@IStorageService private readonly _storageService: IStorageService,
		@IVoidModelService private readonly _voidModelService: IVoidModelService,
		@ILLMMessageService private readonly _llmMessageService: ILLMMessageService,
		@IToolsService private readonly _toolsService: IToolsService,
		@IVoidSettingsService private readonly _settingsService: IVoidSettingsService,
		@ILanguageFeaturesService private readonly _languageFeaturesService: ILanguageFeaturesService,
		@IMetricsService private readonly _metricsService: IMetricsService,
		@IConvertToLLMMessageService private readonly _convertToLLMMessagesService: IConvertToLLMMessageService,
		@IWorkspaceContextService private readonly _workspaceContextService: IWorkspaceContextService,
		@IDirectoryStrService private readonly _directoryStringService: IDirectoryStrService,
		@IFileService private readonly _fileService: IFileService,
		@IMCPService private readonly _mcpService: IMCPService,
		@IRequestTelemetryService private readonly _requestTelemetryService: IRequestTelemetryService,
		@IEnvironmentService private readonly _environmentService: IEnvironmentService,
		@IUserDataProfileService private readonly _userDataProfileService: IUserDataProfileService,
		@ILifecycleService private readonly _lifecycleService: ILifecycleService,
		@ITerminalToolService private readonly _terminalToolService: ITerminalToolService,
		@IHostService private readonly _hostService: IHostService,
		@INativeHostService private readonly _nativeHostService: INativeHostService,
		@IMainProcessService private readonly _mainProcessService: IMainProcessService,
	) {
		super()
		this._threadStore = this._mainProcessService.getChannel(THREAD_STORE_CHANNEL_NAME)
		this.state = { allThreads: {}, currentThreadId: null as unknown as string, pinnedThreadIds: [] } // default state

		const readThreads = this._loadAllThreads() || {}

		const allThreads = readThreads

		// Phase E — resolve current workspace identity once at startup. Used
		// both as the filter key for the default thread list AND as the
		// dictionary key for `_lastActiveThreadIdByWorkspace`. Treat as
		// constant for the window's lifetime; multi-root folder edits are
		// rare enough that "stale until reload" is fine.
		const currentWorkspace = this._getCurrentWorkspaceIdentity()

		// Phase E — hydrate per-workspace pin map. Reader handles v1→v2
		// migration, ghost-id filtering, and empty-bucket pruning.
		Object.assign(this._pinnedThreadIdsByWorkspace, this._readPinnedThreadIdsByWorkspace(allThreads))
		this._pinsSynced = { ...this._pinnedThreadIdsByWorkspace }
		const currentPins = this._pinnedThreadIdsByWorkspace[currentWorkspace.uri ?? ''] ?? []

		this.state = {
			allThreads: allThreads,
			currentThreadId: null as unknown as string, // set below by openNewThread() or restore-last-active
			pinnedThreadIds: currentPins,
			currentWorkspaceUri: currentWorkspace.uri,
		}

		// hydrate in-memory latestUsage map from the persisted threads so the
		// context-usage ring shows the last-known values right after a reload
		for (const id in allThreads) {
			const t = allThreads[id]
			if (t?.latestUsage) this.latestUsageOfThreadId[id] = t.latestUsage
			if (t?.cumulativeUsageThisThread) {
				this.cumulativeUsageThisThreadOfThreadId[id] = t.cumulativeUsageThisThread
				// Restore the baseline so the first _setLatestUsage after reload
				// adds on top of the persisted total instead of overwriting it.
				this._cumulativeThisThreadBaselineOfThreadId[id] = t.cumulativeUsageThisThread
			}
			if (t?.latestCompaction) this.latestCompactionOfThreadId[id] = t.latestCompaction
			if (t?.cumulativeCompactionThisThread) this.cumulativeCompactionThisThreadOfThreadId[id] = t.cumulativeCompactionThisThread
		}

		// Phase E — hydrate the per-workspace "last active" map so we can
		// restore where the user left off in *this* workspace, even when other
		// workspaces' threads were touched more recently.
		Object.assign(this._lastActiveThreadIdByWorkspace, this._readLastActiveThreadIdByWorkspace())
		this._lastActiveSynced = { ...this._lastActiveThreadIdByWorkspace }

		// Migration: re-tag threads that used the old volatile
		// `void-untitled-workspace://<workspace.id>` URI to the current
		// identity. Also merge pin buckets and last-active entries.
		const wsUri = currentWorkspace.uri
		if (wsUri) {
			let migrated = 0
			const oldKeys: string[] = []
			for (const id in allThreads) {
				const t = allThreads[id]
				if (!t?.workspaceUri) continue
				if (t.workspaceUri === wsUri) continue
				const isOldUntitledPrefix = t.workspaceUri.startsWith('void-untitled-workspace://')
			const isOldTempWorkspaceJson = t.workspaceUri.endsWith('/workspace.json')
			if (!isOldUntitledPrefix && !isOldTempWorkspaceJson) continue
				if (!oldKeys.includes(t.workspaceUri)) oldKeys.push(t.workspaceUri)
				t.workspaceUri = wsUri
				t.workspaceLabel = currentWorkspace.label
				this._storeThread(id, t)
				migrated++
			}
			for (const oldKey of oldKeys) {
				const oldPins = this._pinnedThreadIdsByWorkspace[oldKey]
				if (oldPins?.length) {
					const cur = this._pinnedThreadIdsByWorkspace[wsUri] ?? []
					this._pinnedThreadIdsByWorkspace[wsUri] = [...new Set([...cur, ...oldPins])]
				}
				delete this._pinnedThreadIdsByWorkspace[oldKey]
				if (!this._lastActiveThreadIdByWorkspace[wsUri] && this._lastActiveThreadIdByWorkspace[oldKey]) {
					this._lastActiveThreadIdByWorkspace[wsUri] = this._lastActiveThreadIdByWorkspace[oldKey]
				}
				delete this._lastActiveThreadIdByWorkspace[oldKey]
			}
			if (migrated > 0) {
				this.state.pinnedThreadIds = this._pinnedThreadIdsByWorkspace[wsUri] ?? []
				this._storePinnedThreadIdsByWorkspace()
				this._storeLastActiveThreadIdByWorkspace()
				console.log(`[void/chat] migrated ${migrated} thread(s) from old void-untitled-workspace:// URI to ${wsUri}`)
			}
		}

		// Phase E — startup landing. `_normalizeCurrentThreadInScope` runs a
		// 3-step cascade: per-workspace last-active (pinned & in scope) →
		// newest pinned in-scope → openNewThread. Restricting to pinned at
		// each pre-create step avoids "tab strip silently grows on every
		// reload" and "active thread has no highlighted tab", both of which
		// surfaced during commit-2 testing.
		this._normalizeCurrentThreadInScope()

		// Phase E — multi-window state sync for the small per-workspace
		// dicts (pins + last-active). Without these listeners, opening
		// a thread or pinning/unpinning in window A wouldn't reach
		// window B until B reloads — particularly visible after
		// `moveThreadToCurrentWorkspace` re-tags a thread away from
		// another open window, leaving a ghost tab there until reload.
		//
		// Deliberately not listening on per-thread storage keys:
		// applying an external thread write would overwrite any
		// in-flight stream / mid-edit state in this window. In
		// practice thread desyncs only matter for "see threads
		// created in another window without reload", which users
		// notice less than the pin/tab issue.
		//
		// `e.external` filter is essential — every local store call
		// also fires the same event; without the filter we'd loop
		// (re-read → _setState → React re-render → no real-world cost
		// but a lot of needless work).
		this._register(this._storageService.onDidChangeValue(StorageScope.APPLICATION, PINNED_THREADS_STORAGE_KEY, this._store)(e => {
			if (!e.external) return
			const fresh = this._readPinnedThreadIdsByWorkspace(this.state.allThreads)
			for (const k of Object.keys(this._pinnedThreadIdsByWorkspace)) delete this._pinnedThreadIdsByWorkspace[k]
			Object.assign(this._pinnedThreadIdsByWorkspace, fresh)
			this._pinsSynced = { ...fresh }
			const newPins = this._pinnedThreadIdsByWorkspace[this._currentPinKey()] ?? []
			const oldPins = this.state.pinnedThreadIds
			const samePins = newPins.length === oldPins.length && newPins.every((id, i) => id === oldPins[i])
			if (!samePins) this._setState({ pinnedThreadIds: newPins })
		}))
		this._register(this._storageService.onDidChangeValue(StorageScope.APPLICATION, LAST_ACTIVE_THREAD_BY_WORKSPACE_STORAGE_KEY, this._store)(e => {
			if (!e.external) return
			const fresh = this._readLastActiveThreadIdByWorkspace()
			for (const k of Object.keys(this._lastActiveThreadIdByWorkspace)) delete this._lastActiveThreadIdByWorkspace[k]
			Object.assign(this._lastActiveThreadIdByWorkspace, fresh)
			this._lastActiveSynced = { ...fresh }
			// Intentionally not auto-switching the current thread when this
			// changes externally. That would yank the user's focus to a
			// different thread because another window happened to switch —
			// jarring at best, lost-work at worst if the user was mid-typing.
			// The map is consulted by `_normalizeCurrentThreadInScope` on
			// reload / workspace changes, so fresh values land naturally
			// without disrupting the in-progress session.
		}))

		// A pick is written to the thread that made it, by
		// `setModelSelectionForCurrentThread` — not here. A listener on the Chat
		// setting cannot tell the user picking a model in this chat from another
		// window (or a validation pass) rewriting the same setting, so it retargeted
		// whatever chat happened to be visible when that landed.

		// Resume threads paused awaiting approval when the effective
		// auto-approval level rises via the GLOBAL settings — the
		// ToolApprovalTypeSwitch rendered next to the approval buttons can
		// be flipped while a tool is pending. Same reasoning as
		// setThreadPermissionMode: the UI hides the approval buttons for
		// tools that are now auto-approved, so without resuming, the thread
		// would be stuck with no way to continue except Stop. The event
		// fires for every settings mutation, so snapshot-compare the
		// autoApprove reference and only run the (cheap) resume check when
		// it was actually replaced.
		let lastSeenAutoApprove = this._settingsService.state.globalSettings.autoApprove
		this._register(this._settingsService.onDidChangeState(() => {
			const current = this._settingsService.state.globalSettings.autoApprove
			if (current === lastSeenAutoApprove) return
			lastSeenAutoApprove = current
			for (const threadId of Object.keys(this.streamState)) {
				this._resumeAwaitingApprovalIfAutoApproved(threadId)
			}
		}))


		// Reclaim legacy residue for threads the user never opens. Scheduled, not
		// run here — see `_scheduleResidueSweep` for why it cannot be synchronous.
		this._scheduleResidueSweep()

		// Flush pending writes when the window unloads, so that quitting or
		// reloading does not lose the last 500ms of message/usage/metadata
		// writes. Without this a reload can drop the most recent messages,
		// causing compaction boundary mismatches and prefix cache invalidation.
		//
		// This has to be onBeforeShutdown, and deliberately NOT onWillShutdown.
		// It used to be on onWillShutdown, where it silently did nothing: the
		// workbench closes storage from its own onWillShutdown listener,
		// registered during startup (electron-sandbox/desktop.main.ts; the web
		// workbench does the same via onWillShutdownDisposables in
		// browser/web.main.ts), long before this service exists. Listeners fire
		// in registration order, Storage.close() sets StorageState.Closed
		// synchronously before its first await, and Storage.set() returns early
		// once that state is set — discarding the value with no error. So a
		// flush there always ran after storage had closed and every write it
		// made was dropped, which is how a completed compaction could vanish.
		//
		// onBeforeShutdown is a strictly earlier phase: the main process sends
		// vscode:onBeforeUnload and waits for the veto round-trip before it
		// sends vscode:onWillUnload. This flush therefore lands while storage is
		// still open, and the workbench's later close() flushes the pending
		// inserts it accumulated. Adding a second flush on onWillShutdown would
		// not be a backstop — it cannot succeed in either workbench, by the
		// registration order described above.
		this._register(this._lifecycleService.onBeforeShutdown(() => {
			this._flushPendingThreadWrites()
		}))

		// Listen for notification action clicks (from the floating notification windows).
		// The actionId encodes the type of action: approve, reject, view. Each
		// notification is tagged with the window that showed it — only that
		// window handles the action, so multiple Void windows don't all react
		// to the same click. Actions without a windowId (undefined) are handled
		// by every window, preserving the old broadcast behavior.
		this._register(this._nativeHostService.onNotificationAction(({ windowId, actionId }) => {
			if (windowId !== undefined && windowId !== this._nativeHostService.windowId) return
			this._handleNotificationAction(actionId)
		}))

	}

	/**
	 * Handle a notification action click. The actionId encodes
	 * the action: approve:<threadId>, reject:<threadId>, or view:<threadId>.
	 */
	private _handleNotificationAction(actionId: string) {
		const parts = actionId.split(':')
		const action = parts[0]
		const threadId = parts[1]

		if (action === 'approve') {
			this._nativeHostService.dismissNotification(`approval:${threadId}`)
			this.approveLatestToolRequest(threadId)
		} else if (action === 'approve_all') {
			this._nativeHostService.dismissNotification(`approval:${threadId}`)
			this.approveAllToolRequests(threadId)
		} else if (action === 'reject') {
			this._nativeHostService.dismissNotification(`approval:${threadId}`)
			this.rejectLatestToolRequest(threadId)
		} else if (action === 'view') {
			this._hostService.focus({ force: false } as any).catch(() => { })
			void this.switchToThread(threadId)
		} else if (action === 'reply') {
			// reply:<threadId>:<encodeURIComponent'd text> — sent from the
			// notification's reply input. addUserMessageAndStreamResponse wraps
			// the agent run with _wrapRunAgentToNotify, so the next completion
			// fires its own notification.
			const replyText = decodeURIComponent(parts.slice(2).join(':')).trim()
			if (!replyText || !threadId) return
			this._nativeHostService.dismissNotification(`done:${threadId}`)
			this.addUserMessageAndStreamResponse({ userMessage: replyText, threadId })
		}
	}

	async focusCurrentChat() {
		const threadId = this.state.currentThreadId
		const thread = this.state.allThreads[threadId]
		if (!thread) return
		const s = await thread.state.mountedInfo?.whenMounted
		if (!this.isCurrentlyFocusingMessage()) {
			s?.textAreaRef.current?.focus()
		}
	}
	async blurCurrentChat() {
		const threadId = this.state.currentThreadId
		const thread = this.state.allThreads[threadId]
		if (!thread) return
		const s = await thread.state.mountedInfo?.whenMounted
		if (!this.isCurrentlyFocusingMessage()) {
			s?.textAreaRef.current?.blur()
		}
	}



	dangerousSetState = (newState: ThreadsState) => {
		this.state = newState
		this._onDidChangeCurrentThread.fire()
	}
	resetState = () => {
		// Remove all per-thread storage keys before wiping state
		for (const id of Object.keys(this.state.allThreads)) {
			this._storageService.remove(THREAD_KEY_PREFIX + id, StorageScope.APPLICATION)
			this._storageService.remove(USAGE_KEY_PREFIX + id, StorageScope.APPLICATION)
			const controller = this._messageControllerOf(id)
			void controller.delete().catch(error => console.error('[thread-reset] message delete failed:', error))
		}
		this._storageService.remove(THREAD_INDEX_KEY, StorageScope.APPLICATION)
		this._storageService.remove(THREAD_STORAGE_KEY, StorageScope.APPLICATION)
		this._pendingThreadWrites.clear()
		this._pendingUsageWrites.clear()
		this._pendingMessageKeyWrites.clear()

		this.state = {
			allThreads: {},
			currentThreadId: null as unknown as string, // see constructor
			pinnedThreadIds: [],
			currentWorkspaceUri: this.state.currentWorkspaceUri, // preserve identity across a reset
		}
		// Wipe every workspace's pin bucket on reset — `resetState` is the
		// "nuclear option" for clearing user data, scope-agnostic.
		for (const k of Object.keys(this._pinnedThreadIdsByWorkspace)) delete this._pinnedThreadIdsByWorkspace[k]
		this._loadedMessageThreadIds.clear()
		this._loadedMessageWindowThreadIds.clear()
		this._messageWindowStartByThread.clear()
		this._loadingOlderThreadIds.clear()
		this._olderPageLoads.clear()
		this._messageControllers.clear()
		this._messageControllerFormats.clear()
		this._threadLoads.clear()
		this._windowLoads.clear()
		this._storePinnedThreadIdsByWorkspace()
		this.openNewThread()
		this._onDidChangeCurrentThread.fire()
	}

	// !!! this is important for properly restoring URIs from storage
	// should probably re-use code from void/src/vs/base/common/marshalling.ts instead. but this is simple enough
	private static _storageReviver(_key: string, value: any): any {
		if (value && typeof value === 'object' && value.$mid === 1) {
			return URI.from(value);
		}
		return value;
	}

	private _convertThreadDataFromStorage(threadsStr: string): ChatThreads {
		return parseWithReviver<ChatThreads>(threadsStr, ChatThreadService._storageReviver);
	}

	private _readAllThreads(): ChatThreads | null {
		const threadsStr = this._storageService.get(THREAD_STORAGE_KEY, StorageScope.APPLICATION);
		if (!threadsStr) {
			return null
		}
		const threads = this._convertThreadDataFromStorage(threadsStr);

		return threads
	}

	// ── Per-thread storage ─────────────────────────────────────────────────
	// Each thread is stored under its own key (`void.chatThread.{id}`) so
	// that saving one thread doesn't re-serialize the entire map. A small
	// index key (`void.chatThreadIndex`) stores just the list of thread IDs.

	/**
	 * Persist a single thread. Serialization is deferred and coalesced: rapid
	 * back-to-back writes for the same thread (usage + compaction + message
	 * commit) only produce a single `JSON.stringify` call after a short delay,
	 * keeping the main thread free for rendering.
	 *
	 * Deletes are synchronous (cheap — just removing a key).
	 * Index writes for create/delete are also synchronous.
	 */
	private readonly _pendingThreadWrites = new Map<string, ThreadType>()
	private _storeThreadFlushScheduler: RunOnceScheduler | null = null

	// ── Split storage: metadata / usage / messages ────────────────────
	//
	// Each thread uses three categories of storage keys:
	//
	//   void.chatThread.<id>  — static metadata (compaction summary,
	//     title, workspace, frozen instructions, etc.). Written on user
	//     actions and compaction — never during streaming.
	//
	//   void.chatUsage.<id>   — frequently-changing stats (latestUsage,
	//     cumulativeUsage, lastModified, compactionSavedTokens). Written
	//     at ~5Hz during streaming. Always small (~200 bytes).
	//
	//   void.chatMsg.<id>.<n> — individual message at index n. Written
	//     on append (O(1)), edit (O(1)), truncate (delete removed keys).
	//     Read on load by iterating from 0 until missing key (all
	//     in-memory Map lookups — no IPC per key).
	//
	// Key wins vs old single-blob approach:
	//  - Metadata updates (~5Hz) only serialize ~200 bytes (usage stats),
	//    not the compaction summary or messages
	//  - _addMessageToThread writes one new key, not the entire array
	//  - Compaction only touches the metadata key, zero message keys

	private _pendingUsageWrites = new Map<string, object>()       // usage stats
	private _pendingMessageKeyWrites = new Map<string, ChatMessage>() // individual msg keys
	// The main-process channel that owns a log thread's file. A thread whose
	// `storeFormatVersion` is `THREAD_STORE_FORMAT_LOG` never touches
	// `_pendingMessageKeyWrites`; its messages are appended to
	// `threads/<id>/messages.jsonl` instead. See the helpers below.
	private readonly _threadStore: IChannel
	// One controller per thread owns its resident messages and serializes every read
	// and write for that thread. `state.allThreads[id].messages` is only the published
	// snapshot of the controller's last committed state.
	private readonly _messageControllers = new Map<string, ThreadMessageController>()
	// The format each controller was built for. A fixture or an explicit migration can
	// flip a thread between key-backed and log format; the controller must not keep
	// reading the store it was originally bound to.
	private readonly _messageControllerFormats = new Map<string, boolean>()
	// Log loads in flight, so two callers of `_ensureMessagesLoaded` share one read
	// rather than racing two.
	private readonly _threadLoads = new Map<string, Promise<void>>()
	// Transcript-window loads are separate from full history loads: opening a long
	// thread reads only its newest messages. See `_ensureMessageWindowLoaded`.
	private readonly _windowLoads = new Map<string, Promise<void>>()
	// The lowest durable index the UI window should include. Moving this backward is
	// how older messages are paged in, independently of the controller's resident range.
	private readonly _messageWindowStartByThread = new Map<string, number>()
	// Older-page reads in flight, so scroll events cannot queue duplicate pages.
	private readonly _loadingOlderThreadIds = new Set<string>()
	private readonly _olderPageLoads = new Map<string, Promise<boolean>>()
	// Bumped by every `switchToThread`, so a switch whose log read resolves late cannot
	// land on top of a newer one.
	private _switchGeneration = 0
	// Bumped by every Stop. A tool call that was awaiting a message commit when the
	// user stopped must not go on to set running state and execute after the abort.
	private readonly _abortGenerations = new Map<string, number>()
	// The stream-state object whose cleanup is currently in progress, so a second Stop
	// for the same run cannot run the cleanup twice.
	private readonly _abortingRuns = new Map<string, object>()
	// Tracks which threads have their messages loaded into memory.
	// At startup, only metadata is loaded for all threads; messages are
	// loaded on demand when the user switches to a thread.
	private _loadedMessageThreadIds = new Set<string>()
	// Threads whose UI window has been read (tail-only or otherwise). Separate from
	// `_loadedMessageThreadIds`, which means full history is resident for service paths.
	private _loadedMessageWindowThreadIds = new Set<string>()

	// Codespan links that failed to resolve during THIS session, per thread and
	// message. Holding them here is what stops the renderer repeating an expensive
	// lookup — every file the conversation has touched, each definition provider, and
	// sometimes a codebase search — on every remount of a message that mentions an
	// ordinary word.
	//
	// Deliberately not persisted, and deliberately keyed separately from
	// `state.linksOfMessageIdx`: a stored failure is indistinguishable from a
	// success at the call site, so persisting one kept a span dead for the life of
	// the thread even after the cause (cold language server, unready index, file not
	// yet seen) had gone. Real profiles held 43,691 such stored nulls — 64% of all
	// entries. Session-scoped, they cost one retry per launch and then heal.
	private _failedCodespanLinks = new Map<string, Map<number, Set<string>>>()

	// Record a failed codespan resolution for this session. Returns true if it was
	// newly recorded.
	private _recordFailedCodespanLink(threadId: string, messageIdx: number, codespanStr: string): boolean {
		let ofThread = this._failedCodespanLinks.get(threadId)
		if (!ofThread) { ofThread = new Map(); this._failedCodespanLinks.set(threadId, ofThread) }
		let ofMessage = ofThread.get(messageIdx)
		if (!ofMessage) { ofMessage = new Set(); ofThread.set(messageIdx, ofMessage) }
		const isNew = !ofMessage.has(codespanStr)
		ofMessage.add(codespanStr)
		return isNew
	}

	private _hasFailedCodespanLink(threadId: string, messageIdx: number, codespanStr: string): boolean {
		return this._failedCodespanLinks.get(threadId)?.get(messageIdx)?.has(codespanStr) ?? false
	}

	// Editing a message deletes it and everything after it, so failures recorded
	// against those indices describe text that no longer exists. Keeping them would
	// suppress the lookup for whatever lands at that index next.
	private _forgetFailedCodespanLinksFrom(threadId: string, fromIdx: number): void {
		const ofThread = this._failedCodespanLinks.get(threadId)
		if (!ofThread) return
		for (const idx of [...ofThread.keys()]) {
			if (idx >= fromIdx) ofThread.delete(idx)
		}
		if (ofThread.size === 0) this._failedCodespanLinks.delete(threadId)
	}

	// Which fields go in which key. Static metadata is written rarely
	// (user actions, compaction). Usage is written at ~5Hz during
	// streaming. Messages are written on append/edit/truncate.
	private static readonly _USAGE_FIELDS = new Set([
		'latestUsage', 'cumulativeUsageThisThread',
		'latestCompaction', 'cumulativeCompactionThisThread',
		'compactionSavedTokens', 'lastModified',
	])

	// Write only the usage key. Used by _setLatestUsage during streaming
	// so metadata (compaction summary, etc.) is never re-serialized.
	private _storeUsage(threadId: string, thread: ThreadType) {
		const { usage } = this._splitThreadForStorage(thread)
		this._pendingUsageWrites.set(threadId, usage)
		if (!this._storeThreadFlushScheduler) {
			this._storeThreadFlushScheduler = new RunOnceScheduler(() => this._flushPendingThreadWrites(), 500)
			this._register(this._storeThreadFlushScheduler)
		}
		if (!this._storeThreadFlushScheduler.isScheduled()) {
			this._storeThreadFlushScheduler.schedule()
		}
	}

	private _splitThreadForStorage(thread: ThreadType): { metadata: object, usage: object } {
		const metadata: Record<string, unknown> = {}
		const usage: Record<string, unknown> = {}
		for (const [key, value] of Object.entries(thread)) {
			if (key === 'messages') continue // messages live under their own keys
			if (key === 'messageWindow') continue // runtime-only transcript window
			if (key === 'title') {
				// A log thread has no message keys for the metadata-only read to scan, so
				// its label is persisted with the thread. Derived from the array whenever
				// it is resident, so editing the first message renames the tab; an
				// unloaded thread keeps the stored label. Omitted while undefined: a
				// metadata-only load holds no messages and would otherwise erase it.
				if (thread.storeFormatVersion === THREAD_STORE_FORMAT_LOG) {
					const label = this._loadedMessageThreadIds.has(thread.id)
						? ChatThreadService._titleFromMessages(thread.messages)
						: value
					if (label !== undefined) metadata[key] = label
				}
				continue
			}
			if (ChatThreadService._USAGE_FIELDS.has(key)) {
				usage[key] = value
			} else if (key === 'state') {
				// The message count is only meaningful when the messages are actually
				// in memory. A metadata-only thread carries `messages: []`, and pruning
				// against that would drop every link the thread has ever cached — so an
				// unloaded thread passes `undefined`, which disables the range check.
				const messageCount = this._loadedMessageThreadIds.has(thread.id) ? thread.messages.length : undefined
				metadata[key] = ChatThreadService._stripRuntimeState(value, messageCount)
			} else {
				metadata[key] = value
			}
		}
		return { metadata, usage }
	}

	// Fields that older builds persisted and that `ThreadType` no longer declares.
	// Removing them from the type is not enough on its own: every `_readThread`
	// return path spreads the parsed metadata into the thread, so a key left here
	// rides into memory and `_splitThreadForStorage` writes it straight back out.
	// The field is then resurrected on every write and never converges — real
	// databases showed every thread row still carrying `filesWithUserChanges`, and
	// most still carrying `state.currCheckpointIdx`, long after both left the type.
	// Dropping them at the single parse point is what makes the removal stick.
	private static _dropLegacyThreadFields(metadata: Record<string, any>): void {
		delete metadata.filesWithUserChanges // bug 11 — a Set, serialized as {}
		delete metadata.checkpoints // removed with the checkpoint feature
		if (metadata.state) {
			delete metadata.state.currCheckpointIdx // removed with the checkpoint feature
			// `mountedInfo` is live mount wiring, not data. `_stripRuntimeState`
			// keeps it off disk; dropping it here too means a loaded thread never
			// claims a `whenMounted` Promise that it does not actually have.
			delete metadata.state.mountedInfo
		}
	}

	// Stored threads accumulated failed codespan resolutions: `addCodespanLink` used
	// to persist whatever `generateCodespanLink` returned, including `null`. On the
	// way out (`_stripRuntimeState`) they are no longer written; on the way in they
	// are dropped from memory here, so a thread loaded from an older build retries
	// the lookup rather than reading the old failure back as a cached answer.
	//
	// Drops only failures — entries whose value is `null`. Out-of-range indices need
	// the message count, which is not known yet at this point (messages load later,
	// on demand); the write path handles those.
	private static _dropStoredCodespanFailures(metadata: Record<string, any>): void {
		const links = metadata.state?.linksOfMessageIdx as CodespanLinkMap | undefined
		if (!links) return
		const { links: kept, removedUnresolved } = pruneCodespanLinks(links, undefined)
		if (removedUnresolved > 0) metadata.state.linksOfMessageIdx = kept
	}

	// `state` is persisted wholesale, but `state.mountedInfo` is live wiring for
	// the mounted UI: a Promise, its resolver, and a ref. None of it is data, and
	// serializing it wrote `{"whenMounted":{},"mountedIsResolvedRef":{"current":false}}`
	// into every thread's metadata. The live object keeps the field — this only
	// shapes what is written.
	//
	// `state.linksOfMessageIdx` is a cache of resolved codespan links, and only the
	// usable entries are worth the bytes. Dropping the rest here is what stops a
	// failed resolution from becoming durable (see `addCodespanLink`), and it is what
	// reclaims entries orphaned by editing a message — 85% of the cache in a real
	// profile, 4.6 MB of 6.5 MB. Nothing is lost that cannot be recomputed.
	//
	// `messageCount` is `undefined` when the messages are not loaded; see the caller.
	private static _stripRuntimeState(state: unknown, messageCount: number | undefined): unknown {
		if (state === null || typeof state !== 'object') return state
		const persisted: Record<string, unknown> = {}
		for (const [key, value] of Object.entries(state)) {
			if (key === 'mountedInfo') continue
			if (key === 'linksOfMessageIdx') {
				persisted[key] = pruneCodespanLinks(value as CodespanLinkMap | undefined, messageCount).links
				continue
			}
			persisted[key] = value
		}
		return persisted
	}

	private _storeThread(threadId: string, thread: ThreadType | undefined, updateIndex = false) {
		if (thread === undefined) {
			this._pendingThreadWrites.delete(threadId)
			this._pendingUsageWrites.delete(threadId)
			// Remove all storage keys for this thread
			this._storageService.remove(THREAD_KEY_PREFIX + threadId, StorageScope.APPLICATION)
			this._storageService.remove(USAGE_KEY_PREFIX + threadId, StorageScope.APPLICATION)
			// Remove individual message keys (iterate until missing)
			for (let i = 0; ; i++) {
				const msgKey = MESSAGE_KEY_PREFIX + threadId + '.' + i
				if (this._storageService.get(msgKey, StorageScope.APPLICATION) === undefined) break
				this._storageService.remove(msgKey, StorageScope.APPLICATION)
			}
			// Remove legacy checkpoint keys (separate sequential range)
			for (let i = 0; ; i++) {
				const checkpointKey = CHECKPOINT_KEY_PREFIX + threadId + '.' + i
				if (this._storageService.get(checkpointKey, StorageScope.APPLICATION) === undefined) break
				this._storageService.remove(checkpointKey, StorageScope.APPLICATION)
			}
			this._writeThreadIndex({ removed: threadId })
			return
		}

		this._pendingThreadWrites.set(threadId, thread)
		if (updateIndex) this._writeThreadIndex({ added: threadId })

		if (!this._storeThreadFlushScheduler) {
			this._storeThreadFlushScheduler = new RunOnceScheduler(() => this._flushPendingThreadWrites(), 500)
			this._register(this._storeThreadFlushScheduler)
		}
		if (!this._storeThreadFlushScheduler.isScheduled()) {
			this._storeThreadFlushScheduler.schedule()
		}
	}

	// Store a thread and persist it immediately, bypassing the 500ms
	// coalescing window that _storeThread normally uses.
	//
	// Use this for writes whose loss is user-visible and unrecoverable.
	// Compaction is the canonical case: it is user-initiated, infrequent, and
	// the summarization request that produced it has already been paid for in
	// tokens. Losing the write discards that work silently — the thread comes
	// back uncompacted on the next launch while the user believes it is
	// compacted, and the context is immediately over budget again.
	//
	// Flushing here rather than waiting for shutdown hands the write to the
	// storage layer at the moment it happens instead of leaving it in this
	// service's queue until a lifecycle event fires, so it no longer depends
	// on shutdown ordering at all: the workbench's own close path persists
	// whatever storage has pending.
	//
	// This is not a synchronous write to disk. The storage layer debounces its
	// own handoff (100ms in the renderer, then again in the main process before
	// the SQLite write), so a hard kill inside that ~200ms window is still
	// lost — the same exposure every other persisted setting has. What this
	// removes is the much larger window where a completed compaction sat only
	// in memory awaiting a shutdown hook that could not persist it.
	//
	// The cost is one synchronous serialization on an action that already
	// spent seconds on an LLM request.
	private _storeThreadDurably(threadId: string, thread: ThreadType, updateIndex = false) {
		this._storeThread(threadId, thread, updateIndex)
		this._flushPendingThreadWrites()
	}

	private _isLogThread(threadId: string): boolean {
		// `state.allThreads` is the truth for a thread the UI knows about;
		// `_pendingThreadWrites` covers the gap between `_storeThread(id, thread)` and
		// the `_setState` that publishes it, which is where a duplicate or an import
		// writes its messages.
		const thread = (this.state.allThreads[threadId] ?? this._pendingThreadWrites.get(threadId)) as ThreadType | undefined
		return thread?.storeFormatVersion === THREAD_STORE_FORMAT_LOG
	}

	// ── Per-thread message controllers ─────────────────────────────────────
	//
	// Every message read and write goes through the thread's controller. The
	// service treats `thread.messages` as the published result of the last committed
	// controller state; it never edits that array directly. See
	// `common/threadMessageController.ts` for the ownership and revision rules.

	private _messageBackendFor(threadId: string): ThreadMessageBackend {
		return this._isLogThread(threadId)
			? new ThreadLogMessageBackend(this._threadStore, ChatThreadService._storageReviver)
			: this._createLegacyMessageBackend(threadId)
	}

	private _messageControllerOf(threadId: string): ThreadMessageController {
		const isLog = this._isLogThread(threadId)
		let controller = this._messageControllers.get(threadId)
		if (controller && this._messageControllerFormats.get(threadId) !== isLog) {
			this._messageControllers.delete(threadId)
			controller = undefined
		}
		if (!controller) {
			controller = new ThreadMessageController(threadId, this._messageBackendFor(threadId))
			this._messageControllers.set(threadId, controller)
			this._messageControllerFormats.set(threadId, isLog)
		}
		return controller
	}

	/** A brand-new thread has no log yet; its controller starts as a committed empty state. */
	private _createEmptyMessageController(threadId: string): ThreadMessageController {
		const isLog = this._isLogThread(threadId)
		let controller = this._messageControllers.get(threadId)
		if (!controller) {
			controller = new ThreadMessageController(threadId, this._messageBackendFor(threadId), { empty: true })
			this._messageControllers.set(threadId, controller)
			this._messageControllerFormats.set(threadId, isLog)
		}
		return controller
	}

	/**
	 * Key-backed compatibility adapter. New profiles convert these at startup, but a
	 * failed conversion must remain readable and writable. The old key layout is kept
	 * verbatim; only the serialization and revision discipline is added.
	 */
	private _createLegacyMessageBackend(threadId: string): ThreadMessageBackend {
		let revision = 0
		const service = this
		const prefix = MESSAGE_KEY_PREFIX + threadId + '.'
		const checkpointPrefix = CHECKPOINT_KEY_PREFIX + threadId + '.'
		const clearPending = (predicate: (index: number) => boolean) => {
			for (const key of [...service._pendingMessageKeyWrites.keys()]) {
				if (!key.startsWith(threadId + '.')) continue
				const index = Number(key.slice(threadId.length + 1))
				if (Number.isSafeInteger(index) && predicate(index)) service._pendingMessageKeyWrites.delete(key)
			}
		}
		const removeKeys = (predicate: (index: number) => boolean, includeCheckpoints: boolean) => {
			for (const key of service._storageService.keys(StorageScope.APPLICATION, StorageTarget.USER)) {
				const keyPrefix = key.startsWith(prefix) ? prefix : includeCheckpoints && key.startsWith(checkpointPrefix) ? checkpointPrefix : undefined
				if (!keyPrefix) continue
				const text = key.slice(keyPrefix.length)
				if (!/^\d+$/.test(text)) continue
				const index = Number(text)
				if (predicate(index)) service._storageService.remove(key, StorageScope.APPLICATION)
			}
			clearPending(predicate)
		}
		return {
			read: async (_id, request) => {
				const full = service._readThread(threadId, true)
				if (!full) return { exists: false, records: [], revision, complete: true }
				let records = full.messages.map((m, i) => ({ i, m }))
				if (request.kind === 'fromIndex') records = records.filter(r => r.i >= request.fromIndex)
				return {
					exists: true,
					records,
					revision,
					complete: request.kind === 'all' || (request.kind === 'fromIndex' && request.fromIndex === 0) || request.kind === 'tail',
					context: { compactionBoundaryIdx: full.compactionBoundaryIdx },
				}
			},
			append: async (_id, records, expectedRevision) => {
				if (expectedRevision !== undefined && expectedRevision !== revision) return { conflict: true, revision }
				for (const record of records) {
					service._storageService.store(
						prefix + record.i,
						JSON.stringify(record.m),
						StorageScope.APPLICATION,
						StorageTarget.USER,
					)
					service._pendingMessageKeyWrites.delete(threadId + '.' + record.i)
				}
				return { records: records.length, revision: ++revision }
			},
			writeAll: async (_id, messages, expectedRevision) => {
				if (expectedRevision !== undefined && expectedRevision !== revision) return { conflict: true, revision }
				removeKeys(() => true, true)
				for (let i = 0; i < messages.length; i++) {
					service._storageService.store(prefix + i, JSON.stringify(messages[i]), StorageScope.APPLICATION, StorageTarget.USER)
				}
				return { records: messages.length, revision: ++revision }
			},
			truncateFrom: async (_id, boundary, expectedRevision) => {
				if (expectedRevision !== undefined && expectedRevision !== revision) return { conflict: true, revision }
				removeKeys(index => index >= boundary, false)
				return { records: 0, revision: ++revision }
			},
			replaceFrom: async (_id, boundary, messages, expectedRevision) => {
				if (expectedRevision !== undefined && expectedRevision !== revision) return { conflict: true, revision }
				removeKeys(index => index >= boundary, false)
				for (let n = 0; n < messages.length; n++) {
					service._storageService.store(prefix + (boundary + n), JSON.stringify(messages[n]), StorageScope.APPLICATION, StorageTarget.USER)
				}
				return { records: messages.length, revision: ++revision }
			},
			deleteThread: async (_id, expectedRevision) => {
				if (expectedRevision !== undefined && expectedRevision !== revision) return { conflict: true, revision }
				removeKeys(() => true, true)
				return { revision: ++revision }
			},
		}
	}

	/**
	 * Derive the UI's bounded transcript window from the controller snapshot. The
	 * window start is remembered per thread so a full-history read for an agent turn
	 * does not silently replace a tail window with the whole transcript.
	 */
	private _messageWindowOfSnapshot(threadId: string, snapshot: ThreadMessageSnapshot): ThreadMessageWindow {
		let start = this._messageWindowStartByThread.get(threadId)
		const lastIndex = snapshot.indices[snapshot.indices.length - 1]
		if (start === undefined) {
			start = tailWindowStart(snapshot.indices, THREAD_MESSAGE_WINDOW_INITIAL_MESSAGES)
			if (snapshot.indices.length > 0) this._messageWindowStartByThread.set(threadId, start)
		} else if (lastIndex !== undefined && start > lastIndex) {
			// An edit or truncation removed the old tail. Start a fresh window at the
			// new end rather than leaving the transcript empty.
			start = tailWindowStart(snapshot.indices, THREAD_MESSAGE_WINDOW_INITIAL_MESSAGES)
			this._messageWindowStartByThread.set(threadId, start)
		}
		return computeThreadMessageWindow(
			snapshot,
			start,
			this._loadingOlderThreadIds.has(threadId),
			THREAD_MESSAGE_WINDOW_INITIAL_MESSAGES,
		)
	}

	/** Publish only a controller snapshot that a backend has acknowledged. */
	private _publishMessageSnapshot(
		threadId: string,
		snapshot: ThreadMessageSnapshot,
		opts?: { touch?: boolean, persistMetadata?: boolean, doNotRefreshMountInfo?: boolean, force?: boolean },
	) {
		const existing = this.state.allThreads[threadId]
		if (!existing || snapshot.deleted) return

		let boundaryChanged = false
		const context = snapshot.context as { compactionBoundaryIdx?: number } | undefined
		const compactionBoundaryIdx = context?.compactionBoundaryIdx
		if (compactionBoundaryIdx !== undefined && existing.compactionBoundaryIdx !== compactionBoundaryIdx) {
			boundaryChanged = true
		}
		let title: string | undefined
		// Only a load that starts at index zero can identify the conversation's
		// first user message. A tail window must not rename a thread to its newest
		// question, so partial snapshots leave the stored title alone.
		if (snapshot.loaded && snapshot.complete) {
			const derived = ChatThreadService._titleFromMessages(snapshot.messages)
			if (derived !== undefined && derived !== existing.title) title = derived
		}
		const messageWindow = this._messageWindowOfSnapshot(threadId, snapshot)
		const hasMessages = snapshot.messages.length > 0 || existing.messages.length > 0
		if (!opts?.force && !opts?.touch && !boundaryChanged && title === undefined && !hasMessages) return

		const updatedThread: ThreadType = {
			...existing,
			messages: snapshot.messages as ChatMessage[],
			messageWindow,
			...(opts?.touch ? { lastModified: new Date().toISOString() } : {}),
			...(compactionBoundaryIdx !== undefined ? { compactionBoundaryIdx } : {}),
			...(title !== undefined ? { title } : {}),
		}
		this._setState({ allThreads: { ...this.state.allThreads, [threadId]: updatedThread } }, opts?.doNotRefreshMountInfo)
		if (opts?.persistMetadata || title !== undefined || boundaryChanged) {
			this._storeThread(threadId, updatedThread)
		}
	}

	/** Run one controller operation, publishing its committed snapshot or a conflict's reconciled state. */
	private async _runMessageOperation(
		threadId: string,
		operation: (controller: ThreadMessageController) => Promise<ThreadMessageSnapshot>,
		opts?: { touch?: boolean, persistMetadata?: boolean, doNotRefreshMountInfo?: boolean, force?: boolean },
	): Promise<ThreadMessageSnapshot> {
		const controller = this._messageControllerOf(threadId)
		try {
			const snapshot = await operation(controller)
			this._publishMessageSnapshot(threadId, snapshot, opts)
			return snapshot
		}
		catch (error) {
			if (error instanceof ThreadMessageConflictError) {
				// A conflict reloads the authoritative state inside the controller. Publish
				// that reconciled snapshot before reporting the failed write.
				this._publishMessageSnapshot(threadId, error.snapshot)
			}
			throw error
		}
	}

	private async _appendMessage(threadId: string, message: ChatMessage): Promise<number> {
		const snapshot = await this._runMessageOperation(threadId, controller => controller.append(message), { touch: true, persistMetadata: true })
		return snapshot.indices[snapshot.indices.length - 1] ?? -1
	}

	private async _replaceMessageAt(threadId: string, index: number, message: ChatMessage): Promise<void> {
		await this._runMessageOperation(threadId, controller => controller.replaceAt(index, message), { touch: true, persistMetadata: true, doNotRefreshMountInfo: true })
	}

	private async _replaceMessagesFrom(threadId: string, boundary: number, messages: ChatMessage[]): Promise<void> {
		await this._runMessageOperation(threadId, controller => controller.replaceFrom(boundary, messages), { touch: true, persistMetadata: true })
	}

	private async _replaceAllMessages(threadId: string, messages: ChatMessage[]): Promise<void> {
		await this._runMessageOperation(threadId, controller => controller.replaceAll(messages), { touch: true, persistMetadata: true })
	}

	// Raw legacy-key writer retained for fixtures and direct tooling. Normal message
	// writes go through the controller; this does not update `thread.messages`.
	_storeMessageKey(threadId: string, msgIdx: number, message: ChatMessage) {
		if (this._isLogThread(threadId)) {
			const controller = this._messageControllerOf(threadId)
			void controller.replaceAt(msgIdx, message)
				.then(snapshot => this._publishMessageSnapshot(threadId, snapshot, { touch: true, persistMetadata: true }))
				.catch(error => {
					if (error instanceof ThreadMessageConflictError) this._publishMessageSnapshot(threadId, error.snapshot)
					else console.error('[thread-log] write failed:', error)
				})
			return
		}
		this._pendingMessageKeyWrites.set(threadId + '.' + msgIdx, message)
		this._scheduleThreadFlush()
	}

	private _scheduleThreadFlush() {
		if (!this._storeThreadFlushScheduler) {
			this._storeThreadFlushScheduler = new RunOnceScheduler(() => this._flushPendingThreadWrites(), 500)
			this._register(this._storeThreadFlushScheduler)
		}
		if (!this._storeThreadFlushScheduler.isScheduled()) {
			this._storeThreadFlushScheduler.schedule()
		}
	}

	private _flushPendingThreadWrites() {
		if (this._pendingThreadWrites.size === 0 && this._pendingUsageWrites.size === 0 && this._pendingMessageKeyWrites.size === 0) return

		// Split each thread into metadata + usage and write separately.
		// Usage-only writes from _storeUsage take precedence (they're
		// always more recent since they happen during streaming).
		for (const [id, thread] of this._pendingThreadWrites) {
			if (!this._pendingUsageWrites.has(id)) {
				const { metadata, usage } = this._splitThreadForStorage(thread as ThreadType)
				this._storageService.store(THREAD_KEY_PREFIX + id, JSON.stringify(metadata), StorageScope.APPLICATION, StorageTarget.USER)
				this._storageService.store(USAGE_KEY_PREFIX + id, JSON.stringify(usage), StorageScope.APPLICATION, StorageTarget.USER)
			} else {
				// Usage was written separately — only write metadata here
				const { metadata } = this._splitThreadForStorage(thread as ThreadType)
				this._storageService.store(THREAD_KEY_PREFIX + id, JSON.stringify(metadata), StorageScope.APPLICATION, StorageTarget.USER)
			}
		}

		// Flush usage-only writes (from _storeUsage during streaming)
		for (const [id, usage] of this._pendingUsageWrites) {
			this._storageService.store(USAGE_KEY_PREFIX + id, JSON.stringify(usage), StorageScope.APPLICATION, StorageTarget.USER)
		}

		// Write individual message keys
		for (const [key, message] of this._pendingMessageKeyWrites) {
			this._storageService.store(MESSAGE_KEY_PREFIX + key, JSON.stringify(message), StorageScope.APPLICATION, StorageTarget.USER)
		}

		this._pendingThreadWrites.clear()
		this._pendingUsageWrites.clear()
		this._pendingMessageKeyWrites.clear()
	}

	private _writeThreadIndex(delta?: { added?: string, removed?: string }) {
		// Read the current index from storage (not in-memory allThreads) to
		// avoid dropping threads added by other windows that this window
		// doesn't know about yet. Rebuilding from allThreads would overwrite
		// the index with this window's potentially-stale view, orphaning any
		// threads created in other windows since this window's startup.
		const indexStr = this._storageService.get(THREAD_INDEX_KEY, StorageScope.APPLICATION)
		const ids = new Set<string>(indexStr ? JSON.parse(indexStr) as string[] : [])
		if (delta?.added) ids.add(delta.added)
		if (delta?.removed) ids.delete(delta.removed)
		this._storageService.store(THREAD_INDEX_KEY, JSON.stringify([...ids]), StorageScope.APPLICATION, StorageTarget.USER)
	}

	private _readThread(threadId: string, loadMessages: boolean = true): ThreadType | undefined {
		const metadataRaw = this._storageService.get(THREAD_KEY_PREFIX + threadId, StorageScope.APPLICATION)
		if (!metadataRaw) return undefined

		const metadataParsed = parseWithReviver<any>(metadataRaw, ChatThreadService._storageReviver)
		ChatThreadService._dropLegacyThreadFields(metadataParsed)
		ChatThreadService._dropStoredCodespanFailures(metadataParsed)

		// @deprecated Migration 1: very old format has messages array inline in metadata.
		// Split into per-message keys, discarding old checkpoint data.
		// Safe to remove once all users have migrated (check: no threads with
		// inline `messages` in metadata). After removal, threads in this format
		// will return undefined and be silently dropped.
		if (metadataParsed.messages && Array.isArray(metadataParsed.messages)) {
			if (!loadMessages) {
				// Defer migration — return metadata only with empty messages.
				// Migration will run when the thread is opened via _ensureMessagesLoaded.
				const inlineMessages = metadataParsed.messages as any[]
				delete metadataParsed.messages
				const firstUserMsg = inlineMessages.find(m => m.role === 'user')
				const title = firstUserMsg?.displayContent || undefined
				const thread = { ...metadataParsed, messages: [] as ChatMessage[], title } as ThreadType
				if (!thread.state) {
					thread.state = { stagingSelections: [], focusedMessageIdx: undefined, linksOfMessageIdx: {} }
				}
				return thread
			}
			const allMessages = metadataParsed.messages as any[]
			const messages: ChatMessage[] = []
			let msgIdx = 0
			for (const msg of allMessages) {
				if (msg.role === 'checkpoint') continue // discard old checkpoint data
				this._storageService.store(MESSAGE_KEY_PREFIX + threadId + '.' + msgIdx, JSON.stringify(msg), StorageScope.APPLICATION, StorageTarget.USER)
				messages.push(msg)
				msgIdx++
			}
			delete metadataParsed.messages
			const thread = { ...metadataParsed, messages } as ThreadType
			const { metadata, usage } = this._splitThreadForStorage(thread)
			this._storageService.store(THREAD_KEY_PREFIX + threadId, JSON.stringify(metadata), StorageScope.APPLICATION, StorageTarget.USER)
			this._storageService.store(USAGE_KEY_PREFIX + threadId, JSON.stringify(usage), StorageScope.APPLICATION, StorageTarget.USER)
			if (!thread.state) {
				thread.state = { stagingSelections: [], focusedMessageIdx: undefined, linksOfMessageIdx: {} }
			}
			return thread
		}

		// Read metadata + usage
		const usageRaw = this._storageService.get(USAGE_KEY_PREFIX + threadId, StorageScope.APPLICATION)
		const usageParsed = usageRaw ? parseWithReviver<any>(usageRaw, ChatThreadService._storageReviver) : {}

		if (!loadMessages) {
			// Metadata-only load — skip message reading and migration.
			// Messages will be loaded when the thread is opened via _ensureMessagesLoaded.
			// A key-backed thread carries its label on its first message key; a log thread
			// has none, so the label is read from metadata, where the write path keeps it.
			let title: string | undefined = metadataParsed.title
			if (metadataParsed.storeFormatVersion !== THREAD_STORE_FORMAT_LOG) {
				title = undefined
				for (let i = 0; i < 5; i++) {
					const msgRaw = this._storageService.get(MESSAGE_KEY_PREFIX + threadId + '.' + i, StorageScope.APPLICATION)
					if (msgRaw === undefined) continue
					const msg = parseWithReviver<any>(msgRaw, ChatThreadService._storageReviver)
					if (msg.role === 'user' && msg.displayContent) {
						title = msg.displayContent
						break
					}
				}
			}
			const thread: ThreadType = { ...metadataParsed, ...usageParsed, messages: [] as ChatMessage[], title } as ThreadType
			if (!thread.state) {
				thread.state = { stagingSelections: [], focusedMessageIdx: undefined, linksOfMessageIdx: {} }
			}
			return thread
		}

		const messages: ChatMessage[] = []

		// @deprecated Migration 2: old per-message format. Checkpoints were
		// stored inline in void.chatMsg.* keys. Read all keys, skip gaps (from
		// old deleted messages/checkpoints) and discard old checkpoint entries,
		// compact to contiguous indices. Safe to remove once all users have
		// migrated (check: no threads with checkpoint entries in message keys).
		let writeIdx = 0
		let lastIdx = -1
		// Every key below the anchor that produces no message shifts the messages after
		// it down by one when the survivors are compacted, so the anchor must move down
		// with them. Two things produce no message: a checkpoint record, and a key that
		// was deleted. Counting only the checkpoints left one unit of drift per deleted
		// message, which pushed the message *at* the anchor out of the verbatim tail
		// without putting it in the summary either — it vanished from the prompt with no
		// error anywhere. See `test/void/compaction-gap.test.mjs`.
		let droppedBeforeBoundary = 0
		const missingBeforeBoundary: number[] = []
		const oldCompactionBoundaryIdx = metadataParsed.compactionBoundaryIdx
		// Old threads may have gaps in key indices (from previous deletes).
		// Loop up to a generous limit and skip gaps instead of breaking.
		for (let i = 0; i < 100000; i++) {
			const msgRaw = this._storageService.get(MESSAGE_KEY_PREFIX + threadId + '.' + i, StorageScope.APPLICATION)
			if (msgRaw === undefined) {
				// A gap is only distinguishable from the end of the run once `lastIdx` is
				// known, so interior ones are collected here and counted after the loop.
				if (oldCompactionBoundaryIdx !== undefined && i < oldCompactionBoundaryIdx) missingBeforeBoundary.push(i)
				continue
			}
			lastIdx = i
			const msg = parseWithReviver<any>(msgRaw, ChatThreadService._storageReviver)
			if (msg.role === 'checkpoint') {
				if (oldCompactionBoundaryIdx !== undefined && i < oldCompactionBoundaryIdx) droppedBeforeBoundary++
				continue // discard old checkpoint data
			}
			if (writeIdx !== i) {
				this._storageService.store(MESSAGE_KEY_PREFIX + threadId + '.' + writeIdx, JSON.stringify(msg), StorageScope.APPLICATION, StorageTarget.USER)
				this._storageService.remove(MESSAGE_KEY_PREFIX + threadId + '.' + i, StorageScope.APPLICATION)
			}
			messages.push(msg)
			writeIdx++
		}
		// Delete any remaining keys after compaction (writeIdx to lastIdx).
		// Don't break on undefined — compaction creates gaps where keys were
		// moved. Scan the full range to catch leftover checkpoint keys.
		for (let i = writeIdx; i <= lastIdx; i++) {
			const key = MESSAGE_KEY_PREFIX + threadId + '.' + i
			if (this._storageService.get(key, StorageScope.APPLICATION) !== undefined) {
				this._storageService.remove(key, StorageScope.APPLICATION)
			}
		}

		// Delete any legacy checkpoint keys left by a pre-removal version.
		// Retained until the message store renumbers indices (S10): these keys
		// are only still reachable because checkpoint records occupy message
		// indices, which is the shape the load loop above tolerates.
		for (let i = 0; ; i++) {
			const checkpointKey = CHECKPOINT_KEY_PREFIX + threadId + '.' + i
			if (this._storageService.get(checkpointKey, StorageScope.APPLICATION) === undefined) break
			this._storageService.remove(checkpointKey, StorageScope.APPLICATION)
		}

		// A gap at or past the last real key shifted nothing, so only interior ones count.
		// Without this the loop's trailing run of missing keys past the end of the thread
		// would be counted and the anchor driven negative.
		droppedBeforeBoundary += missingBeforeBoundary.filter(i => i < lastIdx).length

		// Remap compactionBoundaryIdx — message indices shifted during compaction, by
		// however many keys below the boundary produced no message (checkpoints removed
		// before the boundary, and deleted keys). Threads whose keys are already
		// contiguous drop nothing and are left alone.
		if (oldCompactionBoundaryIdx !== undefined && droppedBeforeBoundary > 0) {
			metadataParsed.compactionBoundaryIdx = oldCompactionBoundaryIdx - droppedBeforeBoundary
			this._storageService.store(THREAD_KEY_PREFIX + threadId, JSON.stringify(metadataParsed), StorageScope.APPLICATION, StorageTarget.USER)
		}

		// Ensure state exists (may be missing if metadata was written by
		// an earlier version that excluded it from the metadata key)
		const thread: ThreadType = { ...metadataParsed, ...usageParsed, messages } as ThreadType
		if (!thread.state) {
			thread.state = {
				stagingSelections: [],
				focusedMessageIdx: undefined,
				linksOfMessageIdx: {},
			}
		}
		return thread
	}

	/** Load messages for a thread on demand (lazy message loading).
	 *  At startup, only metadata is loaded for all threads to avoid
	 *  deserializing 25k+ messages into renderer memory. This method
	 *  is called when the user switches to a thread, loading its
	 *  messages and running any pending migration.
	 *
	 *  Asynchronous only for a log thread, whose messages are a file the main process
	 *  owns. A key-backed thread still resolves synchronously inside the call, so
	 *  `void _ensureMessagesLoaded(id)` keeps its old meaning at the call sites that
	 *  cannot wait. */
	private _ensureMessagesLoaded(threadId: string): Promise<void> {
		if (!this.state.allThreads[threadId]) return Promise.resolve()
		const controller = this._messageControllers.get(threadId)
		// A thread created in this window has no controller yet but is already known to
		// be empty. A restored thread is only "loaded" when both the service flag and the
		// controller agree; removing the flag (as the fixtures and eviction do) forces a
		// fresh read from the owning store.
		if (this._loadedMessageThreadIds.has(threadId) && (!controller || controller.snapshot().loaded)) {
			return Promise.resolve()
		}
		const inFlight = this._threadLoads.get(threadId)
		if (inFlight) return inFlight

		const load = this._loadMessages(threadId)
		const settled = load.finally(() => {
			if (this._threadLoads.get(threadId) === settled) this._threadLoads.delete(threadId)
		})
		this._threadLoads.set(threadId, settled)
		return settled
	}

	/**
	 * Make the transcript's tail window available. This is what opening a thread
	 * awaits; full history is read only when a service operation needs it (sending,
	 * editing, compaction, duplication, search_history, …) or when the reader pages
	 * past the loaded prefix.
	 */
	private _ensureMessageWindowLoaded(threadId: string): Promise<void> {
		const existing = this.state.allThreads[threadId]
		if (!existing) return Promise.resolve()
		const controller = this._messageControllers.get(threadId)
		if (this._loadedMessageWindowThreadIds.has(threadId)
			&& existing.messageWindow !== undefined
			&& (!controller || controller.snapshot().loaded)) {
			return Promise.resolve()
		}
		const inFlight = this._windowLoads.get(threadId)
		if (inFlight) return inFlight

		const load = this._loadMessageWindow(threadId)
		const settled = load.finally(() => {
			if (this._windowLoads.get(threadId) === settled) this._windowLoads.delete(threadId)
		})
		this._windowLoads.set(threadId, settled)
		return settled
	}

	private async _loadMessageWindow(threadId: string): Promise<void> {
		if (!this.state.allThreads[threadId]) return
		const controller = this._messageControllerOf(threadId)
		let snapshot = controller.snapshot()
		if (!snapshot.loaded) {
			snapshot = await controller.loadTail(THREAD_MESSAGE_WINDOW_INITIAL_MESSAGES)
		}
		// The thread can be deleted while its file is being read.
		if (!this.state.allThreads[threadId]) return
		this._loadedMessageWindowThreadIds.add(threadId)
		this._publishMessageSnapshot(threadId, snapshot, {
			force: true,
			doNotRefreshMountInfo: true,
		})
	}

	private async _loadMessages(threadId: string): Promise<void> {
		const existing = this.state.allThreads[threadId]
		if (!existing) return
		const controller = this._messageControllerOf(threadId)
		const current = controller.snapshot()
		// A fully resident controller still reloads here: callers use the full-load
		// path to pick up records written through the store, and a reload revives
		// URIs inside selections. A partial tail only needs to extend to index 0.
		const snapshot = current.loaded && current.complete && current.maxIndexKnown
			? await controller.reload()
			: await controller.ensureLoaded(0)
		// The thread can be deleted while its file is being read. Publishing it again
		// here would put a deleted thread back into memory.
		if (!this.state.allThreads[threadId]) return
		this._loadedMessageThreadIds.add(threadId)
		this._loadedMessageWindowThreadIds.add(threadId)
		if (snapshot.diagnostics && snapshot.diagnostics.gapIndices.length > 0) {
			// Repacking around a gap is the renumbering the log exists to remove, so the
			// loss is reported and the rest of the thread opens without it.
			console.error(`[thread-log] ${threadId}: missing message indices, first ${snapshot.diagnostics.gapIndices[0]}`)
		}
		// The UI's tail window is unchanged by a full read performed for an agent
		// turn; update the resident snapshot without remounting the transcript.
		this._publishMessageSnapshot(threadId, snapshot, {
			force: true,
			doNotRefreshMountInfo: true,
		})
	}

	/**
	 * Page one block of older messages into the visible window. The controller
	 * performs the actual narrowed read; this method only moves the UI's lower bound
	 * and lets React compensate the scroll position for the prepended content.
	 */
	async loadOlderMessages(threadId: string): Promise<boolean> {
		if (!this.state.allThreads[threadId]) return false
		const inFlight = this._olderPageLoads.get(threadId)
		if (inFlight) return inFlight

		const load = this._loadOlderMessages(threadId)
		const tracked = load.finally(() => {
			if (this._olderPageLoads.get(threadId) === tracked) this._olderPageLoads.delete(threadId)
		})
		this._olderPageLoads.set(threadId, tracked)
		return tracked
	}

	private async _loadOlderMessages(threadId: string): Promise<boolean> {
		await this._ensureMessageWindowLoaded(threadId)
		if (!this.state.allThreads[threadId]) return false
		const controller = this._messageControllerOf(threadId)
		const currentThread = this.state.allThreads[threadId]
		const currentWindow = currentThread?.messageWindow
		if (!currentThread || !currentWindow || !currentWindow.hasOlder || currentWindow.loadingOlder) return false
		const previousFirst = currentWindow.indices[0]
		const previousLength = currentWindow.indices.length
		let target = previousFirst === undefined
			? 0
			: olderWindowTarget(currentWindow.indices, THREAD_MESSAGE_WINDOW_PAGE_SIZE)

		this._loadingOlderThreadIds.add(threadId)
		// Publish the loading flag first so repeated scroll events see it immediately.
		this._publishMessageSnapshot(threadId, controller.snapshot(), { force: true, doNotRefreshMountInfo: true })
		let gainedOlder = false
		let finalTarget = target
		try {
			while (target !== undefined) {
				const snapshot = await controller.ensureLoaded(target)
				if (!this.state.allThreads[threadId]) return false
				const candidate = computeThreadMessageWindow(snapshot, target, true, THREAD_MESSAGE_WINDOW_INITIAL_MESSAGES)
				const candidateFirst = candidate.indices[0]
				gainedOlder = previousFirst === undefined
					? candidate.indices.length > previousLength
					: candidateFirst !== undefined && candidateFirst < previousFirst
				finalTarget = target
				if (gainedOlder || target === 0) break
				// A gap larger than one page produced no visible messages yet; keep
				// walking down until a real record or the start of the log is reached.
				target = Math.max(0, target - THREAD_MESSAGE_WINDOW_PAGE_SIZE)
			}
			if (finalTarget !== undefined) this._messageWindowStartByThread.set(threadId, finalTarget)
			return gainedOlder
		}
		finally {
			this._loadingOlderThreadIds.delete(threadId)
			if (this.state.allThreads[threadId]) {
				this._publishMessageSnapshot(threadId, controller.snapshot(), { force: true, doNotRefreshMountInfo: true })
			}
		}
	}

	/** The label a metadata-only read derives from a thread's first few messages. */
	private static _titleFromMessages(messages: readonly ChatMessage[]): string | undefined {
		for (const message of messages.slice(0, 5)) {
			if (message.role === 'user' && message.displayContent) return message.displayContent
		}
		return undefined
	}

	// ── Startup residue sweep (S10c) ────────────────────────────────────────

	/**
	 * Reclaim legacy residue for every thread, without waiting for the user to
	 * open it.
	 *
	 * The cleanup for removed features and removed fields already exists, but it
	 * sits on the read path. `_readThread` compacts checkpoint records out of the
	 * message keys and drops `filesWithUserChanges`, `state.mountedInfo` and
	 * `state.currCheckpointIdx` from the metadata it parses — and it does that
	 * work only when `loadMessages` is true, which `_ensureMessagesLoaded` passes
	 * when a thread is opened. `_readAllThreadsSplit` passes `false` for every
	 * thread at startup and takes an early return before any of it runs.
	 *
	 * So the residue survives until the user happens to visit each affected
	 * thread. Measured on a real profile: 287 checkpoint records across 23
	 * threads, in threads last opened weeks earlier. It is paid for on every
	 * launch, because `Storage.init()` pulls every key over IPC with no filter —
	 * the mechanism behind the 1.24 GB startup crash.
	 *
	 * Runs once per profile, off the startup path, and never makes a thread
	 * resident: it calls `_readThread` directly rather than through
	 * `_ensureMessagesLoaded`, so a swept thread is not added to
	 * `_loadedMessageThreadIds` and the messages it parsed are discarded.
	 */
	private _scheduleResidueSweep(): void {
		if (this._storageService.get(RESIDUE_SWEEP_KEY, StorageScope.APPLICATION) === String(RESIDUE_SWEEP_VERSION)) return
		const scheduler = new RunOnceScheduler(() => { void this._sweepLegacyResidue() }, RESIDUE_SWEEP_INITIAL_DELAY_MS)
		this._register(scheduler)
		scheduler.schedule()
	}

	private async _sweepLegacyResidue(): Promise<void> {
		// One key enumeration for the whole pass. `keys()` walks the in-memory
		// store, so asking per thread would make this quadratic in thread count.
		const allKeys = this._storageService.keys(StorageScope.APPLICATION, StorageTarget.USER)
		const messageKeysByThread = new Map<string, string[]>()
		const threadsWithCheckpointKeys = new Set<string>()
		for (const key of allKeys) {
			if (key.startsWith(MESSAGE_KEY_PREFIX)) {
				const rest = key.slice(MESSAGE_KEY_PREFIX.length)
				const dot = rest.lastIndexOf('.')
				if (dot < 0) continue
				const threadId = rest.slice(0, dot)
				const existing = messageKeysByThread.get(threadId)
				if (existing) existing.push(key)
				else messageKeysByThread.set(threadId, [key])
			} else if (key.startsWith(CHECKPOINT_KEY_PREFIX)) {
				const rest = key.slice(CHECKPOINT_KEY_PREFIX.length)
				const dot = rest.lastIndexOf('.')
				if (dot >= 0) threadsWithCheckpointKeys.add(rest.slice(0, dot))
			}
		}

		let reclaimed = false
		let deferred = false
		for (const threadId of Object.keys(this.state.allThreads)) {
			// A log thread has neither message keys to compact nor checkpoint-era gaps;
			// the residue this pass reclaims belongs to the `void.chatMsg.*` format.
			if (this._isLogThread(threadId)) continue
			const outcome = this._sweepThreadResidue(threadId, messageKeysByThread.get(threadId) ?? [], threadsWithCheckpointKeys.has(threadId))
			if (outcome === 'deferred') deferred = true
			else if (outcome === 'reclaimed') reclaimed = true
			// Yield between threads. This is a background pass and must not hold
			// the event loop while the user is working.
			await timeout(0)
		}

		if (await this._reclaimRequestLogs()) reclaimed = true

		// The stamp is written only when nothing was deferred. A deferred thread has
		// a write still queued whose persisted copy is older than memory, and
		// sweeping it now would write that stale copy back; leaving the stamp unset
		// is what makes the next launch try again.
		if (deferred) return
		this._storageService.store(RESIDUE_SWEEP_KEY, String(RESIDUE_SWEEP_VERSION), StorageScope.APPLICATION, StorageTarget.USER)

		// VACUUM only when something was actually removed. Deleting rows leaves the
		// pages free *inside* the file, so the space is not returned without this —
		// but rewriting the whole database is far too expensive to do for nothing.
		if (reclaimed) {
			try { await this._storageService.optimize(StorageScope.APPLICATION) }
			catch (e) { console.error('[residue-sweep] optimize failed:', e) }
		}
	}

	/** One thread's share of the sweep. */
	private _sweepThreadResidue(threadId: string, messageKeys: string[], hasCheckpointKeys: boolean): 'clean' | 'reclaimed' | 'deferred' {
		const metaRaw = this._storageService.get(THREAD_KEY_PREFIX + threadId, StorageScope.APPLICATION)
		const metaHasJunk = metaRaw !== undefined && (
			metaRaw.includes('filesWithUserChanges')
			|| metaRaw.includes('mountedInfo')
			|| metaRaw.includes('currCheckpointIdx')
		)
		const resident = this._loadedMessageThreadIds.has(threadId)
		// A resident thread was migrated when it was opened — `_ensureMessagesLoaded`
		// runs the same `_readThread(threadId, true)` — so only its metadata rewrite
		// can still be outstanding.
		const needsMessageMigration = !resident && (hasCheckpointKeys || this._messagesCarryCheckpoints(messageKeys))
		if (!metaHasJunk && !needsMessageMigration) return 'clean'

		// Never rewrite a thread with a write still queued. The persisted copy can
		// be older than memory inside the 500 ms coalescing window, and both
		// directions of that race lose data: a stale metadata write resurrects a
		// compaction boundary the read just corrected, and compacting from a stale
		// read drops a message that was never persisted.
		if (this._pendingThreadWrites.has(threadId) || this._pendingMessageKeyWrites.has(threadId)) return 'deferred'

		if (resident) {
			if (metaHasJunk) {
				// The thread in state is the copy `_readThread` already stripped when
				// it was parsed, so writing it back is what makes the removal stick.
				const thread = this.state.allThreads[threadId]
				if (thread) this._storeThread(threadId, thread)
			}
			return 'reclaimed'
		}

		// Use what the migration produced rather than the in-memory metadata-only
		// thread: the read remaps `compactionBoundaryIdx` past the checkpoint
		// records it dropped and persists that, and writing the in-memory copy —
		// parsed at startup, before the remap — would put the old index back.
		const migrated = this._readThread(threadId, true)
		if (!migrated) return 'clean'
		if (metaHasJunk) this._storeThread(threadId, migrated)
		// Propagate only the field the read corrected, for the same reason
		// `_ensureMessagesLoaded` does: spreading the whole read over the in-memory
		// thread would let an older persisted copy win.
		const existing = this.state.allThreads[threadId]
		if (existing && migrated.compactionBoundaryIdx !== undefined && existing.compactionBoundaryIdx !== migrated.compactionBoundaryIdx) {
			this._setState({
				allThreads: { ...this.state.allThreads, [threadId]: { ...existing, compactionBoundaryIdx: migrated.compactionBoundaryIdx } },
			})
		}
		return 'reclaimed'
	}

	/**
	 * Whether any of a thread's stored messages is a legacy checkpoint record.
	 *
	 * A substring test on the stored value rather than a parse: this runs across
	 * every message of every thread, and the value is `JSON.stringify` output, so
	 * the marker appears verbatim. Parsing here would cost far more than the sweep
	 * is worth, and the common case is a thread with no residue at all.
	 */
	private _messagesCarryCheckpoints(messageKeys: string[]): boolean {
		for (const key of messageKeys) {
			const raw = this._storageService.get(key, StorageScope.APPLICATION)
			if (raw !== undefined && raw.includes(CHECKPOINT_MESSAGE_MARKER)) return true
		}
		return false
	}

	/**
	 * Delete request logs past the retention window.
	 *
	 * Both writers — `_writeCompactionLog` and `RequestTelemetryService` — write
	 * into `voidRequestLogs/` under the **roaming** data home, which is the part of
	 * the profile that syncs between machines, and neither bounds the directory:
	 * compaction writes one full transcript per manual compaction, and the
	 * telemetry log rotates per thread rather than per directory. Nothing has ever
	 * reclaimed them (bug 19).
	 */
	private async _reclaimRequestLogs(): Promise<boolean> {
		const logDir = joinPath(this._environmentService.userRoamingDataHome, REQUEST_LOG_DIR_NAME)
		let children
		try {
			children = (await this._fileService.resolve(logDir, { resolveMetadata: true })).children ?? []
		} catch {
			return false // nothing has ever been logged in this profile
		}
		const cutoff = Date.now() - REQUEST_LOG_RETENTION_MS
		let reclaimed = false
		for (const child of children) {
			if (child.isDirectory) continue
			if (child.mtime === undefined || child.mtime > cutoff) continue
			try {
				await this._fileService.del(child.resource)
				reclaimed = true
			} catch {
				// Best-effort: a log that cannot be deleted is not a reason to leave
				// the rest of the sweep unfinished.
			}
		}
		return reclaimed
	}

	private _readAllThreadsSplit(): ChatThreads | null {
		const indexStr = this._storageService.get(THREAD_INDEX_KEY, StorageScope.APPLICATION)
		if (!indexStr) return null
		const ids: string[] = JSON.parse(indexStr)
		if (ids.length === 0) return null
		const threads: ChatThreads = {}
		for (const id of ids) {
			threads[id] = this._readThread(id, false) // metadata only — messages loaded on demand
		}
		return threads
	}

	/** @deprecated One-time migration: split the old single-blob into per-thread keys, then remove the old key.
	 * Safe to remove once all users have migrated (check: THREAD_STORAGE_KEY no longer exists in storage). */
	private _migrateToPerThreadStorage(): ChatThreads | null {
		const oldBlob = this._readAllThreads()
		if (!oldBlob) return null
		const ids = Object.keys(oldBlob).filter(id => oldBlob[id] !== undefined)
		if (ids.length === 0) return null
		for (const id of ids) {
			const thread = oldBlob[id]
			if (thread) {
				this._storageService.store(THREAD_KEY_PREFIX + id, JSON.stringify(thread), StorageScope.APPLICATION, StorageTarget.USER)
			}
		}
		this._storageService.store(THREAD_INDEX_KEY, JSON.stringify(ids), StorageScope.APPLICATION, StorageTarget.USER)
		this._storageService.remove(THREAD_STORAGE_KEY, StorageScope.APPLICATION)
		console.log(`[void] Migrated ${ids.length} threads to per-thread storage`)
		return oldBlob
	}

	/** Load threads: try per-thread first, fall back to old blob + migrate. */
	private _loadAllThreads(): ChatThreads | null {
		const split = this._readAllThreadsSplit()
		if (split) return split
		return this._migrateToPerThreadStorage()
	}

	// Phase E — per-workspace pin storage. Key = workspaceUri (real folder
	// or `.code-workspace` config path or synthetic `void-untitled-workspace://...`)
	// — same key shape as `_lastActiveThreadIdByWorkspace`. Empty string `''`
	// is the sentinel for empty-window pins so users can still maintain a
	// tab strip in folder-less windows; this bucket is shared across all
	// empty windows by design (there's no workspace identity to disambiguate).
	//
	// Source of truth lives here on the service; `state.pinnedThreadIds`
	// is just a projection of this map's current-workspace bucket and gets
	// re-derived on every mutation (see `_setPinsForCurrentWorkspace`).
	private readonly _pinnedThreadIdsByWorkspace: Record<string, string[]> = {}

	// The stored maps as this window last read or wrote them, used as the merge base
	// for the write path in `_storePinnedThreadIdsByWorkspace`. Without a base there is
	// no way to tell a bucket this window changed from one it never touched, and the
	// difference decides whether a write keeps or discards another window's change.
	private _pinsSynced: Record<string, string[]> = {}
	private _lastActiveSynced: Record<string, string> = {}

	// Storage shape v1: `string[]` (single global pin list).
	// Storage shape v2: `Record<workspaceUri, string[]>` (per-workspace).
	// Reads tolerate both shapes; v1 is migrated by distributing each pinned
	// id into its owning workspace's bucket, with unscoped pins dropped per
	// the agreed migration policy (user re-pins via history click if they
	// want them back). v1 self-heals on first interaction post-upgrade —
	// `_storePinnedThreadIdsByWorkspace` re-serializes under the v2 shape.
	//
	// `allThreads` is required for both the v1 migration (ownership lookup)
	// and the ghost-id filter applied to v2 (a pinned id whose thread was
	// deleted on another machine never makes it into the in-memory map, so
	// the tab strip can't render it). Empty buckets are dropped to keep
	// storage tidy.
	private _readPinnedThreadIdsByWorkspace(allThreads: ChatThreads): Record<string, string[]> {
		const s = this._storageService.get(PINNED_THREADS_STORAGE_KEY, StorageScope.APPLICATION);
		if (!s) return {};
		let parsed: unknown
		try { parsed = JSON.parse(s); } catch { return {}; }
		const out: Record<string, string[]> = {}
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			// v2: already the right shape.
			for (const k of Object.keys(parsed as Record<string, unknown>)) {
				const v = (parsed as Record<string, unknown>)[k]
				if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === 'string')
			}
		} else if (Array.isArray(parsed)) {
			// v1 → v2: distribute by ownership. Unscoped pins are dropped.
			for (const id of parsed) {
				if (typeof id !== 'string') continue
				const t = allThreads[id]
				if (!t || !t.workspaceUri) continue
				if (!out[t.workspaceUri]) out[t.workspaceUri] = []
				out[t.workspaceUri].push(id)
			}
			console.log('[void/chat] migrated v1 pinned-thread storage to per-workspace shape', { workspaces: Object.keys(out).length, totalPins: Object.values(out).reduce((n, a) => n + a.length, 0) })
		}
		// Filter ghosts + drop empty buckets in a single pass.
		for (const k of Object.keys(out)) {
			out[k] = out[k].filter(id => !!allThreads[id])
			if (out[k].length === 0) delete out[k]
		}
		return out
	}

	private _storePinnedThreadIdsByWorkspace() {
		// Merged against what storage holds now, not written over it. Each window keeps
		// its own buckets, so a write from one that merely rearranged *its* tab strip
		// must not revert a pin another window added to a different workspace — which is
		// what serialising this whole map did.
		const persisted = this._readPinnedMapFromStorage()
		const merged = mergeRecordWrites(persisted, this._pinsSynced, this._pinnedThreadIdsByWorkspace) as Record<string, string[]>
		this._storageService.store(
			PINNED_THREADS_STORAGE_KEY,
			JSON.stringify(merged),
			StorageScope.APPLICATION,
			StorageTarget.USER
		);
		this._pinsSynced = merged
	}

	// The stored map, unread, as this window's merge base sees it. Deliberately not
	// `_readPinnedThreadIdsByWorkspace`: that applies the ghost-id and v1-migration
	// filters, and a filtered view would make filtered-out ids look like local
	// deletions and remove them from other windows' buckets.
	private _readPinnedMapFromStorage(): Record<string, unknown> {
		const raw = this._storageService.get(PINNED_THREADS_STORAGE_KEY, StorageScope.APPLICATION)
		if (!raw) return {}
		try {
			const parsed: unknown = JSON.parse(raw)
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
		} catch { /* fall through to empty */ }
		return {}
	}

	private _readLastActiveMapFromStorage(): Record<string, unknown> {
		const raw = this._storageService.get(LAST_ACTIVE_THREAD_BY_WORKSPACE_STORAGE_KEY, StorageScope.APPLICATION)
		if (!raw) return {}
		try {
			const parsed: unknown = JSON.parse(raw)
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
		} catch { /* fall through to empty */ }
		return {}
	}

	// The sentinel key under which empty-window pins live. Empty string keeps
	// it visually distinct from any real URI (which always have a scheme).
	private _currentPinKey(): string {
		return this.state.currentWorkspaceUri ?? ''
	}

	// Single mutation entry point: updates the underlying map, reflects to
	// state.pinnedThreadIds, and persists. All pin/unpin/reorder/delete
	// paths funnel through this so the three-way consistency (map, state,
	// storage) is impossible to break. Empty buckets are pruned to match
	// the reader's empty-pruning behavior — keeps storage shape stable.
	private _setPinsForCurrentWorkspace(newPins: string[], extraStateUpdate?: Partial<ThreadsState>) {
		const key = this._currentPinKey()
		if (newPins.length === 0) delete this._pinnedThreadIdsByWorkspace[key]
		else this._pinnedThreadIdsByWorkspace[key] = newPins
		this._storePinnedThreadIdsByWorkspace()
		this._setState({ pinnedThreadIds: newPins, ...(extraStateUpdate ?? {}) })
	}

	// Phase E — persist the per-workspace "last active thread" map. Lives in
	// its own storage key (not bundled into THREAD_STORAGE_KEY) so this
	// frequently-updated tiny blob never re-serializes the full thread payload.
	private readonly _lastActiveThreadIdByWorkspace: Record<string, string> = {}
	private _readLastActiveThreadIdByWorkspace(): Record<string, string> {
		const s = this._storageService.get(LAST_ACTIVE_THREAD_BY_WORKSPACE_STORAGE_KEY, StorageScope.APPLICATION)
		if (!s) return {}
		try {
			const parsed = JSON.parse(s)
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
			// Defensive: keep only string→string entries. Storage corruption
			// (or a future shape change) should degrade to "no memory of last
			// active" rather than crash on first thread switch.
			const out: Record<string, string> = {}
			for (const [k, v] of Object.entries(parsed)) {
				if (typeof k === 'string' && typeof v === 'string') out[k] = v
			}
			return out
		} catch { return {} }
	}

	private _storeLastActiveThreadIdByWorkspace() {
		const persisted = this._readLastActiveMapFromStorage()
		const merged = mergeRecordWrites(persisted, this._lastActiveSynced, this._lastActiveThreadIdByWorkspace) as Record<string, string>
		this._storageService.store(
			LAST_ACTIVE_THREAD_BY_WORKSPACE_STORAGE_KEY,
			JSON.stringify(merged),
			StorageScope.APPLICATION,
			StorageTarget.USER
		)
		this._lastActiveSynced = merged
	}

	// Phase E — drop every `lastActive[ws]` entry that currently points at
	// `threadId`. Called from unpin / delete. Without this, the next reload
	// would re-restore the just-unpinned thread via the normalize cascade,
	// effectively making unpin a no-op ("I closed this thread but it
	// always comes back"). Particularly bad for legacy unscoped threads,
	// which pass `isThreadInWorkspaceScope` for any workspace and could
	// otherwise be resurrected by foreign-window restores too.
	private _clearLastActiveEntriesForThread(threadId: string): void {
		let changed = false
		for (const [ws, id] of Object.entries(this._lastActiveThreadIdByWorkspace)) {
			if (id === threadId) {
				delete this._lastActiveThreadIdByWorkspace[ws]
				changed = true
			}
		}
		if (changed) this._storeLastActiveThreadIdByWorkspace()
	}


	// this should be the only place this.state = ... appears besides constructor
	private _setState(state: Partial<ThreadsState>, doNotRefreshMountInfo?: boolean) {
		const previousState = this.state
		const outgoingThreadId = state.currentThreadId !== undefined && state.currentThreadId !== this.state.currentThreadId
			? this.state.currentThreadId
			: undefined

		const previousThreadId = this.state.currentThreadId
		const previousCurrentThread = this.state.allThreads[previousThreadId]

		let newState = {
			...this.state,
			...state
		}

		// The mount-info promise speaks for the current thread view's DOM. It has to be
		// replaced when that view is about to change — the current thread switched, or its
		// messages changed — and only then. Replacing it on every state write also replaced
		// the current thread object, so a message appended in a background child re-rendered
		// the visible (possibly very long) transcript; with six long-running subagents that
		// was several full transcript renders a second. Fold the fresh mount info into the
		// state about to be announced instead of writing it through a second _setState, so
		// one change is one notification and one render.
		const currentThreadId = newState.currentThreadId
		const currentThread = newState.allThreads[currentThreadId]
		const switchedThread = currentThreadId !== previousThreadId
		const currentMessagesChanged = currentThread !== undefined
			&& previousCurrentThread !== undefined
			&& currentThread !== previousCurrentThread
			&& currentThread.messages !== previousCurrentThread.messages
		if (!doNotRefreshMountInfo && currentThread
			&& (switchedThread || currentMessagesChanged || currentThread.state.mountedInfo === undefined)) {
			let whenMountedResolver: (w: WhenMounted) => void
			const whenMountedPromise = new Promise<WhenMounted>((res) => whenMountedResolver = res)
			const mountedInfo = {
				whenMounted: whenMountedPromise,
				mountedIsResolvedRef: { current: false },
				_whenMountedResolver: (w: WhenMounted) => {
					whenMountedResolver(w)
					const mountInfo = this.state.allThreads[currentThreadId]?.state.mountedInfo
					if (mountInfo) mountInfo.mountedIsResolvedRef.current = true
				},
			}
			newState = {
				...newState,
				allThreads: {
					...newState.allThreads,
					[currentThreadId]: {
						...currentThread,
						state: { ...currentThread.state, mountedInfo },
					},
				},
			}
		}

		this.state = newState

		// Switching away from a thread is the moment its *draft* has to be captured:
		// a chat that has never run (or one from before the run record existed) must
		// not keep whatever model was picked in another tab. `lastUsedModelSelection`
		// is deliberately left alone — it names what the thread ran with, and a switch
		// is not evidence of a message having run. Done after the state lands so a
		// caller-supplied `allThreads` snapshot (openNewThread) cannot overwrite the
		// write with its own copy.
		if (outgoingThreadId !== undefined) {
			this._rememberDraftModelSelectionForThread(outgoingThreadId)
			this._notifyStandbyWhenLeaving(outgoingThreadId)
		}

		// One write can change the object of several threads (or replace the whole map on
		// load). Tell per-thread listeners about exactly the threads that changed; the
		// window-wide event is for changes a listed/visible thread can see. A background
		// child's message or tool write only belongs to the parent's delegation row and
		// running chip: firing the global event for it re-rendered every subscriber of the
		// global state (the sidebar root, the thread selector, the composer) although
		// none of them reads that child. That is the six-subagent freeze. Delegation rows
		// and the chip now listen to `onDidChangeThread` / useChildThreadActivity, so
		// they still update; everything else is left untouched.
		const previousAllThreads = previousState.allThreads
		const allThreads = this.state.allThreads
		const changedThreadIds: string[] = []
		if (allThreads !== previousAllThreads) {
			for (const id of new Set([...Object.keys(previousAllThreads), ...Object.keys(allThreads)])) {
				if (previousAllThreads[id] !== allThreads[id]) changedThreadIds.push(id)
			}
		}
		for (const id of changedThreadIds) {
			this._onDidChangeThread.fire({ threadId: id })
		}
		const currentThreadIdAfter = this.state.currentThreadId
		const windowStateChanged = this.state.currentThreadId !== previousState.currentThreadId
			|| this.state.pinnedThreadIds !== previousState.pinnedThreadIds
			|| this.state.currentWorkspaceUri !== previousState.currentWorkspaceUri
		const listedThreadChanged = changedThreadIds.some(id => {
			if (id === currentThreadIdAfter) return true
			const thread = allThreads[id] ?? previousAllThreads[id]
			return !isChildThread(thread)
		})
		if (windowStateChanged || listedThreadChanged) {
			this._onDidChangeCurrentThread.fire()
		}


		// if we just switched to a thread, update its current stream state if it's not streaming to possibly streaming
		const threadId = newState.currentThreadId
		const streamState = this.streamState[threadId]
		if (streamState?.isRunning === undefined && !streamState?.error) {

			// set streamState
			const messages = newState.allThreads[threadId]?.messages
			const lastMessage = messages && messages[messages.length - 1]
			// if awaiting user but stream state doesn't indicate it (happens if restart Void)
			if (lastMessage && lastMessage.role === 'tool' && lastMessage.type === 'tool_request')
				this._setStreamState(threadId, { isRunning: 'awaiting_user', })

			// if running now but stream state doesn't indicate it (happens if restart Void), cancel that last tool
			if (lastMessage && lastMessage.role === 'tool' && lastMessage.type === 'running_now') {

				void this._updateLatestTool(threadId, { role: 'tool', type: 'rejected', content: lastMessage.content, id: lastMessage.id, rawParams: lastMessage.rawParams, rawParamsStr: lastMessage.rawParamsStr, result: null, name: lastMessage.name, params: lastMessage.params, mcpServerName: lastMessage.mcpServerName })
					.catch(error => console.error('[thread] failed to repair interrupted tool state:', error))
			}

		}
	}

	private _setStreamState(threadId: string, state: ThreadStreamState[string]) {
		// Any non-throttled state transition (tool, idle, error, undefined, etc.)
		// must supersede any pending throttled stream-text update for this thread,
		// otherwise the delayed flush could overwrite the new authoritative state.
		this._cancelPendingStreamTextUpdate(threadId)

		const prev = this.streamState[threadId]
		this.streamState[threadId] = state
		// The peek's clock: a step is 'tool' or 'LLM', and both start when the state
		// arrives. `tool` is set once per call (content updates go through the same
		// transition), so an unconditional reset there is a per-tool start; `LLM` is set
		// many times per request and only the first one after another phase is a start.
		if (state?.isRunning === 'tool') {
			this._stepStartedAtOfThreadId.set(threadId, Date.now())
		} else if (state?.isRunning === 'LLM') {
			if (prev?.isRunning !== 'LLM') this._stepStartedAtOfThreadId.set(threadId, Date.now())
		} else {
			this._stepStartedAtOfThreadId.delete(threadId)
		}
		this._onDidChangeStreamState.fire({ threadId })

		// Fire an approval notification when transitioning to 'awaiting_user',
		// but only if the user is not currently viewing this thread or the
		// window doesn't have focus. If they're on Void, they can see the
		// approval button directly — no notification needed.
		if (state?.isRunning === 'awaiting_user' && prev?.isRunning !== 'awaiting_user') {
			if (threadId !== this.state.currentThreadId || !this._hostService.hasFocus) {
				this._notifyAwaitingApproval(threadId)
			}
		}
	}

	// Per-thread coalescer for streaming-text updates. LLM chunks can arrive
	// at 30-60Hz; before this throttle, each chunk fired _onDidChangeStreamState
	// which forced a full React re-render of the assistant bubble (full marked
	// re-lex of the entire message + Monaco editor work for code blocks). That
	// saturated the renderer's main thread, causing input lag (queued Enter
	// keypresses) and visible UI freezes. We coalesce to ~5Hz here (200ms),
	// which is indistinguishable from real-time visually but bounds per-chunk
	// render cost — especially important for threads with 1000+ messages where
	// each render cycle is more expensive.
	private readonly _streamTextThrottle = new Map<string, { scheduler: RunOnceScheduler; pending: ThreadStreamState[string] | null }>()

	private _scheduleStreamTextUpdate(threadId: string, state: ThreadStreamState[string]) {
		// A late token or final callback from a cancelled request must not bring the
		// streaming state back after Stop cleared it (or after the run moved to tools).
		if (this.streamState[threadId]?.isRunning !== 'LLM') return
		let entry = this._streamTextThrottle.get(threadId)
		if (!entry) {
			const scheduler = new RunOnceScheduler(() => {
				const e = this._streamTextThrottle.get(threadId)
				if (!e || !e.pending) return
				const pending = e.pending
				e.pending = null
				this.streamState[threadId] = pending
				this._onDidChangeStreamState.fire({ threadId })
			}, 200)
			entry = { scheduler, pending: state }
			this._streamTextThrottle.set(threadId, entry)
		} else {
			entry.pending = state
		}
		if (!entry.scheduler.isScheduled()) entry.scheduler.schedule()
	}

	private _cancelPendingStreamTextUpdate(threadId: string) {
		const entry = this._streamTextThrottle.get(threadId)
		if (!entry) return
		entry.scheduler.cancel()
		entry.pending = null
	}

	// updates per-thread latest usage and re-uses the streamState emitter so existing
	// listeners (and the React mirror in services.tsx) re-read without extra plumbing.
	// Also persists on the thread so the ring shows the last-known value after a reload.
	private _setLatestUsage(threadId: string, usage: LLMUsage) {
		this.latestUsageOfThreadId[threadId] = usage

		// Cumulative = (cumulative locked-in from prior finalized requests in this
		// turn/thread) + (this request's running total). Always recompute from the
		// baseline so streaming updates (which carry the per-request running total,
		// not a delta) don't double-count.
		this.cumulativeUsageThisTurnOfThreadId[threadId] = this._addUsage(this._cumulativeThisTurnBaselineOfThreadId[threadId], usage)
		this.cumulativeUsageThisThreadOfThreadId[threadId] = this._addUsage(this._cumulativeThisThreadBaselineOfThreadId[threadId], usage)

		const thread = this.state.allThreads[threadId]
		if (thread) {
			thread.latestUsage = usage
			thread.cumulativeUsageThisThread = this.cumulativeUsageThisThreadOfThreadId[threadId]
			// Only write the usage key — don't re-serialize metadata
			// (compaction summary, title, etc.) on every stream tick.
			this._storeUsage(threadId, thread)
		}
		this._onDidChangeStreamState.fire({ threadId })
	}

	// Baseline = cumulative usage from previously-finalized requests in this
	// turn/thread. The current request's running total gets added on top in
	// `_setLatestUsage`. Moved forward by `_lockInCurrentRequestUsage` once a
	// request finishes, so the next request starts counting from where we
	// left off.
	private readonly _cumulativeThisTurnBaselineOfThreadId: { [threadId: string]: LLMUsage | undefined } = {}
	private readonly _cumulativeThisThreadBaselineOfThreadId: { [threadId: string]: LLMUsage | undefined } = {}

	// Sum two LLMUsage values. `undefined` fields stay undefined unless one of
	// the inputs has a defined value, in which case we fall back to the defined
	// side (so e.g. a request that doesn't report `cachedInputTokens` doesn't
	// erase the previously-accumulated cached count).
	private _addUsage(a: LLMUsage | undefined, b: LLMUsage | undefined): LLMUsage | undefined {
		if (!a) return b ? { ...b } : undefined
		if (!b) return { ...a }
		const add = (x: number | undefined, y: number | undefined): number | undefined => {
			if (x === undefined && y === undefined) return undefined
			return (x ?? 0) + (y ?? 0)
		}
		return {
			inputTokens: add(a.inputTokens, b.inputTokens),
			outputTokens: add(a.outputTokens, b.outputTokens),
			totalTokens: add(a.totalTokens, b.totalTokens),
			reasoningTokens: add(a.reasoningTokens, b.reasoningTokens),
			cachedInputTokens: add(a.cachedInputTokens, b.cachedInputTokens),
			// Per-request timing: carry latest (summing is nonsensical)
			ttftMs: b.ttftMs ?? a.ttftMs,
			totalMs: b.totalMs ?? a.totalMs,
			// Aggregatable counters: sum across requests
			requestCount: add(a.requestCount, b.requestCount),
			wallMs: add(a.wallMs, b.wallMs),
			ttftMsSum: add(a.ttftMsSum, b.ttftMsSum),
		}
	}

	// Roll the most recent per-request usage into the cumulative baselines so
	// the next request's running total starts from a fresh zero on top of the
	// locked-in totals. Called once per request (on `onFinalMessage`).
	private _lockInCurrentRequestUsage(threadId: string) {
		const lastUsage = this.latestUsageOfThreadId[threadId]
		if (!lastUsage) return
		this._cumulativeThisTurnBaselineOfThreadId[threadId] = this._addUsage(this._cumulativeThisTurnBaselineOfThreadId[threadId], lastUsage)
		this._cumulativeThisThreadBaselineOfThreadId[threadId] = this._addUsage(this._cumulativeThisThreadBaselineOfThreadId[threadId], lastUsage)
	}

	// Reset the "this turn" counter and its baseline. Called when a new user
	// message starts a fresh turn. Does NOT touch "this thread" — that's
	// lifetime accumulation.
	private _resetCumulativeThisTurn(threadId: string) {
		this.cumulativeUsageThisTurnOfThreadId[threadId] = undefined
		this._cumulativeThisTurnBaselineOfThreadId[threadId] = undefined
		// Mirror the reset for compaction so the tooltip's "this turn" block
		// matches the token-usage "this turn" block semantically.
		this.cumulativeCompactionThisTurnOfThreadId[threadId] = undefined
		this._onDidChangeStreamState.fire({ threadId })
	}

	// Sum two CompactionInfo values. Unlike `_addUsage` there are no optional
	// fields to reconcile — both counters are plain numbers — so we just add.
	private _addCompaction(a: CompactionInfo | undefined, b: CompactionInfo | undefined): CompactionInfo | undefined {
		if (!a) return b ? { ...b } : undefined
		if (!b) return { ...a }
		// Coerce every field through a finite-number guard before summing.
		// `?? 0` is not enough — it only traps `undefined`/`null`, but once a
		// counter has been poisoned with `NaN` (possible with older builds that
		// did `undefined + number`), that NaN gets written back to disk and the
		// next session loads it as `NaN`, for which `NaN ?? 0 === NaN`. So
		// `Number.isFinite` is the only guard that self-heals a previously
		// poisoned persisted counter on the next sum.
		const safe = (n: number | undefined) => (typeof n === 'number' && Number.isFinite(n)) ? n : 0
		const aEmTrim = safe(a.emergencyTrimmedCount)
		const bEmTrim = safe(b.emergencyTrimmedCount)
		const aEmChars = safe(a.emergencySavedChars)
		const bEmChars = safe(b.emergencySavedChars)
		const aEmTok = safe(a.emergencySavedTokens)
		const bEmTok = safe(b.emergencySavedTokens)
		const mergedEmTrim = aEmTrim + bEmTrim
		return {
			trimmedCount: safe(a.trimmedCount) + safe(b.trimmedCount),
			savedChars: safe(a.savedChars) + safe(b.savedChars),
			// Sum pre-computed savedTokens rather than re-deriving from savedChars:
			// each CompactionInfo was computed with the calibrated ratio *at the
			// time it ran*, and summing preserves that per-request accuracy.
			// Legacy undefined / NaN sides fall through to 0 here; the UI's
			// `approxTokens` fallback (savedChars/4) still renders a number
			// when the summed savedTokens genuinely underreports vs. savedChars.
			savedTokens: safe(a.savedTokens) + safe(b.savedTokens),
			...(mergedEmTrim > 0 ? {
				emergencyTrimmedCount: mergedEmTrim,
				emergencySavedChars: aEmChars + bEmChars,
				emergencySavedTokens: aEmTok + bEmTok,
			} : {}),
		}
	}

	// Called once per outbound LLM request, right after `prepareLLMChatMessages`
	// reports whether compaction fired. Unlike `_setLatestUsage` (which is
	// re-invoked every streamed token and relies on baseline subtraction),
	// compaction is a one-shot event so we can simply `latest=info` and
	// `cumulative += info`.
	//
	// When `info` is null (no compaction this request) we clear `latest…` so the
	// tooltip shows "Last request: no compaction", matching how `latestUsage`
	// reflects the most recent request rather than the last request that had
	// data. Cumulative counters keep their running totals.
	private _recordCompaction(threadId: string, info: CompactionInfo | null) {
		this.latestCompactionOfThreadId[threadId] = info ?? undefined
		if (info) {
			this.cumulativeCompactionThisTurnOfThreadId[threadId] = this._addCompaction(this.cumulativeCompactionThisTurnOfThreadId[threadId], info)
			this.cumulativeCompactionThisThreadOfThreadId[threadId] = this._addCompaction(this.cumulativeCompactionThisThreadOfThreadId[threadId], info)
		}
		const thread = this.state.allThreads[threadId]
		if (thread) {
			thread.latestCompaction = this.latestCompactionOfThreadId[threadId]
			thread.cumulativeCompactionThisThread = this.cumulativeCompactionThisThreadOfThreadId[threadId]
			this._storeThread(threadId, thread)
		}
		this._onDidChangeStreamState.fire({ threadId })
	}


	// ---------- streaming ----------



	/**
	 * The model a thread runs with.
	 *
	 * The thread owns its selection. `draftModelSelection` is what its dropdown
	 * shows and what its next message is sent with; `lastUsedModelSelection` is
	 * what its last message was sent with, and is the fallback once a send has
	 * cleared the draft. The window's Chat setting is only the default for a
	 * thread that has neither — a new chat, or one written before the record
	 * existed — so a change there cannot retarget a chat that has a model of its
	 * own, and a run resumed on a thread the user is not looking at cannot pick up
	 * the model of the one they are.
	 *
	 * Validity is checked for the same reason the switch has always checked it: a
	 * provider or model deleted since the thread last ran must not be handed to a
	 * request. Falling through to the current default is what a switch would have
	 * left in the dropdown.
	 */
	private _threadModelSelection(threadId: string | undefined): ModelSelection | null {
		const featureName: FeatureName = 'Chat'
		const fallback = this._settingsService.state.modelSelectionOfFeature[featureName] ?? null
		const thread = threadId ? this.state.allThreads[threadId] : undefined
		if (!thread) return fallback
		for (const candidate of [thread.draftModelSelection, thread.lastUsedModelSelection]) {
			if (candidate && this._isModelSelectionCurrentlyValid(candidate)) return candidate
		}
		return fallback
	}

	private _currentModelSelectionProps = (threadId?: string) => {
		// these settings should not change throughout the loop (eg anthropic breaks if you change its thinking mode and it's using tools)
		const featureName: FeatureName = 'Chat'
		const modelSelection = this._threadModelSelection(threadId)
		const modelSelectionOptions = modelSelection ? this._settingsService.state.optionsOfModelSelection[featureName][modelSelection.providerName]?.[modelSelection.modelName] : undefined
		return { modelSelection, modelSelectionOptions }
	}

	// Updates the per-thread `.voidrules` snapshot used for rule-change detection
	// on the next send. Persisted so changes made while Void is closed (or in
	// other threads) are still detected correctly when this thread resumes. No
	// state-change event — the stored value is read back on next send and never
	// affects anything currently rendered; the user-message `rulesChangedBefore`
	// flag is what drives the UI chip, and that's set when the NEXT message is
	// stored, not here.
	private _setThreadLastAppliedRules(threadId: string, rules: string) {
		const thread = this.state.allThreads[threadId]
		if (!thread) return

		// Skip the (persistent) write if unchanged. Same rationale as
		// `_setThreadModelSelectionField`: avoids rewriting the full threads
		// blob every turn when rules haven't moved.
		if (thread.lastAppliedRules === rules) return

		const updatedThread = { ...thread, lastAppliedRules: rules }
		const newThreads = { ...this.state.allThreads, [threadId]: updatedThread }
		this._storeThread(threadId, updatedThread)
		this._setState({ allThreads: newThreads })
	}

	// The combined instructions a thread should carry right now: global AI
	// instructions, `.voidrules`, `rulesPaths`, and the skills index. Frozen into the
	// thread on its first send, and rebuilt at compaction — see
	// `compactThread`'s write, which is the one moment the prefix cache can be broken
	// for free.
	private async _currentAiInstructionsOf(thread: ThreadType): Promise<string> {
		const combined = await this._convertToLLMMessagesService.getCombinedAIInstructionsAsync()
		// A child freezes its own prompt like any thread, plus the framing that tells it
		// its final message is the whole result. `newThreadObject` appends the same text
		// when it inherits a frozen parent, so a child is told once, not twice.
		return isChildThread(thread) ? withSubagentPreamble(combined, thread.alias) : combined
	}

	getAvailableRoles(): Promise<{ name: string, description: string }[]> {
		return this._convertToLLMMessagesService.listRoles()
	}

	/**
	 * Persist a thread's role selection.
	 *
	 * Nothing else has to happen for it to take effect: the persona is read fresh on
	 * every request (`prepareLLMChatMessages`), so the next message in this thread is
	 * already on the new role. Deliberately not part of the frozen instructions — a
	 * role is the one prompt input a user is expected to change mid-chat, and a
	 * compaction is not needed for it.
	 */
	setThreadRole(threadId: string, roleName: string | undefined): void {
		const thread = this.state.allThreads[threadId]
		if (!thread || thread.roleName === roleName) return
		const updated: ThreadType = roleName === undefined
			? { ...thread }
			: { ...thread, roleName }
		if (roleName === undefined) delete updated.roleName
		this._storeThread(threadId, updated)
		this._setState({ allThreads: { ...this.state.allThreads, [threadId]: updated } })
	}

	/**
	 * The mode a thread runs with — one resolution for the run, the compaction, the
	 * tool-availability check and the picker, so the four cannot disagree.
	 */
	getChatModeForThread(threadId: string | undefined): ChatMode {
		return this._chatModeOfThread(threadId)
	}

	/** Persist a thread's mode, or `undefined` to follow the window's Chat setting again. */
	setThreadChatMode(threadId: string, chatMode: ChatMode | undefined): void {
		const thread = this.state.allThreads[threadId]
		if (!thread || thread.chatMode === chatMode) return
		const updated: ThreadType = chatMode === undefined
			? { ...thread }
			: { ...thread, chatMode }
		if (chatMode === undefined) delete updated.chatMode
		this._storeThread(threadId, updated)
		this._setState({ allThreads: { ...this.state.allThreads, [threadId]: updated } })
	}

	// The thread's own mode, else the window's Chat setting; a child one rung down from
	// its parent (delegation does not inherit — §5 of the multiagent design). Taking the
	// parent's resolved mode rather than the global is what keeps a child's tool surface
	// consistent with the parent the user is looking at.
	private _chatModeOfThread(threadId: string | undefined): ChatMode {
		const { chatMode: globalChatMode } = this._settingsService.state.globalSettings
		const thread = threadId ? this.state.allThreads[threadId] : undefined
		if (!thread) return globalChatMode
		if (thread.parentThreadId === undefined) return thread.chatMode ?? globalChatMode
		const parent = this.state.allThreads[thread.parentThreadId]
		return chatModeOfChildThread(parent ? (parent.chatMode ?? globalChatMode) : globalChatMode)
	}
	private _setThreadFrozenAiInstructions(threadId: string, instructions: string) {
		const thread = this.state.allThreads[threadId]
		if (!thread) return

		const updatedThread = { ...thread, frozenAiInstructions: instructions }
		const newThreads = { ...this.state.allThreads, [threadId]: updatedThread }
		this._storeThread(threadId, updatedThread)
		this._setState({ allThreads: newThreads })
	}

	// Persists a model-selection field on the thread. Two fields carry model
	// memory; only their writers differ:
	//   - `lastUsedModelSelection` is the run record, written by the send path;
	//   - `draftModelSelection` is what the chat showed for an unsent message,
	//     written when the dropdown changes and when the user leaves the chat.
	// Writes through `_storeThread` to survive reloads. No state change event by
	// default past `_setState` — the dropdown state lives on
	// `IVoidSettingsService`, not on this service, so chat-UI listeners have
	// nothing to re-render on a write here.
	private _setThreadModelSelectionField(
		threadId: string,
		field: 'lastUsedModelSelection' | 'draftModelSelection',
		modelSelection: ModelSelection | null | undefined,
		opts: { notify?: boolean } = {}
	) {
		const thread = this.state.allThreads[threadId]
		if (!thread) return

		// Skip the (persistent) write if the stored value is already identical.
		// Without this, every user message would rewrite the whole threads blob
		// to storage for no reason.
		const prev = thread[field]
		if (
			prev && modelSelection &&
			prev.providerName === modelSelection.providerName &&
			prev.modelName === modelSelection.modelName
		) return
		if (!prev && !modelSelection) return

		const updatedThread = field === 'lastUsedModelSelection'
			? { ...thread, lastUsedModelSelection: modelSelection }
			: { ...thread, draftModelSelection: modelSelection }
		const newThreads = { ...this.state.allThreads, [threadId]: updatedThread }
		this._storeThread(threadId, updatedThread)
		// Quiet writes are the ones made on the way out of a thread: nothing that is
		// rendered depends on these fields, and notifying would fire a second
		// "current thread changed" for a switch that is already in progress.
		if (opts.notify === false) this.state = { ...this.state, allThreads: newThreads }
		else this._setState({ allThreads: newThreads })
	}

	// The run record, and only the send path writes it.
	private _setThreadLastUsedModelSelection(threadId: string, modelSelection: ModelSelection | null) {
		this._setThreadModelSelectionField(threadId, 'lastUsedModelSelection', modelSelection)
	}

	// A pick that has not been sent (or the model a run-less chat was showing).
	private _setThreadDraftModelSelection(threadId: string, modelSelection: ModelSelection | null | undefined, opts: { notify?: boolean } = {}) {
		this._setThreadModelSelectionField(threadId, 'draftModelSelection', modelSelection, opts)
	}

	/**
	 * Makes sure the outgoing thread owns the model it was showing.
	 *
	 * The value comes from the thread, not from the setting: a chat that has never
	 * run (or one written before the run record existed) resolves to the window's
	 * default, and a chat with a record keeps it. Writing the setting here instead
	 * is what let a switch plant the incoming tab's model on the outgoing one.
	 *
	 * The run record is deliberately not written — a switch is not evidence of a
	 * message having run, and #172 wrote this draft into `lastUsedModelSelection`,
	 * which made tabs show a model their last message never used.
	 */
	private _rememberDraftModelSelectionForThread(threadId: string | null | undefined): void {
		if (!threadId || !this.state.allThreads[threadId]) return
		const shown = this._threadModelSelection(threadId)
		if (!shown) return
		this._setThreadDraftModelSelection(threadId, shown, { notify: false })
	}

	// Returns true iff `sel` points at a provider+model that still exists in
	// settings AND is not currently hidden. Used to decide whether restoring a
	// thread's saved model is safe, or if we should silently fall back to the
	// current global selection (e.g. the user deleted that model in Settings
	// since the thread was last used).
	private _isModelSelectionCurrentlyValid(sel: ModelSelection): boolean {
		const providerSettings = this._settingsService.state.settingsOfProvider[sel.providerName]
		if (!providerSettings) return false
		return providerSettings.models.some(m => m.modelName === sel.modelName && !m.isHidden)
	}

	/**
	 * Resolve a `provider/model` string a parent asked a child to run on.
	 *
	 * Refused rather than ignored. A silent fallback to the parent's model is exactly the
	 * failure this argument exists to prevent, and the parent cannot see the child's requests
	 * well enough to notice it; naming what is available is what lets the next call succeed.
	 */
	private _requestedChildModel(raw: string): ModelSelection {
		const slash = raw.indexOf('/')
		const providerName = slash > 0 ? raw.slice(0, slash).trim() : ''
		const modelName = slash > 0 ? raw.slice(slash + 1).trim() : ''
		if (!providerName || !modelName) {
			throw new Error(`model must be "<provider>/<model>", e.g. "anthropic/claude-sonnet-4"; got "${raw}". ${this._availableModelList()}`)
		}
		const selection: ModelSelection = { providerName: providerName as ModelSelection['providerName'], modelName }
		if (!this._isModelSelectionCurrentlyValid(selection)) {
			throw new Error(`"${raw}" is not an available model, so the subagent was not started. ${this._availableModelList()}`)
		}
		return selection
	}

	/** The models a parent can route a child to, for an error the caller can act on. */
	private _availableModelList(): string {
		const all = Object.entries(this._settingsService.state.settingsOfProvider)
			.flatMap(([providerName, provider]) => (provider?.models ?? [])
				.filter(m => !m.isHidden)
				.map(m => `${providerName}/${m.modelName}`))
		if (all.length === 0) return 'No models are configured, so the subagent would run on nothing; ask the user to add one.'
		const shown = all.slice(0, 20).join(', ')
		return `Available models: ${shown}${all.length > 20 ? `, and ${all.length - 20} more` : ''}.`
	}

	/** Record what a child's run is sent with, so the peek can answer it after the turn. */
	private _recordChildRunModel(childThreadId: string, selection: ModelSelection): void {
		const thread = this.state.allThreads[childThreadId]
		const label = `${selection.providerName}/${selection.modelName}`
		if (!thread || thread.lastRunModel === label) return
		const updated: ThreadType = { ...thread, lastRunModel: label }
		this._setState({ allThreads: { ...this.state.allThreads, [childThreadId]: updated } })
		this._storeThread(childThreadId, updated)
	}



	/**
	 * Transitions a tool message (by id) to a new state in the thread. Before parallel tool
	 * calling this just swapped the last message, which worked because a tool was always
	 * the most recent message at every transition. With batches, tool i may be followed
	 * in the thread by pre-added tool_requests for tools i+1, i+2..., so we search by id.
	 *
	 * If no matching tool is found we append (preserves the original behavior for fresh
	 * tool_request additions by `_runToolCall`'s non-batch path). When a match exists,
	 * we preserve batchIndex/batchSize from the existing row so the UI's (i/N) prefix
	 * doesn't drop across state transitions (tool_request → running_now → success).
	 */
	private _updateLatestTool = async (threadId: string, tool: ChatMessage & { role: 'tool' }) => {
		const thread = this.state.allThreads[threadId]
		if (!thread) return
		// Updating a row in place is not a change to the transcript's mounted shape.
		// Refreshing mount info on every tool transition remounted the chat and reset its
		// scroll position; the old in-place edit deliberately skipped that refresh.
		const updatingExisting = thread.messages.some(message => message.role === 'tool' && message.id === tool.id)
		await this._runMessageOperation(
			threadId,
			controller => controller.updateLast(
				message => message.role === 'tool' && message.id === tool.id,
				// Preserve batch metadata from the pre-added row — the transitional updates
				// from `_runToolCall` don't know about batchIndex/batchSize.
				message => ({
					...(message.role === 'tool' ? { batchIndex: message.batchIndex, batchSize: message.batchSize } : {}),
					...tool,
				} as ChatMessage & { role: 'tool' }),
				tool,
			),
			{ touch: true, persistMetadata: true, doNotRefreshMountInfo: updatingExisting },
		)
	}

	/**
	 * Returns consecutive trailing `tool_request` messages in the thread — these are the
	 * not-yet-executed tools in the current batch. The user-facing "awaiting approval"
	 * tool is always the FIRST of this list (the batch processor runs them in order, so
	 * any tool before the paused one is already in a terminal state like `success`).
	 *
	 * Consecutive trailing is correct even with concurrent tool execution: tools are
	 * started/approved in order, so a `running_now` tool is always before the remaining
	 * `tool_request` tools in the message list, never between them.
	 */
	private _getPendingBatchTools = (threadId: string): (ToolMessage<ToolName> & { type: 'tool_request' })[] => {
		const messages = this.state.allThreads[threadId]?.messages ?? []
		const pending: (ToolMessage<ToolName> & { type: 'tool_request' })[] = []
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i]
			if (m.role === 'tool' && m.type === 'tool_request') pending.unshift(m)
			else break
		}
		return pending
	}

	/** After a merged edit_file tool finishes, record outcomes for its siblings. */
	private _recordMergedSiblingOutcomes(threadId: string, toolId: string) {
		const siblingIds = this._pendingMergeSiblingIds.get(toolId)
		if (!siblingIds) return
		this._pendingMergeSiblingIds.delete(toolId)
		const messages = this.state.allThreads[threadId]?.messages ?? []
		const toolMsg = messages.find(m => m.role === 'tool' && m.id === toolId)
		const succeeded = toolMsg?.role === 'tool' && toolMsg.type === 'success'
		const outcome: 'success' | string = succeeded
			? 'success'
			: (toolMsg?.role === 'tool' ? toolMsg.content : 'Merged edit_file operation failed.')
		for (const id of siblingIds) {
			this._mergedEditToolOutcomes.set(id, outcome)
		}
	}

	private async _resolvedMergedTool(threadId: string, tool: typeof this._getPendingBatchTools extends (...a: any) => (infer R)[] ? R : never): Promise<boolean> {
		const outcome = this._mergedEditToolOutcomes.get(tool.id)
		if (outcome === undefined) return false
		this._mergedEditToolOutcomes.delete(tool.id)
		if (outcome === 'success') {
			await this._updateLatestTool(threadId, {
				role: 'tool', type: 'success',
				params: { uri: URI.parse(tool.rawParams?.uri ?? ''), edits: [] } as ToolCallParams<'edit_file'>,
				result: { lintErrors: null } as any,
				name: tool.name,
				content: `Changes merged into a prior edit_file call for the same file and applied together.`,
				id: tool.id, rawParams: tool.rawParams, rawParamsStr: tool.rawParamsStr, mcpServerName: tool.mcpServerName,
			})
		} else {
			await this._updateLatestTool(threadId, {
				role: 'tool', type: 'tool_error',
				params: { uri: URI.parse(tool.rawParams?.uri ?? ''), edits: [] } as ToolCallParams<'edit_file'>,
				result: outcome,
				name: tool.name,
				content: `Changes were merged into a prior edit_file call for the same file, but it failed: ${outcome}`,
				id: tool.id, rawParams: tool.rawParams, rawParamsStr: tool.rawParamsStr, mcpServerName: tool.mcpServerName,
			})
		}
		return true
	}

	/**
	 * Starts the currently-pending tool_requests at the tail of the thread, in order.
	 * Approval-free builtin tools (when another tool follows) and auto-approved terminals
	 * fire concurrently; a tool that can write or needs approval stays awaited/serial.
	 * Each call validates, checks approval, and either starts the tool or pauses. Returns:
	 *   - 'awaiting_user' if a tool paused for approval (remaining tools stay pending)
	 *   - 'waiting_tools' if the batch is empty but background concurrent tools
	 *     are still running (nothing actionable — caller must not resume yet)
	 *   - 'interrupted' if a tool was interrupted (agent should terminate)
	 *   - 'done' if all pending tools ran to a terminal state
	 */
	private _tryDrainPendingBatch = async (threadId: string): Promise<'done' | 'awaiting_user' | 'waiting_tools' | 'interrupted'> => {
		while (true) {
			// If the stream was cleared (e.g. by abortRunning) while a tool was
			// finishing, stop processing — the caller must not continue the
			// agent loop or it will overwrite the cleared state.
			if (this.streamState[threadId] === undefined) {
				this._autoApproveRestOfBatchOfThreadId.delete(threadId)
				return 'interrupted'
			}
			const pending = this._getPendingBatchTools(threadId)
			if (pending.length === 0) {
				// Batch finished — clear the "Approve all" flag so later turns
				// ask for approval individually.
				this._autoApproveRestOfBatchOfThreadId.delete(threadId)
				// No more pending tools — if concurrent terminal tools are still
				// running, park as 'waiting_tools' so the caller doesn't resume
				// the agent prematurely. This is NOT 'awaiting_user': nothing
				// is actionable, so no approval icon/notification fires.
				// _checkAndContinueAfterConcurrentResolution (called from each
				// concurrent tool's finally block) will resume the agent when
				// all concurrent tools finish.
				if ((this._concurrentRunningCountOfThreadId.get(threadId) ?? 0) > 0)
					return 'waiting_tools'
				return 'done'
			}
			const next = pending[0]

			// If this tool was already merged into a prior tool, resolve it
			// immediately without re-running.
			if (await this._resolvedMergedTool(threadId, next)) continue

			// Merge same-file edit_file calls so all SEARCH/REPLACE blocks run
			// atomically against the original file content. Without this, the 2nd
			// edit_file would see a modified file and its SEARCH blocks would fail.
			let mergedParams = next.rawParams
			const mergedSiblingIds: string[] = []
			if (next.name === 'edit_file' && typeof next.rawParams?.edits === 'string') {
				const targetUri = next.rawParams.uri
				try {
					const firstParsed = JSON.parse(next.rawParams.edits)
					if (Array.isArray(firstParsed)) {
						let mergedEdits: unknown[] = firstParsed
						for (let i = 1; i < pending.length; i++) {
							const sib = pending[i]
							if (sib.name !== 'edit_file' || sib.rawParams?.uri !== targetUri) continue
							const sibEdits = sib.rawParams?.edits
							if (typeof sibEdits !== 'string') continue
							const sibParsed = JSON.parse(sibEdits)
							if (Array.isArray(sibParsed)) {
								mergedEdits = mergedEdits.concat(sibParsed)
								mergedSiblingIds.push(sib.id)
							}
						}
						if (mergedSiblingIds.length > 0) {
							mergedParams = { ...next.rawParams, edits: JSON.stringify(mergedEdits) }
							// Persist merged params so the approval path (which re-reads
							// rawParams from the thread message) also uses merged edits.
							next.rawParams = mergedParams
						}
					}
				} catch {
					// If edits JSON is malformed, skip merging — each call runs (and
					// fails validation) separately, same as before.
				}
			}

			// Approval-free builtin tools (read-only and delegation) are independent by
			// contract: the model batches them so they run together. When another tool
			// follows, fire this one without awaiting so a blocking tool (collect_subagent)
			// cannot hold a spawn or read behind it. A single-tool batch stays serial, which
			// keeps the ordinary tool stream state (toolInfo) for the UI and child peek.
			// Auto-approved terminal tools keep firing concurrently as before. Validation
			// is done here so invalid params fall through to _runToolCall's error handling.
			if (isABuiltinToolName(next.name)) {
				const nextApprovalType = approvalTypeOfBuiltinToolName[next.name]
				let canFireConcurrently = false
				if (nextApprovalType === undefined) {
					canFireConcurrently = pending.length > 1
				} else if (nextApprovalType === 'terminal') {
					// Effective mode = global config OR this thread's permission-mode
					// grant, whichever allows more. Terminal tools are NOT workspace-
					// scoped, so 'workspace' === 'all' here.
					const mode = effectiveAutoApproveMode('terminal', this._settingsService.state.globalSettings.autoApprove.terminal, this.state.allThreads[threadId]?.permissionMode)
					let isAutoApproved = mode === 'all' || mode === 'workspace'
					if (!isAutoApproved) {
						const terminalParams = next.params as BuiltinToolCallParams['run_command'] | BuiltinToolCallParams['run_persistent_command'] | undefined
						if (terminalParams && 'command' in terminalParams) {
							const allowlist = this._terminalToolService.getAutoApproveAllowlist()
							isAutoApproved = shouldAutoApprove(terminalParams.command, allowlist)
						}
					}
					canFireConcurrently = isAutoApproved
				}
				if (canFireConcurrently) {
					try {
						const validated = this._toolsService.validateParams[next.name](next.rawParams)
						await this._fireConcurrentTool(threadId, { ...next, params: validated })
						continue // immediately process next tool
					} catch {
						// Validation failed — fall through to serial _runToolCall
					}
				}
			}

			// If the user queued an approval while a previous tool was running,
			// skip the approval pause and run directly. The validated params are
			// already on the tool_request message (validated when the batch was
			// pre-added), so we can pass them straight through. "Approve all"
			// (from the notification) instead sets a flag that applies to every
			// remaining tool in this batch — the flag is cleared when the batch
			// finishes, so later turns still ask for approval.
			const approveRestOfBatch = this._autoApproveRestOfBatchOfThreadId.has(threadId)
			if (approveRestOfBatch || this._queuedApprovalOfThreadId.has(threadId)) {
				this._queuedApprovalOfThreadId.delete(threadId)
				const { interrupted: interruptedQ } = await this._runToolCall(
					threadId, next.name, next.id, next.mcpServerName,
					{ preapproved: true, unvalidatedToolParams: mergedParams, rawParamsStr: next.rawParamsStr, validatedParams: next.params }
				)
				if (mergedSiblingIds.length > 0) {
					this._pendingMergeSiblingIds.set(next.id, mergedSiblingIds)
				}
				if (!interruptedQ) {
					this._recordMergedSiblingOutcomes(threadId, next.id)
				}
				if (interruptedQ) {
					this._autoApproveRestOfBatchOfThreadId.delete(threadId)
					return 'interrupted'
				}
				continue
			}


			// Normal flow: validate, check approval, run or pause
			const { awaitingUserApproval, interrupted } = await this._runToolCall(
				threadId, next.name, next.id, next.mcpServerName,
				{ preapproved: false, unvalidatedToolParams: mergedParams, rawParamsStr: next.rawParamsStr }
			)

			// Track merged siblings so their outcomes can be recorded after the
			// first tool runs — whether immediately or after user approval.
			if (mergedSiblingIds.length > 0) {
				this._pendingMergeSiblingIds.set(next.id, mergedSiblingIds)
			}
			if (!awaitingUserApproval && !interrupted) {
				this._recordMergedSiblingOutcomes(threadId, next.id)
			}

			if (interrupted) {
				this._autoApproveRestOfBatchOfThreadId.delete(threadId)
				return 'interrupted'
			}
			// Keep the "Approve all" flag when pausing — remaining tools in this
			// batch are still pending and should be auto-approved when the user
			// approves the current one.
			if (awaitingUserApproval) return 'awaiting_user'
		}
	}

	approveLatestToolRequest(threadId: string) {
		this._nativeHostService.dismissNotification(`approval:${threadId}`)
		if (this._isThreadMutationBlocked(threadId, 'approveLatestToolRequest')) return
		const thread = this.state.allThreads[threadId]
		if (!thread) return // should never happen

		// Guard: only allow approval when the thread is actually awaiting user
		// input. Without this, clicking Approve while a tool is still running (the
		// next pending tool_request is already visible in the UI because all tools
		// in a batch are pre-added) would start a concurrent _runChatAgent that
		// bypasses the approval check via `preapproved: true`, causing one Approve
		// click to run multiple tools.
		if (this.streamState[threadId]?.isRunning !== 'awaiting_user') {
			// Queue the approval — the user clicked while a tool is still running
			// (e.g. during the 2s lint wait after edit_file). When the next tool
			// pauses for approval, _tryDrainPendingBatch will auto-approve it.
			this._queuedApprovalOfThreadId.add(threadId)
			return
		}

		// In batch mode multiple tool_requests can be pending at the tail of the thread —
		// the one awaiting approval is the FIRST (tools that already ran have transitioned
		// away from tool_request state). Pre-batch code grabbed messages[-1], which silently
		// breaks for batches because later not-yet-started tools are newer in the thread.
		const pending = this._getPendingBatchTools(threadId)
		if (pending.length === 0) return
		const callThisToolFirst = pending[0]

		this._wrapRunAgentToNotify(
			this._runChatAgent({ callThisToolFirst, threadId, ...this._currentModelSelectionProps(threadId) })
			, threadId
		)
	}

	/**
	 * Approve the current pending tool and auto-approve every remaining tool in
	 * the same batch (notification "Approve all"). Later turns still ask for
	 * approval individually — the flag is cleared when the batch drains.
	 */
	approveAllToolRequests(threadId: string) {
		this._nativeHostService.dismissNotification(`approval:${threadId}`)
		this._autoApproveRestOfBatchOfThreadId.add(threadId)
		// approveLatestToolRequest handles the not-yet-awaiting case (queues the
		// approval) and kicks off the agent with the first pending tool.
		this.approveLatestToolRequest(threadId)
	}

	/**
	 * Reject a pending tool request.
	 *
	 * `resumeAgent` controls what happens after the rejection:
	 *   - true  (from UI "reject" button): mark this tool + all other pending tools in
	 *           the same batch as `rejected` ("reject-all" semantic), then resume the
	 *           agent loop so the LLM sees the rejections and can react (e.g. ask the
	 *           user what to do next). This keeps the conversation alive.
	 *   - false (from abort/hard-stop path in `abortRunning`): mark rejected and stop.
	 *           The conversation terminates; no further LLM call is made.
	 *
	 * Default is true because the common case is the user clicking the UI reject button.
	 * `abortRunning` explicitly passes false.
	 */
	async rejectLatestToolRequest(threadId: string, resumeAgent: boolean = true): Promise<void> {
		this._nativeHostService.dismissNotification(`approval:${threadId}`)
		// Phase E — block user-initiated rejects on read-only foreign threads.
		// Skip the gate when called as part of `abortRunning` cleanup
		// (`resumeAgent === false`): an abort is allowed to terminate any
		// stale stream that shouldn't have been started, and the alternative
		// (leaving the run-loop alive on a thread we now refuse to mutate)
		// is worse than letting cleanup finish.
		if (resumeAgent && this._isThreadMutationBlocked(threadId, 'rejectLatestToolRequest')) return
		const thread = this.state.allThreads[threadId]
		if (!thread) return // should never happen

		// Clear any queued approval — rejecting cancels the intent to approve.
		this._queuedApprovalOfThreadId.delete(threadId)
		this._autoApproveRestOfBatchOfThreadId.delete(threadId)

		// Guard (user-initiated only): only allow rejection when the thread is
		// awaiting user input. The abort path (resumeAgent: false) is exempt so
		// it can clean up stale streams in any state.
		if (resumeAgent && this.streamState[threadId]?.isRunning !== 'awaiting_user') return

		// Reject-all semantics: if the user rejected any tool in a batch, reject all its
		// pending siblings too. Partial execution (run 1 and 2, reject 3, continue to 4)
		// is confusing — the model emitted the batch as an atomic plan, so we either run
		// it or abort it as a unit. Tools that already completed (success/tool_error)
		// retain their terminal state; only pending tool_requests are rejected.
		const pending = this._getPendingBatchTools(threadId)
		if (pending.length === 0) {
			// Fallback to legacy path: last message should be a tool in a non-terminal
			// state. Kept for safety when called from unusual contexts.
			const lastMsg = thread.messages[thread.messages.length - 1]
			if (!(lastMsg.role === 'tool' && lastMsg.type !== 'invalid_params')) return
			const { name, id, rawParams, rawParamsStr, mcpServerName, params } = lastMsg
			await this._updateLatestTool(threadId, { role: 'tool', type: 'rejected', params, name, content: this.toolErrMsgs.rejected, result: null, id, rawParams, rawParamsStr, mcpServerName })
			if (!resumeAgent) this._setStreamState(threadId, undefined)
			return
		}

		const rejectedCount = pending.length
		// Mark every pending tool in the batch as rejected. For the one the user actually
		// clicked (the first pending), use the primary rejection message. For the others
		// ("cascade rejections"), use a short explanation so the LLM can distinguish direct
		// vs. cascade rejection when composing its response.
		for (let i = 0; i < pending.length; i++) {
			const p = pending[i]
			const content = i === 0 ? this.toolErrMsgs.rejected : this.toolErrMsgs.rejectedCascade(rejectedCount)
			await this._updateLatestTool(threadId, {
				role: 'tool', type: 'rejected',
				params: p.params, name: p.name, content, result: null,
				id: p.id, rawParams: p.rawParams, rawParamsStr: p.rawParamsStr, mcpServerName: p.mcpServerName,
			})
			// Clean up any stale merge tracking for rejected tools
			this._pendingMergeSiblingIds.delete(p.id)
			this._mergedEditToolOutcomes.delete(p.id)
		}

		if (resumeAgent) {
			// Let the LLM see the rejection(s) and respond. No callThisToolFirst —
			// _runChatAgent will loop straight into a new LLM call with the rejected
			// tool results in context.
			this._wrapRunAgentToNotify(
				this._runChatAgent({ threadId, ...this._currentModelSelectionProps(threadId) })
				, threadId
			)
		} else {
			this._setStreamState(threadId, undefined)
		}
	}

	/**
	 * Approve a specific terminal tool by ID. The tool starts running
	 * immediately and concurrently with any other already-approved terminal
	 * tools — the user doesn't have to wait for one terminal to finish before
	 * approving the next. When all pending tools are resolved (approved +
	 * finished, or rejected), the agent loop resumes automatically.
	 */
	approveToolRequest(threadId: string, toolId: string) {
		if (this._isThreadMutationBlocked(threadId, 'approveToolRequest')) return
		// Only allow when awaiting user input (same guard as approveLatestToolRequest)
		if (this.streamState[threadId]?.isRunning !== 'awaiting_user') return

		const pending = this._getPendingBatchTools(threadId)
		const tool = pending.find(t => t.id === toolId)
		if (!tool) return

		void this._fireConcurrentTool(threadId, tool).catch(error => console.error('[tool] failed to start concurrent tool:', error))
		this._refreshApprovalOrParkedState(threadId, tool.id)
	}

	// After a per-tool approve/reject while concurrent tools run, the
	// 'awaiting_user' state may be stale: the approved/rejected tool is no
	// longer pending, and if nothing else needs approval the orange dot
	// would stick until the terminals finish. Recompute — genuine pending
	// approvals keep 'awaiting_user', otherwise park as 'waiting_tools'.
	// `excludeId` covers the just-approved tool: firing is fire-and-forget,
	// so its message still reads as pending synchronously after the call.
	private _refreshApprovalOrParkedState(threadId: string, excludeId?: string) {
		if (this.streamState[threadId]?.isRunning !== 'awaiting_user') return
		const stillPending = this._getPendingBatchTools(threadId)
			.filter(t => t.id !== excludeId)
		if (stillPending.length > 0) return
		if ((this._concurrentRunningCountOfThreadId.get(threadId) ?? 0) === 0) return
		this._setStreamState(threadId, { isRunning: 'waiting_tools' })
	}

	/**
	 * Fire a tool concurrently (fire-and-forget). The tool starts running
	 * immediately without blocking the batch processor — the next pending
	 * tool's approval button appears right away. Tracking via the counter +
	 * interruptor list ensures abortRunning can cancel all running tools, and
	 * the agent loop resumes only when all are resolved.
	 */
	private _fireConcurrentTool(threadId: string, tool: ToolMessage<ToolName> & { type: 'tool_request' }): Promise<void> {
		const count = (this._concurrentRunningCountOfThreadId.get(threadId) ?? 0) + 1
		this._concurrentRunningCountOfThreadId.set(threadId, count)
		return new Promise<void>(resolveReady => {
			let ready = false
			const markReady = () => {
				if (ready) return
				ready = true
				resolveReady()
			}
			void this._runConcurrentToolAndCheck(threadId, tool, markReady)
				.catch(error => {
					markReady()
					console.error('[tool] concurrent tool failed:', error)
				})
		})
	}

	/**
	 * Reject a specific terminal tool by ID. Unlike rejectLatestToolRequest
	 * (which has reject-all semantics), this rejects only the specified tool,
	 * allowing the user to reject one terminal command while approving others.
	 */
	async rejectToolRequest(threadId: string, toolId: string): Promise<void> {
		if (this._isThreadMutationBlocked(threadId, 'rejectToolRequest')) return
		if (this.streamState[threadId]?.isRunning !== 'awaiting_user') return

		const pending = this._getPendingBatchTools(threadId)
		const tool = pending.find(t => t.id === toolId)
		if (!tool) return

		await this._updateLatestTool(threadId, {
			role: 'tool', type: 'rejected',
			params: tool.params, name: tool.name,
			content: this.toolErrMsgs.rejected, result: null,
			id: tool.id, rawParams: tool.rawParams, rawParamsStr: tool.rawParamsStr,
			mcpServerName: tool.mcpServerName,
		})

		this._refreshApprovalOrParkedState(threadId)
		this._checkAndContinueAfterConcurrentResolution(threadId)
	}

	/**
	 * Runs a single concurrently-started tool, then checks whether the agent
	 * loop should resume (all tools resolved) or wait (more pending/running).
	 */
	private async _runConcurrentToolAndCheck(threadId: string, tool: ToolMessage<ToolName> & { type: 'tool_request' }, onStarted?: () => void) {
		let started = false
		const markStarted = () => {
			if (started) return
			started = true
			onStarted?.()
		}
		try {
			const { interrupted } = await this._runToolCall(
				threadId, tool.name, tool.id, tool.mcpServerName,
				{
					preapproved: true,
					unvalidatedToolParams: tool.rawParams,
					rawParamsStr: tool.rawParamsStr,
					validatedParams: tool.params,
					isConcurrent: true,
					onReady: markStarted,
					onInterruptorReady: (p) => {
						let interruptors = this._concurrentInterruptorsOfThreadId.get(threadId)
						if (!interruptors) {
							interruptors = []
							this._concurrentInterruptorsOfThreadId.set(threadId, interruptors)
						}
						interruptors.push(p)
					},
				}
			)
			if (interrupted) {
				await this._updateLatestTool(threadId, {
					role: 'tool', type: 'rejected', name: tool.name, params: tool.params,
					content: this.toolErrMsgs.interrupted, result: null,
					id: tool.id, rawParams: tool.rawParams, rawParamsStr: tool.rawParamsStr,
					mcpServerName: tool.mcpServerName,
				})
			}
		} finally {
			// An early return (a tool that could not start at all) still has to release
			// the batch loop, which waits only for the running-row transition.
			markStarted()
			// Decrement the concurrent running counter
			const count = (this._concurrentRunningCountOfThreadId.get(threadId) ?? 1) - 1
			if (count > 0) {
				this._concurrentRunningCountOfThreadId.set(threadId, count)
			} else {
				this._concurrentRunningCountOfThreadId.delete(threadId)
				this._concurrentInterruptorsOfThreadId.delete(threadId)
			}
			this._checkAndContinueAfterConcurrentResolution(threadId)
		}
	}

	/**
	 * Called after a concurrent tool finishes or a per-tool rejection. Decides
	 * whether to resume the agent loop (all tools resolved), keep waiting
	 * (more pending tools), or do nothing (agent already running or aborted).
	 */
	private _checkAndContinueAfterConcurrentResolution(threadId: string) {
		// Still have concurrent tools running — wait for them
		const runningCount = this._concurrentRunningCountOfThreadId.get(threadId) ?? 0
		if (runningCount > 0) return

		// Already started resuming — don't double-resume
		if (this._concurrentResumeStartedOfThreadId.has(threadId)) return

		// Don't resume if the stream was cleared (aborted)
		if (this.streamState[threadId] === undefined) return

		// If an agent loop is already actively running (LLM streaming or a
		// non-concurrent tool executing), let it handle the rest. We DON'T check
		// for 'idle' here because 'idle' is a transient decorative state set by
		// _runChatAgent between operations — checking it would cause a race where
		// a concurrent tool finishing during an idle window prevents the agent
		// from ever resuming.
		const isRunning = this.streamState[threadId]?.isRunning
		if (isRunning === 'LLM' || isRunning === 'tool') return

		// Drain any remaining pending tools instead of blindly setting 'awaiting_user'.
		// When a terminal tool was approved via approveToolRequest (concurrent path),
		// non-terminal siblings like read_file are still pre-added as tool_request but
		// have never been processed. They don't need approval and should run automatically.
		// _tryDrainPendingBatch runs them and only pauses if a tool genuinely requires
		// user approval.
		this._concurrentResumeStartedOfThreadId.add(threadId)
		this._wrapRunAgentToNotify(
			(async () => {
				const drainRes = await this._tryDrainPendingBatch(threadId)
				if (drainRes === 'interrupted') {
					this._setStreamState(threadId, undefined)
					return
				}
			if (drainRes === 'awaiting_user') {
				this._setStreamState(threadId, { isRunning: 'awaiting_user' })
				return
			}
			if (drainRes === 'waiting_tools') {
				this._setStreamState(threadId, { isRunning: 'waiting_tools' })
				return
			}
			// drainRes === 'done': all tools resolved — resume the agent loop.
			// But bail if the stream was cleared (e.g. by abortRunning) while
			// we were draining. Without this, _runChatAgent would set the
			// state back to 'idle'/'LLM', undoing the abort.
			if (this.streamState[threadId] === undefined) return
			await this._runChatAgent({ threadId, ...this._currentModelSelectionProps(threadId) })
			})().finally(() => { this._concurrentResumeStartedOfThreadId.delete(threadId) }),
			threadId
		)
	}

	/**
	 * Wait for all concurrent tools to finish. Used when resuming the
	 * agent loop (e.g. after rejection) to ensure concurrent tool results are
	 * in the message history before sending a new LLM request. Polls the
	 * counter at 50ms intervals — tools take at least milliseconds and can
	 * take long, so this granularity is more than sufficient. Bails early if
	 * the thread is aborted (stream state becomes undefined).
	 */
	private async _waitForConcurrentTools(threadId: string) {
		while ((this._concurrentRunningCountOfThreadId.get(threadId) ?? 0) > 0) {
			await timeout(50)
			if (this.streamState[threadId]?.isRunning === undefined) return
		}
	}

	/**
	 * Interrupts all concurrently running tools. Called from abortRunning so
	 * the user's Stop action cancels every tool still running in the batch.
	 */
	private async _interruptConcurrentTools(threadId: string) {
		const interruptors = this._concurrentInterruptorsOfThreadId.get(threadId)
		if (!interruptors || interruptors.length === 0) return
		const fns = await Promise.all(interruptors)
		for (const fn of fns) fn()
		this._concurrentInterruptorsOfThreadId.delete(threadId)
		this._concurrentRunningCountOfThreadId.delete(threadId)
		this._concurrentResumeStartedOfThreadId.delete(threadId)
		this._queuedApprovalOfThreadId.delete(threadId)
		this._autoApproveRestOfBatchOfThreadId.delete(threadId)
	}

	private _computeMCPServerOfToolName = (toolName: string) => {
		return this._mcpService.getMCPTools()?.find(t => t.name === toolName)?.mcpServerName
	}

	async abortRunning(threadId: string) {
		const thread = this.state.allThreads[threadId]
		if (!thread) return // should never happen

		this._abortGenerations.set(threadId, (this._abortGenerations.get(threadId) ?? 0) + 1)

		// Clear any queued approval on abort.
		this._queuedApprovalOfThreadId.delete(threadId)
		this._autoApproveRestOfBatchOfThreadId.delete(threadId)

		const running = this.streamState[threadId]
		if (!running) return
		// A second Stop while the first is still awaiting persistence is a no-op.
		if (this._abortingRuns.get(threadId) === running) return
		this._abortingRuns.set(threadId, running)

		// Take every value the cleanup needs before the state can change. For an LLM run
		// the stream state is cleared first: a late `onFinalMessage` checks that state
		// before appending, so clearing after the write would let both the final message
		// and this interrupted one land. Tool runs keep their state until the rejected
		// row is committed so message publication cannot auto-repair it into a new
		// `awaiting_user`/`running_now` state.
		const llmStop = running.isRunning === 'LLM'
		const llmInfo = running.isRunning === 'LLM' && !running.compacting
			? {
				displayContentSoFar: running.llmInfo.displayContentSoFar,
				reasoningSoFar: running.llmInfo.reasoningSoFar,
				toolCallsSoFar: [...running.llmInfo.toolCallsSoFar],
			}
			: undefined
		const toolInfo = running.isRunning === 'tool' ? { ...running.toolInfo } : undefined
		const interrupt = running.interrupt
		const stopEffects = async () => {
			if (interrupt === undefined || interrupt === 'not_needed') return
			const fn = await interrupt
			if (typeof fn === 'function') fn()
		}

		if (llmStop) this._setStreamState(threadId, undefined)

		try {
			// add assistant message — unless this 'LLM' state is a compaction, which
			// streams nothing into the conversation. Stopping a compaction must leave
			// the thread exactly as it was, not an empty assistant bubble.
			if (llmInfo) {
				// Stop the provider before persisting, so a chunk arriving during the write
				// cannot schedule the streaming state back on after it was cleared.
				await stopEffects()
				await this._addMessageToThread(threadId, { role: 'assistant', displayContent: llmInfo.displayContentSoFar, reasoning: llmInfo.reasoningSoFar, anthropicReasoning: null })
				// For each partially-streamed tool call interrupted mid-flight, add a decorative
				// "interrupted_streaming_tool" marker. Pre-batch this only handled one tool;
				// now we iterate the full list so the UI shows all tools the model was planning.
				for (const tc of llmInfo.toolCallsSoFar) {
					await this._addMessageToThread(threadId, { role: 'interrupted_streaming_tool', name: tc.name, mcpServerName: this._computeMCPServerOfToolName(tc.name) })
				}
			}
			// add tool that's running
			else if (toolInfo) {
				const { toolName, toolParams, id, content: content_, rawParams, rawParamsStr, mcpServerName } = toolInfo
				const content = content_ || this.toolErrMsgs.interrupted
				await this._updateLatestTool(threadId, { role: 'tool', name: toolName, params: toolParams, id, content, rawParams, rawParamsStr, type: 'rejected', result: null, mcpServerName })
				// A concurrent sibling may still be running while a serial tool holds
				// the tool state. Stop cancels it too rather than leaving it in flight.
				await this._interruptConcurrentTools(threadId)
				await stopEffects()
			}
			// reject the tool for the user if relevant. `resumeAgent: false` — abortRunning is
			// a hard stop from the user; we don't want to restart the LLM loop with rejection
			// feedback (which is what the normal reject-button path does).
			else if (running.isRunning === 'awaiting_user') {
				// Interrupt any concurrently running tools before rejecting pending
				// ones — otherwise they'd keep running in the background.
				await this._interruptConcurrentTools(threadId)
				await this.rejectLatestToolRequest(threadId, false)
			}
			else if (running.isRunning === 'waiting_tools') {
				// Parked on background tools with nothing pending approval —
				// stop the tools and clear. The generic tail below resets state.
				await this._interruptConcurrentTools(threadId)
				await stopEffects()
			}
			else {
				// idle or a compaction LLM: still cancel any effects.
				await stopEffects()
			}
		} finally {
			// `rejectLatestToolRequest` already cleared an approval state; an LLM run was
			// cleared before the write. Only clear a state that is still the one this
			// abort captured, so a newly started run is never cancelled by the old cleanup.
			if (!llmStop && this.streamState[threadId] === running) {
				this._setStreamState(threadId, undefined)
			}
			if (this._abortingRuns.get(threadId) === running) this._abortingRuns.delete(threadId)
		}
	}



	private readonly toolErrMsgs = {
		// Phrased to discourage the model from immediately retrying the same tool. "Rejected"
		// alone tends to trigger LLMs into "let me try again" behavior, which wastes tokens
		// and annoys the user. Framing it as a signal to pause and consult the user breaks
		// that pattern.
		rejected: 'The user rejected this tool call. Do not retry the same action. Acknowledge the rejection, ask the user what they want you to do differently, or propose an alternative approach.',
		// Used for the "cascade" rejections when the user rejects one tool in a multi-tool
		// batch and reject-all semantics propagates the rejection to its siblings. Tells
		// the model that not running the rest was a side effect of one rejection, not a
		// per-tool decision, so it doesn't over-apologize for each.
		rejectedCascade: (batchSize: number) => `The user rejected the tool batch (${batchSize} tools). This specific tool was skipped as part of that rejection, not individually rejected. See the primary rejection for the user's reasoning.`,
		interrupted: 'Tool call was interrupted by the user.',
		errWhenStringifying: (error: any) => `Tool call succeeded, but there was an error stringifying the output.\n${getErrorMessage(error)}`
	}


	// private readonly _currentlyRunningToolInterruptor: { [threadId: string]: (() => void) | undefined } = {}


	// returns true when the tool call is waiting for user approval
	private _runToolCall = async (
		threadId: string,
		toolName: ToolName,
		toolId: string,
		mcpServerName: string | undefined,
		opts: ({ preapproved: true, unvalidatedToolParams: RawToolParamsObj, validatedParams: ToolCallParams<ToolName>, rawParamsStr?: string } | { preapproved: false, unvalidatedToolParams: RawToolParamsObj, rawParamsStr?: string }) & { isConcurrent?: boolean, onInterruptorReady?: (p: Promise<() => void>) => void, onReady?: () => void },
	): Promise<{ awaitingUserApproval?: boolean, interrupted?: boolean }> => {
		// Carry the model's original serialized arguments string (when available) into
		// every tool message we persist. This lets the replay path send byte-identical
		// tool_calls back to the provider, preserving the prefix cache across turns.
		const rawParamsStr = opts.rawParamsStr
		// Stop bumps this per-thread generation. The row transitions below await the
		// controller, so a Stop can land between the transition and the tool starting;
		// these checks keep an aborted call from installing running state or executing.
		const abortGeneration = this._abortGenerations.get(threadId) ?? 0
		const wasStopped = () => (this._abortGenerations.get(threadId) ?? 0) !== abortGeneration

		// compute these below
		let toolParams: ToolCallParams<ToolName>
		let toolResult: ToolResult<ToolName>
		let toolResultStr: string

		// Check if it's a built-in tool
		const isBuiltInTool = isABuiltinToolName(toolName)

		// Early-reject unknown tool names. Without this, any non-builtin name was
		// silently classified as MCP further down, surfaced to the user as a "Call MCP"
		// approval dialog, and only failed *after* approval with "MCP tool X not found".
		// Models occasionally hallucinate tool names — especially DeepSeek thinking on
		// off-topic / gibberish input, or models that were trained against a different
		// tool set (e.g. Cursor's `codebase_search`) — and the old flow forced the user
		// to click "approve" on a call that was guaranteed to fail.
		//
		// Reject here means: no approval prompt, immediate `tool_error` row in the UI,
		// and a structured message back to the LLM listing the names it should use.
		// The LLM sees this as a normal tool error on its next turn and self-corrects.
		// A mode's tool set is its schema, and the schema is what a compliant provider is
		// offered - but a model can still emit a name it read somewhere: the system prompt used
		// to name every delegation tool in every mode, and a model on the XML path has no schema
		// to stop it. Capability has to be enforced where the call runs, not only where it is
		// advertised, or a tool that was only ever mentioned becomes a tool that works.
		const callMode = this._chatModeOfThread(threadId)
		if (isBuiltInTool && !isToolAvailableInChatMode(toolName, callMode)) {
			const availableForMode = builtinToolNames
				.filter(n => isToolAvailableInChatMode(n, callMode))
				.map(n => `\`${n}\``)
				.join(', ')
			// A child lacks the delegation tools because delegation is one level deep, and that is
			// the reason worth telling it: switching modes would not help, doing the work in its
			// own thread would.
			const errorMessage = this.state.allThreads[threadId]?.parentThreadId !== undefined && delegationToolNames.has(toolName)
				? 'A subagent cannot create subagents. This delegation is one level deep, so do the work in this thread instead of delegating it further.'
				: `\`${toolName}\` is not available in ${callMode} mode, so it was not run. This thread's valid tool names are: ${availableForMode}. Continue without it, or tell the user what you need done so they can switch modes.`
			await this._updateLatestTool(threadId, { role: 'tool', type: 'tool_error', params: opts.preapproved ? opts.validatedParams : opts.unvalidatedToolParams, result: errorMessage, name: toolName, content: errorMessage, id: toolId, rawParams: opts.unvalidatedToolParams, rawParamsStr, mcpServerName })
			return {}
		}

		const knownMcpToolNames = !isBuiltInTool ? (this._mcpService.getMCPTools()?.map(t => t.name) ?? []) : []
		const isKnownMcpTool = !isBuiltInTool && knownMcpToolNames.includes(toolName)
		if (!isBuiltInTool && !isKnownMcpTool) {
			const validNames = [...builtinToolNames, ...knownMcpToolNames]
			const errorMessage = `Unknown tool: \`${toolName}\`. This tool is not available in this workspace and will not be retried. Valid tool names are: ${validNames.map(n => `\`${n}\``).join(', ') || '(none)'}. Continue without calling tools, or use one of the valid names above.`
			await this._updateLatestTool(threadId, { role: 'tool', type: 'tool_error', params: opts.preapproved ? opts.validatedParams : opts.unvalidatedToolParams, result: errorMessage, name: toolName, content: errorMessage, id: toolId, rawParams: opts.unvalidatedToolParams, rawParamsStr, mcpServerName })
			this._requestTelemetryService.logTool({
				phase: 'tool',
				t: new Date().toISOString(),
				rid: this._telemetryRidByThread.get(threadId),
				tid: threadId,
				name: toolName,
				status: 'error',
				paramsLen: typeof rawParamsStr === 'string'
					? rawParamsStr.length
					: (() => { try { return JSON.stringify(opts.unvalidatedToolParams ?? {}).length } catch { return 0 } })(),
				resultLen: errorMessage.length,
				durMs: 0,
				mcp: undefined,
			})
			return {}
		}

		// Per-tool telemetry scaffolding. Start-ms is wall-clock at entry so `durMs`
		// covers validation + approval wait + execution + stringification — the full
		// cost of the tool as the user experiences it. `rid` is pulled from the
		// thread-keyed map populated right after `prepareLLMChatMessages` returns.
		const telemetryToolStartMs = Date.now()
		const telemetryRid = this._telemetryRidByThread.get(threadId)
		const telemetryParamsLen = typeof rawParamsStr === 'string'
			? rawParamsStr.length
			: (() => { try { return JSON.stringify(opts.unvalidatedToolParams ?? {}).length } catch { return 0 } })()
		const logToolTelemetry = (status: 'ok' | 'error' | 'invalid_params' | 'interrupted', resultLen?: number, errorReason?: string) => {
			this._requestTelemetryService.logTool({
				phase: 'tool',
				t: new Date().toISOString(),
				rid: telemetryRid,
				tid: threadId,
				name: toolName,
				status,
				errorReason,
				paramsLen: telemetryParamsLen,
				resultLen,
				durMs: Date.now() - telemetryToolStartMs,
				mcp: !isBuiltInTool || undefined,
			})
		}


		if (!opts.preapproved) { // skip this if pre-approved
			// 1. validate tool params
			try {
				if (isBuiltInTool) {
					const params = this._toolsService.validateParams[toolName](opts.unvalidatedToolParams)
					toolParams = params
				}
				else {
					toolParams = opts.unvalidatedToolParams
				}
			}
			catch (error) {
				const errorMessage = getErrorMessage(error)
				// Use _updateLatestTool (not _addMessageToThread) so that when this tool was
				// pre-added as a `tool_request` by the batch processor, we transition that
				// row in place (preserving batchIndex/batchSize) instead of appending a new one.
				await this._updateLatestTool(threadId, { role: 'tool', type: 'invalid_params', rawParams: opts.unvalidatedToolParams, rawParamsStr, result: null, name: toolName, content: errorMessage, id: toolId, mcpServerName })
				if (wasStopped()) {
					logToolTelemetry('interrupted')
					return { interrupted: true }
				}
				logToolTelemetry('invalid_params', errorMessage.length)
				return {}
			}

			// 2. if tool requires approval, break from the loop, awaiting approval

			const approvalType = isBuiltInTool ? approvalTypeOfBuiltinToolName[toolName] : 'MCP tools'
			if (approvalType) {
				if (!this._isToolAutoApproved(threadId, toolName, toolParams)) {
					// Transition (or create) the tool_request row. _updateLatestTool finds the
					// row by id: for solo tool calls there's no pre-added row and it appends one
					// (same as the old behavior). For batched tool calls, the batch processor
					// pre-added a tool_request with batchIndex/batchSize, and this call now
					// replaces its placeholder unvalidated params with the validated ones while
					// preserving the batch metadata.
				await this._updateLatestTool(threadId, { role: 'tool', type: 'tool_request', content: '(Awaiting user permission...)', result: null, name: toolName, params: toolParams, id: toolId, rawParams: opts.unvalidatedToolParams, rawParamsStr, mcpServerName })
				if (wasStopped()) {
					await this._updateLatestTool(threadId, { role: 'tool', type: 'rejected', name: toolName, params: toolParams, content: this.toolErrMsgs.interrupted, result: null, id: toolId, rawParams: opts.unvalidatedToolParams, rawParamsStr, mcpServerName })
					logToolTelemetry('interrupted')
					return { interrupted: true }
				}
				// Set the stream state to 'awaiting_user' synchronously with the tool
				// state transition. Without this, there is a microtask gap between the
				// tool becoming tool_request and the caller setting 'awaiting_user',
				// during which React may render with a stale isRunning ('idle'/'tool')
				// and the approval buttons won't appear.
				this._setStreamState(threadId, { isRunning: 'awaiting_user' })
				return { awaitingUserApproval: true }
				}
			}
		}
		else {
			toolParams = opts.validatedParams
		}






		// 3. call the tool
		// this._setStreamState(threadId, { isRunning: 'tool' }, 'merge')
		const runningTool = { role: 'tool', type: 'running_now', name: toolName, params: toolParams, content: '(value not received yet...)', result: null, id: toolId, rawParams: opts.unvalidatedToolParams, rawParamsStr, mcpServerName } as const
		// The running-row publication below can re-render the sidebar and replace the
		// composer element. Remember whether focus was in the composer so the async
		// commit can hand it back to the replacement — otherwise a tool that checks
		// whether chat had focus before moving it (e.g. opening a terminal) sees a
		// blurred body and does not restore it.
		const chatInputBeforeTool = mainWindow.document.activeElement?.closest?.('[data-void-chat-input]') as HTMLElement | null
		const restoreChatFocusIfReplaced = (previous: HTMLElement | null) => {
			if (!previous || previous.isConnected) return
			const active = mainWindow.document.activeElement
			if (active && active !== mainWindow.document.body) return
			;(mainWindow.document.querySelector('[data-void-chat-input]') as HTMLElement | null)?.focus()
		}
		await this._updateLatestTool(threadId, runningTool)
		if (wasStopped()) {
			await this._updateLatestTool(threadId, { role: 'tool', type: 'rejected', name: toolName, params: toolParams, content: this.toolErrMsgs.interrupted, result: null, id: toolId, rawParams: opts.unvalidatedToolParams, rawParamsStr, mcpServerName })
			logToolTelemetry('interrupted')
			return { interrupted: true }
		}


		let interrupted = false
		let resolveInterruptor: (r: () => void) => void = () => { }
		const interruptorPromise = new Promise<() => void>(res => { resolveInterruptor = res })
		let chatInputDuringTool: HTMLElement | null = null
		try {

			// set stream state (or delegate to caller for concurrent tools)
			if (opts.isConcurrent && opts.onInterruptorReady) {
				opts.onInterruptorReady(interruptorPromise)
			} else {
				this._setStreamState(threadId, { isRunning: 'tool', interrupt: interruptorPromise, toolInfo: { toolName, toolParams, id: toolId, content: 'interrupted...', rawParams: opts.unvalidatedToolParams, rawParamsStr, mcpServerName } })
			}
			// The running row is committed. A batch loop waiting to start the next
			// concurrent tool can now see this one is no longer a tool_request.
			opts.onReady?.()

			// Yield to the event loop so React can flush the batched state updates
			// (tool → running_now, isRunning → 'tool') and render the loading
			// indicator before the tool starts executing. Without this, the first
			// await inside the tool (e.g. voidModelService.initializeModel for a
			// new file) blocks the render for its full duration.
			await timeout(0)
			restoreChatFocusIfReplaced(chatInputBeforeTool)
			if (wasStopped()) {
				// The abort may be waiting on this promise after seeing the 'tool' state.
				resolveInterruptor(() => { })
				return { interrupted: true }
			}
			chatInputDuringTool = mainWindow.document.activeElement?.closest?.('[data-void-chat-input]') as HTMLElement | null

			if (isBuiltInTool) {
				const { result, interruptTool } = await this._toolsService.callTool[toolName](toolParams as any, threadId, toolId)
				const interruptor = () => { interrupted = true; interruptTool?.() }
				resolveInterruptor(interruptor)

				toolResult = await result
			}
			else {
				const mcpTools = this._mcpService.getMCPTools()
				const mcpTool = mcpTools?.find(t => t.name === toolName)
				if (!mcpTool) { throw new Error(`MCP tool ${toolName} not found`) }

				resolveInterruptor(() => { })

				toolResult = (await this._mcpService.callMCPTool({
					serverName: mcpTool.mcpServerName ?? 'unknown_mcp_server',
					toolName: toolName,
					params: toolParams
				})).result
			}

			if (interrupted) { logToolTelemetry('interrupted'); return { interrupted: true } } // the tool result is added where we interrupt, not here
		}
		catch (error) {
			resolveInterruptor(() => { }) // resolve for the sake of it
			if (interrupted) { logToolTelemetry('interrupted'); return { interrupted: true } } // the tool result is added where we interrupt, not here

			const errorMessage = getErrorMessage(error)
			await this._updateLatestTool(threadId, { role: 'tool', type: 'tool_error', params: toolParams, result: errorMessage, name: toolName, content: errorMessage, id: toolId, rawParams: opts.unvalidatedToolParams, rawParamsStr, mcpServerName })
			const reason = classifyToolError(errorMessage)
			logToolTelemetry('error', errorMessage.length, reason)
			return {}
		}

		// If the stream was cleared (e.g. by abortRunning) while the tool was
		// finishing, don't overwrite the rejected state with success.
		if (this.streamState[threadId] === undefined) return { interrupted: true }

		// 4. stringify the result to give to the LLM
		try {
			if (isBuiltInTool) {
				toolResultStr = this._toolsService.stringOfResult[toolName](toolParams as any, toolResult as any)
			}
			// For MCP tools, handle the result based on its type
			else {
				toolResultStr = this._mcpService.stringifyResult(toolResult as RawMCPToolCall)
			}
		} catch (error) {
			const errorMessage = this.toolErrMsgs.errWhenStringifying(error)
			await this._updateLatestTool(threadId, { role: 'tool', type: 'tool_error', params: toolParams, result: errorMessage, name: toolName, content: errorMessage, id: toolId, rawParams: opts.unvalidatedToolParams, rawParamsStr, mcpServerName })
			logToolTelemetry('error', errorMessage.length, 'stringify')
			return {}
		}

		// 5. add to history and keep going
		await this._updateLatestTool(threadId, { role: 'tool', type: 'success', params: toolParams, result: toolResult, name: toolName, content: toolResultStr, id: toolId, rawParams: opts.unvalidatedToolParams, rawParamsStr, mcpServerName })
		restoreChatFocusIfReplaced(chatInputDuringTool)
		logToolTelemetry('ok', toolResultStr.length)
		return {}
	};




	// ===== Delegation (M2) =====
	//
	// A child is an ordinary thread, so none of this is a second execution engine:
	// it is thread creation, one user message, and the loop the parent already runs.
	// What is genuinely new is the waiting. `_runChatAgent` resolves when a run
	// *pauses* as well as when it ends — awaiting approval, or parked on a detached
	// tool that resumes itself — so the parent cannot read one invocation's return
	// value as the child's answer. `_awaitThreadSettled` is that distinction.
	//
	// The other half is isolation. The parent receives `SubagentOutcome` and nothing
	// else: no transcript, no tool results, no reasoning. Every field of it is
	// bounded, and the summary is cut to `SUBAGENT_SUMMARY_MAX_CHARS` rather than
	// passed through, because an unbounded child result would turn delegation from a
	// context saving into a context amplifier.


	private static readonly _WRITE_TOOL_NAMES = new Set<string>([
		'edit_file', 'rewrite_file', 'create_file_or_folder', 'delete_file_or_folder', 'rename_file_or_folder',
	])

	startSubagent(request: RunSubagentRequest): StartedSubagent {
		// The parent must be loaded: a child copies its workspace, its grant and its
		// frozen instructions, and a delegation is called from a run, which loads the
		// thread it belongs to.
		const parent = this.getThreadWithMessages(request.parentThreadId)
		if (!parent) throw new Error('Cannot delegate: the thread this tool call belongs to is not loaded.')

		// Refuses depth 2, an empty alias, an over-long alias — see
		// `childThreadSeedOf`. Thrown, not returned, so it reaches the model as a normal
		// tool error, which it can correct.
		const creation = childThreadSeedOf(parent, { toolCallId: request.toolCallId, alias: request.alias })
		if (!creation.ok) throw new Error(creation.refusal)

		const { seed } = creation
		const task = request.task.trim()
		if (!task) throw new Error('task must be the instruction for the child to carry out. The child starts with an empty context, so it receives nothing else.')

		// The parent addresses a child by alias, so two children with one name would be
		// ambiguous the moment it can talk to them. Checked here rather than in
		// `childThreadSeedOf`, which sees one thread rather than the set of children.
		const aliasTaken = Object.values(this.state.allThreads)
			.some(t => t !== undefined && t.parentThreadId === parent.id && t.alias === seed.alias)
		if (aliasTaken) {
			throw new Error(`alias "${seed.alias}" is already used by another child of this thread. Pick a different name.`)
		}

		const child = newThreadObject(undefined, seed)
		// The model is inherited explicitly, because the thread now owns its selection:
		// the child would otherwise resolve the window's Chat default at its first send,
		// which is whatever tab happened to be visible rather than the parent's model
		// (design §6: a child runs on its parent's model, one rung down the mode ladder
		// being the only thing it does not inherit).
		// A parent may name a model instead (M4): a mechanical sweep on a cheap tier and a
		// review on a strong one is the point of fan-out, and inheriting silently is the
		// failure the argument exists to prevent. Resolution happens before the thread
		// exists, so a bad route is a tool error the parent can correct rather than a child
		// that appears to run and fails at its first request.
		const childModelSelection = request.model
			? this._requestedChildModel(request.model)
			: this._threadModelSelection(parent.id)
		if (childModelSelection) child.draftModelSelection = childModelSelection

		// A reasoning level or a role that cannot be honoured is refused, not dropped: the
		// parent is routing a child on purpose, and a run that silently used the default
		// effort or the parent's persona would be reported as configured.
		const effort = request.reasoningEffort?.trim()
		if (effort) {
			if (!childModelSelection) {
				throw new Error('reasoning_effort needs a model to apply to, and no model could be resolved for the child. Pass model as "provider/model", or omit reasoning_effort.')
			}
			const capabilities = getModelCapabilities(childModelSelection.providerName, childModelSelection.modelName, this._settingsService.state.overridesOfModel)
			const reasoning = capabilities.reasoningCapabilities
			const slider = reasoning ? reasoning.reasoningSlider : undefined
			if (slider?.type !== 'effort_slider') {
				throw new Error(`"${childModelSelection.providerName}/${childModelSelection.modelName}" has no reasoning levels, so reasoning_effort was not applied and the subagent was not started. Omit it, or route to a model that lists levels.`)
			}
			if (!slider.values.includes(effort)) {
				throw new Error(`"${effort}" is not a reasoning level of "${childModelSelection.providerName}/${childModelSelection.modelName}". Available: ${slider.values.join(', ')}.`)
			}
			child.modelSelectionOptionsOverride = { ...child.modelSelectionOptionsOverride, reasoningEffort: effort }
		}
		// A named role, else the parent's: a fan-out of one job should sound like the parent.
		if (request.role) child.roleName = request.role
		else if (parent.roleName) child.roleName = parent.roleName
		// Indexed like any other thread. The index is what startup reads, so a child
		// left out of it would be persisted and unreachable on the next launch, which
		// is not "inspectable". Not pinned: `pinnedThreadIds` is the tab strip, and a
		// fan-out must not become a strip of tabs.
		this._loadedMessageThreadIds.add(child.id)
		this._storeThread(child.id, child, true)
		this._createEmptyMessageController(child.id)
		this._setState({ allThreads: { ...this.state.allThreads, [child.id]: child } })

		return { childThreadId: child.id, alias: seed.alias, result: this._runChildThread(child.id, task, effort ? { reasoningEffort: effort } : undefined) }
	}

	/** Children the manager cancelled explicitly, so the rejected path can say `cancelled`. */
	private readonly _cancelledChildIds = new Set<string>()

	/**
	 * Children whose run is in flight in this renderer.
	 *
	 * In memory on purpose: it is the one fact that separates "a run is happening now"
	 * from "stored as running, and the window that ran it is gone". The first is
	 * `running`; the second is `interrupted` (design §4). A reload starts with this
	 * empty, which is exactly right — the runs it does not know about did not outlive
	 * their window. It also beats a stale `resultStatus`: a continued child still
	 * carries the previous turn's outcome until this run records its own.
	 */
	private readonly _runningChildIds = new Set<string>()

	/**
	 * When each running child's current run began, for the status timer. This is the
	 * run's age, not the current step's: the step clock is reset at every model/tool
	 * boundary by _setStreamState, and a status timer that resets on every step is useless
	 * for telling the user how long the work has actually been going.
	 */
	private readonly _childRunStartedAtOfThreadId = new Map<string, number>()

	/**
	 * Children whose settled report a collect has already returned.
	 *
	 * Only feeds the volatile line (`(report collected)`), so a manager that has read a
	 * report is not told to read it again. Cleared when a new run starts, because that
	 * run has produced nothing yet.
	 */
	private readonly _collectedChildIds = new Set<string>()

	/**
	 * Children whose run was started or continued in this renderer.
	 *
	 * The automatic report-back is for work that ran here and has a fresh outcome to
	 * hand back. A child from an earlier window reads `interrupted` and is already
	 * named in the volatile context; it must not attach itself to a later fan-out's
	 * wake.
	 */
	private readonly _sessionChildIds = new Set<string>()

	collectSubagents(request: CollectSubagentsRequest): { promise: Promise<CollectedSubagent[]>, interrupt: () => void } {
		// Resolution is synchronous and throws, so a bad handle is an ordinary tool error
		// rather than a status the model has to interpret.
		// A handle may be an id or an alias, and _childOf prefers the id when given both -
		// so it is asked twice rather than passed both at once.
		const children = request.children.map(handle => {
			const byId = this._childrenOf(request.parentThreadId).find(c => c.id === handle)
			return byId ?? this._childOf(request.parentThreadId, { alias: handle })
		})
		let interrupted = false
		const interrupt = () => { interrupted = true }

		const promise = (async () => {
			const deadline = Date.now() + Math.max(0, request.timeoutSeconds) * 1000
			for (;;) {
				const collected = children.map(child => this._collectedOf(child.id))
				// The wait was stopped: the results are discarded by the tool layer, so nothing
				// has been handed over and nothing may be marked collected.
				if (interrupted) return collected
				// Settled, out of time, or zero budget - every one of those is an
				// answer, and `running` in the result says which happened.
				if (collected.every(c => c.status !== 'running') || request.timeoutSeconds <= 0 || Date.now() >= deadline) {
					return this._markCollected(request.parentThreadId, collected)
				}
				await new Promise(resolve => setTimeout(resolve, 100))
			}
		})()

		return { promise, interrupt }
	}

	/** Records that these reports reached the caller, which is all the volatile line needs. */
	private _markCollected(parentThreadId: string, results: CollectedSubagent[]): CollectedSubagent[] {
		for (const r of results) {
			if (r.status === 'running') continue
			this._collectedChildIds.add(r.childThreadId)
			// A report already in the manager's hand cannot be news later, so a rule
			// watching this child has nothing left to wait for.
			this._expireWakesForChild(parentThreadId, r.childThreadId)
		}
		return results
	}

	archiveSubagent(request: { parentThreadId: string, childThreadId?: string, alias?: string }): { childThreadId: string, archivedAt: number } {
		const child = this._childOf(request.parentThreadId, request)
		const who = child.alias ?? child.id
		if (this._statusOfChild(child) === 'running') {
			throw new Error('"' + who + '" is still running, so it cannot be archived. Collect it, cancel it, or wait for its report: an archived running child would be hidden from list_children while it still works.')
		}
		if (child.archivedAt !== undefined) return { childThreadId: child.id, archivedAt: child.archivedAt }
		const archivedAt = Date.now()
		const updated: ThreadType = { ...child, archivedAt }
		this._storeThread(child.id, updated)
		this._setState({ allThreads: { ...this.state.allThreads, [child.id]: updated } })
		return { childThreadId: child.id, archivedAt }
	}

	unarchiveSubagent(request: { parentThreadId: string, childThreadId?: string, alias?: string }): { childThreadId: string, archived: false } {
		const child = this._childOf(request.parentThreadId, request)
		if (child.archivedAt === undefined) return { childThreadId: child.id, archived: false }
		const updated: ThreadType = { ...child }
		delete updated.archivedAt
		this._storeThread(child.id, updated)
		this._setState({ allThreads: { ...this.state.allThreads, [child.id]: updated } })
		return { childThreadId: child.id, archived: false }
	}

	deleteSubagent(request: { parentThreadId: string, childThreadId?: string, alias?: string }): { childThreadId: string, deleted: true } {
		const child = this._childOf(request.parentThreadId, request)
		const who = child.alias ?? child.id
		// A child still working, or parked on an approval, must be settled before it can be
		// deleted: a stream that outlives its thread is exactly the leak this refuses.
		if (this._statusOfChild(child) === 'running' || this.streamState[child.id]?.isRunning !== undefined) {
			throw new Error(`"${who}" is still running or waiting for approval, so it cannot be deleted. Cancel it with cancel_subagent first, then delete it.`)
		}
		// A deleted child can neither satisfy a wake rule nor appear in a report batch
		// already waiting to be delivered.
		this._expireWakesForChild(request.parentThreadId, child.id)
		const pending = this._pendingWakesOfThreadId.get(request.parentThreadId)
		if (pending) {
			const kept = pending
				.map(entry => ({ ...entry, children: entry.children.filter(c => c.childThreadId !== child.id) }))
				.filter(entry => entry.children.length > 0)
			if (kept.length === 0) this._pendingWakesOfThreadId.delete(request.parentThreadId)
			else this._pendingWakesOfThreadId.set(request.parentThreadId, kept)
		}
		this._collectedChildIds.delete(child.id)
		this._sessionChildIds.delete(child.id)
		this._cancelledChildIds.delete(child.id)
		this._runningChildIds.delete(child.id)
		if (this.state.currentThreadId === child.id) void this.switchToThread(request.parentThreadId)
		this.deleteThread(child.id)
		return { childThreadId: child.id, deleted: true }
	}

	cancelSubagent(request: CancelSubagentRequest): { childThreadId: string, status: SubagentStatus } {
		const child = this._childOf(request.parentThreadId, request)
		const running = this.streamState[child.id]?.isRunning !== undefined
		if (!running) {
			throw new Error(`"${child.alias ?? child.id}" is not running, so there is nothing to cancel. Its last run ended as ${child.resultStatus ?? 'unknown'}; collect it to read the report.`)
		}
		// Recorded before the abort so the run's own rejection path can report `cancelled`
		// rather than `rejected`: one is the manager's decision, the other is a stop nobody
		// asked for and is worth reading.
		this._cancelledChildIds.add(child.id)
		// A cancelled child is not going to settle, so it leaves the rules that watched it.
		this._expireWakesForChild(request.parentThreadId, child.id)
		this.interruptSubagent(child.id)
		return { childThreadId: child.id, status: 'cancelled' }
	}

	addWakeRule(request: AddWakeRuleRequest): WakeRuleView {
		const parent = this.state.allThreads[request.parentThreadId]
		if (!parent) throw new Error('Cannot arm a wake rule: this thread is not loaded.')
		const rules = this._wakeRulesOfThreadId.get(parent.id) ?? []
		const watching = [...new Set(request.watching)]
		if (watching.length === 0) throw new Error('wake needs at least one child to watch.')
		// Resolved now rather than at fire time: a rule that watches an id the thread cannot
		// see is a promise the harness cannot keep. Asked twice for the reason collect gives:
		// `_childOf` prefers the id and does not fall back to the alias, so a handle that is an
		// alias would otherwise be refused as an unknown id.
		const children = watching.map(handle => {
			const byId = this._childrenOf(parent.id).find(child => child.id === handle)
			return byId ?? this._childOf(parent.id, { alias: handle })
		})
		const wakeId = (request.wakeId ?? nextWakeIdOf(rules)).trim()
		if (rules.some(rule => rule.wakeId === wakeId)) {
			throw new Error(`wake_id "${wakeId}" is already armed on this thread. Cancel it first, or pick another name.`)
		}
		const now = Date.now()
		const rule: WakeRule = {
			wakeId,
			watching: children.map(child => child.id),
			mode: request.mode,
			attach: request.attach,
			armedAt: now,
			deadlineAt: request.bySeconds !== null && request.bySeconds > 0 ? now + request.bySeconds * 1000 : null,
		}
		this._wakeRulesOfThreadId.set(parent.id, [...rules, rule])
		this._onDidChangeWakeRules.fire(parent.id)
		if (rule.deadlineAt !== null) {
			const key = `${parent.id}:${wakeId}`
			this._wakeDeadlineTimers.set(key, setTimeout(() => this._noteWakeEvent(parent.id), Math.max(0, rule.deadlineAt - now)))
		}
		return this._wakeViewOf(parent.id, rule)
	}

	listWakeRules(parentThreadId: string): WakeRuleView[] {
		return (this._wakeRulesOfThreadId.get(parentThreadId) ?? []).map(rule => this._wakeViewOf(parentThreadId, rule))
	}

	cancelWakeRule(parentThreadId: string, wakeId: string): { wakeId: string, cancelled: true } {
		const rules = this._wakeRulesOfThreadId.get(parentThreadId) ?? []
		if (!rules.some(rule => rule.wakeId === wakeId)) {
			const armed = rules.length > 0 ? ` Armed: ${rules.map(rule => rule.wakeId).join(', ')}.` : ' No rules are armed on this thread.'
			throw new Error(`No wake rule named "${wakeId}" is armed.${armed}`)
		}
		this._removeWakeRule(parentThreadId, wakeId)
		this._onDidChangeWakeRules.fire(parentThreadId)
		return { wakeId, cancelled: true }
	}

	/** A rule as the model and the UI read it: ids resolved to names and live statuses. */
	private _wakeViewOf(parentThreadId: string, rule: WakeRule): WakeRuleView {
		return {
			wakeId: rule.wakeId,
			mode: rule.mode,
			attach: rule.attach,
			armedAt: rule.armedAt,
			deadlineAt: rule.deadlineAt,
			watching: rule.watching.map(id => {
				const thread = this.state.allThreads[id]
				return {
					alias: thread?.alias ?? '',
					childThreadId: id,
					status: thread ? this._statusOfChild(thread) : 'interrupted',
					summary: this._collectedOf(id).summary,
				}
			}),
		}
	}

	private _removeWakeRule(parentThreadId: string, wakeId: string): void {
		const rules = this._wakeRulesOfThreadId.get(parentThreadId) ?? []
		const next = rules.filter(rule => rule.wakeId !== wakeId)
		if (next.length === 0) {
			this._wakeRulesOfThreadId.delete(parentThreadId)
			this._standbyNotifiedThreadIds.delete(parentThreadId)
			this._nativeHostService.dismissNotification(`standby:${parentThreadId}`)
		}
		else this._wakeRulesOfThreadId.set(parentThreadId, next)
		const key = `${parentThreadId}:${wakeId}`
		const timer = this._wakeDeadlineTimers.get(key)
		if (timer !== undefined) {
			clearTimeout(timer)
			this._wakeDeadlineTimers.delete(key)
		}
	}

	/** A child that can no longer settle leaves the rules that watched it. */
	private _expireWakesForChild(parentThreadId: string | undefined, childThreadId: string): void {
		if (!parentThreadId) return
		const rules = this._wakeRulesOfThreadId.get(parentThreadId)
		if (!rules) return
		const kept: WakeRule[] = []
		for (const rule of rules) {
			if (!rule.watching.includes(childThreadId)) {
				kept.push(rule)
				continue
			}
			const remaining = rule.watching.filter(id => id !== childThreadId)
			if (remaining.length === 0) {
				this._removeWakeRule(parentThreadId, rule.wakeId)
				continue
			}
			kept.push({ ...rule, watching: remaining })
		}
		if (kept.length > 0) this._wakeRulesOfThreadId.set(parentThreadId, kept)
		if (kept.length !== rules.length) this._onDidChangeWakeRules.fire(parentThreadId)
	}

	/**
	 * One settling event, batched.
	 *
	 * The window is what makes two children finishing seconds apart one decision point rather
	 * than two turns, and it is why a deadline and a settle that coincide are named together.
	 */
	private _noteWakeEvent(parentThreadId: string | undefined): void {
		if (!parentThreadId) return
		if (this._pendingWakeFlushOfThreadId.has(parentThreadId)) return
		this._pendingWakeFlushOfThreadId.set(parentThreadId, setTimeout(() => {
			this._pendingWakeFlushOfThreadId.delete(parentThreadId)
			this._flushWakes(parentThreadId)
		}, WAKE_BATCH_MS))
	}

	private _flushWakes(parentThreadId: string): void {
		const rules = this._wakeRulesOfThreadId.get(parentThreadId) ?? []
		const now = Date.now()
		const entries: WakeMessageEntry[] = []
		for (const rule of [...rules]) {
			const view = this._wakeViewOf(parentThreadId, rule)
			const fired = wakeRuleFired(rule, view.watching, now)
			if (!fired.fired) continue
			this._removeWakeRule(parentThreadId, rule.wakeId)
			entries.push({ wakeId: rule.wakeId, mode: rule.mode, attach: rule.attach, deadline: fired.deadline, children: view.watching })
		}
		// Whatever the rules did, a report the manager has not seen must not sit. A failed
		// child reports as soon as it settles, even while its siblings are still running:
		// holding an error until the whole fan-out finishes turns one failure into a silent
		// stall, and the manager may need to cancel or reroute work that is still going.
		// Other outcomes still wait until every child this thread started has settled, so a
		// spawn-and-stop fan-out is one decision point and no child is reported piecemeal.
		const uncollected = this._childrenOf(parentThreadId)
			.filter(child => child.archivedAt === undefined)
			.filter(child => this._sessionChildIds.has(child.id))
			.filter(child => !this._collectedChildIds.has(child.id))
			.map(child => ({
				alias: child.alias ?? '',
				childThreadId: child.id,
				status: this._statusOfChild(child),
				summary: this._collectedOf(child.id).summary,
			}))
		const settled = uncollected.filter(child => child.status !== 'running')
		const hasError = settled.some(child => child.status === 'error')
		if (settled.length > 0 && (hasError || settled.length === uncollected.length)) {
			entries.push({ wakeId: 'auto', mode: 'all', attach: 'reports', deadline: false, children: settled })
		}
		if (entries.length === 0) return
		// The rules that fired are gone, so the thread is no longer on standby.
		this._onDidChangeWakeRules.fire(parentThreadId)
		// The bookkeeping a collect would have done, so the volatile line does not tell the
		// manager to collect reports it has just been handed.
		if (entries.some(entry => entry.attach === 'reports')) {
			for (const entry of entries) {
				for (const child of entry.children) {
					if (child.status !== 'running') this._collectedChildIds.add(child.childThreadId)
				}
			}
		}
		this._deliverWake(parentThreadId, entries)
	}

	/**
	 * Create a wake turn's input, or attach it to the next turn when one starts.
	 *
	 * A wake is not a queued user message: it lives in its own list, batches that fire
	 * while the run is active join that list, and the whole list is delivered together
	 * at the next idle boundary. If the user has a queued message by then the wake
	 * rides that message (user text first); otherwise it starts a wake turn directly.
	 */
	private _deliverWake(threadId: string, entries: WakeMessageEntry[]): void {
		const pending = this._pendingWakesOfThreadId.get(threadId)
		this._pendingWakesOfThreadId.set(threadId, pending ? [...pending, ...entries] : [...entries])
		this._drainNextQueuedTurn(threadId)
	}

	/**
	 * Start the next turn once the thread is idle: the head of the user queue, with any
	 * pending wake entries appended to it, or a wake turn by itself when the queue is
	 * empty. Fire-and-forget; a wake arriving during the start waits for the next idle
	 * boundary instead of starting a second run.
	 */
	private _drainNextQueuedTurn(threadId: string): void {
		if (this.streamState[threadId]?.isRunning !== undefined) return
		if (this._startingNextTurnOfThreadId.has(threadId)) return
		const head = this._queuedMessagesOfThreadId.get(threadId)?.[0]
		const wakes = this._pendingWakesOfThreadId.get(threadId)
		if (!head && !wakes?.length) return
		if (head) this.removeQueuedMessage(threadId, head.id)
		if (wakes?.length) this._pendingWakesOfThreadId.delete(threadId)
		const wakeText = wakes?.length ? wakeMessageOf(wakes) : ''
		const userMessage = head
			? (wakeText ? head.userMessage + '\n\n' + wakeText : head.userMessage)
			: wakeText
		this._startingNextTurnOfThreadId.add(threadId)
		this.addUserMessageAndStreamResponse({
			userMessage,
			_chatSelections: head?.chatSelections,
			threadId,
			_pendingImageBytes: head?.pendingImageBytes,
			modelSelectionOptionsOverride: head?.modelSelectionOptionsOverride,
		}).catch(error => {
			console.error('[turn] the next queued turn could not start:', error)
		}).finally(() => {
			this._startingNextTurnOfThreadId.delete(threadId)
		})
	}

	private _wakesVolatileOf(threadId: string): string | null {
		return wakesVolatileBlockOf(this._wakeForVolatileOf(threadId), Date.now())
	}

	private _wakeForVolatileOf(threadId: string): WakeRuleView[] {
		return (this._wakeRulesOfThreadId.get(threadId) ?? []).map(rule => this._wakeViewOf(threadId, rule))
	}

	/**
	 * How one child stands, as a reader sees it.
	 *
	 * A live run wins over the stored record; a settled child reports what it stored;
	 * and a child this renderer never started has no run left to wait on — its window
	 * closed mid-run — so it reads `interrupted` (design §4). Nothing is written: the
	 * stored record keeps whatever it had, and a second read gives the same answer.
	 */
	private _statusOfChild(thread: ThreadType): SubagentStatus | 'running' {
		// A run in flight is the current answer, even when the thread still carries the
		// previous turn's outcome — a continued child does until this run ends.
		if (this._runningChildIds.has(thread.id)) return 'running'
		if (thread.resultStatus !== undefined) return thread.resultStatus
		const stream = this.streamState[thread.id]
		// Resumed from its own transcript by an approval, so a run exists with no recorded
		// outcome yet. `awaiting_user` is not that: it is a pause, and `blocked` above
		// already says so.
		if (stream?.isRunning !== undefined && stream.isRunning !== 'awaiting_user') return 'running'
		// An error the loop has surfaced but not yet recorded as an outcome.
		if (stream?.error) return 'error'
		// No run in flight and no outcome: the window that ran it is gone. Nothing is
		// retried and nothing is written; the reader decides.
		return 'interrupted'
	}

	/** One child as a collect reports it. */
	private _collectedOf(childThreadId: string): CollectedSubagent {
		const thread = this.state.allThreads[childThreadId]
		const status: CollectedSubagent['status'] = thread ? this._statusOfChild(thread) : 'interrupted'
		return {
			childThreadId,
			alias: thread?.alias ?? '',
			status,
			summary: status === 'running' ? '' : (thread?.resultSummary ?? ''),
			filesTouched: status === 'running' ? [] : this._filesTouchedBy(childThreadId),
		}
	}
	interruptSubagent(childThreadId: string): void {
		// Fire and forget: the caller is a tool interruptor, which must return at once.
		// Clearing the child's stream state is what stops its loop, and that is what
		// resolves the promise the parent's tool call is holding — so the two sides are
		// already coupled and nothing new is needed here.
		void this.abortRunning(childThreadId)
	}

	/**
	 * Continue a child that already exists.
	 *
	 * The run half is identical to a spawn, which is the point: a follow-up is an
	 * ordinary turn on a conversation that persists, reloads and renders like any
	 * other. Nothing about the child is re-derived — the workspace, grant and frozen
	 * instructions it inherited at creation still stand, and re-inheriting them from
	 * the parent now would quietly move a running child onto a newer prompt.
	 */
	continueSubagent(request: ContinueSubagentRequest): StartedSubagent {
		const parent = this.getThreadWithMessages(request.parentThreadId)
		if (!parent) throw new Error('Cannot send a message: the thread this tool call belongs to is not loaded.')

		const child = this._childOf(parent.id, request)
		const message = request.message.trim()
		if (!message) throw new Error('message must be the instruction for the child; it receives nothing else.')

		// A running child cannot be steered yet: the message would either queue behind the
		// current turn or start a second run on the same thread, and neither is what
		// "continue this child" means. Refusing says so; steering between its tool calls is
		// M4, and a queue nothing reads would be worse than the refusal. `_runningChildIds`
		// covers the window between this return and the child's first stream state.
		if (this._statusOfChild(child) === 'running' || this.streamState[child.id]?.isRunning !== undefined) {
			throw new Error(`"${child.alias ?? child.id}" is still running, so there is no idle turn to continue. Collect it with collect_subagent, or cancel_subagent first if the work is no longer wanted.`)
		}

		return { childThreadId: child.id, alias: child.alias ?? '', result: this._runChildThread(child.id, message) }
	}


	/**
	 * The children of a thread, derived from stored linkage.
	 *
	 * `task` is the child's first user message — the instruction — because a caller
	 * recovering handles after a compaction needs to recognise *which* child it is
	 * looking at, and an id is not something a model can recognise.
	 */
	listChildThreads(parentThreadId: string, opts?: { includeArchived?: boolean }): ChildThreadSummary[] {
		const children = this._childrenOf(parentThreadId).filter(child => opts?.includeArchived === true || child.archivedAt === undefined)
		return children.map(child => {
			const firstUser = child.messages.find(m => m.role === 'user')
			// Reported the way collect reports it, so the two tools cannot disagree about a
			// child whose window closed: `running: false` with no status reads as "still
			// working" and sends a manager back to collect for something that will never
			// arrive.
			const status = this._statusOfChild(child)
			const runStartedAt = this._childRunStartedAtOfThreadId.get(child.id)
			return {
				archived: child.archivedAt !== undefined,
				childThreadId: child.id,
				alias: child.alias ?? null,
				running: status === 'running',
				resultStatus: status === 'running' ? undefined : status,
				// `title` is the first user message captured when the full history was
				// resident; a tail window alone may not include that first message.
				task: child.title ?? (firstUser?.role === 'user' ? (firstUser.displayContent ?? firstUser.content ?? '') : ''),
				// What it is doing now, from the same state the child's row renders: one
				// fact, two readers, and neither has to poll to get it.
				current: childCurrentStepOf(this.streamState[child.id], this._stepStartedAtOfThreadId.get(child.id)),
				lastRunModel: child.lastRunModel ?? null,
				lastRunReasoningEffort: child.modelSelectionOptionsOverride?.reasoningEffort ?? null,
				runElapsedMs: status === 'running' && runStartedAt !== undefined ? Math.max(0, Date.now() - runStartedAt) : null,
			}
		})
	}

	/** Every child of a thread, in the order they were created. */
	private _childrenOf(parentThreadId: string): ThreadType[] {
		return Object.values(this.state.allThreads)
			.filter((t): t is ThreadType => t !== undefined && t.parentThreadId === parentThreadId)
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
	}

	/**
	 * The children as the volatile block reports them, or undefined when there are none.
	 *
	 * This is the whole of "who wakes the parent": nothing does. The next turn simply
	 * carries the state of the work it left running (design §3).
	 */
	private _childrenForVolatile(threadId: string): VolatileSubagent[] | undefined {
		const children = this._childrenOf(threadId).filter(child => child.archivedAt === undefined)
		if (children.length === 0) return undefined
		return children.map(child => ({
			alias: child.alias ?? child.id,
			status: this._statusOfChild(child),
			collected: this._collectedChildIds.has(child.id),
		}))
	}

	/**
	 * Resolve the child a `send_message` is addressed to.
	 *
	 * Scoped to this parent's children, which is what makes "you cannot message
	 * another thread's child" a property of the lookup rather than a check somebody
	 * has to remember. Resolution is by id or by alias; both failing produces the one
	 * message the model needs, which names the children it *does* have.
	 */
	private _childOf(parentThreadId: string, request: { childThreadId?: string, alias?: string }): ThreadType {
		const children = this._childrenOf(parentThreadId)
		const available = children.length === 0
			? 'This thread has no subagents yet. Use `run_subagent` to start one.'
			: `Its subagents are: ${children.map(c => c.alias ?? c.id).join(', ')}.`

		if (request.childThreadId) {
			const byId = children.find(c => c.id === request.childThreadId)
			if (!byId) throw new Error(`No subagent of this thread has the id ${request.childThreadId}. ${available}`)
			return byId
		}
		if (request.alias) {
			const byAlias = children.filter(c => c.alias === request.alias)
			if (byAlias.length === 0) throw new Error(`No subagent of this thread is named "${request.alias}". ${available}`)
			// Aliases are unique among one parent's children by construction (checked at
			// spawn), so more than one here means two threads disagree about their parent
			// rather than an ambiguous name. Refusing beats picking one.
			if (byAlias.length > 1) throw new Error(`Several subagents are named "${request.alias}", which should not be possible. Address it by childThreadId instead.`)
			return byAlias[0]
		}
		throw new Error(`send_message needs either childThreadId or alias. ${available}`)
	}

	/**
	 * A run is in flight for the whole of one turn, from before its loop reaches its
	 * first await until its outcome is recorded. Bookkeeping here rather than in the
	 * turn so `_statusOfChild` can answer "is this child working right now" without
	 * guessing from a stream state that a paused child also has.
	 */
	private async _runChildThread(childThreadId: string, task: string, optionsOverride?: ModelSelectionOptions): Promise<SubagentOutcome> {
		// Recorded before the first await, so a collect dispatched in the same tick as the
		// spawn sees `running` rather than a child with no run at all.
		this._runningChildIds.add(childThreadId)
		this._childRunStartedAtOfThreadId.set(childThreadId, Date.now())
		this._sessionChildIds.add(childThreadId)
		this._collectedChildIds.delete(childThreadId)
		const runSelection = this._threadModelSelection(childThreadId)
		if (runSelection) this._recordChildRunModel(childThreadId, runSelection)
		try {
			return await this._runChildTurn(childThreadId, task, optionsOverride)
		} finally {
			// Normally already removed by _finishChild, which is where the run stops
			// being "in flight" so the child's final state write observes the settled
			// status. Kept as the safety net for a throw before an outcome was recorded.
			this._runningChildIds.delete(childThreadId)
			this._childRunStartedAtOfThreadId.delete(childThreadId)
		}
	}

	private async _runChildTurn(childThreadId: string, task: string, optionsOverride?: ModelSelectionOptions): Promise<SubagentOutcome> {
		let run: Promise<void> | undefined
		try {
			// The same send path a user message takes, so the child gets the directory
			// listing, a frozen system prompt and usage accounting without a second
			// implementation of any of it. `onRun` hands the run promise back instead of
			// letting the send path fire a completion notification for a thread the user
			// never opened.
			await this._addUserMessageAndStreamResponse({
				userMessage: task,
				threadId: childThreadId,
				modelSelectionOptionsOverride: optionsOverride,
				onRun: r => { run = r },
			})
		} catch (error) {
			return this._finishChild(childThreadId, 'error', getErrorMessage(error))
		}
		if (!run) return this._finishChild(childThreadId, 'error', 'The child thread could not be started.')

		try {
			await run
		} catch (error) {
			return this._finishChild(childThreadId, 'error', getErrorMessage(error))
		}

		const settled = await this._awaitThreadSettled(childThreadId)
		if (settled.status === 'blocked') {
			const toolName = this._pendingApprovalToolNameOf(childThreadId)
			const what = toolName ? `\`${toolName}\`` : 'a tool'
			return this._finishChild(childThreadId, 'blocked', `The child stopped and is waiting for permission to run ${what}. Nothing in this run could answer that, so this call has returned without its result. Open the subagent's transcript from this row and approve it there — the child continues on its own thread, but the outcome will not come back here.`)
		}
		if (settled.status === 'error') return this._finishChild(childThreadId, 'error', settled.message)
		if (settled.status === 'rejected') {
			const cancelled = this._cancelledChildIds.delete(childThreadId)
			return cancelled
				? this._finishChild(childThreadId, 'cancelled', 'The manager cancelled this child. Anything it wrote before stopping is on disk.')
				: this._finishChild(childThreadId, 'rejected', 'The child was stopped before it finished, so it produced no usable report.')
		}
		return this._finishChild(childThreadId, 'done', this._summaryOfChild(childThreadId))
	}

	/**
	 * Wait until a child's run reaches a state the parent can report on.
	 *
	 * The first `await run` above is not enough, because `_runChatAgent` returns on
	 * a *pause* as well as on an end. `awaiting_user` is terminal for this purpose —
	 * nothing can answer it, so the delegation fails closed instead of hanging.
	 * `waiting_tools` is not: a detached terminal is still running and the loop
	 * resumes itself from an event, so the parent keeps waiting. Waiting is
	 * subscribing to the stream-state event and re-reading, never polling.
	 */
	private async _awaitThreadSettled(threadId: string): Promise<{ status: 'done' | 'blocked' | 'rejected' } | { status: 'error', message: string }> {
		for (;;) {
			const state = this.streamState[threadId]
			// No state object at all means the stream was cleared — an abort.
			if (state === undefined) return { status: 'rejected' }
			if (state.isRunning === undefined) {
				// A present object with `isRunning: undefined` is a normal end, or an
				// error, which the loop leaves on that same object as it clears.
				return state.error ? { status: 'error', message: state.error.message } : { status: 'done' }
			}
			if (state.isRunning === 'awaiting_user') return { status: 'blocked' }

			await new Promise<void>(resolve => {
				const listener = this._onDidChangeStreamState.event(e => {
					if (e.threadId !== threadId) return
					listener.dispose()
					resolve()
				})
			})
		}
	}

	/** The last assistant text — the whole of what crosses back from the child. */
	private _summaryOfChild(threadId: string): string {
		const thread = this.state.allThreads[threadId]
		if (!thread) return ''
		// The child's **final message with text**, not literally its last message. A run can
		// end on a tool-only step — an assistant turn whose text is empty because it only
		// called a tool — and taking that row would hand the parent a blank report for a
		// child that had answered a step earlier.
		for (let i = thread.messages.length - 1; i >= 0; i--) {
			const msg = thread.messages[i]
			if (msg?.role !== 'assistant') continue
			const text = (msg.displayContent ?? '').trim()
			if (text) return text
		}
		return ''
	}

	/**
	 * Which of the child's files it actually changed.
	 *
	 * Derived from the child's own *completed* write tools, never from intent: a
	 * `rejected`, `tool_error` or `invalid_params` row changed nothing, and telling
	 * the parent otherwise would misreport what the delegation did. Paths are
	 * relative to the child's workspace, which is the parent's, because that is the
	 * form the parent's own tool calls take.
	 */
	private _filesTouchedBy(threadId: string): string[] {
		const thread = this.state.allThreads[threadId]
		if (!thread) return []
		const rootPath = thread.workspaceUri ? URI.parse(thread.workspaceUri).path : undefined
		const seen = new Set<string>()
		const files: string[] = []
		for (const m of thread.messages) {
			if (m.role !== 'tool' || m.type !== 'success') continue
			if (!ChatThreadService._WRITE_TOOL_NAMES.has(m.name)) continue
			const uri = (m.params as { uri?: unknown } | undefined)?.uri
			// Duck-typed rather than `instanceof URI`: messages read back from storage
			// carry revived uris, and the shape is what matters here.
			const path = typeof uri === 'object' && uri !== null && typeof (uri as { path?: unknown }).path === 'string'
				? (uri as { path: string }).path
				: undefined
			if (!path) continue
			const relative = rootPath && path.startsWith(rootPath + '/') ? path.slice(rootPath.length + 1) : path
			if (seen.has(relative)) continue
			seen.add(relative)
			files.push(relative)
		}
		return files
	}

	/**
	 * Add a child's spend to its parent's figures.
	 *
	 * The parent pays for its children — a fan-out that costs four times what the
	 * thread's own requests did must not read as one thread's worth of tokens — so
	 * this is what keeps `TokenUsageRing` honest about delegation.
	 *
	 * What is added is the child's **this-turn** cumulative, not its lifetime one: a
	 * child that has been continued several times has already been rolled up for each
	 * earlier turn, and adding its lifetime total again would count those turns twice.
	 * Each run on a child is one turn, because the send path resets the turn counter.
	 *
	 * Both *baselines* move rather than the visible totals. `_setLatestUsage`
	 * recomputes each total as baseline + in-flight request on every stream tick, so
	 * writing a total directly would be erased by the parent's next token.
	 */
	private _rollUpChildUsage(parentThreadId: string | undefined, childThreadId: string) {
		if (!parentThreadId) return
		const spent = this.cumulativeUsageThisTurnOfThreadId[childThreadId]
		if (!spent) return

		this._cumulativeThisThreadBaselineOfThreadId[parentThreadId] =
			this._addUsage(this._cumulativeThisThreadBaselineOfThreadId[parentThreadId], spent)
		this._cumulativeThisTurnBaselineOfThreadId[parentThreadId] =
			this._addUsage(this._cumulativeThisTurnBaselineOfThreadId[parentThreadId], spent)

		const inFlight = this.latestUsageOfThreadId[parentThreadId]
		this.cumulativeUsageThisThreadOfThreadId[parentThreadId] =
			this._addUsage(this._cumulativeThisThreadBaselineOfThreadId[parentThreadId], inFlight)
		this.cumulativeUsageThisTurnOfThreadId[parentThreadId] =
			this._addUsage(this._cumulativeThisTurnBaselineOfThreadId[parentThreadId], inFlight)

		const parent = this.state.allThreads[parentThreadId]
		if (parent) {
			parent.cumulativeUsageThisThread = this.cumulativeUsageThisThreadOfThreadId[parentThreadId]
			this._storeUsage(parentThreadId, parent)
		}
		this._onDidChangeStreamState.fire({ threadId: parentThreadId })
	}

	/** The tool a child is parked on, for the `blocked` message. */
	private _pendingApprovalToolNameOf(threadId: string): string | undefined {		const thread = this.state.allThreads[threadId]
		if (!thread) return undefined
		const pending = findLast(thread.messages, m => m.role === 'tool' && m.type === 'tool_request')
		return pending?.role === 'tool' && pending.type === 'tool_request' ? pending.name : undefined
	}

	/**
	 * Record how the child ended on the child itself, and build what the parent gets.
	 *
	 * The write is what makes the outcome durable: after a reload the child thread
	 * still says how it finished, which is the difference between a transcript and a
	 * record. The returned outcome is the only channel to the parent.
	 */
	private _finishChild(childThreadId: string, status: SubagentStatus, explanation: string): SubagentOutcome {
		const thread = this.state.allThreads[childThreadId]

		// The child stops being "in flight" when its outcome is recorded, not when the
		// wrapper returns: a reader woken by the state write below (the running chip, the
		// parent row) must see the settled status, or it would keep reporting the child
		// as running until some later, unrelated event happened to re-render it.
		this._runningChildIds.delete(childThreadId)
		this._childRunStartedAtOfThreadId.delete(childThreadId)

		// What the child said it wanted to convey, or its whole final message when it did not
		// use the format. `reportedSummaryOf` is the contract: a `<report>` block is passed on
		// verbatim, and a child that ignores the block is heard rather than dropped.
		const conveyed = status === 'done' ? reportedSummaryOf(this._summaryOfChild(childThreadId)) : ''

		// A run that did not finish leads with why, so a blocked or failed delegation cannot
		// read as a completed one. The child's own words follow when it produced any.
		const head = status === 'done' ? '' : explanation.trim()
		const summary = [head, conveyed].filter(part => part.length > 0).join('\n\n')
			|| 'The child finished without reporting anything back.'

		if (thread) {
			const updated: ThreadType = { ...thread, resultStatus: status, resultSummary: summary }
			this._setState({ allThreads: { ...this.state.allThreads, [childThreadId]: updated } })
			this._storeThread(childThreadId, updated)
		}

		const usage = this.cumulativeUsageThisThreadOfThreadId[childThreadId] ?? thread?.cumulativeUsageThisThread ?? undefined
		// Roll the spend up before reporting it, so the parent's ring includes the child
		// that just finished rather than the one before it.
		this._rollUpChildUsage(thread?.parentThreadId, childThreadId)
		// A settled child is what a wake rule watches for. The event is batched by the
		// coordinator, so this costs nothing when no rule is armed.
		this._noteWakeEvent(thread?.parentThreadId)
		return {
			status,
			summary,
			filesTouched: this._filesTouchedBy(childThreadId),
			childThreadId,
			...(usage ? { usage } : {}),
			...(status === 'error' ? { error: summary } : {}),
		}
	}

	private async _runChatAgent({
		threadId,
		modelSelection,
		modelSelectionOptions,
		callThisToolFirst,
	}: {
		threadId: string,
		modelSelection: ModelSelection | null,
		modelSelectionOptions: ModelSelectionOptions | undefined,

		callThisToolFirst?: ToolMessage<ToolName> & { type: 'tool_request' }
	}) {
		// The loop builds each request from the complete conversation. A thread
		// opened only to read its tail has not loaded older history yet.
		await this._ensureMessagesLoaded(threadId)
		if (!this.state.allThreads[threadId]) return

		// A new turn ends whatever standby period the previous rule set announced, and a
		// notification saying "waiting" must not outlive the run it was waiting for.
		this._standbyNotifiedThreadIds.delete(threadId)
		this._nativeHostService.dismissNotification(`standby:${threadId}`)

		let interruptedWhenIdle = false
		const idleInterruptor = Promise.resolve(() => { interruptedWhenIdle = true })
		// _runToolCall does not need setStreamState({idle}) before it, but it needs it after it. (handles its own setStreamState)

		// When resuming without callThisToolFirst (e.g. after rejection or after
		// all concurrent tools finished), wait for any still-running concurrent
		// tools so their results are in history before the next LLM call.
		// Only check for abort if we were actually waiting for concurrent tools —
		// a fresh user message has streamState === undefined at this point and
		// should NOT be treated as an abort.
		if (!callThisToolFirst) {
			const hadConcurrent = (this._concurrentRunningCountOfThreadId.get(threadId) ?? 0) > 0
			if (hadConcurrent) {
				await this._waitForConcurrentTools(threadId)
				if (this.streamState[threadId]?.isRunning === undefined) return
			}
		}

		// above just defines helpers, below starts the actual function
		// Read once per run, so a mode change mid-loop cannot switch the tool list under
		// it. A child runs one rung down — never above its parent, never above `agent` —
		// because delegation does not inherit (§5 of the multiagent design).
		const chatMode = this._chatModeOfThread(threadId)
		const { overridesOfModel } = this._settingsService.state

		let nMessagesSent = 0
		// Set when the provider rejects a request for exceeding the context
		// window. From then on this run's requests are built with tool-result
		// bodies trimmed, and the loop stops re-discovering the same rejection.
		let overflowRelieved = false
		let shouldSendAnotherMessage = true
		let isRunningWhenEnd: IsRunningType = undefined
		// The proactive compaction runs at most once per run. After it, the thread's live
		// view is the summary plus its tail while `priorContentTokens` still describes the
		// prompt it replaced — re-deciding from that would summarise again on the next
		// tool iteration, and again on the one after that.
		let autoCompactionAttempted = false

		// before enter loop, call tool
		if (callThisToolFirst) {
			// Run the just-approved tool, then drain any remaining pending batch siblings
			// (tools pre-added when the batch started and not yet run). Each drained tool
			// may pause for its own approval — we stop the agent in that case and return.
			const { interrupted } = await this._runToolCall(threadId, callThisToolFirst.name, callThisToolFirst.id, callThisToolFirst.mcpServerName, { preapproved: true, unvalidatedToolParams: callThisToolFirst.rawParams, rawParamsStr: callThisToolFirst.rawParamsStr, validatedParams: callThisToolFirst.params })
			if (interrupted) {
				this._setStreamState(threadId, undefined)
				return
			}
			// If this tool had merged siblings from a pre-approval merge, record
			// their outcomes now that the tool has actually run.
			this._recordMergedSiblingOutcomes(threadId, callThisToolFirst.id)
			// Drain the remaining pending batch (if there are other tools from this turn
			// that still need to run). If any of them pauses for approval, stop here — the
			// agent will resume when the user next approves or rejects.
			const drainRes = await this._tryDrainPendingBatch(threadId)
			if (drainRes === 'interrupted') {
				this._setStreamState(threadId, undefined)
				return
			}
			if (drainRes === 'awaiting_user') {
				this._setStreamState(threadId, { isRunning: 'awaiting_user' })
				return
			}
			if (drainRes === 'waiting_tools') {
				this._setStreamState(threadId, { isRunning: 'waiting_tools' })
				return
			}
			// drainRes === 'done': fall through to the main LLM loop below.

			// Bail if the stream was cleared (e.g. by abortRunning) while we
			// were running the approved tool or draining the batch. Without
			// this, the agent loop would resume and overwrite the cleared
			// state, making it impossible to stop.
			if (this.streamState[threadId] === undefined) return
		}

		this._setStreamState(threadId, { isRunning: 'idle', interrupt: 'not_needed' })  // just decorative, for clarity


		// tool use loop
		while (shouldSendAnotherMessage) {
			// false by default each iteration
			shouldSendAnotherMessage = false
			isRunningWhenEnd = undefined
			nMessagesSent += 1

			this._setStreamState(threadId, { isRunning: 'idle', interrupt: idleInterruptor })

			const chatMessages = this.state.allThreads[threadId]?.messages ?? []
			// Pass the previous request's total content size (input + output tokens)
			// so `prepareLLMChatMessages` can reason in tokens using the provider's
			// real tokenizer output instead of estimating everything from chars.
			//
			// The sum is the exact token count of the conversation at the moment
			// the last request completed: `inputTokens` = what the last request
			// sent, `outputTokens` = the assistant reply that was generated and is
			// now in history. Every one of those tokens is also in THIS request's
			// input (history is append-only within a turn) — so the sum is a
			// tight, exact lower bound on the current request's input tokens.
			// The only thing still estimated is the delta (new tool results, new
			// user message), which the chars/ratio floor inside prepareLLMChatMessages
			// covers via Math.max.
			//
			// Why `inputTokens + outputTokens` and not `totalTokens`?
			//   - Anthropic path doesn't populate `totalTokens` at all (would give `undefined`).
			//   - Gemini's `totalTokens = promptTokenCount + candidatesTokenCount + thoughtsTokenCount`.
			//     Thought parts are filtered out before replay (see Gemini `thought: true` split),
			//     so `totalTokens` overcounts by `thoughtsTokenCount` — `inputTokens + outputTokens`
			//     excludes reasoning on Gemini and is tighter.
			//   - OpenAI path: `totalTokens == inputTokens + outputTokens`, so they're equivalent here.
			// Net: the manual sum is defined in more cases and equal-or-tighter everywhere else.
			//
			// Undefined on the first request of a thread (no prior usage) — the
			// chars/ratio estimate handles that case alone.
			const lastUsage = this.latestUsageOfThreadId[threadId]
			let priorContentTokens = lastUsage ? (lastUsage.inputTokens ?? 0) + (lastUsage.outputTokens ?? 0) : undefined
			const pendingImageBytes = this._pendingImageBytesByThread.get(threadId)

			// Proactive compaction: before this request is built, if the conversation has
			// less than the trigger's worth of context left, summarise the oldest span
			// first — the manual button's operation, with the manual button's settings,
			// run inline in this turn so the request that follows is built from the
			// compacted view. Placed here rather than before the loop so it covers a tool
			// iteration as well as the turn's first request.
			if (!autoCompactionAttempted && modelSelection) {
				const { contextWindow } = getModelCapabilities(modelSelection.providerName, modelSelection.modelName, overridesOfModel)
				const charsPerToken = this._convertToLLMMessagesService.getCharsPerToken(modelSelection.providerName, modelSelection.modelName)
				const threadNow = this.state.allThreads[threadId]
				if (threadNow) {
					// The live view, not the message array: after a compaction the array still
					// holds everything the summary replaced, so counting it would say the
					// thread is full the moment after it was compacted.
					const liveChars = liveViewChars({
						messages: threadNow.messages,
						summary: threadNow.compactionSummary,
						boundaryIdx: threadNow.compactionBoundaryIdx,
					})
					// The provider's count for the previous request is the size of everything
					// about to be resent; the char count of the live view is only for the two
					// moments there is no count to use (see `usedTokensForTrigger`).
					const usedTokens = usedTokensForTrigger({ priorContentTokens, liveChars, charsPerToken })
					const plan = this._planCompaction(threadNow.messages, AUTO_COMPACT_PROTECT_TURNS, modelSelection, charsPerToken)
					// Nothing to summarise (too few turns) is not a failure to report on every
					// iteration; the provider's overflow path still covers a request that does
					// not fit for another reason.
					if (plan.boundaryIdx > 0 && shouldCompactProactively({ usedTokens, contextWindowTokens: contextWindow })) {
						autoCompactionAttempted = true
						const outcome = await this._compactThread(
							threadId,
							{ compactPercent: AUTO_COMPACT_PERCENT, protectTurns: AUTO_COMPACT_PROTECT_TURNS },
							{ handOffQueuedMessage: false, loggingName: 'Auto Compaction', modelSelection },
						)
						// Stop means stop: the user's interrupt cancelled the summarisation, so
						// the turn ends here rather than sending the request it was making room for.
						if (outcome.status === 'cancelled') return
						if (outcome.status === 'failed') console.warn('[Compaction] proactive pass failed:', outcome.message)
						if (outcome.status === 'compacted') {
							// The prompt is now the summary plus the kept tail; the last usage
							// predates it, so let the builder estimate from chars instead.
							priorContentTokens = undefined
						}
					}
				}
			}

			const currentThread = this.state.allThreads[threadId]
			const frozenAiInstructions = currentThread?.frozenAiInstructions
			// `!== undefined`, not truthiness: a boundary of 0 is legitimate (it
			// means the summary sits in front of the entire history) and the load
			// path's remap can produce exactly 0. Testing it for truthiness
			// silently discarded the compaction.
			const manualCompaction = currentThread?.compactionSummary && currentThread.compactionBoundaryIdx !== undefined
				? { summary: currentThread.compactionSummary, boundaryIdx: currentThread.compactionBoundaryIdx }
				: undefined
			// Rebuilds the request from the thread's current messages. Callable
			// more than once per iteration: a request the provider rejects for
			// size is rebuilt with `overflowRelief` (see the `llmError` branch
			// below), which trims tool-result bodies in the request image only.
			// Everything it needs is captured above the retry loop, so a rebuild
			// re-plans from the same inputs rather than from a mutated array.
			const prepareRequest = (relief?: boolean) => this._convertToLLMMessagesService.prepareLLMChatMessages({
				chatMessages,
				modelSelection,
				chatMode,
				priorContentTokens,
				threadId,
				pendingImageBytes,
				frozenAiInstructions,
				roleName: currentThread?.roleName,
				manualCompaction,
				overflowRelief: relief,
			})
			// Once the provider has told us this conversation does not fit, every
			// later request in the same run is built relieved — the history only
			// grows within a run, so the next iteration would otherwise fail the
			// same way and pay for the discovery again. Scoped to the run: nothing
			// persists, and the next turn starts from an unrelieved request.
			let { messages, separateSystemMessage, compactionInfo, sentChars, telemetryRequestId } = await prepareRequest(overflowRelieved)
			// Images are only attached on the first user message of a turn;
			// clear after the first prepare so subsequent tool-loop iterations
			// don't carry stale references (the bytes are on disk by now).
			if (pendingImageBytes) this._pendingImageBytesByThread.delete(threadId)
			// Wall-clock for the request/response round-trip. Captured right after
			// `prepareLLMChatMessages` (which emits the "request" telemetry line) so
			// durMs on the response line is the time from log-request → log-response.
			const telemetryStartMs = Date.now()
			// Expose the current rid to `_runToolCall` so per-tool telemetry events
			// can attribute themselves to the LLM request that emitted them. Cleared
			// when the stream ends (see _setStreamState undefined sites).
			if (telemetryRequestId) this._telemetryRidByThread.set(threadId, telemetryRequestId)
			// Surface any Perf 2 compaction that fired for this request so the
			// TokenUsageRing tooltip can show "compacted N results / saved ~Xk tokens".
			// null means "no trimming this request" — still recorded, so "Last request"
			// in the tooltip correctly reflects the most recent LLM call.
			this._recordCompaction(threadId, compactionInfo)
			// Snapshot of what we're about to send for this specific request; fed
			// back into calibration on onFinalMessage below. Captured per-iteration
			// (not lifted out of the while loop) because the agent loop fires
			// multiple sequential requests and each one has its own sentChars.
			// Reassigned if this request is rebuilt smaller (see the error branch).
			let sentCharsThisRequest = sentChars

			if (interruptedWhenIdle) {
				this._setStreamState(threadId, undefined)
				return
			}

			let shouldRetryLLM = true
			let nAttempts = 0
			while (shouldRetryLLM) {
				shouldRetryLLM = false
				nAttempts += 1

				// Per-request timing: TTFT = time from send to first non-empty
				// token; total = time from send to onFinalMessage.
				const requestStartMs = Date.now()
				let firstTokenMs: number | undefined

				type ResTypes =
					| { type: 'llmDone', toolCalls: RawToolCallObj[], info: { fullText: string, fullReasoning: string, anthropicReasoning: AnthropicReasoning[] | null, finishReason?: string, responsesReasoning?: ResponsesReasoningRef | null } }
					| { type: 'llmError', error?: { message: string; fullError: Error | null; } }
					| { type: 'llmAborted' }

				let resMessageIsDonePromise: (res: ResTypes) => void // resolves when user approves this tool use (or if tool doesn't require approval)
				const messageIsDonePromise = new Promise<ResTypes>((res, rej) => { resMessageIsDonePromise = res })

				const llmCancelToken = this._llmMessageService.sendLLMMessage({
					messagesType: 'chatMessages',
					chatMode,
					messages: messages,
					modelSelection,
					modelSelectionOptions,
					overridesOfModel,
					logging: { loggingName: `Chat - ${chatMode}`, loggingExtras: { threadId, nMessagesSent, chatMode } },
					separateSystemMessage: separateSystemMessage,
					onText: ({ fullText, fullReasoning, toolCalls, usage }) => {
						// Capture TTFT on the first non-empty token
						if (firstTokenMs === undefined && (fullText || fullReasoning)) {
							firstTokenMs = Date.now() - requestStartMs
						}
						if (usage) this._setLatestUsage(threadId, { ...usage, ttftMs: firstTokenMs })
						// Coalesced fire (see _scheduleStreamTextUpdate). Final/transition
						// state changes go through _setStreamState which cancels any
						// pending update, so we cannot drop a meaningful end-state.
						this._scheduleStreamTextUpdate(threadId, { isRunning: 'LLM', llmInfo: { displayContentSoFar: fullText, reasoningSoFar: fullReasoning, toolCallsSoFar: toolCalls ?? [] }, interrupt: Promise.resolve(() => { if (llmCancelToken) this._llmMessageService.abort(llmCancelToken) }) })
					},
					onFinalMessage: async ({ fullText, fullReasoning, toolCalls, anthropicReasoning, usage, finishReason, responsesReasoning }) => {
						const totalMs = Date.now() - requestStartMs
						if (usage) {
							const usageWithTiming: LLMUsage = { ...usage, ttftMs: firstTokenMs, totalMs, requestCount: 1, wallMs: totalMs, ttftMsSum: firstTokenMs }
							this._setLatestUsage(threadId, usageWithTiming)
						}
						// Lock in this request's usage so the next loop iteration's
						// running total is added to (not replacing) what we already counted.
						this._lockInCurrentRequestUsage(threadId)
						// Per-request telemetry (Option A): pair with the "request" line so
						// offline analysis can compute cache-hit rate from usage.cached,
						// end-to-end latency from durMs, and empirical chars/token ratio.
						if (telemetryRequestId) {
							// Snapshot tool calls the model emitted this turn. `paramsLen`
							// comes from the raw serialized arguments string when present
							// (OpenAI-compat) and falls back to a JSON re-stringify so
							// Anthropic / Gemini get comparable numbers.
							const toolCallsForLog = (toolCalls ?? []).map(tc => {
								let paramsLen = 0
								try {
									const raw = (tc as { rawParamsStr?: string }).rawParamsStr
									paramsLen = typeof raw === 'string' ? raw.length : JSON.stringify(tc.rawParams ?? {}).length
								} catch { paramsLen = 0 }
								return {
									name: tc.name,
									paramsLen,
									mcp: !isABuiltinToolName(tc.name) || undefined,
								}
							})
							this._requestTelemetryService.logResponse({
								phase: 'response',
								t: new Date().toISOString(),
								rid: telemetryRequestId,
								tid: threadId,
								status: 'ok',
								finishReason,
								durMs: Date.now() - telemetryStartMs,
								usage: usage ? {
									in: usage.inputTokens,
									out: usage.outputTokens,
									cached: usage.cachedInputTokens,
									reasoning: usage.reasoningTokens,
								} : undefined,
								tools: toolCallsForLog.length > 0 ? toolCallsForLog : undefined,
							})
						}
						// Feed the provider-reported input-token count back into the
						// calibration loop. Next time `prepareLLMChatMessages` runs for
						// this model, the chars/token ratio reflects what the tokenizer
						// actually does, which tightens the emergency trim's overflow
						// threshold and makes `savedTokens` in the tooltip more accurate.
						// Guarded on modelSelection because the _runChatAgent signature
						// allows null, even though we'd have bailed out of prepareLLMChatMessages
						// with 0 sentChars in that case (recordTokenUsageCalibration would
						// no-op anyway, but narrowing avoids the TS error).
						if (modelSelection) {
							this._convertToLLMMessagesService.recordTokenUsageCalibration({
								providerName: modelSelection.providerName,
								modelName: modelSelection.modelName,
								sentChars: sentCharsThisRequest,
								reportedInputTokens: usage?.inputTokens,
							})
						}
						resMessageIsDonePromise({ type: 'llmDone', toolCalls: toolCalls ?? [], info: { fullText, fullReasoning, anthropicReasoning, finishReason, responsesReasoning } }) // resolve with tool calls
					},
					onError: async (error) => {
						if (telemetryRequestId) {
							this._requestTelemetryService.logResponse({
								phase: 'response',
								t: new Date().toISOString(),
								rid: telemetryRequestId,
								tid: threadId,
								status: 'error',
								durMs: Date.now() - telemetryStartMs,
								errorMsg: error?.message?.slice(0, 200),
							})
						}
						resMessageIsDonePromise({ type: 'llmError', error: error })
					},
					onAbort: () => {
						if (telemetryRequestId) {
							this._requestTelemetryService.logResponse({
								phase: 'response',
								t: new Date().toISOString(),
								rid: telemetryRequestId,
								tid: threadId,
								status: 'aborted',
								durMs: Date.now() - telemetryStartMs,
							})
						}
						// stop the loop to free up the promise, but don't modify state (already handled by whatever stopped it)
						resMessageIsDonePromise({ type: 'llmAborted' })
						this._metricsService.capture('Agent Loop Done (Aborted)', { nMessagesSent, chatMode })
					},
				})

				// mark as streaming
				if (!llmCancelToken) {
					this._setStreamState(threadId, { isRunning: undefined, error: { message: 'There was an unexpected error when sending your chat message.', fullError: null } })
					break
				}

				this._setStreamState(threadId, { isRunning: 'LLM', llmInfo: { displayContentSoFar: '', reasoningSoFar: '', toolCallsSoFar: [] }, interrupt: Promise.resolve(() => this._llmMessageService.abort(llmCancelToken)) })
				const llmRes = await messageIsDonePromise // wait for message to complete

				// if something else started running in the meantime
				if (this.streamState[threadId]?.isRunning !== 'LLM') {
					// console.log('Chat thread interrupted by a newer chat thread', this.streamState[threadId]?.isRunning)
					return
				}

				// llm res aborted
				if (llmRes.type === 'llmAborted') {
					this._setStreamState(threadId, undefined)
					return
				}
				// llm res error
				else if (llmRes.type === 'llmError') {
					// A context overflow is a statement about the input, so the
					// request that just failed cannot succeed on a second attempt:
					// rebuilding it smaller is the only thing that can change the
					// outcome, and if it cannot be made smaller, retrying is pure
					// delay and three provider round trips.
					const overflow = isContextOverflowError(llmRes.error)
					if (overflow && !overflowRelieved) {
						overflowRelieved = true
						const relieved = await prepareRequest(true)
						if (relieved.compactionInfo?.trimmedCount) {
							messages = relieved.messages
							separateSystemMessage = relieved.separateSystemMessage
							compactionInfo = relieved.compactionInfo
							sentChars = relieved.sentChars
							sentCharsThisRequest = relieved.sentChars
							telemetryRequestId = relieved.telemetryRequestId
							if (telemetryRequestId) this._telemetryRidByThread.set(threadId, telemetryRequestId)
							this._recordCompaction(threadId, compactionInfo)
							shouldRetryLLM = true
							continue // retry with the relieved request
						}
						// Nothing was trim-eligible, so the retry would be the same
						// request again. Fall through and report the overflow.
					}
					// Transient failures keep the existing retry policy. An
					// overflow never takes this path: it is either relieved above
					// or reported below.
					if (!overflow && nAttempts < CHAT_RETRIES) {
						shouldRetryLLM = true
						this._setStreamState(threadId, {
							isRunning: 'idle',
							interrupt: idleInterruptor,
							retrying: { attempt: nAttempts + 1, of: CHAT_RETRIES, reason: _shortErrorReason(llmRes.error) },
						})
						await timeout(RETRY_DELAY)
						if (interruptedWhenIdle) {
							this._setStreamState(threadId, undefined)
							return
						}
						else
							continue // retry
					}
					// error, but stopped retrying: a transient failure out of
					// attempts, or an overflow we could not relieve
					else {
						const { error } = llmRes
						const { displayContentSoFar, reasoningSoFar, toolCallsSoFar } = this.streamState[threadId].llmInfo
						await this._addMessageToThread(threadId, { role: 'assistant', displayContent: displayContentSoFar, reasoning: reasoningSoFar, anthropicReasoning: null })
						// Record an interrupted-streaming marker for every tool the LLM was
						// mid-way through emitting. Pre-batch this only handled the first tool.
						for (const tc of toolCallsSoFar) {
							await this._addMessageToThread(threadId, { role: 'interrupted_streaming_tool', name: tc.name, mcpServerName: this._computeMCPServerOfToolName(tc.name) })
						}

						// An overflow the user can act on: say what to do, then the
						// provider's own text (which names the actual limits).
						const surfacedError = overflow
							? { message: `${CONTEXT_OVERFLOW_MESSAGE}\n\n${error?.message ?? ''}`.trim(), fullError: error?.fullError ?? null }
							: error
						this._setStreamState(threadId, { isRunning: undefined, error: surfacedError })
						return
					}
				}

				// llm res success
				const { toolCalls, info } = llmRes

				await this._addMessageToThread(threadId, { role: 'assistant', displayContent: info.fullText, reasoning: info.fullReasoning, anthropicReasoning: info.anthropicReasoning, finishReason: info.finishReason, ...(info.responsesReasoning ? { responsesReasoning: info.responsesReasoning } : {}) })

				this._setStreamState(threadId, { isRunning: 'idle', interrupt: 'not_needed' }) // just decorative for clarity

				// call tool(s) if there are any. Batched / parallel tool emissions are handled
				// by pre-adding every tool as a `tool_request` (with batchIndex/batchSize so the
				// UI can render "(1/N)" prefixes), then starting them in order: approval-free
				// tools with a follower fire concurrently, while writes and approval-gated tools
				// stay serial. Any tool may pause for user approval; if that happens the remaining
				// tools in the batch stay as pending tool_requests, visible to the user as stacked
				// progress rows.
				if (toolCalls.length > 0) {
					const mcpTools = this._mcpService.getMCPTools()
					const batchSize = toolCalls.length
					for (let i = 0; i < batchSize; i++) {
						const tc = toolCalls[i]
						const mcpServerName = mcpTools?.find(t => t.name === tc.name)?.mcpServerName
						// Validate params immediately so the UI can safely read
						// `params` (camelCase keys, URI objects, etc.) on the
						// tool_request row. If validation fails, params stays
						// undefined — `_runToolCall` will produce the
						// `invalid_params` row when it processes this tool.
						let validatedParams: ToolCallParams<ToolName> | undefined
						if (isABuiltinToolName(tc.name)) {
							try { validatedParams = this._toolsService.validateParams[tc.name](tc.rawParams) } catch { /* _runToolCall handles invalid_params */ }
						}
						await this._addMessageToThread(threadId, {
							role: 'tool',
							type: 'tool_request',
							content: '(Pending...)',
							result: null,
							name: tc.name,
							params: validatedParams ?? tc.rawParams as unknown as ToolCallParams<ToolName>,
							id: tc.id,
							rawParams: tc.rawParams,
							rawParamsStr: tc.rawParamsStr,
							mcpServerName,
							// Only stamp batch metadata when there's actually more than one tool —
							// a solo tool call shouldn't render "(1/1)" in the UI.
							batchIndex: batchSize > 1 ? i : undefined,
							batchSize: batchSize > 1 ? batchSize : undefined,
						})
					}

					const batchRes = await this._tryDrainPendingBatch(threadId)
					if (batchRes === 'interrupted') {
						this._setStreamState(threadId, undefined)
						return
					}
					if (batchRes === 'awaiting_user') { isRunningWhenEnd = 'awaiting_user' }
				else if (batchRes === 'waiting_tools') { isRunningWhenEnd = 'waiting_tools' }
					else {
						// Abort may have fired while tools were running. If so,
						// streamState is undefined — don't continue the loop.
						if (this.streamState[threadId] === undefined) return
						shouldSendAnotherMessage = true
					}

					// Only transition to 'idle' when continuing the loop. When awaiting
					// user approval, setting 'idle' here (before the final
					// _setStreamState below sets 'awaiting_user') can cause a brief
					// intermediate render where approval buttons flicker off and on.
					if (shouldSendAnotherMessage)
						this._setStreamState(threadId, { isRunning: 'idle', interrupt: 'not_needed' }) // just decorative, for clarity
				}

			} // end while (attempts)
		} // end while (send message)

		// if awaiting user approval, keep isRunning true, else end isRunning
		this._setStreamState(threadId, { isRunning: isRunningWhenEnd })

		// The run ended (done or error) while the user was looking elsewhere —
		// mark unread so the tab shows the green "completed" dot until visited.
		// A child never gets the unread dot: it has no tab to wear one, and its finish is
		// read from the delegation row. Marking it unread would add an entry nothing can
		// clear, since the only way in is a thread the user did not open.
		if (isRunningWhenEnd === undefined && !isChildThread(this.state.allThreads[threadId])
			&& threadId !== this.state.currentThreadId
			&& !this._unreadThreadIds.has(threadId)) {
			this._unreadThreadIds.add(threadId)
			this._onDidChangeUnreadThreads.fire()
		}

		// A message queued mid-run goes out as the next turn now (even on a
		// background thread — dots/notifications cover it), with any wake that
		// collected during the run appended to it, or as a wake turn of its own.
		// Only on fully-idle ends: approval-parked ends keep both waits for after
		// the resume. Fire-and-forget so this run's completion (notification,
		// unread) isn't held back by the follow-up turn.
		if (isRunningWhenEnd === undefined) {
			this._drainNextQueuedTurn(threadId)
		}

		// capture number of messages sent
		this._metricsService.capture('Agent Loop Done', { nMessagesSent, chatMode })

		// Fire-and-forget: brand new threads get an LLM-generated tab label
		// once the first turn has produced an assistant reply. Never blocks
		// the loop, never touches stream state or usage stats — failures
		// silently keep the first-message fallback.
		this._maybeGenerateThreadTitle(threadId, modelSelection, modelSelectionOptions)
	}

	/**
	 * Fire-and-forget LLM title for a new thread. Runs once per thread: the
	 * first time an agent loop ends with at least one user message and one
	 * assistant reply on a thread whose `customTitle` is still empty. The
	 * generated label is stored in `customTitle` itself (the single
	 * persisted title field) — a later manual rename overwrites it, and a
	 * rename that lands mid-flight suppresses the write. Uses the thread's
	 * own Chat model via the lightweight simple-messages path (no tools, no
	 * stream state, no usage-stat writes) so the main loop is never
	 * disturbed. An in-flight guard prevents duplicate calls across rapid
	 * loop endings; failures (no model, provider error, thread deleted
	 * meanwhile) are silent and retry on the next turn — the first-message
	 * fallback label stays in place until then.
	 */
	private _maybeGenerateThreadTitle(threadId: string, modelSelection: ModelSelection | null, modelSelectionOptions: ModelSelectionOptions | undefined): void {
		const thread = this.state.allThreads[threadId]
		if (!thread) return
		// A child's name is the alias its parent coined, and a second LLM request to
		// invent a label for a thread the user did not open is spend with no reader.
		if (isChildThread(thread)) return
		if (!modelSelection) return
		if (thread.customTitle?.trim()) return
		if (this._titleGenInFlightOfThreadId.has(threadId)) return
		const firstUser = thread.messages.find(m => m.role === 'user')
		// First assistant message *with text* — a tool-only first turn has
		// empty displayContent, which must not block titles forever (a plain
		// find would keep returning that same empty message on later turns).
		const firstAssistant = thread.messages.find(m => m.role === 'assistant' && m.displayContent?.trim())
		if (!firstUser || firstUser.role !== 'user' || !firstUser.displayContent?.trim()) return
		if (!firstAssistant || firstAssistant.role !== 'assistant' || !firstAssistant.displayContent?.trim()) return

		const userExcerpt = truncate(firstUser.displayContent.replace(/\s+/g, ' ').trim(), 500, '...')
		const assistantExcerpt = truncate(firstAssistant.displayContent.replace(/\s+/g, ' ').trim(), 1000, '...')
		const { overridesOfModel } = this._settingsService.state
		const { messages, separateSystemMessage } = this._convertToLLMMessagesService.prepareLLMSimpleMessages({
			simpleMessages: [{
				role: 'user' as const,
				content: `Generate a short title (max 8 words, plain text, no quotes) for a chat thread that started like this:\n\nUser: ${userExcerpt}\n\nAssistant: ${assistantExcerpt}\n\nReply with ONLY the title.`,
			}],
			systemMessage: 'You generate short, descriptive chat thread titles. Reply with only the title text.',
			modelSelection,
			featureName: 'Chat',
		})

		this._titleGenInFlightOfThreadId.add(threadId)
		this._llmMessageService.sendLLMMessage({
			messagesType: 'chatMessages',
			messages,
			separateSystemMessage,
			chatMode: null,
			modelSelection,
			modelSelectionOptions,
			overridesOfModel,
			onText: () => { },
			onFinalMessage: ({ fullText }) => {
				this._titleGenInFlightOfThreadId.delete(threadId)
				// The user may have renamed (or a title already landed) while
				// we waited — only fill the still-empty field, never overwrite.
				const latest = this.state.allThreads[threadId]
				if (!latest || latest.customTitle?.trim()) return
				const cleaned = truncate(
					fullText.replace(/\s+/g, ' ').trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim(),
					60, '...'
				)
				if (!cleaned) return
				const updatedThread: ThreadType = { ...latest, customTitle: cleaned, lastModified: new Date().toISOString() }
				const newThreads = { ...this.state.allThreads, [threadId]: updatedThread }
				this._storeThread(threadId, updatedThread)
				this._setState({ allThreads: newThreads })
			},
			onError: () => { this._titleGenInFlightOfThreadId.delete(threadId) },
			onAbort: () => { this._titleGenInFlightOfThreadId.delete(threadId) },
			logging: { loggingName: 'Thread Title Generation', loggingExtras: { threadId } },
		})
	}




	/**
	 * Whether this pending tool would pause for approval: it is approval-gated
	 * and not auto-approved by the user's auto-approve settings (including the
	 * thread's permission mode and the terminal allowlist). Mirrors the decision
	 * _runToolCall makes.
	 */
	private _toolWouldPauseForApproval(threadId: string, tool: ToolMessage<ToolName> & { type: 'tool_request' }): boolean {
		if (!isABuiltinToolName(tool.name)) {
			// MCP tools are always approval-gated; 'workspace' acts as 'all' for them
			const mcpMode = effectiveAutoApproveMode('MCP tools', this._settingsService.state.globalSettings.autoApprove['MCP tools'], this.state.allThreads[threadId]?.permissionMode)
			return mcpMode === 'off'
		}
		const approvalType = approvalTypeOfBuiltinToolName[tool.name]
		if (!approvalType) return false
		const mode = effectiveAutoApproveMode(approvalType, this._settingsService.state.globalSettings.autoApprove[approvalType], this.state.allThreads[threadId]?.permissionMode)
		let autoApprove = false
		if (mode === 'all') {
			autoApprove = true
		} else if (mode === 'workspace') {
			if (approvalIsWorkspaceScoped(approvalType)) {
				const toolParams = tool.params as { uri?: URI, sourceUri?: URI, targetUri?: URI } | undefined
				const urisToCheck = [toolParams?.uri, toolParams?.sourceUri, toolParams?.targetUri].filter((u): u is URI => !!u)
				autoApprove = urisToCheck.length > 0 && urisToCheck.every(u => this._workspaceContextService.isInsideWorkspace(u))
			} else {
				autoApprove = true
			}
		}
		if (!autoApprove && approvalType === 'terminal') {
			const terminalParams = tool.params as BuiltinToolCallParams['run_command'] | BuiltinToolCallParams['run_persistent_command'] | undefined
			if (terminalParams && 'command' in terminalParams) {
				const allowlist = this._terminalToolService.getAutoApproveAllowlist()
				if (shouldAutoApprove(terminalParams.command, allowlist)) {
					autoApprove = true
				}
			}
		}
		return !autoApprove
	}

	/**
	 * Count pending batch tools that would actually pause for approval. Used
	 * to decide whether "Approve all" adds anything over "Approve" — remaining
	 * tools that run without approval (not gated, auto-approved, or merged into
	 * an earlier same-file edit_file) don't count.
	 */
	private _pendingApprovalCount(threadId: string): number {
		const pending = this._getPendingBatchTools(threadId)
		let count = 0
		const editFileUrisSeen: string[] = []
		for (const tool of pending) {
			// Same-file edit_file siblings merge into the first call's run, so
			// they never pause for their own approval.
			if (tool.name === 'edit_file') {
				const uri = tool.rawParams?.uri
				if (typeof uri === 'string') {
					if (editFileUrisSeen.includes(uri)) continue
					editFileUrisSeen.push(uri)
				}
			}
			if (this._toolWouldPauseForApproval(threadId, tool)) count++
		}
		return count
	}

	/**
	 * Whether notifications of this kind are enabled in settings.
	 */
	private _shouldNotify(kind: 'approval' | 'done'): boolean {
		const { notificationsEnabled, notifyOnApproval, notifyOnDone } = this._settingsService.state.globalSettings
		if (!notificationsEnabled) return false
		return kind === 'approval' ? notifyOnApproval : notifyOnDone
	}

	/**
	 * Show a notification when a tool requires user approval.
	 * The body shows the conversation context — the user's request and the
	 * agent's reasoning — so the user can make an informed approve/reject
	 * decision without switching to the Void window. Approve/Reject act
	 * without focusing; clicking the body = View.
	 */
	private _notifyAwaitingApproval(threadId: string) {
		if (!this._shouldNotify('approval')) return
		const thread = this.state.allThreads[threadId]
		if (!thread) return
		const pending = this._getPendingBatchTools(threadId)
		if (pending.length === 0) return
		const tool = pending[0]

		const toolDesc = this._getToolDescription(tool)
		const agentReasoning = this._getLastAssistantText(threadId)
		const question = this._getLastUserQuestion(threadId)
		// Conversation context: what the user asked for + the agent's reasoning
		// for this tool call (empty when the model emitted no prose).
		const bodyParts: string[] = []
		if (question) bodyParts.push(`You: ${question}`)
		if (agentReasoning) bodyParts.push(`Agent: ${agentReasoning}`)
		const body = bodyParts.join('\n')

		// Stored volume is 0-100; the notification takes 0-1 (0/undefined = silent).
		const { notificationSound, notificationSoundVolume, notificationSoundKind } = this._settingsService.state.globalSettings

		this._nativeHostService.showNotification({
			id: `approval:${threadId}`,
			title: 'Void needs approval',
			threadTitle: this._getThreadTitle(threadId),
			subtitle: toolDesc,
			sound: notificationSound ? (notificationSoundVolume ?? 100) / 100 : undefined,
			soundKind: notificationSound ? (notificationSoundKind ?? 'pop') : undefined,
			body,
			actions: [
				{ label: 'Approve', actionId: `approve:${threadId}` },
				{ label: 'Reject', actionId: `reject:${threadId}` },
				// Only offer "Approve all" when more than one pending tool would
				// actually pause for approval — otherwise it's identical to Approve.
				...(this._pendingApprovalCount(threadId) > 1 ? [{ label: 'Approve all', actionId: `approve_all:${threadId}` }] : []),
			],
			clickActionId: `view:${threadId}`,
		})
	}

	/**
	 * Build a human-readable description of a tool call for notifications.
	 * File tools show the file's name; terminal tools show the command.
	 */
	private _getToolDescription(tool: ToolMessage<ToolName>): string {
		const name = tool.name
		if (name === 'run_command' || name === 'run_persistent_command') {
			const command = tool.rawParams?.command
			return `$ ${truncate(typeof command === 'string' ? command : '', 60, '...')}`
		}
		if (name === 'edit_file' || name === 'rewrite_file' || name === 'create_file_or_folder' || name === 'delete_file_or_folder') {
			const verb = name === 'edit_file' ? 'Edit' : name === 'rewrite_file' ? 'Rewrite' : name === 'create_file_or_folder' ? 'Create' : 'Delete'
			return `${verb} ${this._fileNameOfPath(tool.rawParams?.uri)}`
		}
		if (name === 'rename_file_or_folder') {
			return `Rename ${this._fileNameOfPath(tool.rawParams?.source_uri)} \u2192 ${this._fileNameOfPath(tool.rawParams?.target_uri)}`
		}
		return name
	}

	/**
	 * File name (last path segment) of a tool's path param, for notifications.
	 */
	private _fileNameOfPath(p: string | undefined): string {
		if (typeof p !== 'string' || !p) return 'file'
		const parts = p.split('/')
		return parts[parts.length - 1] || p
	}

	/**
	 * Get the last assistant message's display text, cleaned and truncated.
	 * Used as notification body for done/approval notifications.
	 */
	private _getLastAssistantText(threadId: string): string {
		const thread = this.state.allThreads[threadId]
		if (!thread) return ''
		const msg = findLast(thread.messages, m => m.role === 'assistant')
		if (msg?.role !== 'assistant') return ''
		// Strip markdown headers/list markers for cleaner notification display
		const text = msg.displayContent
			.replace(/^#+\s+/gm, '')
			.replace(/^[-*]\s+/gm, '')
			.replace(/```[\s\S]*?```/g, '[code]')
			.trim()
		return truncate(text, 150, '...')
	}

	/**
	 * The thread's display label, matching the sidebar's convention:
	 * customTitle → first user message → ephemeral title → 'New Chat'.
	 * Cleaned to a single line for the notification's identity row.
	 */
	private _getThreadTitle(threadId: string): string {
		const thread = this.state.allThreads[threadId]
		if (!thread) return ''
		const clean = (s: string) => truncate(s.replace(/\s+/g, ' ').trim(), 60, '...')
		const customTitle = thread.customTitle?.trim()
		if (customTitle) return clean(customTitle)
		// A child is named by its parent: its first user message is the task, which is a
		// paragraph, and the notification already carries the first eighty characters of
		// the *parent's* question on its subtitle line.
		if (thread.alias) return clean(thread.alias)
		// `title` is maintained whenever a complete snapshot is loaded and is also
		// read from metadata on startup; tail-window messages are only a fallback.
		if (thread.title) return clean(thread.title)
		const firstUser = thread.messages.find(m => m.role === 'user')
		if (firstUser?.role === 'user' && firstUser.displayContent) return clean(firstUser.displayContent)
		return 'New Chat'
	}

	/**
	 * Get the user's last question, truncated for notification display.
	 */
	private _getLastUserQuestion(threadId: string): string {
		const thread = this.state.allThreads[threadId]
		if (!thread) return ''
		const msg = findLast(thread.messages, m => m.role === 'user')
		return msg?.role === 'user' ? truncate(msg.displayContent, 80, '...') : ''
	}

	/**
	 * Whether a thread is visibly on standby: a wake rule is armed and no run is in
	 * flight. Mirrors the sidebar's yellow dot so the notification and the tab agree.
	 */
	private _isOnStandby(threadId: string): boolean {
		if (!this.state.allThreads[threadId]) return false
		const rules = this._wakeRulesOfThreadId.get(threadId)
		if (!rules || rules.length === 0) return false
		return this.streamState[threadId]?.isRunning === undefined
	}

	/**
	 * Tell the user, once per standby period, that this chat is waiting for a wake rule.
	 *
	 * The sidebar has a yellow dot for the same state, but a dot only helps someone
	 * already looking at the tab strip. This is the desktop-notification counterpart:
	 * same settings and chime as a completion, and carries the assistant's last message
	 * like a completion notification, titled for what actually happened rather than
	 * claiming the work finished.
	 */
	private _notifyStandby(threadId: string): void {
		if (!this._isOnStandby(threadId)) return
		if (this._standbyNotifiedThreadIds.has(threadId)) return
		if (!this._shouldNotify('done')) return
		const rules = this._wakeRulesOfThreadId.get(threadId) ?? []
		const watching = [...new Set(rules.flatMap(rule => rule.watching))]
		const names = watching.map(id => this.state.allThreads[id]?.alias || id)
		const ruleWord = rules.length === 1 ? 'rule' : 'rules'
		const waiting = names.length > 0
			? `Waiting for ${names.join(', ')} to settle — the wake ${ruleWord} will resume this chat automatically.`
			: `Waiting for its wake rule — the chat will resume automatically when the wake ${ruleWord} fires.`
		// Like the completion notification, carry the assistant's last message in the
		// body; the waiting line follows it so the reason for standing by is not lost.
		const answer = this._getLastAssistantText(threadId)
		const body = answer ? `${answer}\n\n${waiting}` : waiting
		const thread = this.state.allThreads[threadId]
		const isMultiTurn = !!thread && (thread.messageWindow?.hasOlder === true || thread.messages.filter(m => m.role === 'user').length > 1)
		const question = isMultiTurn ? this._getLastUserQuestion(threadId) : undefined
		const { notificationSound, notificationSoundVolume, notificationSoundKind } = this._settingsService.state.globalSettings

		this._standbyNotifiedThreadIds.add(threadId)
		this._nativeHostService.showNotification({
			id: `standby:${threadId}`,
			title: 'Void is on standby',
			threadTitle: this._getThreadTitle(threadId),
			subtitle: question,
			body,
			sound: notificationSound ? (notificationSoundVolume ?? 100) / 100 : undefined,
			soundKind: notificationSound ? (notificationSoundKind ?? 'pop') : undefined,
			actions: [],
			clickActionId: `view:${threadId}`,
		})
	}

	/** Switching away from a thread that is already waiting makes it background news. */
	private _notifyStandbyWhenLeaving(threadId: string): void {
		if (!threadId || threadId === this.state.currentThreadId) return
		if (!this.state.allThreads[threadId]) return
		this._notifyStandby(threadId)
	}

	private _wrapRunAgentToNotify(p: Promise<void>, threadId: string) {

		// A child thread is not a conversation the user opened, so it has nothing to
		// announce: its parent is still working, and the row that spawned it is where the
		// child is read. Checked here rather than at the call site because four paths reach
		// this wrapper — send, approval, rejection, concurrent drain — and only the send
		// path suppresses a child (through `onRun`). A child that paused for approval and
		// then resumed used to announce "Void finished" for a thread with no tab.
		const shouldNotify = () =>
			!isChildThread(this.state.allThreads[threadId])
			&& (threadId !== this.state.currentThreadId || !this._hostService.hasFocus)
		// Don't fire "chat ready" when the agent paused for approval —
		// the approval notification is already shown — nor while parked on
		// background tools (nothing finished yet). The agent hasn't actually
		// finished in either case.
		const isStillWorking = () => {
			const s = this.streamState[threadId]?.isRunning
			return s === 'awaiting_user' || s === 'waiting_tools'
		}

		const showDoneNotification = (error: string | null) => {
			if (!this._shouldNotify('done')) return
			// Chime on completion only (not errors) — same toggle/volume as approvals.
			const { notificationSound, notificationSoundVolume, notificationSoundKind } = this._settingsService.state.globalSettings
			const threadTitle = this._getThreadTitle(threadId)
			// The identity line already shows the task for single-turn threads;
			// only include the last question when there were multiple exchanges.
			const thread = this.state.allThreads[threadId]
			const isMultiTurn = !!thread && (thread.messageWindow?.hasOlder === true || thread.messages.filter(m => m.role === 'user').length > 1)
			const question = isMultiTurn ? this._getLastUserQuestion(threadId) : undefined

			if (error) {
				this._nativeHostService.showNotification({
					id: `error:${threadId}`,
					title: 'Void hit an error',
					threadTitle,
					subtitle: question,
					body: truncate(error, 150, '...'),
					actions: [],
					clickActionId: `view:${threadId}`,
				})
			} else {
				const answer = this._getLastAssistantText(threadId)
				this._nativeHostService.showNotification({
					id: `done:${threadId}`,
					title: 'Void finished',
					threadTitle,
					subtitle: question,
					sound: notificationSound ? (notificationSoundVolume ?? 100) / 100 : undefined,
					soundKind: notificationSound ? (notificationSoundKind ?? 'pop') : undefined,
					body: answer || 'Click to view',
					actions: [
						// Handled inside the notification window: reveals the reply
						// input and makes the panel keyable so the user can type.
						{ label: 'Reply', actionId: `reply-expand:${threadId}` },
					],
					clickActionId: `view:${threadId}`,
				})
			}
		}

		p.then(() => {
			if (!shouldNotify() || isStillWorking()) return
			if (this._isOnStandby(threadId)) this._notifyStandby(threadId)
			else showDoneNotification(null)
		}).catch((e) => {
			if (shouldNotify()) { showDoneNotification(getErrorMessage(e)) }
			throw e
		})
	}

	dismissStreamError(threadId: string): void {
		this._setStreamState(threadId, undefined)
	}


	private async _addUserMessageAndStreamResponse({ userMessage, _chatSelections, threadId, _pendingImageBytes, modelSelectionOptionsOverride, onRun }: { userMessage: string, _chatSelections?: StagingSelectionItem[], threadId: string, _pendingImageBytes?: Map<string, Uint8Array>, modelSelectionOptionsOverride?: ModelSelectionOptions, onRun?: (run: Promise<void>) => void }) {
		// The thread is not necessarily the current one (a notification reply arrives
		// with its own id). A log thread's messages arrive asynchronously, and appending
		// to one that is not loaded would write index 0 over a conversation that exists.
		await this._ensureMessagesLoaded(threadId)

		const thread = this.state.allThreads[threadId]
		if (!thread) return // should never happen

		// Phase E — claim-on-engagement. If the user is sending a message in
		// a thread that has no `workspaceUri` (legacy / pre-Phase-E, or one
		// that slipped through the empty-thread reuse path), tag it to the
		// current workspace now. After this point the thread participates in
		// the per-workspace filter normally and stops appearing in other
		// workspaces' lists. No-op when the thread is already tagged (any
		// workspace) or when the window has no workspace.
		//
		// A child is never claimed: its workspace was copied from its parent at
		// creation and is the parent's for its whole life. Claiming would re-tag a
		// background child to whatever window happens to be in front, which is the
		// ambient-scope hazard inheritance exists to avoid.
		if (!isChildThread(thread)) this._claimThreadForCurrentWorkspaceIfUnscoped(threadId)

		// interrupt existing stream
		if (this.streamState[threadId]?.isRunning) {
			await this.abortRunning(threadId)
		}

		// A new user message starts a new "turn" — zero out this-turn cumulative
		// before any LLM requests fire. Lifetime/this-thread cumulative keeps
		// accumulating across turns.
		this._resetCumulativeThisTurn(threadId)


		// add user's message to chat history
		const instructions = userMessage
		const currSelns: StagingSelectionItem[] = _chatSelections ?? thread.state.stagingSelections

		const userMessageContent = await chat_userMessageContent(instructions, currSelns, { directoryStrService: this._directoryStringService, fileService: this._fileService }) // user message + names of files (NOT content)

		// Turn 1 gets the full directory listing (~20k chars / ~5k tokens).
		// Subsequent turns get lightweight volatile (active file, open files,
		// date, terminals — ~200-300 chars) plus a compact diff of any
		// files/directories that changed since the last snapshot (persisted on
		// the thread so it survives window reload).
		const chatMode = this._chatModeOfThread(threadId)
		const isFirstUserMessage = !thread.messages.some(m => m.role === 'user')
		const needsFullListing = isFirstUserMessage || !thread.directorySnapshot
		const { volatile: volatileBlock, directorySnapshot } = await this._convertToLLMMessagesService.generateChatVolatileContext({
			chatMode,
			includeDirectoryListing: needsFullListing,
			prevDirectorySnapshot: thread.directorySnapshot,
			threadId,
			children: this._childrenForVolatile(threadId),
			wakes: this._wakesVolatileOf(threadId),
		})
		if (directorySnapshot) {
			const updatedThread: ThreadType = { ...thread, directorySnapshot }
			const newThreads = { ...this.state.allThreads, [threadId]: updatedThread }
			this._storeThread(threadId, updatedThread)
			this._setState({ allThreads: newThreads })
		}
		const contentWithVolatile = volatileBlock
			? `${volatileBlock}\n\n${userMessageContent}`
			: userMessageContent

		// Detect `.voidrules` change since the last send on THIS thread. Flag is
		// UI-only (a chip rendered above the user bubble to show where in the
		// conversation the rules shifted). The rule CONTENT itself reaches the
		// model via the system message in `prepareLLMChatMessages` — this flag
		// doesn't carry any payload the LLM sees. First send on a thread doesn't
		// flag (no baseline to compare against).
		const currentRulesContent = await this._convertToLLMMessagesService.getCurrentVoidRulesContent()
		const rulesChangedBefore = thread.lastAppliedRules !== undefined && thread.lastAppliedRules !== currentRulesContent

		// Freeze combined AI instructions on the thread's first send. Subsequent
		// sends reuse this snapshot so the system-message prefix is byte-identical
		// across turns, keeping the provider's prefix cache warm. If rules change
		// on disk the user sees an indicator and can manually re-apply via
		// `read_file .voidrules`.
		if (thread.frozenAiInstructions === undefined) {
			this._setThreadFrozenAiInstructions(threadId, await this._currentAiInstructionsOf(thread))
		}

		// Add the user message immediately so the chat bubble appears right away.
		// Content may be updated below if the vision helper needs to inject
		// image descriptions.
		const userHistoryElt: ChatMessage = {
			role: 'user',
			content: contentWithVolatile,
			displayContent: instructions,
			selections: currSelns.map(s => ({ ...s })),
			state: defaultMessageState,
			...(rulesChangedBefore ? { rulesChangedBefore: true } : {}),
		}
		const userMessageIdx = await this._addMessageToThread(threadId, userHistoryElt)
		this._setThreadLastAppliedRules(threadId, currentRulesContent)

		// scroll to bottom
		this.state.allThreads[threadId]?.state.mountedInfo?.whenMounted.then(m => {
			m.scrollToBottom()
		})

		// The thread's model, resolved once for this send: the vision check below needs it and
		// the run is started with it further down (a pick cannot change under the send it belongs to).
		const modelProps = this._currentModelSelectionProps(threadId)

		// Vision helper: if the primary model doesn't support vision and images
		// are attached, describe them via a vision-capable helper model and inject
		// the descriptions into the LLM-facing content.
		const imageSelections = currSelns.filter(s => s.type === 'Image')
		if (imageSelections.length > 0) {
			const chatModelSelection = modelProps.modelSelection
			const { overridesOfModel } = this._settingsService.state
			const primarySupportsVision = chatModelSelection
				? getModelCapabilities(chatModelSelection.providerName, chatModelSelection.modelName, overridesOfModel).supportsVision === true
				: false

			if (!primarySupportsVision) {
				// Images that already have a cachedDescription (from a previous
				// send or carried forward on edit) don't need re-describing.
				const cachedDescs: string[] = []
				const newImages: (StagingSelectionItem & { type: 'Image' })[] = []
				for (const img of imageSelections) {
					if (img.type !== 'Image') continue
					if (img.cachedDescription) {
						cachedDescs.push(img.cachedDescription)
					} else {
						newImages.push(img)
					}
				}

				let newDescs = ''
				if (newImages.length > 0) {
					this._setStreamState(threadId, { isRunning: 'LLM', llmInfo: { displayContentSoFar: '_Processing attached images..._', reasoningSoFar: '', toolCallsSoFar: [] }, interrupt: Promise.resolve(() => { }) })
					const helperModelSelection = this._settingsService.state.modelSelectionOfFeature['VisionHelper']
					newDescs = await this._describeImagesWithHelper(newImages, helperModelSelection, _pendingImageBytes, userMessage)
					this._setStreamState(threadId, { isRunning: undefined })
				}

				const allDescs = [...cachedDescs, ...(newDescs ? [newDescs] : [])].join('\n\n')
				await this._replaceMessageAt(threadId, userMessageIdx, {
					...userHistoryElt,
					content: allDescs + '\n\n' + contentWithVolatile,
					selections: currSelns.map(s => ({ ...s })),
				})
			}
		}

		// Store pending bytes so the agent loop can pass them to
		// prepareLLMChatMessages for the first request (before flush).
		if (_pendingImageBytes && _pendingImageBytes.size > 0) {
			this._pendingImageBytesByThread.set(threadId, _pendingImageBytes)
		}

		// Flush pending images to disk for persistence. This runs after the
		// message is already persisted and the in-memory bytes are stored on
		// the service, so the agent loop can start immediately without waiting.
		if (_pendingImageBytes && _pendingImageBytes.size > 0) {
			for (const s of currSelns) {
				if (s.type !== 'Image') continue
				const bytes = _pendingImageBytes.get(s.uri.path)
				if (!bytes) continue
				this._fileService.writeFile(s.uri, VSBuffer.wrap(bytes)).catch(e => { console.error('[Image flush] Failed to write image to disk:', s.uri.path, e) })
			}
		}

		// A send may carry its own options; a child spawned with a reasoning level carries
		// them on the thread, so its later turns keep the level its parent chose.
		const effectiveOptionsOverride = modelSelectionOptionsOverride ?? this.state.allThreads[threadId]?.modelSelectionOptionsOverride
		if (effectiveOptionsOverride) {
			modelProps.modelSelectionOptions = { ...modelProps.modelSelectionOptions, ...effectiveOptionsOverride }
		}
		this._setThreadLastUsedModelSelection(threadId, modelProps.modelSelection)
		// The run now defines this chat's model: a pick that was waiting for a send
		// is superseded, not kept as a fallback. Quiet — nothing renders the draft.
		this._setThreadDraftModelSelection(threadId, undefined, { notify: false })

		const run = this._runChatAgent({ threadId, ...modelProps, })
		// A caller that takes the promise over owns what happens when it settles. That
		// is how the delegation path awaits a child: it must not fire a "Void finished"
		// notification for a thread the user never opened, and its own tool result is
		// the answer the run produces.
		if (onRun) {
			onRun(run)
			return
		}
		this._wrapRunAgentToNotify(run, threadId)
	}


	private async _describeImagesWithHelper(imageSelections: (StagingSelectionItem & { type: 'Image' })[], helperModelSelection: ModelSelection | null, pendingImageBytes?: Map<string, Uint8Array>, userMessage?: string): Promise<string> {
		const descriptions: string[] = []
		for (const s of imageSelections) {
			if (!helperModelSelection) {
				descriptions.push(`[Image: ${s.fileName}]\n--- start description ---\n[Configure a Vision Helper model in settings to enable image understanding]\n--- end description ---`)
				continue
			}
			try {
				const pending = pendingImageBytes?.get(s.uri.path)
				let bytes: Uint8Array
				if (pending) {
					bytes = pending
				} else {
					const content = await this._fileService.readFile(s.uri)
					bytes = content.value.buffer
				}
				const description = await this._describeImageBytes({
					fileName: s.fileName,
					mimeType: s.mimeType,
					bytes,
					question: userMessage,
					modelSelection: helperModelSelection,
					featureName: 'VisionHelper',
				})
				const descBlock = `[Image: ${s.fileName}]\n--- start description ---\n${description.trim()}\n--- end description ---`
				s.cachedDescription = descBlock
				descriptions.push(descBlock)
			} catch (e) {
				const descBlock = `[Image: ${s.fileName}]\n--- start description ---\n[Error describing image: ${String(e)}]\n--- end description ---`
				s.cachedDescription = descBlock
				descriptions.push(descBlock)
			}
		}
		return descriptions.join('\n\n')
	}

	/**
	 * One image through a vision-capable model. Shared by the paste path's helper and by
	 * the read_image tool: both need the same system prompt, model options and abort
	 * behaviour, and a second copy would be the one that drifted.
	 */
	private async _describeImageBytes({ fileName, mimeType, bytes, question, modelSelection, featureName }: {
		fileName: string,
		mimeType: ImageMimeType,
		bytes: Uint8Array,
		question?: string,
		modelSelection: ModelSelection,
		featureName: FeatureName,
	}): Promise<string> {
		let binary = ''
		for (let bi = 0; bi < bytes.length; bi++) binary += String.fromCharCode(bytes[bi])
		const base64 = btoa(binary)

		const modelSelectionOptions = this._settingsService.state.optionsOfModelSelection[featureName]?.[modelSelection.providerName]?.[modelSelection.modelName]
		const { overridesOfModel } = this._settingsService.state

		const simpleMessages = [
			{ role: 'user' as const, content: visionHelper_userMessage(fileName, question), images: [{ base64, mimeType }] },
		]
		const { messages, separateSystemMessage } = this._convertToLLMMessagesService.prepareLLMSimpleMessages({
			simpleMessages,
			systemMessage: visionHelper_systemMessage,
			modelSelection,
			featureName,
		})

		return await new Promise<string>((resolve, reject) => {
			this._llmMessageService.sendLLMMessage({
				messagesType: 'chatMessages',
				messages,
				separateSystemMessage,
				chatMode: null,
				modelSelection,
				modelSelectionOptions,
				overridesOfModel,
				onText: () => { },
				onFinalMessage: ({ fullText }) => { resolve(fullText) },
				onError: (err) => { reject(new Error(err.message)) },
				onAbort: () => { resolve('[Image description aborted]') },
				logging: { loggingName: 'VisionHelper - Image Description' },
			})
		})
	}

	async addUserMessageAndStreamResponse({ userMessage, _chatSelections, threadId, _pendingImageBytes, modelSelectionOptionsOverride }: { userMessage: string, _chatSelections?: StagingSelectionItem[], threadId: string, _pendingImageBytes?: Map<string, Uint8Array>, modelSelectionOptionsOverride?: ModelSelectionOptions }) {
		if (this._isThreadMutationBlocked(threadId, 'addUserMessageAndStreamResponse')) return
		const thread = this.state.allThreads[threadId];
		if (!thread) return

		await this._addUserMessageAndStreamResponse({ userMessage, _chatSelections, threadId, _pendingImageBytes, modelSelectionOptionsOverride });

	}

	editUserMessageAndStreamResponse: IChatThreadService['editUserMessageAndStreamResponse'] = async ({ userMessage, messageIdx, threadId }) => {
		if (this._isThreadMutationBlocked(threadId, 'editUserMessageAndStreamResponse')) return

		await this._ensureMessagesLoaded(threadId)
		const thread = this.state.allThreads[threadId]
		if (!thread) return // should never happen
		const controller = this._messageControllerOf(threadId)
		// The React transcript addresses messages by their durable global index so a
		// tail window (or a gap in a log) does not shift edit/compaction targets.
		const position = controller.positionOfIndex(messageIdx)
		if (position === undefined) return
		const globalIndex = messageIdx

		// Block editing messages in the compacted region — the LLM no longer
		// sees their original content (only the summary), so re-sending from
		// this point would produce degraded results.
		if (thread.compactionBoundaryIdx !== undefined && globalIndex < thread.compactionBoundaryIdx) return

		const editedMessage = thread.messages[position]
		if (editedMessage?.role !== 'user') {
			throw new Error(`Error: editing a message with role !=='user'`)
		}

		// Staging selections already carry `cachedDescription` from the
		// original send — unchanged images reuse it, new images have none.
		const currSelns = editedMessage.state.stagingSelections || []

		// clear messages up to the index
		const slicedMessages = thread.messages.slice(0, position)
		const removedMessages = thread.messages.slice(position)
		this._forgetFailedCodespanLinksFrom(thread.id, messageIdx)
		// The prefix and the removal of the old tail are one transactional rewrite.
		await this._replaceMessagesFrom(thread.id, globalIndex, [])

		// The edited message's images are re-sent (currSelns), so retain them.
		// Images only in the removed tail are orphaned.
		const retainedWithEdit: ChatMessage[] = [...slicedMessages, { role: 'user' as const, content: '', displayContent: '', selections: currSelns, state: { stagingSelections: currSelns, isBeingEdited: false } }]
		this._deleteOrphanedImages(thread.id, removedMessages, retainedWithEdit)

		// Re-add the edited message and stream it. The send awaits its own append.
		await this._addUserMessageAndStreamResponse({ userMessage, _chatSelections: currSelns, threadId })
	}

	// ---------- the rest ----------

	/**
	 * Delete image files referenced by the given messages but NOT referenced
	 * by any of `retainedMessages`. Best-effort; errors are swallowed.
	 *
	 * Only files inside `threadId`'s own image directory are eligible. A removed
	 * message can still point at the legacy flat `voidImages/` directory, where a
	 * file may be shared with a duplicated thread — deleting one of those is the
	 * bug this whole arrangement exists to prevent, and it is reachable from the
	 * edit path as much as from delete. `thread-storage.md` §1.5 step 4 attributes
	 * those files; until it runs they are left alone.
	 */
	private _deleteOrphanedImages(threadId: string, removedMessages: ChatMessage[], retainedMessages: ChatMessage[]) {
		const home = this._globalStorageHome()
		const retainedPaths = new Set<string>()
		for (const m of retainedMessages) {
			if (m.role !== 'user') continue
			for (const s of m.selections ?? []) {
				if (s.type === 'Image') retainedPaths.add(s.uri.path)
			}
		}
		for (const m of removedMessages) {
			if (m.role !== 'user') continue
			for (const s of m.selections ?? []) {
				if (s.type !== 'Image') continue
				if (retainedPaths.has(s.uri.path)) continue
				if (!isThreadImageUri(home, threadId, s.uri)) continue
				this._fileService.del(s.uri).catch(() => { /* best-effort */ })
			}
		}
	}

	/** The profile's global storage root — where per-thread stores live. */
	private _globalStorageHome(): URI {
		return this._userDataProfileService.currentProfile.globalStorageHome
	}

	newImageUriInCurrentThread(fileName: string): URI {
		return threadImageUri(this._globalStorageHome(), this.state.currentThreadId, fileName)
	}

	/**
	 * Give a duplicated thread its own copy of every image it owns.
	 *
	 * A duplicate's messages are deep clones, so their image uris still name files
	 * inside the *source* thread's directory — and that directory is deleted with
	 * the source. Sharing them would lose the copy's images the moment the user
	 * deleted the original, which is bug 6 with one more step in it.
	 *
	 * Only files inside the source thread's own directory are copied. An image in
	 * the legacy flat directory has no owner to inherit and is left shared, which
	 * is safe precisely because no delete path touches it.
	 */
	private async _copyOwnedImages(sourceThreadId: string, destThreadId: string, messages: ChatMessage[]): Promise<void> {
		const home = this._globalStorageHome()
		const copies: Promise<void>[] = []
		for (const m of messages) {
			if (m.role !== 'user') continue
			for (const s of m.selections ?? []) {
				if (s.type !== 'Image') continue
				if (!isThreadImageUri(home, sourceThreadId, s.uri)) continue
				const source = s.uri
				const dest = threadImageUri(home, destThreadId, resourceBasename(source))
				// Repointed before the write lands, not after: if the copy fails the
				// image is missing either way, and a duplicate still naming the
				// source's file would be broken later by a delete that nothing here
				// could observe.
				s.uri = dest
				copies.push(
					this._fileService.readFile(source)
						.then(async f => { await this._fileService.writeFile(dest, f.value) })
						.catch(e => { console.error('[Image copy] Failed to copy an image into a duplicated thread:', source.path, e) }),
				)
			}
		}
		await Promise.all(copies)
	}

	private _getAllSeenFileURIs(threadId: string) {
		const thread = this.state.allThreads[threadId]
		if (!thread) return []

		const fsPathsSet = new Set<string>()
		const uris: URI[] = []
		const addURI = (uri: URI) => {
			if (!fsPathsSet.has(uri.fsPath)) {
				fsPathsSet.add(uri.fsPath)
				uris.push(uri)
			}
		}

		for (const m of thread.messages) {
			// URIs of user selections
			if (m.role === 'user') {
				for (const sel of m.selections ?? []) {
					addURI(sel.uri)
				}
			}
			// URIs of files that have been read
			else if (m.role === 'tool' && m.type === 'success' && m.name === 'read_file') {
				const params = m.params as BuiltinToolCallParams['read_file']
				addURI(params.uri)
			}
		}
		return uris
	}



	getRelativeStr = (uri: URI) => {
		const isInside = this._workspaceContextService.isInsideWorkspace(uri)
		if (isInside) {
			const f = this._workspaceContextService.getWorkspace().folders.find(f => uri.fsPath.startsWith(f.uri.fsPath))
			if (f) { return uri.fsPath.replace(f.uri.fsPath, '') }
			else { return undefined }
		}
		else {
			return undefined
		}
	}


	// gets the location of codespan link so the user can click on it
	generateCodespanLink: IChatThreadService['generateCodespanLink'] = async ({ codespanStr: _codespanStr, threadId }) => {

		// process codespan to understand what we are searching for
		// TODO account for more complicated patterns eg `ITextEditorService.openEditor()`
		const functionOrMethodPattern = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/; // `fUnCt10n_name`
		const functionParensPattern = /^([^\s(]+)\([^)]*\)$/; // `functionName( args )`

		let target = _codespanStr // the string to search for
		let codespanType: 'file-or-folder' | 'function-or-class'
		if (target.includes('.') || target.includes('/')) {

			codespanType = 'file-or-folder'
			target = _codespanStr

		} else if (functionOrMethodPattern.test(target)) {

			codespanType = 'function-or-class'
			target = _codespanStr

		} else if (functionParensPattern.test(target)) {
			const match = target.match(functionParensPattern)
			if (match && match[1]) {

				codespanType = 'function-or-class'
				target = match[1]

			}
			else { return null }
		}
		else {
			return null
		}

		// get history of all AI and user added files in conversation + store in reverse order (MRU)
		const prevUris = this._getAllSeenFileURIs(threadId).reverse()

		if (codespanType === 'file-or-folder') {
			// A reply writes a path however it likes; the workspace search matches
			// against paths relative to a folder, so an absolute path or a `./` prefix
			// has to be reduced before either the seen-file check or the search can
			// match it. See `workspaceRelativeSearchPattern`.
			const folderPaths = this._workspaceContextService.getWorkspace().folders.map(f => f.uri.fsPath)
			const matchTarget = workspaceRelativeSearchPattern(target, folderPaths)
			const doesUriMatchTarget = (uri: URI) => uri.path.includes(matchTarget)

			// check if any prevFiles are the `target`
			for (const uri of prevUris) {
				if (doesUriMatchTarget(uri)) {
					const displayText = this.getRelativeStr(uri) ?? uri.fsPath
					return { uri, displayText }
				}
			}

			// else search codebase for `target`
			let uris: URI[] = []
			try {
				// `searchPathnames`, not `callTool['search_pathnames_only']`: the tool
				// pages its results, and its core trusts that the params already went
				// through `validateParams` — which a direct `callTool` dispatch is not.
				// This used to pass `pageNumber: 0`, the page before the first, so the
				// slice came out empty and the fallback never returned a single URI.
				uris = await this._toolsService.searchPathnames({ query: matchTarget })
			} catch (e) {
				return null
			}

			for (const uri of uris) {
				if (doesUriMatchTarget(uri)) {
					const displayText = this.getRelativeStr(uri) ?? uri.fsPath
					return { uri, displayText }
				}
			}

		}


		if (codespanType === 'function-or-class') {

			// Only files whose model is already loaded. getModelSafe initializes a
			// model from disk, and this loop runs over every file the conversation has
			// ever touched, once per codespan: loading such paths, including ones that
			// do not exist (/tmp/x.diff), and holding a TextModel reference for the
			// session. (The FileEditorInput2 listeners that #205 attributed to this
			// loop belong to open editor tabs, not to models.) Resolution is a read, so
			// it neither initializes a model nor releases a reference it did not
			// acquire. A codespan is a link into code the conversation has already
			// opened; opening the rest of the repository to look for it is the wrong
			// trade. The slice bounds the walk for a long conversation.
			for (const uri of prevUris.slice(0, 24)) {
				const { model } = this._voidModelService.getModel(uri)
				if (!model) continue

				const matches = model.findMatches(
					target,
					false, // searchOnlyEditableRange
					false, // isRegex
					true,  // matchCase
					null, //' ',   // wordSeparators
					true   // captureMatches
				);

				const firstThree = matches.slice(0, 3);

				// take first 3 occurences, attempt to goto definition on them
				for (const match of firstThree) {
					const position = new Position(match.range.startLineNumber, match.range.startColumn);
					const definitionProviders = this._languageFeaturesService.definitionProvider.ordered(model);

					for (const provider of definitionProviders) {

						const _definitions = await provider.provideDefinition(model, position, CancellationToken.None);

						if (!_definitions) continue;

						const definitions = Array.isArray(_definitions) ? _definitions : [_definitions];

						for (const definition of definitions) {

							return {
								uri: definition.uri,
								selection: {
									startLineNumber: definition.range.startLineNumber,
									startColumn: definition.range.startColumn,
									endLineNumber: definition.range.endLineNumber,
									endColumn: definition.range.endColumn,
								},
								displayText: _codespanStr,
							};

							// const defModelRef = await this._textModelService.createModelReference(definition.uri);
							// const defModel = defModelRef.object.textEditorModel;

							// try {
							// 	const symbolProviders = this._languageFeaturesService.documentSymbolProvider.ordered(defModel);

							// 	for (const symbolProvider of symbolProviders) {
							// 		const symbols = await symbolProvider.provideDocumentSymbols(
							// 			defModel,
							// 			CancellationToken.None
							// 		);

							// 		if (symbols) {
							// 			const symbol = symbols.find(s => {
							// 				const symbolRange = s.range;
							// 				return symbolRange.startLineNumber <= definition.range.startLineNumber &&
							// 					symbolRange.endLineNumber >= definition.range.endLineNumber &&
							// 					(symbolRange.startLineNumber !== definition.range.startLineNumber || symbolRange.startColumn <= definition.range.startColumn) &&
							// 					(symbolRange.endLineNumber !== definition.range.endLineNumber || symbolRange.endColumn >= definition.range.endColumn);
							// 			});

							// 			// if we got to a class/function get the full range and return
							// 			if (symbol?.kind === SymbolKind.Function || symbol?.kind === SymbolKind.Method || symbol?.kind === SymbolKind.Class) {
							// 				return {
							// 					uri: definition.uri,
							// 					selection: {
							// 						startLineNumber: definition.range.startLineNumber,
							// 						startColumn: definition.range.startColumn,
							// 						endLineNumber: definition.range.endLineNumber,
							// 						endColumn: definition.range.endColumn,
							// 					}
							// 				};
							// 			}
							// 		}
							// 	}
							// } finally {
							// 	defModelRef.dispose();
							// }
						}
					}
				}
			}

			// unlike above do not search codebase (doesnt make sense)

		}

		return null

	}

	getCodespanLink({ codespanStr, messageIdx, threadId }: { codespanStr: string, messageIdx: number, threadId: string }): CodespanLocationLink | undefined {
		const thread = this.state.allThreads[threadId]
		if (!thread) return undefined;

		// A hit, ignoring stored failures — `lookupCodespanLink` is the one place that
		// decides what counts, and it does not count a `null`. That is what makes a
		// legacy null retry instead of reading back as an answer.
		const link = lookupCodespanLink(thread.state.linksOfMessageIdx, messageIdx, codespanStr)
		if (link) return link

		// Failed earlier this session. Answering `null` rather than `undefined` is
		// what tells the renderer not to try again: it treats any defined value as
		// an answer, so the lookup runs at most once per session per span.
		if (this._hasFailedCodespanLink(threadId, messageIdx, codespanStr)) return null

		return undefined
	}

	async addCodespanLink({ newLinkText, newLinkLocation, messageIdx, threadId }: { newLinkText: string, newLinkLocation: CodespanLocationLink, messageIdx: number, threadId: string }) {
		const thread = this.state.allThreads[threadId]
		if (!thread) return

		// A failed resolution is not cached durably. Storing it as `null` used to be
		// the whole bug: the next render read that null back as a hit and skipped the
		// retry, so a span that failed once stayed dead forever. Keep it in memory for
		// this session instead — the lookup is not repeated, and the next session
		// tries again.
		if (!isResolvedCodespanLink(newLinkLocation)) {
			this._recordFailedCodespanLink(threadId, messageIdx, newLinkText)
			return
		}

		this._setState({

			allThreads: {
				...this.state.allThreads,
				[threadId]: {
					...thread,
					state: {
						...thread.state,
						linksOfMessageIdx: {
							...thread.state.linksOfMessageIdx,
							[messageIdx]: {
								...thread.state.linksOfMessageIdx?.[messageIdx],
								[newLinkText]: newLinkLocation
							}
						}
					}

				}
			}
		})
	}


	getCurrentThread(): ThreadType {
		const state = this.state
		const thread = state.allThreads[state.currentThreadId]
		if (!thread) throw new Error(`Current thread should never be undefined`)
		return thread
	}

	/** Resolve a durable message index inside the controller's resident window. */
	private _messageAtGlobalIndex(thread: ThreadType, globalIndex: number): ChatMessage | undefined {
		const controller = this._messageControllers.get(thread.id)
		if (controller) {
			const position = controller.positionOfIndex(globalIndex)
			return position !== undefined ? thread.messages[position] : undefined
		}
		// Hand-built state (and very old fixtures) have contiguous 0-based arrays.
		return thread.messages[globalIndex]
	}

	getThreadWithMessages(threadId: string): ThreadType | undefined {
		// Asynchronous for a log thread. Every caller is looking at the thread that is
		// already active, and `switchToThread` loads it before it becomes current, so
		// the returned thread is complete in practice. A thread that is not loaded yet
		// reads as empty rather than blocking a notification path on file I/O. Callers
		// that need the whole array must await `ensureMessagesLoaded` first.
		void this._ensureMessagesLoaded(threadId)
		return this.state.allThreads[threadId]
	}

	ensureMessagesLoaded(threadId: string): Promise<void> {
		return this._ensureMessagesLoaded(threadId)
	}

	getCurrentFocusedMessageIdx() {
		const thread = this.getCurrentThread()

		// get the focusedMessageIdx
		const focusedMessageIdx = thread.state.focusedMessageIdx
		if (focusedMessageIdx === undefined) return;

		// check that the message is actually being edited
		const focusedMessage = this._messageAtGlobalIndex(thread, focusedMessageIdx)
		if (!focusedMessage || focusedMessage.role !== 'user') return;
		if (!focusedMessage.state) return;

		return focusedMessageIdx
	}

	isCurrentlyFocusingMessage() {
		return this.getCurrentFocusedMessageIdx() !== undefined
	}

	async switchToThread(threadId: string): Promise<void> {
		// A child is a preview, not a place: opening one must not add a tab to the strip,
		// because the strip is the user's own list of threads and a fan-out would fill it
		// with the agent's conversations. It is reached from the tool row that spawned it
		// and leaves by the banner's "Back to parent". The workspace's "where I left off"
		// also stays on the parent, for the same reason.
		const asChild = this.state.allThreads[threadId]
		if (isChildThread(asChild)) {
			await this._landOnThread(threadId, { remember: false })
			return
		}
		// User-initiated switch (tab click, history click, etc). Auto-pins
		// into the *current workspace's* bucket so the thread surfaces in
		// THIS workspace's tab strip — and only this one. A foreign thread
		// opened from "Other workspaces" lands here too, read-only via
		// commit 3's gating; the foreign thread's own workspace tab strip
		// is unaffected. Use `_landOnThread` for non-user-initiated
		// transitions (startup restore, normalize) where the tab strip
		// should stay exactly as the user left it.
		const generation = ++this._switchGeneration
		await this._ensureMessageWindowLoaded(threadId)
		// Two tabs clicked in quick succession: a log read resolves in its own time, so
		// the older switch must not land after the newer one.
		if (generation !== this._switchGeneration) return
		const alreadyPinned = this.state.pinnedThreadIds.includes(threadId)
		if (alreadyPinned) {
			this._setState({ currentThreadId: threadId })
		} else {
			const newPinned = [...this.state.pinnedThreadIds, threadId]
			this._setPinsForCurrentWorkspace(newPinned, { currentThreadId: threadId })
		}
		this._afterCurrentThreadChanged(threadId)
	}

	// The model a thread runs with — the same resolution a run, the dropdown and the
	// compaction path use, so the three cannot disagree.
	getModelSelectionForThread(threadId: string | undefined): ModelSelection | null {
		return this._threadModelSelection(threadId)
	}

	async describeImageForAgent({ threadId, fileName, mimeType, bytes, question }: { threadId: string, fileName: string, mimeType: ImageMimeType, bytes: Uint8Array, question?: string }): Promise<string> {
		const primary = this._threadModelSelection(threadId)
		if (!primary) {
			throw new Error('No model is selected for this thread, so the image cannot be read. Select a vision-capable Chat model, or configure a Vision Helper model in Settings.')
		}
		const { overridesOfModel } = this._settingsService.state
		const primarySeesImages = getModelCapabilities(primary.providerName, primary.modelName, overridesOfModel).supportsVision === true
		const helperModelSelection = primarySeesImages ? primary : this._settingsService.state.modelSelectionOfFeature['VisionHelper']
		if (!helperModelSelection) {
			throw new Error(`The current Chat model (${primary.providerName}/${primary.modelName}) cannot see images, and no Vision Helper model is configured. Select a vision-capable Chat model, or choose a Vision Helper in Settings, then call read_image again.`)
		}
		return await this._describeImageBytes({
			fileName, mimeType, bytes, question,
			modelSelection: helperModelSelection,
			featureName: primarySeesImages ? 'Chat' : 'VisionHelper',
		})
	}

	// A pick made in the visible chat. It belongs to that thread; the setting follows
	// so a new chat inherits it and the features synced to Chat (Apply, SCM) track it.
	setModelSelectionForCurrentThread(modelSelection: ModelSelection): void {
		const threadId = this.state.currentThreadId
		if (threadId && this.state.allThreads[threadId]) {
			this._setThreadDraftModelSelection(threadId, modelSelection)
		}
		this._settingsService.setModelSelectionOfFeature('Chat', modelSelection)
	}

	// Phase E — set currentThreadId WITHOUT touching the pinned tab strip.
	// The strip is a stable user-curated set; reloads / startup restoration
	// must not silently pin previously-unpinned threads or it produces the
	// "every refresh adds a new tab" behavior reported during commit-2
	// testing. Same lastActive + model-restore side-effects as
	// `switchToThread` so a reload-landing thread still gets remembered.
	private async _landOnThread(threadId: string, opts?: { remember?: boolean }): Promise<void> {
		if (!this.state.allThreads[threadId]) return
		// Publish the id before reading the messages. A log thread's messages are a
		// file in the main process, so this read spans real time — and the sidebar
		// mounts inside that window. With `currentThreadId` still unset, the first
		// render calls `getCurrentThread()` on null, which throws; the error boundary
		// keeps that throw on screen for the rest of the session, so the chat pane is
		// unusable until the next launch. The message list fills in when the read lands,
		// which is the one visible cost of landing first.
		this._setState({ currentThreadId: threadId })
		await this._ensureMessageWindowLoaded(threadId)
		// Deleted while its messages were being read: do not stay landed on it.
		if (!this.state.allThreads[threadId]) {
			this._normalizeCurrentThreadInScope()
			return
		}
		this._afterCurrentThreadChanged(threadId, opts)
	}

	// Shared post-switch side-effects for both the pinning and non-pinning
	// landing paths above. Updates the per-workspace last-active map and
	// reapplies the saved per-thread model selection.
	private _afterCurrentThreadChanged(threadId: string, opts?: { remember?: boolean }): void {
		// Visiting a thread marks it read (clears the green unread dot).
		this.markThreadRead(threadId)
		// Phase E — remember "last thread looked at in this workspace" so the
		// next reload (or reopen of this workspace in another window) can
		// restore the user's place. We key on the *current window's*
		// workspace, not on the thread's tag, because a foreign-workspace
		// thread viewed in read-only mode shouldn't be remembered as the
		// landing thread for *its* workspace from this window.
		const wsUri = this.state.currentWorkspaceUri
		if (wsUri && opts?.remember !== false) {
			if (this._lastActiveThreadIdByWorkspace[wsUri] !== threadId) {
				this._lastActiveThreadIdByWorkspace[wsUri] = threadId
				this._storeLastActiveThreadIdByWorkspace()
			}
		}

		// Land on the model this chat runs with, and make the chat own it.
		//
		// The thread resolves its own selection: the run record first (what its last
		// message was actually sent with), then its draft (a pick waiting for a send),
		// then the window's Chat setting for a chat that has never had a model of its
		// own. Writing the resolved value back to the draft is what stops the two from
		// disagreeing: a pick the switch superseded is dropped rather than left as
		// something the dropdown shows but the next request would not use.
		//
		// The setting is updated too, as the default for new chats and for the features
		// synced to Chat (Apply, SCM). Fire-and-forget: the switch already took effect
		// visually, and the dropdown reads the thread.
		const resolved = this._threadModelSelection(threadId)
		if (!resolved) return
		this._setThreadDraftModelSelection(threadId, resolved)
		const current = this._settingsService.state.modelSelectionOfFeature['Chat']
		const alreadyMatches = current
			&& current.providerName === resolved.providerName
			&& current.modelName === resolved.modelName
		if (!alreadyMatches) {
			this._settingsService.setModelSelectionOfFeature('Chat', resolved)
		}
	}


	// Resolve the workspace identity to stamp on a freshly-created thread.
	// Returns `{}` for empty-window / no-folder startups — the caller threads
	// that through to `newThreadObject`, which leaves `workspaceUri/Label`
	// undefined ("unscoped" thread, visible in every workspace's list until
	// claimed via Move). For multi-root workspaces we use the `.code-workspace`
	// file URI as identity (NOT individual folder URIs) — splitting/joining
	// roots into a different `.code-workspace` is intentionally treated as a
	// new workspace, accepted small footgun. Label = basename minus the
	// `.code-workspace` extension for legibility.
	private _getCurrentWorkspaceIdentity(): { uri?: string, label?: string } {
		const workspace = this._workspaceContextService.getWorkspace()
		const identifier = toWorkspaceIdentifier(workspace)
		if ('uri' in identifier) {
			// single-folder
			const label = resourceBasename(identifier.uri) || identifier.uri.toString()
			return { uri: identifier.uri.toString(), label }
		}
		if ('configPath' in identifier) {
			const configName = resourceBasename(identifier.configPath)
			if (configName !== 'workspace.json' && configName.endsWith('.code-workspace')) {
				// Saved .code-workspace file — use configPath as identity.
				const label = configName.replace(/\.code-workspace$/, '') || configName
				return { uri: identifier.configPath.toString(), label }
			}
			// Untitled workspace (temp workspace.json) — fall through to
			// first-folder identity below so adding/removing extra folders
			// doesn't break thread ownership.
		}
		// Single-folder or untitled multi-root: use the first folder's URI
		// as identity. For untitled multi-root, this deliberately matches
		// the single-folder identity so threads stay in scope when the
		// user adds/removes folders without saving a .code-workspace.
		if (workspace.folders.length > 0) {
			const primaryUri = workspace.folders[0].uri.toString()
			const firstName = resourceBasename(workspace.folders[0].uri) || primaryUri
			const extra = workspace.folders.length - 1
			const label = extra > 0 ? `${firstName} (+${extra})` : firstName
			return { uri: primaryUri, label }
		}
		// True empty window — no folders at all. Threads become unscoped.
		return {}
	}

	// Phase E — gate every thread-mutating service entry point. Foreign
	// threads (tagged to another workspace) are read-only from this
	// window: send, edit, approve/reject, and
	// staging-selection writes all short-circuit when this returns true.
	// Centralised here (instead of each method copy-pasting the predicate)
	// so the rule stays consistent and a future change to the read-only
	// definition only needs editing in one place.
	//
	// Logs a console warning when a guard fires. Not a notification —
	// this should never happen via normal UI (commit 4's Copy/Move banner
	// gates user actions before they reach the service). A warning here
	// flags either a UI bug (clickable button that should have been
	// disabled) or a programmatic caller that bypassed the UI; both worth
	// surfacing during development.
	private _isThreadMutationBlocked(threadId: string, op: string): boolean {
		const thread = this.state.allThreads[threadId]
		if (!isThreadReadOnly(thread, this.state.currentWorkspaceUri)) return false
		console.warn(`[void/chat] blocked '${op}' on read-only foreign thread`, {
			threadId,
			threadWorkspace: thread?.workspaceUri,
			currentWorkspace: this.state.currentWorkspaceUri,
		})
		return true
	}

	// Phase E — "claim on engagement". An unscoped thread (workspaceUri ===
	// undefined) is otherwise visible in every workspace's list, which is
	// confusing in practice: when the user actually engages with such a
	// thread from a workspaced window (sends a message, reuses an empty
	// thread via `+`), they expect it to *become* this workspace's thread.
	// This helper tags it idempotently. No-ops in three safe cases:
	//   - thread already tagged (any workspace): never silently move it
	//   - empty window (no current workspace): nothing to claim it for
	//   - thread doesn't exist: defensive
	// Returns true when a tag write actually happened so callers can decide
	// whether to forward the new state to subscribers in their existing
	// `_setState` calls (saves a redundant emit).
	private _claimThreadForCurrentWorkspaceIfUnscoped(threadId: string): boolean {
		const wsUri = this.state.currentWorkspaceUri
		if (!wsUri) return false
		const t = this.state.allThreads[threadId]
		if (!t || t.workspaceUri) return false
		const identity = this._getCurrentWorkspaceIdentity()
		const updatedThread = { ...t, workspaceUri: identity.uri, workspaceLabel: identity.label }
		const newThreads = { ...this.state.allThreads, [threadId]: updatedThread }
		this._storeThread(threadId, updatedThread)
		this._setState({ allThreads: newThreads })
		return true
	}

	// Phase E — defensive guard + startup landing logic. Snaps the current
	// thread to a thread that's *pinned in this workspace*. Used by:
	//   - constructor end (lands on existing thread instead of creating new)
	//   - any future code path that risks setting currentThreadId to
	//     something not in this workspace's tab strip
	// Cascade:
	//   1. per-workspace last-active (must exist + still pinned here)
	//   2. newest pinned-in-workspace thread by lastModified
	//   3. openNewThread (creates / reuses an empty thread, auto-pins)
	//
	// Pin storage is per-workspace, so any thread in `state.pinnedThreadIds`
	// is by definition "in this workspace's strip" — no `isThreadInWorkspaceScope`
	// filter needed. A foreign thread in the strip (opened from "Other
	// workspaces" via switchToThread) is a legitimate landing target — the
	// user pinned it here and will be locked out of mutations by commit 3's
	// gates regardless. Empty windows fall through step 1 cleanly: the map
	// is keyed by workspace URI; the `''` empty-window key gets its own
	// last-active slot via the same path.
	private _normalizeCurrentThreadInScope(): void {
		const cur = this.state.allThreads[this.state.currentThreadId]
		const isPinned = (id: string) => this.state.pinnedThreadIds.includes(id)
		// Already on a thread that's in this workspace's strip? Done.
		if (cur && isPinned(cur.id)) return

		const lastActiveKey = this.state.currentWorkspaceUri
		// (1) per-workspace last-active, validated against current pin set.
		//     Self-heal any stale entry (dead ref / unpinned in this ws)
		//     so it doesn't keep blocking step (2).
		if (lastActiveKey) {
			const lastId = this._lastActiveThreadIdByWorkspace[lastActiveKey]
			if (lastId) {
				if (this.state.allThreads[lastId] && isPinned(lastId)) {
					void this._landOnThread(lastId)
					return
				}
				delete this._lastActiveThreadIdByWorkspace[lastActiveKey]
				this._storeLastActiveThreadIdByWorkspace()
			}
		}
		// (2) newest pinned-in-this-workspace thread by lastModified.
		const pinnedCandidates = this.state.pinnedThreadIds
			.map(id => this.state.allThreads[id])
			.filter((t): t is NonNullable<typeof t> => !!t)
			.sort((a, b) => (b.lastModified ?? '').localeCompare(a.lastModified ?? ''))
		if (pinnedCandidates.length > 0) {
			void this._landOnThread(pinnedCandidates[0].id)
			return
		}
		// (3) Empty strip in this workspace. Mint a fresh pinned thread —
		//     standard "blank slate" so the chat pane has something to render.
		this.openNewThread()
	}

	openNewThread() {
		// if an empty thread already exists *in the current workspace scope*,
		// reuse it instead of spawning yet another. We deliberately don't
		// hijack empty threads tagged to a *different* workspace — those
		// belong to that workspace's scope and reusing them would silently
		// migrate them. Unscoped empty threads (legacy / pre-feature) are
		// considered fair game and get reused as-is (Move would re-tag them
		// later).
		const { allThreads: currentThreads, currentWorkspaceUri } = this.state
		for (const threadId in currentThreads) {
			const t = currentThreads[threadId]
			if (!t || t.messages.length !== 0) continue
			// A child is not the user's chat. It is empty only between creation and
			// the task message landing, but that window is real, and adopting the child
			// as the new tab would hand the user a thread that reports to a parent.
			if (isChildThread(t)) continue
			// Skip threads whose messages haven't been loaded — they might
			// have messages in storage that just aren't in memory yet.
			if (!this._loadedMessageThreadIds.has(threadId)) continue
			if (!isThreadInWorkspaceScope(t, currentWorkspaceUri)) continue
			// Claim BEFORE switch: if we reuse an unscoped legacy empty
			// thread in a workspaced window, tag it so it's no longer "shared
			// across all workspaces" the moment the user starts typing in it.
			// Idempotent + scoped to unscoped-only, so a properly-tagged empty
			// thread (whether for this workspace or any other) is left alone.
			this._claimThreadForCurrentWorkspaceIfUnscoped(threadId)
			void this.switchToThread(threadId)
			return
		}
		// otherwise, start a new thread, stamped with current workspace
		const newThread = newThreadObject(this._getCurrentWorkspaceIdentity())

		// update state — also auto-pin so it becomes the active tab
		const newThreads: ChatThreads = {
			...currentThreads,
			[newThread.id]: newThread
		}
		const newPinned = this.state.pinnedThreadIds.includes(newThread.id)
			? this.state.pinnedThreadIds
			: [...this.state.pinnedThreadIds, newThread.id]
		this._storeThread(newThread.id, newThread, true)
		this._loadedMessageThreadIds.add(newThread.id) // new threads start empty — no need to load
		this._loadedMessageWindowThreadIds.add(newThread.id)
		this._createEmptyMessageController(newThread.id)
		this._setPinsForCurrentWorkspace(newPinned, { allThreads: newThreads, currentThreadId: newThread.id })
	}

	// Create a thread without switching to it or pinning it. `openNewThread` is
	// the user-facing version (switches + auto-pins); this is the programmatic
	// one — callers that never render the thread themselves (the integration
	// channel's remote conversations) must not touch currentThreadId or the
	// tab strip. The thread shows up in thread history like any other.
	createThread(): string {
		const newThread = newThreadObject(this._getCurrentWorkspaceIdentity())
		this._storeThread(newThread.id, newThread, true)
		this._loadedMessageThreadIds.add(newThread.id) // new threads start empty — no need to load
		this._loadedMessageWindowThreadIds.add(newThread.id)
		this._createEmptyMessageController(newThread.id)
		this._setState({ allThreads: { ...this.state.allThreads, [newThread.id]: newThread } })
		return newThread.id
	}


	deleteThread(threadId: string): void {
		const { allThreads: currentThreads } = this.state
		const deletedThread = currentThreads[threadId]

		this.markThreadRead(threadId)
		this.clearQueuedMessages(threadId)
		this._failedCodespanLinks.delete(threadId)

		// Clean up image files owned by this thread. Ownership is directory-shaped,
		// so this is one recursive delete with no reference scan. Files in the
		// legacy flat `voidImages/` directory are deliberately untouched: they have
		// no owner, they may be shared with a duplicated thread, and
		// `thread-storage.md` §1.5 step 4 collects them.
		if (deletedThread) {
			this._fileService.del(threadImageDir(this._globalStorageHome(), threadId), { recursive: true })
				.catch(() => { /* no images, or the directory is already gone */ })
		}
		// The controller owns the log/keys deletion. Queue it before the map entry is
		// dropped, but publish the removal from `state` below first: any read that was
		// already in flight checks `state.allThreads` before publishing and must not
		// resurrect a thread whose delete was requested.
		const controller = deletedThread || this._messageControllers.has(threadId)
			? this._messageControllerOf(threadId)
			: undefined

		// delete the thread
		const newThreads = { ...currentThreads };
		delete newThreads[threadId];

		// Drop the deleted thread from EVERY workspace's pin bucket — pins
		// are now per-workspace, so the same thread can be pinned in multiple
		// places. Without iterating all buckets, deleting from workspace A
		// would leave a ghost pin in workspace B's tab strip on reload.
		let pinMapChanged = false
		for (const k of Object.keys(this._pinnedThreadIdsByWorkspace)) {
			const before = this._pinnedThreadIdsByWorkspace[k]
			const after = before.filter(id => id !== threadId)
			if (after.length !== before.length) {
				this._pinnedThreadIdsByWorkspace[k] = after
				pinMapChanged = true
			}
		}
		if (pinMapChanged) this._storePinnedThreadIdsByWorkspace()
		const newPinned = this._pinnedThreadIdsByWorkspace[this._currentPinKey()] ?? []

		// release in-memory telemetry state (rid map + sysMessage snapshot used
		// for flip detection) so neither map grows forever. The on-disk log file
		// for the deleted thread is kept — it may still have analysis value and
		// the user can purge the whole voidRequestLogs dir when they want to
		// reclaim.
		this._telemetryRidByThread.delete(threadId)
		this._pendingImageBytesByThread.delete(threadId)
		this._requestTelemetryService.forgetThread(threadId)
		this._loadedMessageThreadIds.delete(threadId)
		this._loadedMessageWindowThreadIds.delete(threadId)
		this._messageWindowStartByThread.delete(threadId)
		this._loadingOlderThreadIds.delete(threadId)
		this._olderPageLoads.delete(threadId)

		// Clean up stream state and throttle scheduler to prevent memory leaks
		delete this.streamState[threadId]
		this._stepStartedAtOfThreadId.delete(threadId)
		this._childRunStartedAtOfThreadId.delete(threadId)
		this._pendingWakesOfThreadId.delete(threadId)
		this._startingNextTurnOfThreadId.delete(threadId)
		this._standbyNotifiedThreadIds.delete(threadId)
		this._sessionChildIds.delete(threadId)
		this._collectedChildIds.delete(threadId)
		const throttleEntry = this._streamTextThrottle.get(threadId)
		if (throttleEntry) {
			throttleEntry.scheduler.dispose()
			this._streamTextThrottle.delete(threadId)
		}

		// Phase E — also clear any per-workspace last-active pointers to this
		// thread so it doesn't get auto-pinned back via restore on next reload.
		// (Restore self-heals dead refs anyway, but doing it here is cheap and
		// makes the storage state consistent immediately, which is helpful
		// when debugging via direct SQLite inspection.)
		this._clearLastActiveEntriesForThread(threadId)

		this._storeThread(threadId, undefined)
		this._setState({ ...this.state, allThreads: newThreads, pinnedThreadIds: newPinned })
		if (controller) {
			void controller.delete()
				.then(() => {
					if (this._messageControllers.get(threadId) === controller) {
						this._messageControllers.delete(threadId)
						this._messageControllerFormats.delete(threadId)
					}
				})
				.catch(error => console.error('[thread-log] delete failed:', error))
		}
	}

	async duplicateThread(threadId: string): Promise<string | undefined> {
		await this._ensureMessagesLoaded(threadId)
		const { allThreads: currentThreads } = this.state
		const threadToDuplicate = currentThreads[threadId]
		if (!threadToDuplicate) return undefined
		const newThread = {
			// Not `deepClone`: it rebuilds objects as plain ones, which strips a URI's
			// prototype and with it `fsPath` and `toJSON`. See `deepCloneWithUris`.
			...deepCloneWithUris(threadToDuplicate),
			id: generateUuid(),
		}
		delete newThread.messageWindow
		// The copy's image uris point into the source thread's directory, which is
		// deleted with the source — give the copy its own bytes, exactly as
		// `copyThreadToCurrentWorkspace` does.
		await this._copyOwnedImages(threadId, newThread.id, newThread.messages)
		// Pin the duplicate right after the original, so the new tab appears
		// next to the source tab (natural position). Fall back to append if
		// the source isn't pinned in this workspace. The duplicate inherits
		// `workspaceUri` from the source — if the source was foreign here,
		// the duplicate is foreign too (read-only); user can Move via commit
		// 4 if they want to claim it.
		this._storeThread(newThread.id, newThread, true)
		this._createEmptyMessageController(newThread.id)
		try {
			await this._replaceAllMessages(newThread.id, newThread.messages)
		}
		catch (error) {
			this._messageControllers.delete(newThread.id)
			this._messageControllerFormats.delete(newThread.id)
			this._storeThread(newThread.id, undefined)
			throw error
		}
		this._loadedMessageThreadIds.add(newThread.id) // duplicated thread already has messages in memory
		this._loadedMessageWindowThreadIds.add(newThread.id)
		// Both the map and the pins are read after the await: a concurrent message,
		// stream commit or tab operation during the image copy and log write must
		// survive, so the new thread is added to the state that exists now.
		const srcIdx = this.state.pinnedThreadIds.indexOf(threadId)
		const newPinned = [...this.state.pinnedThreadIds]
		if (srcIdx === -1) newPinned.push(newThread.id)
		else newPinned.splice(srcIdx + 1, 0, newThread.id)
		this._setPinsForCurrentWorkspace(newPinned, { allThreads: { ...this.state.allThreads, [newThread.id]: newThread } })
		// The duplicate is inserted above without passing through `switchToThread`, so
		// publish its bounded window now rather than falling back to rendering all
		// resident messages until it is first selected.
		await this._ensureMessageWindowLoaded(newThread.id)
		return newThread.id
	}

	// Phase E commit 4 — claim a foreign thread into the current workspace by
	// cloning. Source thread is untouched (still owned by its origin
	// workspace). The clone gets a fresh id, the current workspace's
	// identity, and `importedFrom*` provenance fields so a future audit can
	// trace it back. Usage / compaction counters are reset because the
	// "lifetime cost" of the source thread accrued in another workspace's
	// context — carrying the totals over is misleading. Messages,
	// model selection, and staging all carry over verbatim.
	//
	// Auto-pins the new thread + switches to it, mirroring the user's
	// expectation that "Copy" produces something they can immediately work
	// on. Returns the new id so the caller (banner button) can follow up
	// with UI work if needed.
	async copyThreadToCurrentWorkspace(threadId: string): Promise<string | undefined> {
		await this._ensureMessagesLoaded(threadId)
		const source = this.state.allThreads[threadId]
		if (!source) return undefined
		const identity = this._getCurrentWorkspaceIdentity()
		const newId = generateUuid()
		const cloned: ThreadType = {
			// Not `deepClone` — see the note in `duplicateThread`.
			...deepCloneWithUris(source),
			id: newId,
			workspaceUri: identity.uri,
			workspaceLabel: identity.label,
			importedFromWorkspaceUri: source.workspaceUri,
			importedFromThreadId: source.id,
			importedAt: Date.now(),
			lastModified: new Date().toISOString(),
			// Reset usage telemetry: lifetime totals on the source accrued in
			// another workspace's request stream and don't represent this
			// thread's cost going forward. `latestUsage` is per-request so
			// it gets refreshed on the next send anyway, but clearing keeps
			// the TokenUsageRing accurate immediately after Copy.
			latestUsage: undefined,
			cumulativeUsageThisThread: undefined,
			latestCompaction: undefined,
			cumulativeCompactionThisThread: undefined,
		}
		delete cloned.messageWindow
		// The clone's messages are deep copies whose image uris still point into
		// the *source* thread's directory, and that directory is deleted with the
		// source. Give the copy its own bytes before anything is persisted.
		await this._copyOwnedImages(threadId, newId, cloned.messages)

		this._storeThread(newId, cloned, true)
		this._createEmptyMessageController(newId)
		try {
			await this._replaceAllMessages(newId, cloned.messages)
		}
		catch (error) {
			this._messageControllers.delete(newId)
			this._messageControllerFormats.delete(newId)
			this._storeThread(newId, undefined)
			throw error
		}
		this._loadedMessageThreadIds.add(newId) // cloned thread already has messages in memory
		this._loadedMessageWindowThreadIds.add(newId)
		// Drop in-memory telemetry mirrors for the new id (defensive — should
		// be empty since the id is fresh, but keeps the maps strictly
		// in-sync with what's persisted on the thread).
		delete this.latestUsageOfThreadId[newId]
		delete this.cumulativeUsageThisThreadOfThreadId[newId]
		delete this.latestCompactionOfThreadId[newId]
		delete this.cumulativeCompactionThisThreadOfThreadId[newId]

		// Read the map after the awaits: concurrent message commits or tab changes
		// during the image copy and log write belong to the state, not to the snapshot
		// that existed when the copy started.
		// `_replaceAllMessages` published the clone with its runtime message window;
		// keep that object rather than overwriting it with the pre-publish clone.
		this._setState({ allThreads: { ...this.state.allThreads, [newId]: this.state.allThreads[newId] ?? cloned } })
		// Use switchToThread so the auto-pin + last-active update flows
		// through the established channels rather than open-coding them.
		await this.switchToThread(newId)
		return newId
	}

	// Phase E commit 4 — claim a foreign thread by re-tagging in place.
	// Source thread's `workspaceUri` flips to the current workspace's, so
	// it disappears from its origin workspace's history and starts showing
	// up in this one's default list. No clone, no usage reset — same
	// thread, just a new owner. Auto-pins to current workspace's tab strip;
	// drops it from the *origin* workspace's pin bucket if it was there.
	//
	// Use case: "I started this thread in workspace X by accident, fix it".
	// The destructive bit (origin workspace loses access from default
	// view) is the deliberate trade-off — that's why Copy is offered as
	// the alternative.
	moveThreadToCurrentWorkspace(threadId: string): string | undefined {
		const source = this.state.allThreads[threadId]
		if (!source) return undefined
		const identity = this._getCurrentWorkspaceIdentity()
		// No-op if it's already this workspace's (or empty-window with no
		// identity to assign). Caller (banner) shouldn't even offer Move
		// in those cases, but defensive check for any direct API calls.
		if (source.workspaceUri === identity.uri) {
			void this.switchToThread(threadId)
			return threadId
		}

		// Drop from the origin workspace's pin bucket — once re-tagged it's
		// no longer "in scope" there per the new model, so leaving the pin
		// would render an out-of-place tab in that workspace's strip on
		// next reload. The current workspace's auto-pin happens via
		// switchToThread below.
		const originKey = source.workspaceUri ?? ''
		if (originKey && this._pinnedThreadIdsByWorkspace[originKey]?.includes(threadId)) {
			const filtered = this._pinnedThreadIdsByWorkspace[originKey].filter(id => id !== threadId)
			if (filtered.length === 0) delete this._pinnedThreadIdsByWorkspace[originKey]
			else this._pinnedThreadIdsByWorkspace[originKey] = filtered
			this._storePinnedThreadIdsByWorkspace()
		}
		// Same logic for the origin workspace's last-active pointer.
		if (originKey && this._lastActiveThreadIdByWorkspace[originKey] === threadId) {
			delete this._lastActiveThreadIdByWorkspace[originKey]
			this._storeLastActiveThreadIdByWorkspace()
		}

		const updated: ThreadType = {
			...source,
			workspaceUri: identity.uri,
			workspaceLabel: identity.label,
			lastModified: new Date().toISOString(),
		}
		const newThreads = { ...this.state.allThreads, [threadId]: updated }
		this._storeThread(threadId, updated)
		this._setState({ allThreads: newThreads })
		void this.switchToThread(threadId)
		return threadId
	}

	pinThread(threadId: string): void {
		if (!this.state.allThreads[threadId]) return
		if (this.state.pinnedThreadIds.includes(threadId)) return
		const newPinned = [...this.state.pinnedThreadIds, threadId]
		this._setPinsForCurrentWorkspace(newPinned)
	}

	unpinThread(threadId: string): void {
		if (!this.state.pinnedThreadIds.includes(threadId)) return
		const newPinned = this.state.pinnedThreadIds.filter(id => id !== threadId)

		// Phase E — clear the per-workspace last-active map of any pointers
		// to this thread *for the current workspace only*. Other workspaces
		// may still legitimately have it pinned + last-active; their entries
		// stand. Without this clear, the next reload of THIS workspace
		// resurrects the thread via the restore-last-active path → auto-pin
		// → unpin defeated.
		const wsKey = this._currentPinKey()
		if (wsKey && this._lastActiveThreadIdByWorkspace[wsKey] === threadId) {
			delete this._lastActiveThreadIdByWorkspace[wsKey]
			this._storeLastActiveThreadIdByWorkspace()
		}

		// If the user removed the tab they're currently looking at, jump to
		// a neighboring pinned tab in this workspace so the chat pane doesn't
		// show stale content. Per-workspace pin storage means `newPinned` is
		// already correctly scoped — no extra filter needed (commit-2's
		// `isThreadInWorkspaceScope` filter here is now redundant). Falling
		// through to `openNewThread()` is correct when this workspace's
		// strip is empty: lands on per-workspace last-active or mints a
		// fresh thread tagged to the current workspace.
		if (this.state.currentThreadId === threadId) {
			if (newPinned.length > 0) {
				this._setPinsForCurrentWorkspace(newPinned, { currentThreadId: newPinned[newPinned.length - 1] })
			} else {
				this._setPinsForCurrentWorkspace(newPinned)
				this.openNewThread()
			}
		} else {
			this._setPinsForCurrentWorkspace(newPinned)
		}
	}


	// Mirrors `reorderCustomModel` (settings service): splice source out,
	// recompute target index in the resulting array, splice source back in
	// at `position` relative to the target. Routes through
	// `_setPinsForCurrentWorkspace` so persistence + multi-window sync are
	// inherited. Operates on `this.state.pinnedThreadIds` (the current
	// workspace projection) — `_pinnedThreadIdsByWorkspace[currentKey]` is
	// the same array, kept consistent by `_setPinsForCurrentWorkspace`.
	reorderPinnedThread(threadId: string, targetThreadId: string, position: 'before' | 'after'): boolean {
		if (threadId === targetThreadId) return false

		const pins = this.state.pinnedThreadIds
		const fromIdx = pins.indexOf(threadId)
		const toIdx = pins.indexOf(targetThreadId)
		if (fromIdx === -1 || toIdx === -1) return false

		const without = [...pins.slice(0, fromIdx), ...pins.slice(fromIdx + 1)]
		const targetAfterRemoval = without.indexOf(targetThreadId)
		const insertAt = position === 'before' ? targetAfterRemoval : targetAfterRemoval + 1
		const newPinned = [
			...without.slice(0, insertAt),
			threadId,
			...without.slice(insertAt),
		]

		// Identity check: if the new array equals the old (e.g. dropping
		// 'after' onto your immediate left neighbor when you're already to
		// its right), don't dirty storage or trigger a re-render.
		if (newPinned.length === pins.length && newPinned.every((id, i) => id === pins[i])) return false

		this._setPinsForCurrentWorkspace(newPinned)
		return true
	}


	setThreadCustomTitle(threadId: string, title: string | undefined): void {
		if (this._isThreadMutationBlocked(threadId, 'setThreadCustomTitle')) return
		const { allThreads } = this.state
		const oldThread = allThreads[threadId]
		if (!oldThread) return

		// Normalize: empty / whitespace-only resets to default. Storing
		// `undefined` (vs `''`) keeps the persisted JSON minimal — the
		// field disappears from the serialized thread when reset.
		const trimmed = title?.trim()
		const next = trimmed && trimmed.length > 0 ? trimmed : undefined

		// No-op when the value didn't actually change. Both sides
		// normalize to `undefined` for the empty case so a rename to
		// the same string doesn't dirty the storage blob.
		const current = oldThread.customTitle && oldThread.customTitle.trim().length > 0 ? oldThread.customTitle : undefined
		if (current === next) return

		const newThread: ThreadType = { ...oldThread, customTitle: next, lastModified: new Date().toISOString() }
		const newThreads = { ...allThreads, [threadId]: newThread }
		this._storeThread(threadId, newThread)
		this._setState({ allThreads: newThreads })
	}

	setThreadPermissionMode(threadId: string, mode: ThreadPermissionMode): void {
		if (this._isThreadMutationBlocked(threadId, 'setThreadPermissionMode')) return
		const { allThreads } = this.state
		const oldThread = allThreads[threadId]
		if (!oldThread) return

		const next = normalizeThreadPermissionMode(mode)
		if (oldThread.permissionMode === next) return

		const newThread: ThreadType = { ...oldThread, permissionMode: next, lastModified: new Date().toISOString() }
		const newThreads = { ...allThreads, [threadId]: newThread }
		this._storeThread(threadId, newThread)
		this._setState({ allThreads: newThreads })

		this._metricsService.capture('Chat Permission Mode Change', { mode: next })

		// If this thread is paused awaiting approval and the raised level would
		// now auto-approve the pending tool, resume it — the approval buttons
		// already disappear for auto-approved tools, so without this the
		// thread would be stuck with no way to continue except Stop.
		this._resumeAwaitingApprovalIfAutoApproved(threadId)
	}

	// The full auto-approval decision for a tool call on a thread: the
	// effective mode (global config OR the thread's permission-mode grant,
	// whichever allows more), the workspace-scoping URI check, and the
	// per-workspace terminal command allowlist. Single source of truth shared
	// by the approval gate in `_runToolCall` and by
	// `_resumeAwaitingApprovalIfAutoApproved` so both always agree — the UI
	// hides approval buttons based on the same effective mode.
	private _isToolAutoApproved(threadId: string, toolName: ToolName, toolParams: ToolCallParams<ToolName> | undefined): boolean {
		const isBuiltInTool = isABuiltinToolName(toolName)
		const approvalType = isBuiltInTool ? approvalTypeOfBuiltinToolName[toolName] : 'MCP tools'
		if (!approvalType) return false

		// Tri-state resolution:
		//   'off'       → always prompt
		//   'all'       → skip prompt
		//   'workspace' → skip prompt iff target URI is inside an open workspace folder.
		//                 For non-workspace-scoped tiers ('terminal', 'MCP tools'),
		//                 'workspace' is semantically equivalent to 'all' — commands/MCPs
		//                 don't have a single target URI to scope against and can
		//                 legitimately operate outside the workspace.
		const mode = effectiveAutoApproveMode(approvalType, this._settingsService.state.globalSettings.autoApprove[approvalType], this.state.allThreads[threadId]?.permissionMode)
		let autoApprove = false
		if (mode === 'all') {
			autoApprove = true
		} else if (mode === 'workspace') {
			if (approvalIsWorkspaceScoped(approvalType) && isBuiltInTool) {
				const targetUri = (toolParams as { uri?: URI } | undefined)?.uri
				const sourceUri = (toolParams as { sourceUri?: URI } | undefined)?.sourceUri
				const targetUri2 = (toolParams as { targetUri?: URI } | undefined)?.targetUri
				const urisToCheck = [targetUri, sourceUri, targetUri2].filter((u): u is URI => !!u)
				autoApprove = urisToCheck.length > 0 && urisToCheck.every(u => this._workspaceContextService.isInsideWorkspace(u))
			} else {
				autoApprove = true
			}
		}

		// Terminal command allowlist — check if the command matches a prefix
		// in the per-workspace allowlist (added via "Always approve" button).
		if (!autoApprove && approvalType === 'terminal' && isBuiltInTool) {
			const terminalParams = toolParams as BuiltinToolCallParams['run_command'] | BuiltinToolCallParams['run_persistent_command']
			if (terminalParams && 'command' in terminalParams) {
				const allowlist = this._terminalToolService.getAutoApproveAllowlist()
				if (shouldAutoApprove(terminalParams.command, allowlist)) {
					autoApprove = true
				}
			}
		}

		return autoApprove
	}

	// If the thread is paused awaiting user approval and the FIRST pending
	// tool would now be auto-approved (effective level rose — permission mode
	// raised or global auto-approve turned on), approve it programmatically:
	// terminal tools fire their concurrent path, everything else restarts the
	// agent with that tool — exactly what the user's button click would do.
	// Any remaining pending tools are then handled by the normal batch drain,
	// which auto-approves them through the same raised level. Without this,
	// the UI hides the (now dead) approval buttons and the thread is stuck
	// until the user presses Stop.
	private _resumeAwaitingApprovalIfAutoApproved(threadId: string) {
		if (this.streamState[threadId]?.isRunning !== 'awaiting_user') return
		const pending = this._getPendingBatchTools(threadId)
		if (pending.length === 0) return

		const first = pending[0]
		if (!this._isToolAutoApproved(threadId, first.name, first.params)) return

		const name = first.name
		if (isABuiltinToolName(name) && approvalTypeOfBuiltinToolName[name] === 'terminal') {
			this.approveToolRequest(threadId, first.id)
		} else {
			this.approveLatestToolRequest(threadId)
		}
	}

	private async _addMessageToThread(threadId: string, message: ChatMessage): Promise<number> {
		if (!this.state.allThreads[threadId]) return -1
		return this._appendMessage(threadId, message)
	}

	// sets the currently selected message (must be undefined if no message is selected)
	setCurrentlyFocusedMessageIdx(messageIdx: number | undefined) {

		const threadId = this.state.currentThreadId
		const thread = this.state.allThreads[threadId]
		if (!thread) return

		this._setState({
			allThreads: {
				...this.state.allThreads,
				[threadId]: {
					...thread,
					state: {
						...thread.state,
						focusedMessageIdx: messageIdx,
					}
				}
			}
		})

	}


	addNewStagingSelection(newSelection: StagingSelectionItem): void {
		// Phase E — staging selections feed into the next user-message send.
		// Block on read-only foreign threads so the user can't queue file
		// context that would only be discarded by the addUserMessage gate.
		if (this._isThreadMutationBlocked(this.state.currentThreadId, 'addNewStagingSelection')) return

		const focusedMessageIdx = this.getCurrentFocusedMessageIdx()

		// set the selections to the proper value
		let selections: StagingSelectionItem[] = []
		let setSelections = (s: StagingSelectionItem[]) => { }

		if (focusedMessageIdx === undefined) {
			selections = this.getCurrentThreadState().stagingSelections
			setSelections = (s: StagingSelectionItem[]) => this.setCurrentThreadState({ stagingSelections: s })
		} else {
			selections = this.getCurrentMessageState(focusedMessageIdx).stagingSelections
			setSelections = (s) => this.setCurrentMessageState(focusedMessageIdx, { stagingSelections: s })
		}

		// if matches with existing selection, overwrite (since text may change)
		const idx = findStagingSelectionIndex(selections, newSelection)
		if (idx !== null && idx !== -1) {
			setSelections([
				...selections!.slice(0, idx),
				newSelection,
				...selections!.slice(idx + 1, Infinity)
			])
		}
		// if no match, add it
		else {
			setSelections([...(selections ?? []), newSelection])
		}
	}


	// Pops the staging selections from the current thread's state
	popStagingSelections(numPops: number): void {
		if (this._isThreadMutationBlocked(this.state.currentThreadId, 'popStagingSelections')) return

		numPops = numPops ?? 1;

		const focusedMessageIdx = this.getCurrentFocusedMessageIdx()

		// set the selections to the proper value
		let selections: StagingSelectionItem[] = []
		let setSelections = (s: StagingSelectionItem[]) => { }

		if (focusedMessageIdx === undefined) {
			selections = this.getCurrentThreadState().stagingSelections
			setSelections = (s: StagingSelectionItem[]) => this.setCurrentThreadState({ stagingSelections: s })
		} else {
			selections = this.getCurrentMessageState(focusedMessageIdx).stagingSelections
			setSelections = (s) => this.setCurrentMessageState(focusedMessageIdx, { stagingSelections: s })
		}

		setSelections([
			...selections.slice(0, selections.length - numPops)
		])

	}

	// set message.state
	private _setCurrentMessageState(state: Partial<UserMessageState>, messageIdx: number): void {
		const threadId = this.state.currentThreadId
		if (!this.state.allThreads[threadId]) return
		void this._setCurrentMessageStateAsync(threadId, state, messageIdx)
			.catch(error => console.error('[thread] set message state failed:', error))
	}

	private async _setCurrentMessageStateAsync(threadId: string, state: Partial<UserMessageState>, messageIdx: number): Promise<void> {
		await this._ensureMessagesLoaded(threadId)
		if (!this.state.allThreads[threadId]) return
		await this._runMessageOperation(
			threadId,
			controller => controller.updateAt(messageIdx, message => message.role === 'user'
				? { ...message, state: { ...message.state, ...state } }
				: message),
			{ persistMetadata: true },
		)
	}

	// set thread.state
	private _setThreadState(threadId: string, state: Partial<ThreadType['state']>, doNotRefreshMountInfo?: boolean): void {
		const thread = this.state.allThreads[threadId]
		if (!thread) return

		this._setState({
			allThreads: {
				...this.state.allThreads,
				[thread.id]: {
					...thread,
					state: {
						...thread.state,
						...state
					}
				}
			}
		}, doNotRefreshMountInfo)

	}


	// closeCurrentStagingSelectionsInThread = () => {
	// 	const currThread = this.getCurrentThreadState()

	// 	// close all stagingSelections
	// 	const closedStagingSelections = currThread.stagingSelections.map(s => ({ ...s, state: { ...s.state, isOpened: false } }))

	// 	const newThread = currThread
	// 	newThread.stagingSelections = closedStagingSelections

	// 	this.setCurrentThreadState(newThread)

	// }

	// closeCurrentStagingSelectionsInMessage: IChatThreadService['closeCurrentStagingSelectionsInMessage'] = ({ messageIdx }) => {
	// 	const currMessage = this.getCurrentMessageState(messageIdx)

	// 	// close all stagingSelections
	// 	const closedStagingSelections = currMessage.stagingSelections.map(s => ({ ...s, state: { ...s.state, isOpened: false } }))

	// 	const newMessage = currMessage
	// 	newMessage.stagingSelections = closedStagingSelections

	// 	this.setCurrentMessageState(messageIdx, newMessage)

	// }



	getCurrentThreadState = () => {
		const currentThread = this.getCurrentThread()
		return currentThread.state
	}
	setCurrentThreadState = (newState: Partial<ThreadType['state']>) => {
		this._setThreadState(this.state.currentThreadId, newState)
	}

	// gets `staging` and `setStaging` of the currently focused element, given the index of the currently selected message (or undefined if no message is selected)

	getCurrentMessageState(messageIdx: number): UserMessageState {
		const thread = this.getCurrentThread()
		const currMessage = this._messageAtGlobalIndex(thread, messageIdx)
		if (!currMessage || currMessage.role !== 'user') return defaultMessageState
		return currMessage.state
	}
	setCurrentMessageState(messageIdx: number, newState: Partial<UserMessageState>) {
		const thread = this.getCurrentThread()
		const currMessage = this._messageAtGlobalIndex(thread, messageIdx)
		if (!currMessage || currMessage.role !== 'user') return
		this._setCurrentMessageState(newState, messageIdx)
	}


	// ── Manual compaction ────────────────────────────────────────────────

	/**
	 * What a compaction with these settings would do, for the dialog's preview.
	 * Same call the compaction itself makes, so the numbers the user is shown
	 * cannot drift from the numbers that run.
	 */
	getCompactionPlan({ turns }: { turns: number }): (CompactionPlan & { charsPerToken: number }) | null {
		const thread = this.state.allThreads[this.state.currentThreadId]
		const modelSelection = this._threadModelSelection(this.state.currentThreadId)
		if (!thread || !modelSelection) return null
		const charsPerToken = this._convertToLLMMessagesService.getCharsPerToken(modelSelection.providerName, modelSelection.modelName)
		// The ratio rides along because only the service can calibrate it; the
		// dialog needs it to show tokens without a second estimate of its own.
		return { ...this._planCompaction(thread.messages, turns, modelSelection, charsPerToken), charsPerToken }
	}

	private _planCompaction(messages: ChatMessage[], turns: number, modelSelection: ModelSelection, charsPerToken: number): CompactionPlan {
		return planCompaction({
			messages,
			turns,
			retentionChars: this._retentionCharsOf(modelSelection, charsPerToken),
		})
	}

	async compactCurrentThread(opts: { compactPercent: number, protectTurns?: number }): Promise<CompactionOutcome> {
		return this._compactThread(this.state.currentThreadId, opts, { handOffQueuedMessage: true, loggingName: 'Manual Compaction' })
	}

	/**
	 * The one compaction implementation, shared by the manual button and the agent loop's
	 * proactive pass.
	 *
	 * `handOffQueuedMessage` is what tells the two callers apart. A user-initiated
	 * compaction is a turn of its own, so a message typed while it ran goes out when it
	 * finishes. The proactive pass runs *inside* a turn that is about to send: handing a
	 * queued message to a new run there would start a second run inside the first.
	 */
	private async _compactThread(
		threadId: string,
		{ compactPercent, protectTurns = 3 }: { compactPercent: number, protectTurns?: number },
		{ handOffQueuedMessage, loggingName, modelSelection: modelSelectionFromRun }: { handOffQueuedMessage: boolean, loggingName: string, modelSelection?: ModelSelection | null },
	): Promise<CompactionOutcome> {
		await this._ensureMessagesLoaded(threadId)
		const thread = this.state.allThreads[threadId]
		if (!thread || thread.messages.length < 10) return { status: 'failed', message: 'Not enough messages to compact.' }

		// A run passes the model it is running on, because a proactive pass in the
		// middle of a turn must reason about the window and retention of the model that
		// is about to send — not of one the user picked while it was streaming. The
		// manual path passes nothing and gets the thread's own selection.
		const modelSelection = modelSelectionFromRun ?? this._threadModelSelection(threadId)
		if (!modelSelection) return { status: 'failed', message: 'No model selected for Chat.' }

		const chatMessages = thread.messages
		const charsPerToken = this._convertToLLMMessagesService.getCharsPerToken(modelSelection.providerName, modelSelection.modelName)
		const plan = this._planCompaction(chatMessages, protectTurns, modelSelection, charsPerToken)
		if (plan.boundaryIdx <= 0) {
			// Two ways to end up with nothing to summarise, and they need different
			// words: the thread has fewer turns than the user asked to keep, or its
			// turns fit inside the protection zone.
			return {
				status: 'failed',
				message: plan.userTurns < protectTurns
					? `This thread has ${plan.userTurns} turn${plan.userTurns === 1 ? '' : 's'}; keeping the last ${protectTurns} keeps all of it.`
					: `Nothing to compact outside the last ${protectTurns} turn${protectTurns === 1 ? '' : 's'}.`,
			}
		}
		const boundaryIdx = plan.boundaryIdx

		const targetPercent = Math.max(1, Math.round(100 - compactPercent))

		// The plan already counted both sides of the boundary with the same
		// per-message accounting the prompt has always used, so the target length
		// and the saved-token estimate below cannot disagree with it.
		const compactableChars = plan.droppedChars
		const targetChars = Math.max(500, Math.round(compactableChars * targetPercent / 100))
		const targetTokens = Math.round(targetChars / charsPerToken)

		// The conversation is already in the LLM messages (prefix-cached).
		// The extraction instruction tells the LLM what to do with it.
		// Framed as "extract and organize" rather than "summarize" — LLMs
		// compress much less aggressively when asked to extract vs summarize.
		// Per-section minimum word counts give granular targets that are easier
		// for the model to hit than a single overall length.
		const wordsPerSection = Math.max(50, Math.round(targetTokens / 10))
		const summarizationPrompt = [
			'Extract and organize the key information from our conversation into a structured reference document.',
			'The system prompt and rules are preserved separately — do NOT include them.',
			'This document REPLACES the full conversation history, so it must contain everything needed to continue the work.',
			'',
			`TARGET LENGTH: ~${targetTokens.toLocaleString()} tokens (~${targetChars.toLocaleString()} characters). The conversation being compressed is ~${Math.round(compactableChars / charsPerToken).toLocaleString()} tokens.`,
			'',
			`Write each section below. Each section must be AT LEAST ${wordsPerSection} words unless the conversation has no content for it.`,
			'',
			'## 1. Primary Request and Intent',
			'What is the user working on? What is the overall goal? What triggered this conversation?',
			'',
			'## 2. Key Technical Concepts',
			'List every technical concept, architecture pattern, data structure, API, and library discussed. Include specific names.',
			'',
			'## 3. Files and Code Sections',
			'For EACH file that was read, modified, or discussed:',
			'- Full file path',
			'- Why it is important / what role it plays',
			'- What was learned from reading it (key functions, types, patterns found)',
			'- What modifications were made (if any) and why',
			'- Include specific function names, type names, variable names, and line ranges',
			'',
			'## 4. Errors and fixes',
			'For each error encountered:',
			'- The exact error message or symptom',
			'- Root cause analysis',
			'- The fix applied',
			'',
			'## 5. Problem Solving',
			'Document the reasoning chain: what approaches were considered, which were chosen and why, what was rejected and why.',
			'',
			'## 6. All user messages',
			'List every distinct request/instruction the user gave (paraphrase if long, quote if short).',
			'',
			'## 7. Pending Tasks',
			'What is not yet done? What was discussed but not implemented?',
			'',
			'## 8. Current Work',
			'Describe exactly what was being worked on immediately before this extraction.',
			'',
			'## 9. Optional Next Step',
			'What is the most likely next action based on conversation context?',
			'',
			'CRITICAL: Write a LONG, detailed document. Do NOT summarize briefly. Include specific names, paths, and details.',
			`Your output must be close to ${targetTokens.toLocaleString()} tokens. If a section has extensive content, write more. Do not truncate.`,
		].join('\n')

		// Send compaction as a normal chat continuation so the system prompt +
		// conversation history hit the prefix cache. Only the summarization
		// instruction at the end is new/uncached.
		const compactionMessages: ChatMessage[] = [
			...chatMessages,
			{ role: 'user', content: summarizationPrompt, displayContent: '', selections: null } as ChatMessage,
		]
		const currentThread = this.state.allThreads[threadId]
		const frozenAiInstructions = currentThread?.frozenAiInstructions
		// See the matching comment in _runChatAgent — boundary 0 is valid.
		const manualCompaction = currentThread?.compactionSummary && currentThread.compactionBoundaryIdx !== undefined
			? { summary: currentThread.compactionSummary, boundaryIdx: currentThread.compactionBoundaryIdx }
			: undefined

		const { overridesOfModel } = this._settingsService.state
		const modelSelectionOptions = this._settingsService.state.optionsOfModelSelection['Chat'][modelSelection.providerName]?.[modelSelection.modelName]

		const chatMode = this._chatModeOfThread(currentThread?.id)
		// The summarisation request's id, so the Stop button can abort it. A ref
		// because the id only exists once the request is sent, which happens
		// after the stream state below is installed.
		const compactionRequestIdRef: { current: string | null } = { current: null }

		const sendCompactionFromChatMessages = async (chatMsgs: ChatMessage[], label: string) => {
			const { messages: msgs, separateSystemMessage: sysMsg } = await this._convertToLLMMessagesService.prepareLLMChatMessages({
				chatMessages: chatMsgs,
				modelSelection,
				chatMode,
				frozenAiInstructions,
				roleName: currentThread?.roleName,
				manualCompaction,
			})
			return new Promise<string>((resolve, reject) => {
				compactionRequestIdRef.current = this._llmMessageService.sendLLMMessage({
					messagesType: 'chatMessages',
					messages: msgs,
					separateSystemMessage: sysMsg,
					chatMode: null,
					modelSelection,
					modelSelectionOptions,
					overridesOfModel,
					onText: ({ usage }) => {
						if (usage) this._setLatestUsage(threadId, usage)
					},
					onFinalMessage: ({ fullText, usage }) => {
						if (usage) this._setLatestUsage(threadId, usage)
						this._lockInCurrentRequestUsage(threadId)
						resolve(fullText)
					},
					onError: (err) => { reject(new Error(err.message)) },
					onAbort: () => { reject(new Error(COMPACTION_ABORTED_MESSAGE)) },
					logging: { loggingName: label, loggingExtras: { threadId, compactPercent } },
				})
			})
		}

		// Block message input during compaction, the way a run does — including a
		// Stop that cancels the request instead of only clearing the indicator.
		// The state object is kept so the `finally` can tell "still mine" from
		// "the user stopped me and started something else".
		const compactionLlmInfo = { displayContentSoFar: '', reasoningSoFar: '', toolCallsSoFar: [] }
		this._setStreamState(threadId, {
			isRunning: 'LLM',
			compacting: { summarisingMessages: plan.droppedMessages },
			llmInfo: compactionLlmInfo,
			interrupt: Promise.resolve(() => {
				if (compactionRequestIdRef.current) this._llmMessageService.abort(compactionRequestIdRef.current)
			}),
		})

		// Save the pre-compaction usage so we can restore it after. The
		// compaction request's usage overwrites latestUsage, but the user's
		// "last request" stats should reflect their last normal chat turn,
		// not the internal compaction operation.
		const preCompactionLatestUsage = thread.latestUsage ? { ...thread.latestUsage } : undefined

		try {
			const summary = await sendCompactionFromChatMessages(compactionMessages, loggingName)

			if (!summary || summary.trim().length === 0) {
				return { status: 'failed', message: 'The model returned an empty summary.' }
			}

			// Write compaction log for analysis
			this._writeCompactionLog({
				threadId,
				compactPercent,
				boundaryIdx,
				totalMessages: chatMessages.length,
				model: `${modelSelection.providerName}/${modelSelection.modelName}`,
				inputTranscript: summarizationPrompt,
				outputSummary: summary.trim(),
				inputChars: compactableChars,
				outputChars: summary.trim().length,
				targetChars,
			})

			// Per-turn savings = what the full conversation costs minus what
			// the compacted conversation costs. We use the provider's actual
			// inputTokens from the compaction request (which sent the full
			// conversation + summarization prompt) and subtract the estimated
			// cost of system + recent messages + summary + summarization prompt.
			// This captures structural overhead (tool schemas, message framing)
			// that char-count-based estimates miss — which is significant for
			// tool-heavy conversations.
			const summaryTokens = Math.round(summary.trim().length / charsPerToken)
			const summarizationPromptTokens = Math.round(summarizationPrompt.length / charsPerToken)
			const lastInputTokens = this.latestUsageOfThreadId[threadId]?.inputTokens
			let savedTokens: number
			if (lastInputTokens) {
				// Estimate recent (post-boundary) tokens using the provider's
				// real ratio rather than charsPerToken, so structural overhead
				// is proportionally included.
				const recentChars = plan.keptChars
				// Derive the real chars→tokens ratio from the compaction request
				// (sentChars ≈ compactableChars + recentChars + summarizationPrompt
				// body chars). This ratio captures structural overhead that plain
				// body-char counting misses.
				const fullBodyChars = compactableChars + recentChars + summarizationPrompt.length
				const realCharsPerToken = fullBodyChars / lastInputTokens
				const recentTokens = Math.round(recentChars / realCharsPerToken)
				savedTokens = Math.max(0, lastInputTokens - recentTokens - summarizationPromptTokens - summaryTokens)
			} else {
				savedTokens = Math.max(0, Math.round((compactableChars - summary.trim().length) / charsPerToken))
			}

			// Store the directory listing at compaction time so it can be
			// appended to the system message on every turn (prefix cache stays
			// stable). The summary stays clean — just conversation history.
			// Bake the directory listing into the summary at compaction time,
			// same pattern as the first user message in normal chat.
			// This keeps the summary user message stable across turns.
			const { volatile: directoryListing } = await this._convertToLLMMessagesService.generateChatVolatileContext({ chatMode: 'agent', includeDirectoryListing: true })
			const summaryWithDirectory = directoryListing
				? `${directoryListing}\n\n[Conversation compacted — summary of prior context]\n\n${summary.trim()}`
				: `[Conversation compacted — summary of prior context]\n\n${summary.trim()}`

			const updatedThread: ThreadType = {
				...thread,
				lastModified: new Date().toISOString(),
				compactionSummary: summaryWithDirectory,
				compactionBoundaryIdx: boundaryIdx,
				compactionPercent: compactPercent,
				compactionSavedTokens: savedTokens,
				// Compaction discards the prefix cache that the freeze exists to protect, so
				// it is the one moment the whole frozen zone can be rebuilt for free: a rules
				// file edited since the first send, a skill added or deleted, or changed global
				// AI instructions all reach the next request instead of waiting for a new
				// chat. `lastAppliedRules` moves with it — otherwise the next message claims
				// the rules changed when the fresh copy is already in the prompt.
				frozenAiInstructions: await this._currentAiInstructionsOf(thread),
				lastAppliedRules: await this._convertToLLMMessagesService.getCurrentVoidRulesContent(),
			}
			// Restore the pre-compaction latestUsage so the tooltip shows
			// the user's last normal chat turn, not the compaction request.
			if (preCompactionLatestUsage) {
				updatedThread.latestUsage = preCompactionLatestUsage
				this.latestUsageOfThreadId[threadId] = preCompactionLatestUsage
				// The summarization request's own usage is queued in
				// _pendingUsageWrites, and the flush prefers that map over the
				// thread's usage. Drop it, or the restored value above is
				// discarded on the way to disk and the ring jumps on reopen.
				this._pendingUsageWrites.delete(threadId)
			}
			const newThreads = { ...this.state.allThreads, [threadId]: updatedThread }
			// Durable write: the summarization request has already been paid
			// for, so losing this write silently discards it on next launch.
			this._storeThreadDurably(threadId, updatedThread)
			this._setState({ allThreads: newThreads })

			// Release the input lock before sending anything: the follow-up turn
			// below must not find this thread still "running", or it would try to
			// abort the compaction request it is replacing.
			if (this.streamState[threadId]?.llmInfo === compactionLlmInfo) this._setStreamState(threadId, undefined)

			// A message typed while compaction ran waits in the queue, exactly as
			// it does during a run: send it (with any collected wake) now that the
			// thread is idle. Fire-and-forget, so the caller's completion isn't held
			// back by it. Skipped by the proactive pass, which is mid-turn and about
			// to send.
			if (handOffQueuedMessage) this._drainNextQueuedTurn(threadId)

			return { status: 'compacted' }
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e)
			console.error('[Compaction] Failed:', e)
			// Restore pre-compaction usage on error too, so a failed
			// compaction doesn't leave stale stats.
			if (preCompactionLatestUsage) {
				const currentThread = this.state.allThreads[threadId]
				if (currentThread) {
					currentThread.latestUsage = preCompactionLatestUsage
					this.latestUsageOfThreadId[threadId] = preCompactionLatestUsage
					// Same as the success path: the failed request's usage is
					// queued in _pendingUsageWrites and would otherwise land on
					// disk, disagreeing with the value restored here. Dropping it
					// leaves the previously persisted usage, which is this value.
					this._pendingUsageWrites.delete(threadId)
				}
			}
			// An abort is the user's Stop, not a failure: nothing was written, so
			// there is nothing to report as an error.
			return msg === COMPACTION_ABORTED_MESSAGE ? { status: 'cancelled' } : { status: 'failed', message: msg }
		} finally {
			// Only clear the state this call installed. After a Stop the state is
			// already gone, and the user's next message may have started a run
			// whose state this late return must not wipe.
			if (this.streamState[threadId]?.llmInfo === compactionLlmInfo) this._setStreamState(threadId, undefined)
		}
	}

	/**
	 * How much history stays verbatim when compaction fires: a fraction of the
	 * model's context window, in characters. A fraction rather than a message
	 * count, because ten entries is two chat turns or a fifth of one agent step
	 * depending on the thread — see `common/compactionBoundary.ts`.
	 *
	 * The floor matters: `contextWindow` is per model and can be missing or zero
	 * for an unrecognized route, and a zero budget would let the fallback keep
	 * only the newest group, summarising almost everything.
	 */
	private _retentionCharsOf(modelSelection: ModelSelection, charsPerToken: number): number {
		const { overridesOfModel } = this._settingsService.state
		const { contextWindow } = getModelCapabilities(modelSelection.providerName, modelSelection.modelName, overridesOfModel)
		const tokens = Number.isFinite(contextWindow) ? Math.max(0, contextWindow) * RETENTION_RATIO : 0
		return Math.max(RETENTION_MIN_CHARS, Math.round(tokens * charsPerToken))
	}

	private _writeCompactionLog(opts: {
		threadId: string, compactPercent: number, boundaryIdx: number,
		totalMessages: number, model: string, inputTranscript: string,
		outputSummary: string, inputChars: number, outputChars: number,
		targetChars?: number,
	}) {
		const ts = new Date().toISOString().replace(/[:.]/g, '-')
		const fileName = `compaction-${opts.threadId.slice(0, 8)}-${ts}.md`
		const logDir = joinPath(this._environmentService.userRoamingDataHome, REQUEST_LOG_DIR_NAME)
		const logUri = joinPath(logDir, fileName)

		const compressionActual = opts.inputChars > 0
			? Math.round((1 - opts.outputChars / opts.inputChars) * 100)
			: 0

		const content = [
			`# Compaction Log`,
			``,
			`## Settings`,
			`- **Thread**: ${opts.threadId}`,
			`- **Timestamp**: ${new Date().toISOString()}`,
			`- **Model**: ${opts.model}`,
			`- **Compression target**: ${opts.compactPercent}% (keep ~${100 - opts.compactPercent}%)`,
			`- **Compression actual**: ${compressionActual}%`,
			`- **Target chars**: ${(opts.targetChars ?? 0).toLocaleString()}`,
			`- **Boundary index**: ${opts.boundaryIdx} / ${opts.totalMessages} messages`,
			`- **Compactable region chars**: ${opts.inputChars.toLocaleString()}`,
			`- **Output summary chars**: ${opts.outputChars.toLocaleString()}`,
			``,
			`## Output Summary`,
			``,
			opts.outputSummary,
			``,
			`## Input Transcript`,
			``,
			opts.inputTranscript,
		].join('\n')

		this._fileService.writeFile(logUri, VSBuffer.fromString(content)).catch(e => {
			console.error('[Compaction] Failed to write log:', e)
		})
		console.log(`[Compaction] Log written to ${logUri.fsPath}`)
	}

	// ── Dev-only: perf testing helpers (see chatThreadDevTools.ts) ──────

	_simulateStream(opts?: { charsPerChunk?: number, intervalMs?: number, includeReasoning?: boolean, repetitions?: number }): void {
		const threadId = this.state.currentThreadId
		if (!this.state.allThreads[threadId]) return
		runSimulatedStream(threadId, {
			addMessage: (id, msg) => { void this._addMessageToThread(id, msg).catch(error => console.error('[simulate-stream] append failed:', error)) },
			setStreamState: (id, s) => this._setStreamState(id, s),
			scheduleStreamTextUpdate: (id, s) => this._scheduleStreamTextUpdate(id, s),
		}, opts)
	}

	async _populateTestThread(turns: number = 15, toolCallsPerTurn: number | number[] = 0, opts?: { toolBodyRepeats?: number }): Promise<void> {
		const threadId = this.state.currentThreadId
		const thread = this.state.allThreads[threadId]
		if (!thread) return

		const messages = buildTestMessages(turns, toolCallsPerTurn, opts)
		await this._replaceAllMessages(threadId, messages)
		this._loadedMessageThreadIds.add(threadId)
		console.log(`[test] Populated thread ${threadId} with ${turns} turns, ${messages.length} messages. Approx chars: ${JSON.stringify(messages).length}`)
	}

}

registerSingleton(IChatThreadService, ChatThreadService, InstantiationType.Eager);

// The single implementation of `IDelegationService`, forwarding straight to the
// chat service. It lives in this file because forwarding is all it is, and because
// living anywhere else would mean importing `IChatThreadService` from a module
// this one imports — `common/delegationService.ts` carries the long version.
class DelegationService implements IDelegationService {

	readonly _serviceBrand: undefined;

	constructor(
		@IChatThreadService private readonly _chatThreadService: IChatThreadService,
	) { }

	startSubagent(request: RunSubagentRequest): StartedSubagent {
		return this._chatThreadService.startSubagent(request)
	}

	listRoles(): Promise<{ name: string, description: string }[]> {
		return this._chatThreadService.getAvailableRoles()
	}

	continueSubagent(request: ContinueSubagentRequest): StartedSubagent {
		return this._chatThreadService.continueSubagent(request)
	}

	listChildren(parentThreadId: string, opts?: { includeArchived?: boolean }): ChildThreadSummary[] {
		return this._chatThreadService.listChildThreads(parentThreadId, opts)
	}


	collectSubagents(request: CollectSubagentsRequest): { promise: Promise<CollectedSubagent[]>, interrupt: () => void } {
		return this._chatThreadService.collectSubagents(request)
	}

	cancelSubagent(request: CancelSubagentRequest): { childThreadId: string, status: SubagentStatus } {
		return this._chatThreadService.cancelSubagent(request)
	}

	archiveSubagent(request: { parentThreadId: string, childThreadId?: string, alias?: string }): { childThreadId: string, archivedAt: number } {
		return this._chatThreadService.archiveSubagent(request)
	}

	unarchiveSubagent(request: { parentThreadId: string, childThreadId?: string, alias?: string }): { childThreadId: string, archived: false } {
		return this._chatThreadService.unarchiveSubagent(request)
	}

	deleteSubagent(request: { parentThreadId: string, childThreadId?: string, alias?: string }): { childThreadId: string, deleted: true } {
		return this._chatThreadService.deleteSubagent(request)
	}

	interruptSubagent(childThreadId: string): void {
		this._chatThreadService.interruptSubagent(childThreadId)
	}

	addWakeRule(request: AddWakeRuleRequest): WakeRuleView {
		return this._chatThreadService.addWakeRule(request)
	}

	listWakeRules(parentThreadId: string): WakeRuleView[] {
		return this._chatThreadService.listWakeRules(parentThreadId)
	}

	cancelWakeRule(parentThreadId: string, wakeId: string): { wakeId: string, cancelled: true } {
		return this._chatThreadService.cancelWakeRule(parentThreadId, wakeId)
	}
}

// Delayed, not Eager: this one resolves `IChatThreadService`, and the tools service
// is built eagerly with the chat service — so constructing it at startup would
// close a dependency cycle the first delegation does not need.
registerSingleton(IDelegationService, DelegationService, InstantiationType.Delayed);
