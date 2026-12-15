import { RawToolParamsObj } from '../../common/sendLLMMessageTypes.js'
import { IDelegationService } from '../../common/delegationService.js'

import { ToolDefinitionCore } from './toolTypes.js'

// Archiving is a listing decision, not a stop: the child keeps its thread, its history and
// its report, and stops appearing among the ones still on the board. A running child is
// refused — hiding work in progress is how a manager loses it.

export const archiveSubagentToolCore: ToolDefinitionCore<'archive_subagent'> = {
	name: 'archive_subagent',
	description: `Archive a subagent you have finished with, so it stops appearing in \`list_children\`.

Use it once a child's report is collected and the work it described is done — a long fan-out otherwise leaves every child it ever started in every later listing. Archiving changes nothing about the child: the thread, its history and its report stay where they are, and \`list_children\` shows them again with \`include_archived: true\`. It is not a stop: a running child is refused, because hiding work in progress is how a manager loses it — collect it, cancel it, or wait for its report.

Address it the same way the other child tools are addressed: by \`child_thread_id\` or by the \`alias\` you coined, scoped to your own children.`,
	params: {
		child_thread_id: { description: 'The id of the child to archive, from run_subagent or list_children.' },
		alias: { description: 'The name you coined for the child, if you do not have its id.' },
	},
	approvalType: undefined,

	validateParams: (raw: RawToolParamsObj) => {
		const childThreadId = typeof raw.child_thread_id === 'string' && raw.child_thread_id.trim() ? raw.child_thread_id.trim() : null
		const alias = typeof raw.alias === 'string' && raw.alias.trim() ? raw.alias.trim() : null
		if (!childThreadId && !alias) {
			throw new Error('archive_subagent needs child_thread_id or alias to say which subagent to archive. list_children lists them.')
		}
		return { childThreadId, alias }
	},

	callTool: async ({ childThreadId, alias }, ctx, threadId) => {
		const delegationService = ctx.instantiationService.invokeFunction(accessor => accessor.get(IDelegationService))
		const { childThreadId: archived, archivedAt } = delegationService.archiveSubagent({ parentThreadId: threadId, childThreadId: childThreadId ?? undefined, alias: alias ?? undefined })
		return { result: { childThreadId: archived, archivedAt } }
	},

	stringOfResult: (_params, result) =>
		`Archived the subagent (${result.childThreadId}). Its thread and report are unchanged; list_children no longer shows it unless include_archived is true.`,

	title: { done: 'Archived subagent', proposed: 'Archive subagent', running: 'Archiving subagent' },
}
