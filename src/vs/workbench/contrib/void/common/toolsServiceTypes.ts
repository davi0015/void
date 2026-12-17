import { URI } from '../../../../base/common/uri.js'
import { RawMCPToolCall } from './mcpServiceTypes.js';
import { Edit } from './editCodeServiceTypes.js';
import { SnakeCaseKeys } from './prompt/prompts.js';
import { RawToolParamsObj } from './sendLLMMessageTypes.js';
import type { ChildThreadSummary, SubagentStatus } from './childThreadLinkage.js';
// Type-only: `voidSettingsTypes` imports the approval types from here, so a value
// import would close a runtime cycle. Erased at compile time, and `ChatMode` is a
// string union, so nothing about this file is worse for it.
import type { ChatMode } from './voidSettingsTypes.js';
import type { WakeAttach, WakeMode, WakeRuleView } from './wakeRules.js';
import type { ImageMimeType } from './imageFileTypes.js';



export type TerminalResolveReason =
	// A call waits at most `timeout_seconds` from the send. The two ways it can stop waiting
	// early are the deadline and the user; silence is a diagnosis (`silenceMs`), not a clock.
	| { type: 'timeout', reason: 'deadline' | 'interrupted' }
	| { type: 'done', exitCode: number }

/** One command this tool ran in a terminal, for `last_n_commands` without shell integration. */
export type CommandLedgerEntry = {
	command: string
	startedAt: number
	endedAt: number | null
	exitCode: number | null
	/** The xterm marker line the command was sent at, so its output can be sliced back out. */
	startLine: number
}

/** How many ledger entries a terminal keeps. */
export const MAX_COMMAND_LEDGER = 20

export type LintErrorItem = { code: string, message: string, startLineNumber: number, endLineNumber: number }

// Partial of IFileStat
export type ShallowDirectoryItem = {
	uri: URI;
	name: string;
	isDirectory: boolean;
	isSymbolicLink: boolean;
}


// Approval tiers for built-in tools. Kept separate so users can opt into auto-approve at different
// safety levels:
//   - 'edits'    = reversible changes (edit_file is revertable through its diff zone's undo,
//                  create/rewrite likewise). Workspace-scoped when auto-approved (see chatThreadService).
//   - 'delete'   = irreversible destructive ops (delete_file_or_folder). Split out from 'edits' so
//                  auto-approving normal edits doesn't silently enable auto-delete. Also workspace-
//                  scoped when auto-approved.
//   - 'terminal' = run_command and persistent terminal ops. NOT workspace-scoped (commands can
//                  legitimately operate outside the workspace, e.g. `brew install`).
//   - 'MCP tools'= all MCP tools; unscoped.
export const approvalTypeOfBuiltinToolName: Partial<{ [T in BuiltinToolName]?: 'edits' | 'delete' | 'terminal' | 'MCP tools' }> = {
	'create_file_or_folder': 'edits',
	'delete_file_or_folder': 'delete',
	'rename_file_or_folder': 'edits',
	'rewrite_file': 'edits',
	'edit_file': 'edits',
	// Scratch writes are file writes, so they sit in the same tier as other
	// edits. The point of the scratchpad is that the *review* step skips them,
	// which is a property of the tool, not of approval.
	'write_scratch': 'edits',
	'delete_scratch': 'delete',
	// Deleting a subagent removes a whole conversation and cannot be undone. It is the
	// one delegation tool that is approval-gated; the others start, steer or join work.
	'delete_subagent': 'delete',
	'run_command': 'terminal',
	'run_persistent_command': 'terminal',
	'open_persistent_terminal': 'terminal',
	'kill_persistent_terminal': 'terminal',
}


export type ToolApprovalType = NonNullable<(typeof approvalTypeOfBuiltinToolName)[keyof typeof approvalTypeOfBuiltinToolName]>;


export const toolApprovalTypes = new Set<ToolApprovalType>([
	...Object.values(approvalTypeOfBuiltinToolName),
	'MCP tools',
])

// Tools that manage child agents. They sit on the top rung below, and that is not a
// consequence of the approval table above: starting, continuing, joining or hiding a
// child needs no approval, so graded by approval alone it would land with the read-only
// tools and let a `gather` investigation spawn a child that can write. What separates
// them is what they *do*. Deleting a child is also approval-gated, but stays on this
// rung because it acts on a child rather than on the workspace.
export const delegationToolNames = new Set<BuiltinToolName>(['run_subagent', 'send_message', 'list_children', 'collect_subagent', 'cancel_subagent', 'archive_subagent', 'unarchive_subagent', 'delete_subagent', 'wake', 'list_wakes', 'cancel_wake'])


