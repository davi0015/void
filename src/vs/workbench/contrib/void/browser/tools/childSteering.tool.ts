/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { RawToolParamsObj } from '../../common/sendLLMMessageTypes.js'
import { IDelegationService } from '../../common/delegationService.js'

import { ToolDefinitionCore, ToolCtx } from './toolTypes.js'

// Steering a child that already exists, and finding the ones you have.
//
// These two are what make delegation a conversation instead of a function call.
// `send_message` gives the child another turn — the same child, with everything it
// learned on the first one — so a parent can ask for development and then ask that
// same child to fix what the tests found. `list_children` exists because the
// handles have to survive the parent's own compaction: a summarised conversation
// has lost the ids it read from earlier tool results, and deriving the list from
// stored linkage is the only thing that still answers after that.
//
// A child can now be running while the parent is (M3), so `send_message` guards
// against it rather than assuming it away: a follow-up on a running child is
// refused with "collect it or cancel it first". Steering *between* the child's tool
// calls — a queued message its loop reads at a step boundary — is M4; a queue that
// is silently dropped would be worse than the refusal.

/** Shared by both tools: the delegation service, resolved past the DI cycle. */
const delegationServiceOf = (ctx: ToolCtx) =>
	// Resolved here rather than injected into `ToolCtx` because the delegation service
	// needs the chat service, and `ToolCtx` is assembled by the tools service that the
	// chat service is itself built with — asking for one in the other's constructor
	// closes a cycle. `common/delegationService.ts` carries the long version.
	ctx.instantiationService.invokeFunction(accessor => accessor.get(IDelegationService))

export const sendMessageToolCore: ToolDefinitionCore<'send_message'> = {
	name: 'send_message',
	description: `Continue a subagent you started with \`run_subagent\` and keep working. Like \`run_subagent\`, this returns immediately with a handle; the report comes back when you ask for it with \`collect_subagent\`, or by itself when the child settles.

This is the same child, not a new one: it still has its own history, its own report, and everything it did and learned on earlier turns. Use it to follow up — ask for a fix after it reported test failures, ask a question about what it found, or give it the next step of a task you split up. Starting a fresh \`run_subagent\` instead throws that away and pays to re-explore.

Address the child by \`alias\` (the name you gave it) or by \`child_thread_id\` (what \`list_children\` returns). If you have forgotten which children exist — a long conversation may have been summarised since you spawned them — call \`list_children\` first rather than guessing.

The message is the child's next instruction, and its whole input for this turn: it does not see this conversation, so refer to files by path rather than to "the change we discussed". The reply is bounded the way a collected report is: a status, a summary and the files the child changed, never its transcript.

Returns \`{ childThreadId, alias, status: "running" }\`. Collect its report with \`collect_subagent\` when you need it, read its status with \`list_children\`, and stop it with \`cancel_subagent\` if the work is no longer needed.`,
	params: {
		alias: { description: 'The name you gave the child when you spawned it, e.g. "tester". Use this or child_thread_id, not both.' },
		child_thread_id: { description: 'The child\'s thread id, from `list_children` or a previous result. Use this when the alias is unknown or the conversation has been summarised.' },
		message: { description: 'The instruction for this turn. Self-contained: the child does not see this conversation.' },
	},
	// Talking to a child that already exists needs no approval. What the child then
	// does is gated by its own permission mode, which is the parent's.
	approvalType: undefined,

	validateParams: (raw: RawToolParamsObj) => {
		const childThreadId = typeof raw.child_thread_id === 'string' && raw.child_thread_id.trim() ? raw.child_thread_id : null
		const alias = typeof raw.alias === 'string' && raw.alias.trim() ? raw.alias : null
		if (!childThreadId && !alias) {
			throw new Error('send_message needs either child_thread_id or alias to say which subagent to continue. Call list_children if you do not remember them.')
		}
		const message = typeof raw.message === 'string' ? raw.message : ''
		if (!message.trim()) {
			throw new Error('message must be the instruction for the child to carry out. It receives nothing else.')
		}
		return { childThreadId, alias, message }
	},

	callTool: async ({ childThreadId, alias, message }, ctx, threadId) => {
		const delegation = delegationServiceOf(ctx)
		// Resolution and starting the run happen inside `continueSubagent`; it throws when
		// the child is not this thread's or is still running, which `_runToolCall` turns
		// into a tool error.
		const started = delegation.continueSubagent({
			parentThreadId: threadId,
			childThreadId: childThreadId ?? undefined,
			alias: alias ?? undefined,
			message,
		})
		// Deliberately not awaited, and no interruptTool: like `run_subagent`, the child
		// runs beside the parent and its outcome is read by collect or the automatic wake.
		// The catch is for a bug in the run path, not for a child outcome — outcomes are
		// values and never reject.
		started.result.catch(e => { console.error('[delegation] a continued child run threw instead of returning an outcome:', e) })

		return { result: { childThreadId: started.childThreadId, alias: started.alias, status: 'running' as const } }
	},

	stringOfResult: ({ alias, childThreadId }, result) => {
		const who = result.alias || alias || `subagent ${(result.childThreadId || childThreadId || '').slice(0, 8)}`
		return `Continued subagent "${who}" (id ${result.childThreadId}). It runs in its own thread with its history, beside this conversation.\nCall collect_subagent with "${result.childThreadId}" (or "${who}") only when you need its report sooner — when every subagent of a thread has settled, a turn starts by itself carrying their reports; list_children shows its status; cancel_subagent stops it if the work is no longer needed.`
	},

	title: { done: 'Continued subagent', proposed: 'Continue subagent', running: 'Continuing subagent' },
}

