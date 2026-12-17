/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import type { ThreadPermissionMode } from './toolsServiceTypes.js'
import type { LLMUsage } from './sendLLMMessageTypes.js'

// What makes a thread a child of another thread, and what a child inherits.
//
// A delegated child is an ordinary `ThreadType` — same storage, same loop, same
// rendering — that carries a pointer to the thread which spawned it. There is
// deliberately no `kind: 'user' | 'child'` field: `kind === 'child'` and
// `parentThreadId !== undefined` state the same fact, two encodings can disagree,
// and one disagreement is reachable (a child whose parent was deleted before the
// cascade). Everything below derives the classification from the pointer, so the
// disagreement cannot be represented at all.
//
// Inheritance is the other half of the module, and it is a **copy, never a
// lookup**. A child that resolved its workspace from the ambient window, or its
// permission mode from the settings default, would be a different agent from its
// parent on exactly the axes the delegation is supposed to preserve. So creation
// copies four things — workspace, `permissionMode`, `frozenAiInstructions`, and
// (in the spawn path, as an argument rather than a thread field) the model
// selection — and copies them verbatim, including `undefined`. Copying
// `permissionMode: undefined` is not a lossy default: the field normalizes to
// `'read_only'` on read (`normalizeThreadPermissionMode`), so a child of a legacy
// thread holds exactly the grant its parent holds. Substituting the `'read_only'`
// default that `newThreadObject` gives a top-level thread would be a *narrowing*
// for the child of a thread the user had granted something wider, which is the
// direction this must never move by accident.
//
// What a child does not inherit is `messages`. That is the entire point of a
// fresh-context delegation: the child reads the task, not the parent's
// exploration. Forking the parent's context is a different verb and a different
// milestone.

/**
 * How a child run ended. Every child reaches one of these, so "it stopped" is
 * always distinguishable from "it finished". `blocked` and `budget_exceeded`
 * are not produced by M2 — nothing bounds a run yet — but they are part of the
 * contract the parent reads, and a status added later would be a contract change.
 */
export type SubagentStatus = 'done' | 'blocked' | 'budget_exceeded' | 'error' | 'rejected' | 'cancelled' | 'interrupted'

/**
 * What the parent receives back from a delegation. This is where isolation is
 * enforced, so every field is bounded and none of them is a transcript: the
 * child's messages, tool results and reasoning never cross. `summary` is the only
 * text, and the caller caps its length.
 *
 * `filesTouched` is derived from the child's *successful* write tools, so a
 * rejected or failed edit is not reported as a change. `usage` is the child's
 * lifetime spend, which is what the parent's cost rollup adds to its own figure —
 * populated here even while the rollup itself is not yet wired.
 */
export type SubagentOutcome = {
	status: SubagentStatus
	summary: string
	filesTouched: string[]
	childThreadId: string
	usage?: LLMUsage
	error?: string
}

/**
 * What a child is told about being a child, appended to its frozen instructions.
 *
 * A child is not a second user: it is a delegate whose entire output is one message,
 * read by an agent that cannot see any of its work. Nothing in the inherited system
 * prompt says that — it describes how to work, not who is reading — and the failure
 * modes of leaving it implicit are specific and quiet: the child writes a plan and
 * stops (the parent reads a plan as if it were a result), or asks a clarifying
 * question (nobody answers, and the question becomes the report), or ends on a tool
 * call and reports nothing at all.
 *
 * It goes into the *system* prompt rather than onto the task, because it is a
 * standing property of this agent rather than part of any one instruction — and
 * because a continuation (`send_message`) must not have to repeat it. It is the one
 * place delegation breaks "the child's system prompt is the parent's": §1 of the
 * design removes the definition file that would have carried a role, and this is not
 * a role. It is who is reading.
 */
