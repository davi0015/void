import { RawToolParamsObj } from '../../common/sendLLMMessageTypes.js'
import { IDelegationService } from '../../common/delegationService.js'
import { WakeAttach, WakeMode, wakeRuleLineOf } from '../../common/wakeRules.js'

import { ToolDefinitionCore } from './toolTypes.js'

// The wake contract, as three tools.
//
// A manager that will need a report later should not have to sit on `collect_subagent` now:
// arming a rule and ending the turn is the difference between a pipeline that runs and one
// that waits for the user to speak. `wake` arms, `list_wakes` reads, `cancel_wake` disarms —
// and none of the three waits for anything, which is the point.

/**
 * Read a handle list the way a model writes it: comma-separated, a JSON array, or a JSON
 * array stringified on top of that. Same three spellings `collect_subagent` accepts; a
 * bracket left on the handle matches no child.
 */
const handlesOf = (raw: unknown): string[] => {
	const asStrings = (v: unknown) => typeof v === 'string' ? [v] : []
	if (Array.isArray(raw)) return raw.flatMap(asStrings).map(s => s.trim()).filter(Boolean)
	if (typeof raw !== 'string') return []
	const text = raw.trim()
	if (text.length === 0) return []
	if (text.startsWith('[')) {
		try {
			const parsed: unknown = JSON.parse(text)
			if (Array.isArray(parsed)) return parsed.flatMap(asStrings).map(s => s.trim()).filter(Boolean)
		} catch {
			// not JSON — fall through to the comma split, which is the other spelling
		}
	}
	return text.split(',').map(s => s.trim().replace(/^[\[\]"'\s]+|[\[\]"'\s]+$/g, '')).filter(Boolean)
}

const nextModeOf = (raw: unknown): WakeMode => {
	const mode = String(raw ?? '').trim().toLowerCase()
	if (mode === '') return 'all'
	if (mode === 'all' || mode === 'any' || mode === 'first') return mode
	throw new Error(`mode must be all, any or first; got "${raw}".`)
}

const attachOf = (raw: unknown): WakeAttach => {
	const attach = String(raw ?? '').trim().toLowerCase()
	if (attach === '') return 'reports'
	if (attach === 'reports' || attach === 'status_only') return attach
	throw new Error(`attach must be reports or status_only; got "${raw}".`)
}

export const wakeToolCore: ToolDefinitionCore<'wake'> = {
	name: 'wake',
	description: `Arm a wake rule: a turn starts by itself when the children you name settle.

Use it when the next step needs a report you do not have yet and sitting on \`collect_subagent\` would block the turn. Spawn the stage, arm the rule, and end your turn: the wake turn carries the children's reports, so the follow-up work runs without the user having to say anything.

The rule fires once and is then spent. \`mode\` says what counts as settled: \`all\` (every watched child, the default), \`any\` (one of them), \`first\` (the earliest). \`by_seconds\` adds a deadline — the rule fires then even with a child still running, which is how a stuck child is caught rather than waited on.

Arming waits for nothing and cancels nothing. \`list_wakes\` shows what is armed; \`cancel_wake\` disarms one without waking you.`,
	params: {
		after: { description: 'The children to watch: ids from run_subagent or the aliases you coined. Several, comma-separated or as a JSON array.' },
		mode: { description: 'Optional. all (default), any, or first.' },
		attach: { description: `Optional. reports (default) carries each settled child's report on the wake turn; status_only carries only the statuses.` },
		wake_id: { description: 'Optional name for the rule, so you can cancel or recognise it later. Generated when omitted.' },
		by_seconds: { description: 'Optional deadline in whole seconds: the rule fires then even if a watched child is still running.' },
	},
	// Arming a rule starts no work and spends nothing until it fires, so it needs no
	// approval. What the wake turn then does is gated by the child's own tools.
	approvalType: undefined,

	validateParams: (raw: RawToolParamsObj) => {
		const after = handlesOf(raw.after)
		if (after.length === 0) {
			throw new Error('wake needs at least one child in `after` — the ids or aliases you want to be told about.')
		}
		const mode = nextModeOf(raw.mode)
		const attach = attachOf(raw.attach)
		const wakeId = typeof raw.wake_id === 'string' && raw.wake_id.trim() ? raw.wake_id.trim() : null
		const rawSeconds = String(raw.by_seconds ?? '').trim()
		const parsedSeconds = rawSeconds === '' ? Number.NaN : Number(rawSeconds)
		const bySeconds = Number.isFinite(parsedSeconds) && parsedSeconds > 0 ? Math.floor(parsedSeconds) : null
		return { after, mode, attach, wakeId, bySeconds }
	},

	callTool: async ({ after, mode, attach, wakeId, bySeconds }, ctx, threadId) => {
		const delegation = ctx.instantiationService.invokeFunction(accessor => accessor.get(IDelegationService))
		return {
			result: delegation.addWakeRule({
				parentThreadId: threadId,
				watching: after,
				mode,
				attach,
				wakeId,
				bySeconds,
			}),
		}
	},

	stringOfResult: ({ attach }, result) => {
		const children = result.watching.map(c => c.alias || c.childThreadId).join(', ')
		const what = attach === 'status_only' ? 'their statuses' : 'their reports'
		const deadline = result.deadlineAt !== null ? ` A deadline fires it anyway in ${Math.round((result.deadlineAt - Date.now()) / 1000)}s.` : ''
		return `Armed wake rule "${result.wakeId}": a turn starts when ${result.mode === 'all' ? `all of ${children}` : result.mode === 'any' ? `any of ${children}` : `the first of ${children}`} settle, carrying ${what}.${deadline} Nothing is waiting now — end your turn and the rule resumes you.`
	},

	title: { done: 'Armed wake', proposed: 'Arm wake', running: 'Arming wake' },
}

export const listWakesToolCore: ToolDefinitionCore<'list_wakes'> = {
	name: 'list_wakes',
	description: `List the wake rules armed on this thread, the children each one watches and where they stand right now. Takes no arguments and never waits.`,
	params: {},
	approvalType: undefined,

	validateParams: () => ({}),

	callTool: async (_params, ctx, threadId) => {
		const delegation = ctx.instantiationService.invokeFunction(accessor => accessor.get(IDelegationService))
		return { result: { wakes: delegation.listWakeRules(threadId) } }
	},

	stringOfResult: (_params, result) => result.wakes.length === 0
		? 'No wake rules are armed on this thread. Use `wake` to arm one.'
		: `Wake rules armed on this thread (${result.wakes.length}):\n${result.wakes.map(w => wakeRuleLineOf(w, Date.now())).join('\n')}`,

	title: { done: 'Listed wakes', proposed: 'List wakes', running: 'Listing wakes' },
}

export const cancelWakeToolCore: ToolDefinitionCore<'cancel_wake'> = {
	name: 'cancel_wake',
	description: `Disarm a wake rule by id. The children it watched keep running and stay collectable — this stops the turn the rule would have started, nothing else.`,
	params: {
		wake_id: { description: 'The rule id, as `wake` returned it or `list_wakes` shows it.' },
	},
	approvalType: undefined,

	validateParams: (raw: RawToolParamsObj) => {
		const wakeId = typeof raw.wake_id === 'string' && raw.wake_id.trim() ? raw.wake_id.trim() : ''
		if (!wakeId) throw new Error('cancel_wake needs the wake_id of the rule to disarm; list_wakes shows the armed ones.')
		return { wakeId }
	},

	callTool: async ({ wakeId }, ctx, threadId) => {
		const delegation = ctx.instantiationService.invokeFunction(accessor => accessor.get(IDelegationService))
		return { result: delegation.cancelWakeRule(threadId, wakeId) }
	},

	stringOfResult: (_params, result) => `Disarmed wake rule "${result.wakeId}". Nothing was woken, and the children it watched are unaffected.`,

	title: { done: 'Disarmed wake', proposed: 'Disarm wake', running: 'Disarming wake' },
}
