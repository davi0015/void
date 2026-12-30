/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Renderer-side adapters for `ThreadMessageController`. The log adapter is thin on
// purpose: paging, decoding and folding all happen before a page crosses this boundary,
// while the channel stays the single writer and revision arbiter.

import { IChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { ChatMessage } from '../common/chatThreadServiceTypes.js';
import { decodeLogAsync } from '../common/threadLog.js';
import {
	ThreadMessageBackend, ThreadMessageLoadResult, ThreadMessageReadRequest,
	ThreadMessageRecord,
} from '../common/threadMessageController.js';
import {
	ThreadStoreAppendParams, ThreadStoreAppendResult, ThreadStoreDeleteResult,
	ThreadStoreReadChunkParams, ThreadStoreReadChunkResult, ThreadStoreReadTailParams,
	ThreadStoreReadTailResult, ThreadStoreReplaceFromParams, ThreadStoreReplaceFromResult,
	ThreadStoreTruncateParams, ThreadStoreTruncateResult, ThreadStoreWriteParams,
	ThreadStoreWriteResult,
} from '../common/threadStoreTypes.js';

type Reviver = (key: string, value: unknown) => unknown

export class ThreadLogMessageBackend implements ThreadMessageBackend {
	constructor(
		private readonly _channel: IChannel,
		private readonly _revive: Reviver,
	) { }

	async read(threadId: string, request: ThreadMessageReadRequest): Promise<ThreadMessageLoadResult> {
		if (request.kind === 'tail') return this._readTail(threadId, request.minimumMessages, request.maxBytes)
		return this._readForward(threadId, request.kind === 'fromIndex' ? request.fromIndex : 0)
	}

	private async _readForward(threadId: string, fromIndex: number): Promise<ThreadMessageLoadResult> {
		const records: ThreadMessageRecord[] = []
		let malformedLines = 0
		let cursor: string | undefined
		let restarts = 0
		let exists = false
		let revision = 0
		for (;;) {
			const params: ThreadStoreReadChunkParams = {
				threadId,
				...(fromIndex > 0 ? { fromIndex } : {}),
				...(cursor ? { cursor } : {}),
			}
			const chunk = await this._channel.call('readChunk', params) as ThreadStoreReadChunkResult
			revision = chunk.revision
			if (chunk.restart) {
				if (++restarts > 3) throw new Error(`[thread-log] ${threadId}: log changed repeatedly while loading`)
				records.length = 0
				malformedLines = 0
				cursor = undefined
				continue
			}
			exists = chunk.exists
			if (!chunk.exists) break
			if (chunk.text.length > 0) {
				// Decoded here, in the renderer, so URI values come back as `URI` instances.
				const decoded = await decodeLogAsync<ChatMessage>(chunk.text, this._revive)
				records.push(...decoded.records)
				malformedLines += decoded.malformedLines
			}
			if (chunk.done) break
			if (!chunk.cursor) throw new Error(`[thread-log] ${threadId}: readChunk did not return a cursor`)
			cursor = chunk.cursor
		}
		return {
			exists,
			records,
			revision,
			complete: exists && fromIndex === 0,
			malformedLines,
			...(fromIndex > 0 ? { maxIndexKnown: records.length > 0 } : {}),
		}
	}

	private async _readTail(threadId: string, minimumMessages: number, maxBytes?: number): Promise<ThreadMessageLoadResult> {
		const pages: ThreadMessageRecord[][] = []
		const latestByIndex = new Map<number, ThreadMessageRecord>()
		let malformedLines = 0
		let cursor: string | undefined
		let restarts = 0
		let exists = false
		let revision = 0
		let done = false
		for (;;) {
			const params: ThreadStoreReadTailParams = {
				threadId,
				...(cursor ? { cursor } : {}),
				...(maxBytes !== undefined ? { maxBytes } : {}),
			}
			const chunk = await this._channel.call('readTail', params) as ThreadStoreReadTailResult
			revision = chunk.revision
			if (chunk.restart) {
				if (++restarts > 3) throw new Error(`[thread-log] ${threadId}: log changed repeatedly while reading tail`)
				pages.length = 0
				latestByIndex.clear()
				malformedLines = 0
				cursor = undefined
				done = false
				continue
			}
			exists = chunk.exists
			if (!chunk.exists) {
				pages.length = 0
				done = true
				break
			}
			if (chunk.text.length > 0) {
				const decoded = await decodeLogAsync<ChatMessage>(chunk.text, this._revive)
				pages.unshift(decoded.records)
				malformedLines += decoded.malformedLines
				// Walking backward: the first occurrence seen for an index is the newest
				// version in the file, so it is the one that wins.
				for (const record of decoded.records) {
					if (!latestByIndex.has(record.i)) latestByIndex.set(record.i, record)
				}
			}
			if (chunk.done) {
				done = true
				break
			}
			// Enough logical messages have been seen from the end. Stop rather than
			// transferring the rest of a long transcript.
			if (latestByIndex.size >= minimumMessages) break
			if (!chunk.cursor) throw new Error(`[thread-log] ${threadId}: readTail did not return a cursor`)
			cursor = chunk.cursor
		}
		const records: ThreadMessageRecord[] = []
		// Pages were unshifted (earliest first), and file order is what folding expects:
		// the later page supersedes a record in an earlier one.
		for (const page of pages) records.push(...page)
		return {
			exists,
			records,
			revision,
			complete: done,
			maxIndexKnown: done,
			malformedLines,
		}
	}

	async append(threadId: string, records: ThreadMessageRecord[], expectedRevision?: number) {
		const result = await this._channel.call('append', {
			threadId, records, ...(expectedRevision !== undefined ? { expectedRevision } : {}),
		} satisfies ThreadStoreAppendParams) as ThreadStoreAppendResult
		return result.conflict
			? { conflict: true as const, revision: result.revision }
			: { records: result.records, revision: result.revision }
	}

	async writeAll(threadId: string, messages: ChatMessage[], expectedRevision?: number) {
		const result = await this._channel.call('writeAll', {
			threadId, messages, ...(expectedRevision !== undefined ? { expectedRevision } : {}),
		} satisfies ThreadStoreWriteParams) as ThreadStoreWriteResult
		return result.conflict
			? { conflict: true as const, revision: result.revision }
			: { records: result.records, revision: result.revision }
	}

	async truncateFrom(threadId: string, boundary: number, expectedRevision?: number) {
		const result = await this._channel.call('truncateFrom', {
			threadId, boundary, ...(expectedRevision !== undefined ? { expectedRevision } : {}),
		} satisfies ThreadStoreTruncateParams) as ThreadStoreTruncateResult
		return result.conflict
			? { conflict: true as const, revision: result.revision }
			: { records: result.records, revision: result.revision }
	}

	async replaceFrom(threadId: string, boundary: number, messages: ChatMessage[], expectedRevision?: number) {
		const result = await this._channel.call('replaceFrom', {
			threadId, boundary, messages, ...(expectedRevision !== undefined ? { expectedRevision } : {}),
		} satisfies ThreadStoreReplaceFromParams) as ThreadStoreReplaceFromResult
		return result.conflict
			? { conflict: true as const, revision: result.revision }
			: { records: result.records, revision: result.revision }
	}

	async deleteThread(threadId: string, expectedRevision?: number) {
		const result = await this._channel.call('deleteThread', {
			threadId, ...(expectedRevision !== undefined ? { expectedRevision } : {}),
		}) as ThreadStoreDeleteResult
		return result.conflict
			? { conflict: true as const, revision: result.revision }
			: { revision: result.revision }
	}
}
