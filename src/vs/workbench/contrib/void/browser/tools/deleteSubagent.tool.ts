import { RawToolParamsObj } from '../../common/sendLLMMessageTypes.js'
import { IDelegationService } from '../../common/delegationService.js'

import { ToolDefinitionCore } from './toolTypes.js'

// Deleting is not archiving. Archiving hides a child and can be undone; deletion removes
// its thread, every message in it and its report, and cannot be undone. It is therefore
// approval-gated like a file deletion, and the row says exactly what will be lost before
// the user is asked to allow it.

export const deleteSubagentToolCore: ToolDefinitionCore<'delete_subagent'> = {
	name: 'delete_subagent',
	description: `Permanently delete a subagent that is finished and no longer needed.

Deletion cannot be undone: the child's thread, its whole transcript, and its report are removed. Files the child changed are not deleted - they stay on disk and in review like any other change. If you may need the child again, use \`archive_subagent\` instead; \`unarchive_subagent\` can bring an archived child back, but nothing brings a deleted one back.

This is not a stop. A child that is still running, or waiting for permission, is refused: cancel it with \`cancel_subagent\` first. Deleting also needs the user's approval, because the conversation it removes cannot be recovered.`,
	params: {
		child_thread_id: { description: 'The id of the child to delete, from run_subagent or list_children.' },
		alias: { description: 'The name you coined for the child, if you do not have its id.' },
	},
	approvalType: 'delete',

	validateParams: (raw: RawToolParamsObj) => {
		const childThreadId = typeof raw.child_thread_id === 'string' && raw.child_thread_id.trim() ? raw.child_thread_id.trim() : null
		const alias = typeof raw.alias === 'string' && raw.alias.trim() ? raw.alias.trim() : null
		if (!childThreadId && !alias) {
			throw new Error('delete_subagent needs child_thread_id or alias to say which subagent to delete. list_children lists them.')
		}
		return { childThreadId, alias }
	},

	callTool: async ({ childThreadId, alias }, ctx, threadId) => {
		const delegationService = ctx.instantiationService.invokeFunction(accessor => accessor.get(IDelegationService))
		const { childThreadId: deleted } = delegationService.deleteSubagent({ parentThreadId: threadId, childThreadId: childThreadId ?? undefined, alias: alias ?? undefined })
		return { result: { childThreadId: deleted, deleted: true as const } }
	},

	stringOfResult: (_params, result) =>
		`Deleted the subagent (${result.childThreadId}) and its thread permanently. Its files remain on disk; its transcript and report are gone.`,

	title: { done: 'Deleted subagent', proposed: 'Delete subagent', running: 'Deleting subagent' },
}