// ===== Rungs: which tools a mode is offered =====
//
// A chat mode is a rung and a tool sits on one; a mode gets a tool when the tool's
// rung is at or below the mode's. That is the whole rule, and it is one comparison
// rather than a branch per mode.
//
// The rung says what a tool does to the world, *not* whether a call is prompted.
// Those were the same question until delegation arrived: `gather` used to be
// "everything not in the approval table", which is right until a tool needs no
// approval and can still write. Keeping the two apart is why this table exists
// separately from `approvalTypeOfBuiltinToolName` — approval answers prompting, this
// answers effect — and the test beside it asserts they agree today for every tool
// except delegation, so a change to either has to be deliberate rather than silent.
//
// 1 observes, 2 changes the workspace, 3 spends another agent.
export type ToolLevel = 1 | 2 | 3

export const levelOfBuiltinToolName: { [T in BuiltinToolName]: ToolLevel } = {
	// --- 1: cannot change the workspace ---
	'read_file': 1, 'read_image': 1, 'ls_dir': 1, 'get_dir_tree': 1,
	'search_pathnames_only': 1, 'search_for_files': 1, 'search_in_file': 1,
	'go_to_definition': 1, 'go_to_usages': 1, 'read_lint_errors': 1,
	'read_terminal': 1, 'fetch_url': 1, 'semantic_search': 1, 'search_history': 1, 'load_skill': 1,
	// --- 2: writes files or runs commands, so the mode has to be allowed to act ---
	'create_file_or_folder': 2, 'delete_file_or_folder': 2, 'rename_file_or_folder': 2,
	'rewrite_file': 2, 'edit_file': 2,
	// Scratch is a file write too. What the scratchpad skips is review, which is a
	// property of the tool (it never reaches the edit service), not of approval or of
	// this rung — so `gather` still cannot write, and that is the point of the rung.
	'write_scratch': 2, 'delete_scratch': 2,
	'run_command': 2, 'run_persistent_command': 2, 'open_persistent_terminal': 2, 'kill_persistent_terminal': 2,
	// --- 3: starts or steers another agent ---
	'run_subagent': 3, 'send_message': 3, 'list_children': 3, 'collect_subagent': 3, 'cancel_subagent': 3, 'archive_subagent': 3,
	'unarchive_subagent': 3, 'delete_subagent': 3,
	// Wakes are delegation observed later rather than a new kind of effect: arming one
	// starts nothing, and the turn it starts is gated like any other turn.
	'wake': 3, 'list_wakes': 3, 'cancel_wake': 3,
}

// Same scale for modes. `normal` is below every tool on purpose: it has none. Total
// over `ChatMode`, so a mode added to the union does not compile until it is placed
// on the ladder — the alternative is a mode that silently inherits no tools.
export const levelOfChatMode: { [mode in ChatMode]: number } = {
	'normal': 0,
	'gather': 1,
	'agent': 2,
	'orchestrator': 3,
}

/**
 * Whether a chat mode may use one builtin tool.
 *
 * Pure and here rather than beside `availableTools` in `browser/`, because it is the
 * one rule in tool selection that can be wrong in a way nobody sees: the wrong answer
 * offers a writer to a read-only mode, or silently takes delegation away from the
 * mode built for it. A rule that decides that has to be testable without a running
 * workbench.
 */
export const isToolAvailableInChatMode = (toolName: BuiltinToolName, chatMode: ChatMode): boolean =>
	levelOfBuiltinToolName[toolName] <= levelOfChatMode[chatMode]

/**
 * The mode a child thread runs in, given the mode its parent was in.
 *
 * A child is never above its parent and never above `agent`: delegation does not
 * inherit, so an orchestrator's child can act but cannot delegate again. Computed
 * from the parent at run time rather than stored on the child, so a stored thread
 * cannot start out privileged and the depth cap has one expression instead of one
 * per call site. A parent below `agent` cannot delegate at all, so in practice this
 * only ever steps orchestrator down.
 */
export const chatModeOfChildThread = (parentMode: ChatMode): ChatMode =>
	levelOfChatMode[parentMode] > levelOfChatMode['agent'] ? 'agent' : parentMode