export const subagentPreambleOf = (alias: string | undefined): string => {
	const named = alias ? ` named "${alias}"` : ''
	return `You are a subagent${named}, working on a task delegated by another agent.

That agent cannot see this conversation, and you cannot see its conversation, its reasoning or its tool results. It receives one thing from you: your **final message**, verbatim, up to a length limit. Nothing else crosses back — not your intermediate steps, not the files you read, not your tool output.

So do the work, then end with a report. Say what you found or changed, where, and anything the delegating agent must know before acting on it: file paths, command names, the exact error text. Answer the question that was asked, in the form it can be used.

End your final message with the report it will read, inside a block exactly like this:

<report>
What you found or changed, where, and anything the delegating agent needs before acting on it.
</report>

Everything inside that block is passed on verbatim and is not trimmed; anything outside it is not read. If you leave the block out, your whole final message is passed on instead. Keep it to what a reader who has not seen your work needs.

Do not ask questions expecting a reply — there is no one to answer mid-task. If you cannot proceed, say why in the report and stop; that report is the result.`
}

/** The delimiters of the report block the child is asked to end with. */
export const REPORT_OPEN = '<report>'
export const REPORT_CLOSE = '</report>'

/**
 * The part of a child's final message it asked to be passed on.
 *
 * The format is the whole contract between a child and its parent, so it lives here as a
 * pure function rather than inside the run: the last `<report>` block wins (a child that
 * corrects itself is heard once, in its final words), and a message with no block — or an
 * empty one — is passed on whole. Falling back rather than failing is deliberate: a child
 * that ignored the format produced *something*, and dropping it would turn a formatting
 * slip into a delegation that reported nothing.
 */
export const reportedSummaryOf = (finalMessage: string): string => {
	const close = finalMessage.lastIndexOf(REPORT_CLOSE)
	if (close >= 0) {
		const open = finalMessage.lastIndexOf(REPORT_OPEN, close)
		if (open >= 0) {
			const inside = finalMessage.slice(open + REPORT_OPEN.length, close).trim()
			if (inside) return inside
		}
	}
	return finalMessage.trim()
}

/** Appends the subagent framing to a set of frozen instructions. */
export const withSubagentPreamble = (frozenAiInstructions: string, alias: string | undefined): string =>
	`${frozenAiInstructions}\n\n${subagentPreambleOf(alias)}`

/**
 * One row of `list_children`.
 *
 * The tool exists because a parent's handles have to survive its own compaction:
 * once a long conversation is summarised, the ids it read from earlier tool results
 * are gone, and without this there is no way to address the child that is still
 * sitting there half-finished. So the list is derived from stored linkage rather
 * than remembered — and it carries `task`, the child's first instruction, because an
 * id is not something a model can recognise and a paraphrased task is.
 */
export type ChildThreadSummary = {
	childThreadId: string
	alias: string | null
	/** True while the child's run is going, false once it has settled or never ran. */
	running: boolean
	/** Hidden from `list_children` unless it asks for archived children. */
	archived: boolean
	/** How the last run ended. Absent on a child that has not finished a run yet. */
	resultStatus?: SubagentStatus
	task: string
	/** What a running child is doing right now; null when it is not running. */
	current: ChildCurrentStep | null
	/** The model its last run was sent with, `provider/model`, when that is known. */
	lastRunModel: string | null
	/** The reasoning level its last run was explicitly routed with, when one was set. */
	lastRunReasoningEffort: string | null
	/**
	 * Age of the current run in milliseconds, or null when the child is not running.
	 * Unlike `current.elapsedMs` (the current step), this does not reset at a step boundary.
	 */
	runElapsedMs: number | null
}

/**
 * The three states the composer groups children by: a live run, a failed last run, or
 * anything that has settled otherwise. Error is carved out of idle so a failure is not
 * counted away among a fan-out's finished children, and a previous run's error on a child
 * that is running again must not out-rank the run in flight.
 */
export type SubagentLifecycle = 'running' | 'error' | 'idle'
export const subagentLifecycleOf = (child: Pick<ChildThreadSummary, 'running' | 'resultStatus'>): SubagentLifecycle =>
	child.running ? 'running' : child.resultStatus === 'error' ? 'error' : 'idle'