export const listChildrenToolCore: ToolDefinitionCore<'list_children'> = {
	name: 'list_children',
	description: `List the subagents you have started from this thread, with their name, status and the task you gave each one.

Use this when you need a handle you no longer have: a long conversation can be summarised, and a summary does not carry the ids from earlier tool results. Nothing is lost — the children are still there, and this reads them back from where they are recorded.

It takes no arguments and does not wait for anything. Each entry gives the \`child_thread_id\` to pass to \`send_message\`, the alias you coined, whether it is still working, and whether its last run finished (\`done\`) or stopped for a reason worth reading. For a running child it also says what it is doing now — \`now: run_command — npm test (12s)\` — so a child on the wrong path can be redirected instead of waited on; \`model:\` names the model its last run used, and the reasoning level when one was set.`,
	params: {
		include_archived: { description: 'Also list subagents you have archived. Omitted or false lists only the ones still on the board.' },
	},
	approvalType: undefined,

	validateParams: (raw: RawToolParamsObj) => {
		const value = raw.include_archived as unknown
		return { includeArchived: value === true || value === 'true' || value === '1' }
	},

	callTool: async ({ includeArchived }, ctx, threadId) => {
		const children = delegationServiceOf(ctx).listChildren(threadId, { includeArchived })
		return { result: { children } }
	},

	stringOfResult: (_params, result) => {
		if (result.children.length === 0) {
			return 'This thread has no subagents. Use `run_subagent` to start one.'
		}
		const lines = result.children.map(child => {
			const state = child.running
				? 'running'
				: child.resultStatus === undefined
					? 'never finished a run'
					: child.resultStatus
			// The task is the child's first instruction, which is how a model recognises
			// which child it is looking at — an id is not something it can recognise. A child
			// created before that instruction was recorded has none; an empty `task:` reads
			// as a bug in the caller, so say what it is.
			const task = (child.task ?? '').replace(/\s+/g, ' ').trim()
			const shortTask = task.length === 0
				? 'task unavailable'
				: task.length > 120 ? `${task.slice(0, 120)}…` : task
			// What it is doing right now: the manager's early-warning surface, and the same
			// read the child's row shows the user. Without it a manager can only wait for a
			// report it may not want, or cancel work that was about to finish.
			const step = child.current
				? `\n  now: ${child.current.phase === 'tool'
					? `${child.current.tool ?? 'a tool'}${child.current.detail ? ` — ${child.current.detail}` : ''}`
					: child.current.phase === 'model'
						? 'waiting on the model'
						: child.current.phase === 'approval'
							? 'waiting for permission'
							: 'parked on a background tool'} (${Math.round(child.current.elapsedMs / 100) / 10}s)`
				: ''
			const model = child.lastRunModel ? `\n  model: ${child.lastRunModel}` : ''
			const reasoning = child.lastRunReasoningEffort ? `\n  reasoning: ${child.lastRunReasoningEffort}` : ''
			return `- ${child.alias ?? '(unnamed)'} — ${state} — ${child.childThreadId}\n  task: ${shortTask}${model}${reasoning}${step}`
		})
		return `Subagents of this thread (${result.children.length}):\n${lines.join('\n')}`
	},

	title: { done: 'Listed subagents', proposed: 'List subagents', running: 'Listing subagents' },
}