// Auto-approve mode per tier. Tri-state:
//   'off'       — always prompt
//   'workspace' — auto-approve when the target is inside an open workspace folder; prompt otherwise
//   'all'       — auto-approve regardless of path
// For tiers that don't have a meaningful workspace scope ('terminal', 'MCP tools'), 'workspace'
// is rendered in UI as a simple on/off and stored as 'all' when enabled. See
// `approvalIsWorkspaceScoped` below.
export type AutoApproveMode = 'off' | 'workspace' | 'all'

// Returns true if the tier's behavior differs between a workspace-internal vs external path.
// Only file-modification tiers are workspace-scoped today: `edits` and `delete`.
export const approvalIsWorkspaceScoped = (t: ToolApprovalType): boolean =>
	t === 'edits' || t === 'delete'

// Normalizes stored auto-approve values to the tri-state enum. Accepts the legacy boolean shape
// that was written before the tri-state was introduced:
//   true  → 'workspace' (safe default — opt into 'all' explicitly via the radio)
//   false → 'off'
export const normalizeAutoApproveMode = (raw: AutoApproveMode | boolean | undefined): AutoApproveMode => {
	if (raw === undefined) return 'off'
	if (typeof raw === 'boolean') return raw ? 'workspace' : 'off'
	return raw
}


// ===== Per-chat (per-thread) permission modes =====
//
// A coarse, user-facing permission level selectable per chat thread from the
// chat input box (same row as model selection). It acts as an *additional*
// source of auto-approval on top of the global per-tier `autoApprove` config:
// the effective mode per tier is whichever of the two allows more ("union"
// semantics — a chat can grant more than config, never less).
//   - 'read_only'      → grants nothing. Approval is governed by config +
//                        the per-workspace terminal allowlist, exactly like
//                        threads created before this feature existed.
//   - 'workspace_write'→ auto-approves workspace-scoped file edits and
//                        deletes (tier modes 'workspace'). Terminal and MCP
//                        tools are NOT granted — commands stay governed by
//                        config + allowlist; pick 'full_access' for those.
//   - 'full_access'    → auto-approves every tier ('all').
export type ThreadPermissionMode = 'read_only' | 'workspace_write' | 'full_access'

export const threadPermissionModes: ThreadPermissionMode[] = ['read_only', 'workspace_write', 'full_access']

// Per-tier auto-approve mode granted by each thread permission mode. Keys are
// ordered exactly like `toolApprovalTypes`' members; the 'terminal' and
// 'MCP tools' entries for 'workspace_write' are deliberately 'off' (see above).
export const threadModeToTierAutoApprove: { [mode in ThreadPermissionMode]: { [approvalType in ToolApprovalType]: AutoApproveMode } } = {
	'read_only': { 'edits': 'off', 'delete': 'off', 'terminal': 'off', 'MCP tools': 'off' },
	'workspace_write': { 'edits': 'workspace', 'delete': 'workspace', 'terminal': 'off', 'MCP tools': 'off' },
	'full_access': { 'edits': 'all', 'delete': 'all', 'terminal': 'all', 'MCP tools': 'all' },
}

// Normalizes a persisted thread permission mode. Anything unknown (including
// `undefined` — threads persisted before this feature existed) maps to
// 'read_only', which grants nothing and therefore preserves pre-feature
// behavior exactly.
export const normalizeThreadPermissionMode = (raw: ThreadPermissionMode | undefined): ThreadPermissionMode => {
	if (raw === 'workspace_write' || raw === 'full_access') return raw
	return 'read_only'
}

// Returns the more permissive of two auto-approve modes. Used to combine the
// global config mode with the per-thread grant: "whichever allows access".
const _autoApproveModeRank: { [mode in AutoApproveMode]: number } = { 'off': 0, 'workspace': 1, 'all': 2 }
export const combineAutoApproveModes = (a: AutoApproveMode, b: AutoApproveMode): AutoApproveMode =>
	_autoApproveModeRank[a] >= _autoApproveModeRank[b] ? a : b

// Effective per-tier auto-approve mode for a tool call on a thread: the more
// permissive of the global config mode and the thread's permission-mode grant.
// Single place where the union semantics live, shared by the approval gate in
// `chatThreadService` and the UI that pre-hides buttons for auto-approved tools.
export const effectiveAutoApproveMode = (
	approvalType: ToolApprovalType,
	configMode: AutoApproveMode | boolean | undefined,
	threadMode: ThreadPermissionMode | undefined,
): AutoApproveMode => {
	const config = normalizeAutoApproveMode(configMode)
	const grant = threadModeToTierAutoApprove[normalizeThreadPermissionMode(threadMode)][approvalType]
	return combineAutoApproveModes(config, grant)
}




