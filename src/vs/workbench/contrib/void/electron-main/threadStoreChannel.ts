/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// The filesystem half of the thread message log, in the main process.
//
// `common/threadLog.ts` owns the bytes; this owns the file. Three things belong here
// rather than there, because they are about a filesystem and not about the data:
//
//   - Every operation on one thread is serialised. A conversion and an append to the same
//     file must not interleave, and a read must not land in the middle of an append. The
//     queue is keyed by thread, so one slow thread does not hold another.
//   - A torn final line is repaired *before* an append. Appending to a file whose last
//     line is a partial record would glue the new record onto the fragment and lose both;
//     the repair cuts back to the last terminator, or adds the missing newline when the
//     record itself was written in full.
//   - A rewrite goes through a temporary file and a rename. A truncation or a conversion
//     that dies mid-write must leave the previous log intact, and a rename within one
//     directory is atomic.
//
// Durability is the same promise the rest of the store makes: an append that resolved has
// reached the operating system, which survives the process but not a power cut. This is
// deliberately not weaker than the mirrored keys it replaces — those are debounced for
// about 100 ms before they reach SQLite — and it is not stronger, so nothing may treat a
// resolved append as proof that the bytes are on the platter.

import * as path from 'path';
import { promises as fs } from 'fs';

import { Event } from '../../../../base/common/event.js';
import { joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { IServerChannel } from '../../../../base/parts/ipc/common/ipc.js';

import { threadStoreDir } from '../common/threadImagePaths.js';
import { encodeRecord, decodeLog, threadMessageLogFile, truncateFrom } from '../common/threadLog.js';
import {
	ThreadStoreAppendParams, ThreadStoreAppendResult, ThreadStoreDeleteParams,
	ThreadStoreReadChunkParams, ThreadStoreReadChunkResult, ThreadStoreReadParams, ThreadStoreReadResult,
	ThreadStoreTruncateParams, ThreadStoreTruncateResult,
	ThreadStoreWriteParams, ThreadStoreWriteResult,
} from '../common/threadStoreTypes.js';

/** How many record-text bytes one `readChunk` call returns before asking for a cursor. */
export const THREAD_STORE_READ_CHUNK_BYTES = 256 * 1024

type ReadChunkCursor = {
	v: 1
	/** Next line boundary to read. */
	o: number
	/** Snapshot end; bytes appended after this are left for a later load. */
	e: number
	/** First message index the caller asked for. */
	f: number
	/** File identity, so a replacement is noticed even if it is the same size or larger. */
	d: string
	n: string
	m: string
}

export class ThreadStoreChannel implements IServerChannel {

	/** One promise chain per thread, so two operations on one file cannot overlap. */
	private readonly _queue = new Map<string, Promise<unknown>>()

	constructor(
		private readonly _globalStorageHome: URI,
	) { }

	/** The store publishes no events. Nothing subscribes, and a dead emitter would lie. */
	listen(): Event<any> {
		throw new Error('Void thread store: this channel has no events')
	}

	async call(_ctx: unknown, command: string, params: any): Promise<any> {
		switch (command) {
			case 'append': return this._append(params as ThreadStoreAppendParams)
			case 'readAll': return this._readAll(params as ThreadStoreReadParams)
			case 'readChunk': return this._readChunk(params as ThreadStoreReadChunkParams)
			case 'writeAll': return this._writeAll(params as ThreadStoreWriteParams)
			case 'truncateFrom': return this._truncateFrom(params as ThreadStoreTruncateParams)
			case 'deleteThread': return this._deleteThread(params as ThreadStoreDeleteParams)
			default: throw new Error(`Void thread store: command "${command}" not recognized.`)
		}
	}

	private _append({ threadId, records }: ThreadStoreAppendParams): Promise<ThreadStoreAppendResult> {
		return this._perThread(threadId, async () => {
			if (!Array.isArray(records)) throw new Error('Void thread store: append needs an array of records')
			const file = await this._prepare(threadId)
			await fs.appendFile(file, records.map(encodeRecord).join(''), 'utf8')
			return { records: records.length }
		})
	}

	private _readAll({ threadId }: ThreadStoreReadParams): Promise<ThreadStoreReadResult> {
		return this._perThread(threadId, async () => {
			const text = await readTextIfPresent(this._logFile(validatedId(threadId)))
			// Returned as text, not as messages: a message's URIs only become `URI`
			// instances where a reviver runs, and that has to be the renderer — IPC strips
			// the prototype again on the way over.
			return { exists: text !== undefined, text: text ?? '' } satisfies ThreadStoreReadResult
		})
	}

	/**
	 * One bounded page of a thread's log, with an opaque cursor for the next page.
	 *
	 * The first call fixes a snapshot: `end` is the file size at that moment. Later calls
	 * consume only bytes below `end`, so an append during pagination is ignored until
	 * the next load. A replacement (identity change), a shrink, or a same-size rewrite
	 * invalidates the snapshot and is reported as `restart` rather than stitching a file
	 * together from two versions. The per-thread queue orders this read with writes, but
	 * not with operations from another process; the snapshot check is what guards that.
	 *
	 * With `fromIndex > 0`, records before the window are scanned and discarded in the
	 * main process, so a prefix of a huge log never crosses IPC. Lines are bounded by
	 * a byte budget, not a character budget, and are returned whole: newline is ASCII,
	 * so a multi-byte UTF-8 sequence can never be split. A single record longer than the
	 * budget is returned as one chunk; otherwise a huge message would be unreadable.
	 */
	private _readChunk(params: ThreadStoreReadChunkParams): Promise<ThreadStoreReadChunkResult> {
		return this._perThread(String(params.threadId), async () => {
			const threadId = validatedId(params.threadId)
			const requestedFrom = normalizeFromIndex(params.fromIndex)
			const cursor = params.cursor === undefined ? undefined : decodeReadCursor(params.cursor)
			if (cursor && requestedFrom !== undefined && requestedFrom !== cursor.f) {
				throw new Error('Void thread store: readChunk fromIndex changed while continuing a read')
			}
			const fromIndex = cursor ? cursor.f : (requestedFrom ?? 0)
			const file = this._logFile(threadId)

			let handle: Awaited<ReturnType<typeof fs.open>>
			try { handle = await fs.open(file, 'r') }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
					return {
						exists: false, text: '', done: true,
						...(cursor ? { restart: true } : {}),
					} satisfies ThreadStoreReadChunkResult
				}
				throw error
			}

			try {
				const stat = await handle.stat({ bigint: true })
				if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
					throw new Error('Void thread store: thread log is too large to read')
				}
				const size = Number(stat.size)
				const stamp = {
					d: stat.dev.toString(),
					n: stat.ino.toString(),
					m: stat.mtimeNs.toString(),
				}
				if (cursor) {
					const replaced = stamp.d !== cursor.d || stamp.n !== cursor.n
					const shrunk = size < cursor.e
					const rewrittenSameSize = size === cursor.e && stamp.m !== cursor.m
					if (replaced || shrunk || rewrittenSameSize) {
						return { exists: true, text: '', done: true, restart: true }
					}
				}

				const offset = cursor?.o ?? 0
				const end = cursor?.e ?? size
				if (offset === end) {
					return { exists: true, text: '', done: true } satisfies ThreadStoreReadChunkResult
				}

				const finish = (text: string, done: boolean, nextOffset: number): ThreadStoreReadChunkResult => {
					const base: ThreadStoreReadChunkResult = { exists: true, text, done }
					if (!done) {
						base.cursor = encodeReadCursor({
							v: 1, o: nextOffset, e: end, f: fromIndex, ...stamp,
						})
					}
					return base
				}

				const budget = THREAD_STORE_READ_CHUNK_BYTES
				// Scanning a large prefix may take more than one page even when it returns
				// no text. Bound that work per call too, without cutting a line in half.
				const scanBudget = budget * 8
				const out: Buffer[] = []
				let outBytes = 0
				let readPos = offset
				let scanned = 0
				let lineStart = offset
				let pending: Buffer[] = []
				let pendingLen = 0

				const takeLine = (line: Buffer, terminated: boolean): 'take' | 'skip' | 'stop' => {
					const selected = isLineSelected(line, fromIndex)
					if (selected) {
						if (outBytes > 0 && outBytes + line.length > budget) return 'stop'
						out.push(line)
						outBytes += line.length
					}
					if (terminated) lineStart += line.length
					else lineStart = end
					return selected ? 'take' : 'skip'
				}

				for (;;) {
					if (readPos < end) {
						const want = Math.min(budget, end - readPos)
						const block = Buffer.allocUnsafe(want)
						const { bytesRead } = await handle.read(block, 0, want, readPos)
						if (bytesRead === 0) break
						readPos += bytesRead
						scanned += bytesRead

						let at = 0
						while (at < bytesRead) {
							const newline = block.indexOf(0x0A, at)
							if (newline < 0) {
								pending.push(block.subarray(at, bytesRead))
								pendingLen += bytesRead - at
								break
							}
							const piece = block.subarray(at, newline + 1)
							pending.push(piece)
							pendingLen += piece.length
							const line = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingLen)
							pending = []
							pendingLen = 0
							const decision = takeLine(line, true)
							if (decision === 'stop') {
								// Return only whole records; discard the bytes read ahead so the
								// next call starts at this line again.
								return finish(Buffer.concat(out, outBytes).toString('utf8'), false, lineStart)
							}
							at = newline + 1
						}
					}

					if (readPos >= end) {
						if (pendingLen > 0) {
							const line = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingLen)
							pending = []
							pendingLen = 0
							const decision = takeLine(line, false)
							if (decision === 'stop') {
								return finish(Buffer.concat(out, outBytes).toString('utf8'), false, lineStart)
							}
						}
						return finish(Buffer.concat(out, outBytes).toString('utf8'), true, end)
					}

					if (outBytes >= budget) {
						// Any trailing partial line is re-read next time; `lineStart` is its
						// first byte, so the next chunk stays newline-aligned.
						return finish(Buffer.concat(out, outBytes).toString('utf8'), false, lineStart)
					}
					if (scanned >= scanBudget && pendingLen === 0) {
						return finish(Buffer.concat(out, outBytes).toString('utf8'), false, lineStart)
					}
				}

				return finish(Buffer.concat(out, outBytes).toString('utf8'), true, end)
			}
			finally {
				await handle.close()
			}
		})
	}

	private _writeAll({ threadId, messages }: ThreadStoreWriteParams): Promise<ThreadStoreWriteResult> {
		return this._perThread(threadId, async () => {
			if (!Array.isArray(messages)) throw new Error('Void thread store: writeAll needs an array of messages')
			const file = this._logFile(validatedId(threadId))
			await fs.mkdir(path.dirname(file), { recursive: true })
			await this._writeAtomic(file, messages.map((m, i) => encodeRecord({ i, m })).join(''))
			return { records: messages.length }
		})
	}

	private _truncateFrom({ threadId, boundary }: ThreadStoreTruncateParams): Promise<ThreadStoreTruncateResult> {
		return this._perThread(threadId, async () => {
			const file = this._logFile(validatedId(threadId))
			const text = await readTextIfPresent(file)
			if (text === undefined) return { records: 0 }
			const kept = truncateFrom(decodeLog<unknown>(text).records, boundary)
			await this._writeAtomic(file, kept.map(encodeRecord).join(''))
			return { records: kept.length }
		})
	}

	private _deleteThread({ threadId }: ThreadStoreDeleteParams): Promise<void> {
		return this._perThread(threadId, async () => {
			const file = this._logFile(validatedId(threadId))
			await fs.rm(file, { force: true })
			// Only when the log was the last thing in the directory: a thread's images are
			// deleted by the image code, which is the code that owns them.
			await fs.rmdir(path.dirname(file)).catch(() => undefined)
		})
	}

	/** The log file, and the directory it lives in made if this is the thread's first write. */
	private async _prepare(threadId: string): Promise<string> {
		const file = this._logFile(validatedId(threadId))
		await fs.mkdir(path.dirname(file), { recursive: true })
		await this._repairTail(file)
		return file
	}

	private _logFile(threadId: string): string {
		return threadMessageLogFile(joinPath(threadStoreDir(this._globalStorageHome), threadId)).fsPath
	}

	/**
	 * Makes the file end on a line boundary, changing as little as possible.
	 *
	 * Scans backwards rather than reading the file, which can be hundreds of megabytes:
	 * the tail after the last newline is the only region a partial write can occupy.
	 */
	private async _repairTail(file: string): Promise<void> {
		let size: number
		try { size = (await fs.stat(file)).size }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
			throw error
		}
		if (size === 0) return

		const CHUNK = 256 * 1024
		const handle = await fs.open(file, 'r')
		try {
			let end = size
			const scanned: Buffer[] = []
			while (end > 0) {
				const length = Math.min(CHUNK, end)
				const start = end - length
				const buffer = Buffer.alloc(length)
				const { bytesRead } = await handle.read(buffer, 0, length, start)
				const chunk = buffer.subarray(0, bytesRead)
				const newline = chunk.lastIndexOf(0x0A)
				if (newline >= 0) {
					// Decode only from the newline, so a chunk boundary cannot split a
					// multi-byte character inside the record being inspected.
					scanned.unshift(chunk.subarray(newline + 1))
					await this._settleTail(file, start + newline + 1, Buffer.concat(scanned).toString('utf8'))
					return
				}
				scanned.unshift(chunk)
				end = start
			}
			// No newline anywhere: the file holds one record, complete or not.
			await this._settleTail(file, 0, Buffer.concat(scanned).toString('utf8'))
		}
		finally { await handle.close() }
	}

	private async _settleTail(file: string, tailStart: number, tail: string): Promise<void> {
		if (tail.length === 0) return
		const decoded = decodeLog(tail)
		// A record written in full but without its terminator: keep the message and add
		// the newline, rather than cutting away content that is already there.
		if (decoded.records.length === 1 && decoded.malformedLines === 0) {
			await fs.appendFile(file, '\n', 'utf8')
			return
		}
		// A partial record: cut back to the terminator, so the next append starts on a
		// line boundary instead of gluing itself onto the fragment.
		await fs.truncate(file, tailStart)
	}

	private async _writeAtomic(file: string, text: string): Promise<void> {
		// The temporary file is in the same directory, so the rename stays within one
		// filesystem and is atomic.
		const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
		try {
			await fs.writeFile(temporary, text, 'utf8')
			await fs.rename(temporary, file)
		}
		catch (error) {
			await fs.unlink(temporary).catch(() => undefined)
			throw error
		}
	}

	/**
	 * Runs `operation` after every earlier operation on the same thread, whatever their
	 * outcome — a failed write must not block every later one. The chain removes itself
	 * from the map once it drains, so a long session does not accumulate one promise per
	 * thread.
	 */
	private _perThread<T>(threadId: string, operation: () => Promise<T>): Promise<T> {
		const previous = this._queue.get(threadId) ?? Promise.resolve()
		const run = previous.catch(() => undefined).then(operation)
		const settled = run.then(() => undefined, () => undefined)
		this._queue.set(threadId, settled)
		void settled.then(() => {
			if (this._queue.get(threadId) === settled) this._queue.delete(threadId)
		})
		return run
	}
}