/**
 * The non-blocking "what is it doing" a manager needs on a running child.
 *
 * A child used to expose only alive/done, so a manager that could see a child was on the
 * wrong path had no way to act on it: it could wait for a report it did not want, or
 * cancel work that might have been about to finish. This is the missing middle — the
 * current step and how long it has been on it.
 *
 * `detail` is the first string the tool's parameters carry (the command, the path), which
 * is the part a reader recognises. It is clipped here rather than at the call site so the
 * bound is one number.
 */
export type ChildCurrentStep = {
	phase: 'tool' | 'model' | 'approval' | 'detached'
	/** The tool being run, or null while the model is the one working. */
	tool: string | null
	detail: string
	startedAt: string
	elapsedMs: number
}

/**
 * The fields this reads off the renderer's stream state, structurally.
 *
 * Structural rather than an import: the stream state lives in `browser/`, this module is in
 * `common/`, and the mapping is pure — which is what lets the node tier exercise it.
 */
export type ChildStepStateLike = {
	isRunning?: 'LLM' | 'tool' | 'awaiting_user' | 'waiting_tools' | 'idle' | undefined
	toolInfo?: { toolName?: string, toolParams?: unknown }
}

const STEP_DETAIL_MAX_CHARS = 120

const detailOf = (toolParams: unknown): string => {
	if (!toolParams || typeof toolParams !== 'object') return ''
	const firstString = Object.values(toolParams as Record<string, unknown>)
		.find(value => typeof value === 'string' && value.trim().length > 0) as string | undefined
	if (!firstString) return ''
	const flat = firstString.replace(/\s+/g, ' ').trim()
	return flat.length > STEP_DETAIL_MAX_CHARS ? `${flat.slice(0, STEP_DETAIL_MAX_CHARS)}…` : flat
}

/**
 * Map one child's stream state to the peek, or null when it is not running.
 *
 * `idle` is a real state in the renderer (a thread with an interruptor and nothing to do),
 * and it means the same thing as `undefined` here: no run to report.
 */
export const childCurrentStepOf = (
	state: ChildStepStateLike | undefined,
	startedAt: number | undefined,
	now: number = Date.now(),
): ChildCurrentStep | null => {
	const phase = state?.isRunning
	if (phase !== 'LLM' && phase !== 'tool' && phase !== 'awaiting_user' && phase !== 'waiting_tools') return null
	const started = startedAt ?? now
	return {
		phase: phase === 'LLM' ? 'model' : phase === 'tool' ? 'tool' : phase === 'awaiting_user' ? 'approval' : 'detached',
		tool: phase === 'tool' ? (state?.toolInfo?.toolName ?? null) : null,
		detail: phase === 'tool' ? detailOf(state?.toolInfo?.toolParams) : '',
		startedAt: new Date(started).toISOString(),
		elapsedMs: Math.max(0, now - started),
	}
}

/**
 * A running child's age, the way the status reads it: seconds under a minute, then
 * minutes and seconds, then hours and minutes. This is deliberately the run's age,
 * never the current step's, because the step clock resets at every tool or model
 * boundary and a timer that resets is not a timer.
 */