// PARAMS OF TOOL CALL
export type BuiltinToolCallParams = {
	'read_file': { uri: URI, startLine: number | null, endLine: number | null, pageNumber: number },
	'read_image': { uri: URI, question: string | null },
	'ls_dir': { uri: URI, pageNumber: number },
	'get_dir_tree': { uri: URI },
	'search_pathnames_only': { query: string, includePattern: string | null, pageNumber: number },
	'search_for_files': { query: string, isRegex: boolean, searchInFolder: URI | null, pageNumber: number },
	'search_in_file': { uri: URI, query: string, isRegex: boolean },
	'go_to_definition': { uri: URI, symbolName: string, line: number | null },
	'go_to_usages': { uri: URI, symbolName: string, line: number | null, pageNumber: number },
	'read_lint_errors': { uri: URI },
	// ---
	'rewrite_file': { uri: URI, newContent: string },
	'edit_file': { uri: URI, edits: Edit[] },
	'create_file_or_folder': { uri: URI, isFolder: boolean },
	'delete_file_or_folder': { uri: URI, isRecursive: boolean, isFolder: boolean },
	'rename_file_or_folder': { sourceUri: URI, targetUri: URI, overwrite: boolean },
	'write_scratch': { path: string, content: string },
	'delete_scratch': { path: string },
	// ---
	'run_command': { command: string; cwd: string | null, terminalId: string, timeoutSeconds: number },
	'open_persistent_terminal': { cwd: string | null },
	'run_persistent_command': { command: string; persistentTerminalId: string, timeoutSeconds: number, interruptFirst?: boolean },
	'kill_persistent_terminal': { persistentTerminalId: string },
	// --- terminal read ---
	'read_terminal': { terminalId?: string, terminalName?: string, lastNCommands: number | null },
	// --- web ---
	'fetch_url': { url: string },
	// --- semantic search ---
	'semantic_search': { query: string, nResults: number, includePattern: string | null },
	// --- history ---
	'search_history': { query: string | null, toolName: string | null, resultStatus: 'error' | 'success' | null, contextRadius: number },
	// --- skills ---
	'load_skill': { skillName: string },
	// --- delegation ---
	// `task` is the child's whole role: there is no agent catalogue to choose from,
	// so the instruction *is* the definition. `alias` is the name the parent will
	// use to address this child again (`send_message`) and to read its card.
	'run_subagent': { alias: string, task: string, model: string | null, reasoning_effort: string | null, role: string | null },
	// Addressing is by id *or* alias, because the two fail differently: an alias is
	// what the parent coined and can carry in prose, and the id is what `list_children`
	// returns after a compaction has eaten the alias. Exactly one is required.
	'send_message': { childThreadId: string | null, alias: string | null, message: string },
	'list_children': { includeArchived?: boolean },
	// The join. Handles are ids or aliases; the timeout bounds the wait and 0 reads the
	// current status without waiting. Omitted handles are refused rather than defaulted
	// to everything uncollected, which needs a delivered flag to be well defined.
	//
	// `childThreadId` and `alias` are the same two addresses `send_message` and
	// `cancel_subagent` take, for the single-child case: three tools that address children
	// should not teach three spellings. They are folded into `children` by `validateParams`.
	'collect_subagent': { children: string[], childThreadId: string | null, alias: string | null, timeoutSeconds: number },
	// `wakeId` and `bySeconds` are the rule's identity and deadline; `mode` and `attach`
	// decide when it fires and what crosses back.
	'wake': { after: string[], mode: WakeMode, attach: WakeAttach, wakeId: string | null, bySeconds: number | null },
	'list_wakes': {},
	'cancel_wake': { wakeId: string },
	// The escape. Same addressing as send_message, scoped to the caller's own children.
	'cancel_subagent': { childThreadId: string | null, alias: string | null },
	'archive_subagent': { childThreadId: string | null, alias: string | null },
	'unarchive_subagent': { childThreadId: string | null, alias: string | null },
	'delete_subagent': { childThreadId: string | null, alias: string | null },
}