/**
 * A thread id is a path segment, and it arrives from the renderer. Reject anything that
 * could address a file outside the thread's own directory rather than trusting the
 * caller.
 */
function validatedId(threadId: unknown): string {
	if (typeof threadId !== 'string' || threadId.length === 0 || threadId === '.' || threadId === '..'
		|| threadId.includes('/') || threadId.includes('\\') || threadId.includes('\0')) {
		throw new Error(`Void thread store: invalid thread id ${JSON.stringify(threadId)}`)
	}
	return threadId
}

async function readTextIfPresent(file: string): Promise<string | undefined> {
	try { return await fs.readFile(file, 'utf8') }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
		throw error
	}
}

function normalizeFromIndex(value: unknown): number | undefined {
	if (value === undefined) return undefined
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
		throw new Error('Void thread store: fromIndex must be a non-negative integer')
	}
	return value
}

function encodeReadCursor(cursor: ReadChunkCursor): string {
	return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

function decodeReadCursor(raw: unknown): ReadChunkCursor {
	if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) {
		throw new Error('Void thread store: invalid readChunk cursor')
	}
	let value: unknown
	try { value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) }
	catch { throw new Error('Void thread store: invalid readChunk cursor') }
	if (!value || typeof value !== 'object') throw new Error('Void thread store: invalid readChunk cursor')
	const candidate = value as Partial<ReadChunkCursor>
	const nonNegativeInteger = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
	if (candidate.v !== 1
		|| !nonNegativeInteger(candidate.o) || !nonNegativeInteger(candidate.e) || candidate.o > candidate.e
		|| !nonNegativeInteger(candidate.f)
		|| typeof candidate.d !== 'string' || typeof candidate.n !== 'string' || typeof candidate.m !== 'string') {
		throw new Error('Void thread store: invalid readChunk cursor')
	}
	return candidate as ReadChunkCursor
}

/**
 * Whether a line belongs to a suffix load. Canonical records are generated by
 * `encodeRecord`, so a prefix match finds their index without parsing the message body;
 * a non-canonical line falls back to full parsing. Malformed lines cannot be attributed
 * to an index and are omitted from a suffix load (a full load returns every line).
 */
function isLineSelected(line: Buffer, fromIndex: number): boolean {
	if (fromIndex === 0) return true
	const text = line.toString('utf8')
	const canonical = /^\{"i":(\d+),"m":/.exec(text)
	if (canonical) {
		const index = Number(canonical[1])
		return Number.isSafeInteger(index) && index >= fromIndex
	}
	try {
		const parsed = JSON.parse(text) as { i?: unknown; m?: unknown } | null
		return !!parsed && typeof parsed === 'object'
			&& typeof parsed.i === 'number' && Number.isSafeInteger(parsed.i) && parsed.i >= fromIndex
			&& 'm' in parsed
	}
	catch { return false }
}
