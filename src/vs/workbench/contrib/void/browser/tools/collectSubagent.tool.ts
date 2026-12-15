import { RawToolParamsObj } from '../../common/sendLLMMessageTypes.js'
import { IDelegationService } from '../../common/delegationService.js'
import { CollectedSubagent } from '../../common/toolsServiceTypes.js'

import { ToolDefinitionCore } from './toolTypes.js'

// The join. `run_subagent` returns a handle, so this is how a parent reads what the
// child produced - and the only place a report crosses back (M3).

const MAX_COLLECT_SECONDS = 300
const DEFAULT_COLLECT_SECONDS = 60

const describeOne = (r: CollectedSubagent) => {
	const head = `"${r.alias || r.childThreadId}" (${r.childThreadId}): ${r.status}`
	if (r.status === 'running') return `${head}. Still working - collect again, or do something else and come back.`
	const files = r.filesTouched.length > 0 ? `\nFiles it changed: ${r.filesTouched.join(', ')}` : ''
	const body = r.summary.trim() || '(it reported nothing)'
	return `${head}${files}\n--- child's report ---\n${body}\n--- end of report ---`
}

/**
 * Read a child handle list the way a model actually writes it.
 *
 * `children` arrives as text — every parameter does — and three spellings mean the same
 * thing: a comma-separated list, a JSON array, and a JSON array stringified on top of
 * that. The bracket-and-quote strip is the point: splitting `["a", "b"]` on commas
 * without it yields `["a"` and `"b"]`, two handles that match no child, and the error
 * then reads as though the names were wrong rather than the encoding.
 */
const parseChildHandles = (raw: unknown): string[] => {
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

/** One child addressed the way every other child tool addresses it. */
const singleHandle = (raw: unknown): string[] =>
	typeof raw === 'string' && raw.trim() ? [raw.trim()] : []

export const collectSubagentToolCore: ToolDefinitionCore<'collect_subagent'> = {
	name: 'collect_subagent',
	description: `Wait for subagents you started or continued and read their reports.

Pass the handles you got from \`run_subagent\` or \`send_message\` - ids or the aliases you coined - and this waits until they settle, then returns each one's status and, for the settled ones, their report. A child that is still running after the timeout is reported as \`running\`: you can collect it again later, and nothing is lost when you do.

Use it at the point you actually need the work, not immediately after starting or continuing: the value of a child is that it runs while you do something else. Several children can be collected in one call - that is the fan-out join - and a single child can also be addressed as \`child_thread_id\` or \`alias\`, the same names \`send_message\` and \`cancel_subagent\` take.

Statuses: \`done\` (read the report and verify what matters), \`blocked\` (it stopped on an approval nothing could answer - narrow the task or approve it in its transcript), \`error\`, \`cancelled\` (you stopped it), \`interrupted\` (its window closed mid-run), \`rejected\` (something else stopped it; the summary says why).`,
	params: {
		children: { description: 'The subagents to join: ids returned by run_subagent or send_message (or list_children), or the aliases you coined. Several can be given — comma-separated or as a JSON array.' },
		child_thread_id: { description: 'A single child to join, by thread id — the same address `send_message` and `cancel_subagent` take. Use this or `children`, not both.' },
		alias: { description: 'A single child to join, by the alias you coined — the same address `send_message` and `cancel_subagent` take.' },
		timeout_seconds: { description: `Optional. How long to wait for them to settle before reporting the ones still running. Default ${DEFAULT_COLLECT_SECONDS}, maximum ${MAX_COLLECT_SECONDS}. Pass 0 to read their status without waiting.` },
	},
	approvalType: undefined,

	validateParams: (raw: RawToolParamsObj) => {
		const childThreadId = singleHandle(raw.child_thread_id)[0] ?? null
		const alias = singleHandle(raw.alias)[0] ?? null
		const children = [...new Set([
			...parseChildHandles(raw.children),
			...(childThreadId ? [childThreadId] : []),
			...(alias ? [alias] : []),
		])]
		if (children.length === 0) {
			throw new Error('collect_subagent needs the children to join. Pass the ids or aliases as `children`, or one child as `child_thread_id`/`alias`; list_children lists them if you have forgotten.')
		}
		const rawTimeout = String(raw.timeout_seconds ?? '').trim()
		const parsed = rawTimeout === '' ? Number.NaN : Number(rawTimeout)
		const timeoutSeconds = Number.isFinite(parsed)
			? Math.max(0, Math.min(MAX_COLLECT_SECONDS, Math.floor(parsed)))
			: DEFAULT_COLLECT_SECONDS
		return { children, childThreadId, alias, timeoutSeconds }
	},

	callTool: async ({ children, timeoutSeconds }, ctx, threadId) => {
		const delegationService = ctx.instantiationService.invokeFunction(accessor => accessor.get(IDelegationService))
		const { promise, interrupt } = delegationService.collectSubagents({ parentThreadId: threadId, children, timeoutSeconds })
		// The interrupt path is this tool's `interruptTool`: stopping the turn stops the wait,
		// and the children keep running. That is the whole of "interrupts preempt the
		// conversation, not the work" (M3).
		return { result: promise.then(results => ({ results })), interruptTool: interrupt }
	},

	stringOfResult: (_params, result) => result.results.map(describeOne).join('\n\n'),

	title: { done: 'Collected subagents', proposed: 'Collect subagents', running: 'Waiting for subagents' },
}