// One child as collect_subagent reports it. 'status' widens SubagentStatus with
// 'running', which is deliberately not part of the child's own contract: a run is
// either still going or it ended one way.
export type CollectedSubagent = {
	childThreadId: string
	alias: string
	status: SubagentStatus | 'running'
	summary: string
	filesTouched: string[]
}

// RESULT OF TOOL CALL
export type BuiltinToolResultType = {
	'read_file': { outlined: false, fileContents: string, totalFileLen: number, totalNumLines: number, hasNextPage: boolean }
		| { outlined: true, outlineText: string, totalFileLen: number, totalNumLines: number },
	'read_image': { description: string, fileName: string, mimeType: ImageMimeType },
	'ls_dir': { children: ShallowDirectoryItem[] | null, hasNextPage: boolean, hasPrevPage: boolean, itemsRemaining: number },
	'get_dir_tree': { str: string, },
	'search_pathnames_only': { uris: URI[], hasNextPage: boolean },
	'search_for_files': { uris: URI[], hasNextPage: boolean },
	'search_in_file': { lines: number[], lineContentOfLineNumber: Record<number, string> },
	'go_to_definition': { locations: { uri: URI, line: number, column: number }[] },
	'go_to_usages': { locations: { uri: URI, line: number, column: number }[], hasNextPage: boolean },
	'read_lint_errors': { lintErrors: LintErrorItem[] | null },
	// ---
	'rewrite_file': Promise<{ lintErrors: LintErrorItem[] | null }>,
	'edit_file': Promise<{ lintErrors: LintErrorItem[] | null }>,
	'create_file_or_folder': {},
	'delete_file_or_folder': {},
	'rename_file_or_folder': {},
	'write_scratch': { fsPath: string, bytes: number },
	'delete_scratch': { fsPath: string },
	// ---
	'run_command': { result: string; resolveReason: TerminalResolveReason; elapsedMs: number; silenceMs: number },
	'run_persistent_command': { result: string; resolveReason: TerminalResolveReason; elapsedMs: number; silenceMs: number },
	'open_persistent_terminal': { persistentTerminalId: string },
	'kill_persistent_terminal': {},
	// --- terminal read ---
	'read_terminal': { output: string, status: string, commands: { command: string, exitCode: number | null, duration: number }[] },
	// --- semantic search ---
	'semantic_search': { results: { uri: URI, startLine: number, endLine: number, snippet: string, score: number, indexStatus: string, indexProgress: { indexed: number, total: number } }[], noResultReason?: string },
	// --- web ---
	'fetch_url': { title: string, content: string, url: string },
	// --- history ---
	'search_history': { matches: string, totalMatches: number },
	// --- skills ---
	'load_skill': { content: string },
	// --- delegation ---
	// The handle both delegation entry points return immediately. The report is not
	// in the tool result: it arrives through collect_subagent or the automatic wake.
	'run_subagent': { childThreadId: string, alias: string, status: 'running' },
	'send_message': { childThreadId: string, alias: string, status: 'running' },
	'list_children': { children: ChildThreadSummary[] },
	// One entry per handle asked for, in the same order. 'running' is not a terminal
	// status: it means the timeout expired, or 0 was asked for.
	'collect_subagent': { results: CollectedSubagent[] },
	'wake': WakeRuleView,
	'list_wakes': { wakes: WakeRuleView[] },
	'cancel_wake': { wakeId: string, cancelled: true },
	'cancel_subagent': { childThreadId: string, status: SubagentStatus },
	'archive_subagent': { childThreadId: string, archivedAt: number },
	'unarchive_subagent': { childThreadId: string, archived: false },
	'delete_subagent': { childThreadId: string, deleted: true },
}


export type ToolCallParams<T extends BuiltinToolName | (string & {})> = T extends BuiltinToolName ? BuiltinToolCallParams[T] : RawToolParamsObj
export type ToolResult<T extends BuiltinToolName | (string & {})> = T extends BuiltinToolName ? BuiltinToolResultType[T] : RawMCPToolCall

export type BuiltinToolName = keyof BuiltinToolResultType

type BuiltinToolParamNameOfTool<T extends BuiltinToolName> = keyof SnakeCaseKeys<BuiltinToolCallParams[T]>
export type BuiltinToolParamName = { [T in BuiltinToolName]: BuiltinToolParamNameOfTool<T> }[BuiltinToolName]


export type ToolName = BuiltinToolName | (string & {})
export type ToolParamName<T extends ToolName> = T extends BuiltinToolName ? BuiltinToolParamNameOfTool<T> : string