export const formatRunElapsedOf = (ms: number): string => {
	const seconds = Math.max(0, Math.floor(ms / 1000))
	if (seconds < 60) return `${seconds}s`
	const minutes = Math.floor(seconds / 60)
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`
	const hours = Math.floor(minutes / 60)
	return `${hours}h ${minutes % 60}m`
}

/**
 * Deepest delegation the product allows: a top-level thread may spawn children,
 * and a child may not spawn further. This is a shape rather than a cap — nesting
 * is where "a child can do what its parent can" stops being explainable — and it
 * is exported so the checks live in one place instead of a comment in the tool.
 */
export const MAX_DELEGATION_DEPTH = 1

/** Longest alias accepted, in characters. Long enough for "test-runner", short
 * enough that it stays a name. Longer input is refused rather than truncated:
 * truncation turns two distinct aliases into one, and the parent addresses the
 * child by alias. */
export const ALIAS_MAX_CHARS = 40

/**
 * The fields this module reads off a thread. Structural rather than `ThreadType`
 * so tests can pass plain objects, and so the module stays free of a runtime
 * import of the chat service.
 */
export type DelegatingThreadLike = {
	id: string
	workspaceUri?: string
	workspaceLabel?: string
	permissionMode?: ThreadPermissionMode
	frozenAiInstructions?: string
	parentThreadId?: string
	delegationDepth?: number
}

/** True iff this thread was spawned by another. The only classification there is. */
export const isChildThread = (thread: Pick<DelegatingThreadLike, 'parentThreadId'> | undefined): boolean =>
	thread?.parentThreadId !== undefined

/**
 * Nesting level, normalized: 0 for a top-level thread, 1 for its children.
 *
 * A thread that names a parent but records no depth was written by a build that
 * did not store one. It is at least depth 1, and 1 is also the most restrictive
 * answer under a cap of 1 — guessing low would let it delegate, which is the
 * direction that must not happen by accident.
 */
export const delegationDepthOf = (thread: DelegatingThreadLike | undefined): number => {
	if (!thread) return 0
	if (typeof thread.delegationDepth === 'number') return thread.delegationDepth
	return isChildThread(thread) ? MAX_DELEGATION_DEPTH : 0
}

/**
 * What creation copies from the parent into the child. Everything here is a
 * scalar or absent, so the copy cannot alias the parent's objects.
 */
export type ChildThreadSeed = {
	parentThreadId: string
	parentToolCallId: string
	alias: string
	delegationDepth: number

	// Inherited. Copied verbatim from the parent, never from the window — a
	// background child resolving the ambient workspace is the hazard this avoids.
	workspaceUri: string | undefined
	workspaceLabel: string | undefined
	permissionMode: ThreadPermissionMode | undefined
	frozenAiInstructions: string | undefined
}

/**
 * Either the seed to create the child from, or the reason it cannot be created.
 * The refusal is LLM-facing prose: it is handed back to the parent as the tool's
 * error, so it has to say what to do instead of only what was wrong.
 *
 * Uniqueness of the alias among siblings is **not** checked here, because it
 * needs the list of existing children and this function sees one thread. The
 * spawn path, which has that list, enforces it.
 */
export type ChildThreadCreation =
	| { ok: true, seed: ChildThreadSeed }
	| { ok: false, refusal: string }

/**
 * The child seed for a `run_subagent` call on `parent`.
 *
 * Depth is incremented here rather than counted down from a constant, so a chain
 * of children reports the level it actually reached.
 */
export const childThreadSeedOf = (
	parent: DelegatingThreadLike,
	request: { toolCallId: string, alias: string },
): ChildThreadCreation => {
	const delegationDepth = delegationDepthOf(parent) + 1
	if (delegationDepth > MAX_DELEGATION_DEPTH) {
		return {
			ok: false,
			refusal: 'A subagent cannot create subagents. This delegation is one level deep, so do the work in this thread instead of delegating it further.',
		}
	}

	const alias = request.alias.trim().replace(/\s+/g, ' ')
	if (!alias) {
		return { ok: false, refusal: 'alias must be a short non-empty name for the child, e.g. "tester".' }
	}
	if (alias.length > ALIAS_MAX_CHARS) {
		return { ok: false, refusal: `alias must be at most ${ALIAS_MAX_CHARS} characters; use a short name like "tester".` }
	}

	return {
		ok: true,
		seed: {
			parentThreadId: parent.id,
			parentToolCallId: request.toolCallId,
			alias,
			delegationDepth,
			workspaceUri: parent.workspaceUri,
			workspaceLabel: parent.workspaceLabel,
			permissionMode: parent.permissionMode,
			frozenAiInstructions: parent.frozenAiInstructions,
		},
	}
}
