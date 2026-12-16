/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js'
import type { ChildThreadSummary, SubagentOutcome, SubagentStatus } from './childThreadLinkage.js'
import type { AddWakeRuleRequest, WakeRuleView } from './wakeRules.js'
import type { CollectedSubagent } from './toolsServiceTypes.js'

// The seam between the delegation *tool* and the chat loop that runs a child.
//
// It exists because of a dependency direction, not because delegation deserves a
// subsystem. Running a child means creating a thread, appending its first user
// message and driving `_runChatAgent` — all of which live on `IChatThreadService`,
// which is built with `IToolsService` injected. A tool cannot ask for the chat
// service without closing that cycle, so the tool asks for this interface instead:
// it is declared in `common/`, imports nothing at runtime, and the chat service
// registers the one implementation that forwards to itself.
//
// The interface is deliberately this narrow. Everything else a delegation needs —
// depth, inheritance, the result contract — is decided in `childThreadLinkage.ts`
// and in the chat service, not here.

export type RunSubagentRequest = {
	/** The thread whose tool call is delegating. */
	parentThreadId: string
	/** The `run_subagent` call, so the child records which call created it. */
	toolCallId: string
	/** The parent's name for the child; unique among that parent's children. */
	alias: string
	/** The instruction. There is no agent catalogue: this text is the child's role. */
	task: string
	/**
	 * The model to run the child on, `"provider/model"`. Absent means the parent's model,
	 * which is the default and the behaviour before this argument existed. Supplied, it must
	 * resolve to a configured model or the spawn is refused — an ignored route would leave
	 * the parent believing a sweep ran cheap when it did not.
	 */
	model?: string
	/**
	 * The reasoning level to run that model with, one of the values it exposes
	 * (`effort_slider` levels such as "low", "high"). Absent means the model's default.
	 * Supplied, it must be a level that model lists or the spawn is refused: silently
	 * ignoring it would leave the parent believing a run was configured.
	 */
	reasoningEffort?: string
	/**
	 * Persona for the child, a role name from `.void/roles` (workspace shadows the user's
	 * home). Absent means the child inherits the parent's role, which is what a fan-out of
	 * the same work wants. Supplied, it must resolve or the spawn is refused.
	 */
	role?: string
}

/**
 * Continue a child that already exists.
 *
 * Addressed by id or by alias, because the two fail differently. An alias is what
 * the parent coined and can carry in prose; the id is what `list_children` returns
 * after a compaction has eaten the alias. Exactly one must be supplied, and
 * resolution is scoped to the delegating thread's own children — a parent cannot
 * message somebody else's.
 */
export type ContinueSubagentRequest = {
	parentThreadId: string
	childThreadId?: string
	alias?: string
	message: string
}

/**
 * Join children that are already running.
 *
 * `children` are ids or aliases, resolved against the delegating thread's own children
 * exactly like `send_message`. The wait is bounded by `timeoutSeconds`; `0` reports the
 * current status without waiting. Resolution errors are the caller's to fix, so they
 * throw rather than becoming a status.
 */
export type CollectSubagentsRequest = {
	parentThreadId: string
	children: string[]
	timeoutSeconds: number
}

export type CancelSubagentRequest = {
	parentThreadId: string
	childThreadId?: string
	alias?: string
}

export type StartedSubagent = {
	/** The child thread's id, available before the run finishes. */
	childThreadId: string
	/** The name the parent coined for the child; a continued child keeps it. */
	alias: string
	/**
	 * Resolves with the bounded outcome the run records on the child thread. It does
	 * not reject for a child that failed, needed approval or was interrupted —
	 * those are outcomes, and a rejection would be a malformed tool result rather
	 * than an answer.
	 */
	result: Promise<SubagentOutcome>
}

export interface IDelegationService {
	readonly _serviceBrand: undefined

	/**
	 * Create a child thread and start running it.
	 *
	 * Synchronous through creation and throws when the child must not exist (too
	 * deep, an empty or reused alias), so the caller reports that as a normal tool
	 * error instead of leaving a half-created thread. The run itself is the
	 * returned promise.
	 */
	startSubagent(request: RunSubagentRequest): StartedSubagent
	/** Every role a child may be given, so a caller can refuse a name it cannot resolve. */
	listRoles(): Promise<{ name: string, description: string }[]>

	/**
	 * Give an existing child another instruction and run it again.
	 *
	 * A child is a conversation that already persists and reloads, so a follow-up is
	 * an ordinary turn: appending the message and driving the same loop. That is what
	 * makes delegation iterative — a parent that asks for development and then asks
	 * the same child to fix what the tests found is holding one conversation in two
	 * parts, rather than starting a fresh agent with no memory of the first.
	 *
	 * Throws when the child cannot be resolved from this parent (unknown id or alias,
	 * or another thread's child), so that reaches the model as an ordinary tool error.
	 */
	continueSubagent(request: ContinueSubagentRequest): StartedSubagent

	/**
	 * The children of a thread, derived from stored linkage.
	 *
	 * Read from storage-backed fields rather than from anything the caller remembers,
	 * because the caller's memory is a conversation that may have been compacted. This
	 * is a correctness affordance, not a convenience.
	 */
	listChildren(parentThreadId: string, opts?: { includeArchived?: boolean }): ChildThreadSummary[]


	/**
	 * Stop a child's current turn without losing what it wrote.
	 *
	 * This is no longer a cascade from the parent's abort: stopping a turn stops the
	 * *wait* a `collect_subagent` is holding, never the child. Cancellation is this,
	 * called deliberately, and the child's status becomes `cancelled` rather than
	 * `rejected` so the manager can tell its own decision from someone else's.
	 */
	interruptSubagent(childThreadId: string): void

	/**
	 * Wait for children to settle and report them.
	 *
	 * The returned `interrupt` stops the wait, not the children — the tool loop's
	 * interrupt is wired to it, which is what makes "a user interrupt preempts the
	 * conversation, not the work" true by construction.
	 */
	collectSubagents(request: CollectSubagentsRequest): { promise: Promise<CollectedSubagent[]>, interrupt: () => void }

	/** Stop one child, keeping its files. Throws when it is not running. */
	cancelSubagent(request: CancelSubagentRequest): { childThreadId: string, status: SubagentStatus }

	/** Hide a settled child from `list_children`; refuses a running one. */
	archiveSubagent(request: { parentThreadId: string, childThreadId?: string, alias?: string }): { childThreadId: string, archivedAt: number }

	/** Bring an archived child back to the visible listing; anything else is a no-op. */
	unarchiveSubagent(request: { parentThreadId: string, childThreadId?: string, alias?: string }): { childThreadId: string, archived: false }

	/**
	 * Permanently remove a settled child's thread, messages and report. The files it
	 * changed are left on disk. A running or parked child is refused.
	 */
	deleteSubagent(request: { parentThreadId: string, childThreadId?: string, alias?: string }): { childThreadId: string, deleted: true }

	/**
	 * Arm a wake rule: a turn starts by itself when the watched children settle.
	 *
	 * Resolution and validation happen here, before anything is stored, because a
	 * rule that names a child it cannot watch is a promise the harness cannot keep.
	 */
	addWakeRule(request: AddWakeRuleRequest): WakeRuleView

	/** The rules armed on a thread, with the children's current statuses. */
	listWakeRules(parentThreadId: string): WakeRuleView[]

	/** Disarm a rule. Stops the turn it would have started, never the children. */
	cancelWakeRule(parentThreadId: string, wakeId: string): { wakeId: string, cancelled: true }
}

export const IDelegationService = createDecorator<IDelegationService>('voidDelegationService')
