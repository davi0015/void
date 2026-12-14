import { RawToolParamsObj } from '../../common/sendLLMMessageTypes.js'
import { IDelegationService } from '../../common/delegationService.js'
import { ALIAS_MAX_CHARS } from '../../common/childThreadLinkage.js'

import { ToolDefinitionCore } from './toolTypes.js'

// The delegation tool. Its description is the only place the model learns what a
// subagent is, because there is no agent catalogue to read instead: the `task`
// text is the child's role.
//
// This file is deliberately thin. Creating the thread, deciding what it inherits
// and running it are the chat service's work, reached through `IDelegationService`.
// The tool's job is to give the model a schema it can use, reject params that cannot
// mean anything, and say what was started.
//
// Since M3 the call returns a handle rather than a report: the child runs beside the
// parent, and `collect_subagent` is the join.

export const runSubagentToolCore: ToolDefinitionCore<'run_subagent'> = {
	name: 'run_subagent',
	description: `Hand a self-contained task to a child agent and keep working. This returns immediately with a handle; the report comes back when you ask for it with \`collect_subagent\`.

The child is a separate agent with a **fresh, empty context**: it does not see this conversation, your reasoning, or your tool results. Everything it knows is the \`task\` you write. It works in the same workspace, with the same model and the same permissions you have, so it can read, edit, run commands and search exactly as you can, but it cannot delegate further. The subagents are yours.

Use it when the work is self-contained and its intermediate steps would crowd your context: investigating a subsystem and reporting findings, running the tests and reporting failures, searching for every call site, reviewing a diff you just wrote. Do NOT use it for work that needs the conversation you are in. The child starts blind.

Write \`task\` as a complete brief for a competent engineer who has not seen this conversation: what to do, where to look, and what to report back. **Name files instead of pasting their contents**. The report it sends back is its own, written through report_to_parent or its final message, and it is not trimmed on the way, so ask for findings rather than a transcript: everything it sends is re-sent on every one of your later turns.

\`alias\` names the child (e.g. "tester", "reviewer"); it must be unique among the children you have already spawned.

Returns \`{ childThreadId, alias, status: "running" }\`. Several \`run_subagent\` calls in one turn start children that run at the same time. Collect their reports with \`collect_subagent\` when you need them, read their status with \`list_children\`, and stop one with \`cancel_subagent\` if the work turns out to be unnecessary. A child that finished without being collected is still collectable later, including after a restart.` ,
	params: {
		alias: { description: `A short name for this child, unique among the children you spawn, e.g. "tester" or "reviewer". At most ${ALIAS_MAX_CHARS} characters.` },
		task: { description: 'The complete instruction for the child. It is the only thing the child receives, so make it self-contained: the goal, the files or commands to start from, and exactly what to report back.' },
		model: { description: 'Optional. The model to run this child on, as "provider/model" (e.g. "anthropic/claude-sonnet-4"). Omit to run on your own model. An unavailable model is refused, and the error lists the models that exist.' },
		reasoning_effort: { description: 'Optional. The reasoning level to run that model with, one of the levels it exposes (e.g. "low", "high"). Omit for the model\'s default. A level the model does not list is refused, and the error names the levels it has.' },
		role: { description: 'Optional. The persona this child runs with, a role name from the workspace\'s `.void/roles` or the user\'s `.void/roles`. Omit and the child inherits your role. An unknown role is refused, and the error lists the roles that exist.' },
	},
	// Delegating needs no approval: the child's own tool calls are gated by its own
	// permission mode, which is yours (section 5 of the design). Asking the user to approve
	// "start working" would be a gate on nothing.
	approvalType: undefined,

	validateParams: (raw: RawToolParamsObj) => {
		const alias = typeof raw.alias === 'string' ? raw.alias : ''
		if (!alias.trim()) {
			throw new Error('alias must be a short non-empty name for the child, e.g. "tester".')
		}
		const task = typeof raw.task === 'string' ? raw.task : ''
		if (!task.trim()) {
			throw new Error('task must be the instruction for the child to carry out. The child starts with an empty context, so it receives nothing else.')
		}
		const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null
		const reasoningEffort = typeof raw.reasoning_effort === 'string' && raw.reasoning_effort.trim() ? raw.reasoning_effort.trim() : null
		const role = typeof raw.role === 'string' && raw.role.trim() ? raw.role.trim() : null
		return { alias, task, model, reasoning_effort: reasoningEffort, role }
	},

	callTool: async ({ alias, task, model, reasoning_effort, role }, ctx, threadId, toolCallId) => {
		// Resolved here rather than injected into `ToolCtx` because the delegation
		// service needs the chat service, and `ToolCtx` is assembled by the tools
		// service that the chat service is itself built with. `common/delegationService.ts`
		// carries the long version.
		const delegationService = ctx.instantiationService.invokeFunction(accessor => accessor.get(IDelegationService))

		// Creation happens synchronously inside this call and throws when the child
		// must not exist, which `_runToolCall` turns into an ordinary tool error the
		// model can read and correct.
		// A role is refused rather than ignored, like the model: a child that quietly ran on
		// the built-in persona would look configured and not be. The level itself is checked
		// by the service, which is where the resolved model is known.
		if (role) {
			const roles = await delegationService.listRoles()
			if (!roles.some(known => known.name === role)) {
				throw new Error(`role "${role}" is not defined, so the subagent was not started. ${roles.length > 0 ? `Available roles: ${roles.map(known => known.name).join(', ')}.` : 'No roles are defined; add <name>.md under .void/roles in the workspace, or under .void/roles in the user home.'}`)
			}
		}

		const { childThreadId, result } = delegationService.startSubagent({ parentThreadId: threadId, toolCallId, alias, task, model: model ?? undefined, reasoningEffort: reasoning_effort ?? undefined, role: role ?? undefined })

		// Deliberately not awaited, and no `interruptTool`: stopping this turn must not stop
		// the child. The run records its own outcome on the thread when it settles, which is
		// what `collect_subagent` reads. The catch is for a bug in the run path, not for a
		// child outcome — outcomes are values and never reject.
		result.catch(e => { console.error('[delegation] a child run threw instead of returning an outcome:', e) })

/** The rule a spawn arms on its own, so a turn that ends without one still resumes. */
const AUTO_WAKE_ID = 'auto'

		// A spawn arms the default wake rule, so a turn that ends without one still resumes
		// when the child settles. A model can forget to arm one, and then the parent goes
		// quiet with the work still running: nothing starts the turn that reads the report.
		// An explicit wake supersedes this rule, and collecting the child expires it, so no
		// turn is spent on a report the parent is not waiting for.
		try {
			const existing = delegationService.listWakeRules(threadId).find(rule => rule.wakeId === AUTO_WAKE_ID)
			const watched = [...new Set([...(existing ? existing.watching.map(child => child.childThreadId) : []), childThreadId])]
			if (existing) delegationService.cancelWakeRule(threadId, AUTO_WAKE_ID)
			delegationService.addWakeRule({ parentThreadId: threadId, watching: watched, mode: 'all', attach: 'reports', wakeId: AUTO_WAKE_ID, bySeconds: null })
		} catch {
			// The rule store refused (its cap, or a thread that is gone). The spawn stands and
			// the volatile block still reports the child, so a delegation never fails on this.
		}

		return { result: { childThreadId, alias, status: 'running' as const } }
	},

	stringOfResult: ({ alias, model, reasoning_effort, role }, result) =>
		`Started a subagent named "${alias}" (id ${result.childThreadId})${model ? ` on ${model}` : ''}${reasoning_effort ? ` at ${reasoning_effort} reasoning` : ''}${role ? ` with the "${role}" role` : ''}. It runs in its own thread with a fresh context, beside this conversation.\nCall collect_subagent with "${result.childThreadId}" (or "${alias}") when you need its report; list_children shows its status; cancel_subagent stops it if the work is no longer needed.`,

	title: { done: 'Delegated', proposed: 'Delegate task', running: 'Starting subagent' },
}