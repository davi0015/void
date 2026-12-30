/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import assert from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';

import { URI } from '../../../../../base/common/uri.js';
import { ChatMessage } from '../chatThreadServiceTypes.js';
import { decodeLog, encodeRecord, foldRecords } from '../threadLog.js';
import { THREAD_STORE_READ_CHUNK_BYTES, ThreadStoreChannel } from '../../electron-main/threadStoreChannel.js';
import {
	ThreadStoreReadChunkResult, ThreadStoreReadResult, ThreadStoreReadTailResult, ThreadStoreRecord,
} from '../threadStoreTypes.js';

// The channel is written for the main process but depends on nothing Electron-specific,
// which is what lets the fast tier exercise it against a real temporary directory. It
// lives in `common/test` because the node runner excludes `electron-main/**` by path, not
// because a filesystem test belongs to the common layer.

const message = (text: string): ChatMessage => ({
	role: 'assistant',
	displayContent: text,
	reasoning: '',
	anthropicReasoning: null,
})

const rec = (i: number, text: string): ThreadStoreRecord => ({ i, m: message(text) })

/** A record whose encoded line, newline included, is exactly `bytes` bytes long. */
function recordOfBytes(i: number, bytes: number): ThreadStoreRecord {
	const overhead = encodeRecord(rec(i, '')).length
	assert.ok(bytes >= overhead, `a record cannot be ${bytes} bytes`)
	const record = rec(i, 'x'.repeat(bytes - overhead))
	assert.strictEqual(encodeRecord(record).length, bytes)
	return record
}

const texts = (read: { messages: ChatMessage[] }) => read.messages.map(m => (m as { displayContent: string }).displayContent)

const exists = async (file: string) => {
	try { await fs.stat(file); return true }
	catch { return false }
}

suite('ThreadStoreChannel', () => {

	let root: string
	let channel: ThreadStoreChannel

	/** Where the channel puts a thread's log, spelled out so the test does not ask it. */
	const logFile = (threadId: string) => path.join(root, 'void', 'threads', threadId, 'messages.jsonl')
	const bytesOf = (threadId: string) => fs.readFile(logFile(threadId))

	/**
	 * `readAll` hands back the file's text — parsing belongs to whoever has the reviver —
	 * so the test decodes it the way a reader does.
	 */
	async function readAll(threadId: string) {
		const read = await channel.call({}, 'readAll', { threadId }) as ThreadStoreReadResult
		if (!read.exists) {
			return {
				exists: false, messages: [] as ChatMessage[], indices: [] as number[], duplicateCount: 0,
				gapIndices: [] as number[], malformedLines: 0, tornTail: false,
				revision: read.revision, text: read.text,
			}
		}
		const decoded = decodeLog<ChatMessage>(read.text)
		const folded = foldRecords(decoded.records)
		return {
			exists: true, messages: folded.messages, indices: folded.indices,
			duplicateCount: folded.duplicateCount, gapIndices: folded.gapIndices,
			malformedLines: decoded.malformedLines, tornTail: decoded.tornTail,
			revision: read.revision, text: read.text,
		}
	}

	async function writeRaw(threadId: string, text: string) {
		const file = logFile(threadId)
		await fs.mkdir(path.dirname(file), { recursive: true })
		await fs.writeFile(file, text, 'utf8')
	}

	async function readChunkPages(threadId: string, fromIndex?: number) {
		const pages: string[] = []
		let cursor: string | undefined
		let revision: number | undefined
		for (let calls = 0; ; calls++) {
			assert.ok(calls < 1000, 'readChunk did not terminate')
			const result = await channel.call({}, 'readChunk', {
				threadId,
				...(fromIndex !== undefined ? { fromIndex } : {}),
				...(cursor !== undefined ? { cursor } : {}),
			}) as ThreadStoreReadChunkResult
			assert.strictEqual(result.restart, undefined)
			assert.strictEqual(result.exists, true)
			if (revision === undefined) revision = result.revision
			assert.strictEqual(result.revision, revision)
			pages.push(result.text)
			if (result.done) {
				assert.strictEqual(result.cursor, undefined)
				break
			}
			assert.ok(result.cursor, 'an unfinished readChunk has a cursor')
			cursor = result.cursor
		}
		return { text: pages.join(''), pageCount: pages.length, revision: revision! }
	}

	async function readTailPages(threadId: string, maxBytes: number) {
		const pages: string[] = []
		let cursor: string | undefined
		let revision: number | undefined
		for (let calls = 0; ; calls++) {
			assert.ok(calls < 1000, 'readTail did not terminate')
			const result = await channel.call({}, 'readTail', {
				threadId, maxBytes,
				...(cursor !== undefined ? { cursor } : {}),
			}) as ThreadStoreReadTailResult
			assert.strictEqual(result.restart, undefined)
			assert.strictEqual(result.exists, true)
			if (revision === undefined) revision = result.revision
			assert.strictEqual(result.revision, revision)
			// Pages arrive back to front.
			pages.unshift(result.text)
			if (result.done) {
				assert.strictEqual(result.cursor, undefined)
				break
			}
			assert.ok(result.cursor, 'an unfinished readTail has a cursor')
			cursor = result.cursor
		}
		return { text: pages.join(''), pages, pageCount: pages.length, revision: revision! }
	}

	async function assertConflict(threadId: string, command: string, params: Record<string, unknown>, expectedRevision: number, expected: object) {
		const before = await bytesOf(threadId)
		const result = await channel.call({}, command, { threadId, ...params, expectedRevision })
		assert.deepStrictEqual(result, expected)
		assert.deepStrictEqual(await bytesOf(threadId), before, `${command} conflict must not change the log`)
	}

	setup(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), 'void-thread-store-'))
		channel = new ThreadStoreChannel(URI.file(root))
	})

	teardown(async () => {
		await fs.rm(root, { recursive: true, force: true })
	})

	test('every read and mutation returns the thread revision the channel holds', async () => {
		const id = 'revisions'
		const missing = await readAll(id)
		assert.strictEqual(missing.exists, false)
		assert.strictEqual(missing.revision, 0)

		assert.deepStrictEqual(
			await channel.call({}, 'append', { threadId: id, records: [rec(0, 'a'), rec(1, 'b')] }),
			{ records: 2, revision: 1 },
		)
		assert.strictEqual((await readAll(id)).revision, 1)

		assert.deepStrictEqual(
			await channel.call({}, 'writeAll', { threadId: id, messages: [message('a'), message('b'), message('c')] }),
			{ records: 3, revision: 2 },
		)
		assert.strictEqual((await readAll(id)).revision, 2)

		assert.deepStrictEqual(
			await channel.call({}, 'truncateFrom', { threadId: id, boundary: 2 }),
			{ records: 2, revision: 3 },
		)
		assert.strictEqual((await readAll(id)).revision, 3)

		assert.deepStrictEqual(
			await channel.call({}, 'replaceFrom', { threadId: id, boundary: 1, messages: [message('x'), message('y')] }),
			{ records: 3, revision: 4 },
		)
		assert.strictEqual((await readAll(id)).revision, 4)

		assert.deepStrictEqual(
			await channel.call({}, 'deleteThread', { threadId: id }),
			{ revision: 5 },
		)
		const deleted = await readAll(id)
		assert.strictEqual(deleted.exists, false)
		assert.strictEqual(deleted.revision, 5)
	})

	test('append creates the log and readAll returns the messages', async () => {
		const appended = await channel.call({}, 'append', { threadId: 't1', records: [rec(0, 'a'), rec(1, 'b')] })
		assert.deepStrictEqual(appended, { records: 2, revision: 1 })

		const read = await readAll('t1')
		assert.strictEqual(read.exists, true)
		assert.deepStrictEqual(texts(read), ['a', 'b'])
		assert.deepStrictEqual(read.indices, [0, 1])
		assert.strictEqual(read.duplicateCount, 0)
		assert.deepStrictEqual(read.gapIndices, [])
		assert.strictEqual(read.malformedLines, 0)
		assert.strictEqual(read.tornTail, false)
		assert.strictEqual(read.revision, 1)
	})

	test('readAll on a thread with no log says so instead of throwing', async () => {
		const read = await readAll('never-written')
		assert.strictEqual(read.exists, false)
		assert.deepStrictEqual(read.messages, [])
		assert.strictEqual(read.revision, 0)
	})

	test('append repairs a torn final record before writing', async () => {
		await writeRaw('torn', encodeRecord(rec(0, 'a')) + '{"i":1,"m":{"role":"assi')

		const appended = await channel.call({}, 'append', { threadId: 'torn', records: [rec(1, 'b')] })
		assert.deepStrictEqual(appended, { records: 1, revision: 1 })

		// Without the repair the new record would be glued onto the fragment, and both
		// lines would fail to parse.
		const read = await readAll('torn')
		assert.deepStrictEqual(texts(read), ['a', 'b'])
		assert.strictEqual(read.malformedLines, 0)
		assert.strictEqual(read.tornTail, false)
	})

	test('append terminates a complete record that lost its newline', async () => {
		const file = logFile('unterminated')
		await writeRaw('unterminated', encodeRecord(rec(0, 'a')).trimEnd())

		await channel.call({}, 'append', { threadId: 'unterminated', records: [rec(1, 'b')] })

		const raw = await fs.readFile(file, 'utf8')
		assert.strictEqual(raw.split('\n').length, 3, 'two terminated records and the empty tail')

		const read = await readAll('unterminated')
		assert.deepStrictEqual(texts(read), ['a', 'b'])
	})

	test('truncateFrom keeps a supersede that sits after the boundary', async () => {
		await channel.call({}, 'writeAll', { threadId: 'trunc', messages: [message('a'), message('b'), message('c')] })
		await channel.call({}, 'append', { threadId: 'trunc', records: [rec(1, 'b2')] })

		const truncated = await channel.call({}, 'truncateFrom', { threadId: 'trunc', boundary: 2 })
		assert.deepStrictEqual(truncated, { records: 2, revision: 3 })

		const read = await readAll('trunc')
		assert.deepStrictEqual(texts(read), ['a', 'b2'], 'b was superseded after c was written')
	})

	test('replaceFrom keeps winning records below the boundary and writes sequential messages', async () => {
		const id = 'replace'
		await channel.call({}, 'writeAll', { threadId: id, messages: [message('a'), message('b'), message('c')] })
		await channel.call({}, 'append', { threadId: id, records: [rec(1, 'b2')] })
		await channel.call({}, 'append', { threadId: id, records: [rec(0, 'a2')] })

		const replaced = await channel.call({}, 'replaceFrom', {
			threadId: id, boundary: 2, messages: [message('x'), message('y')],
		})
		assert.deepStrictEqual(replaced, { records: 4, revision: 4 })

		const decoded = decodeLog<ChatMessage>(await fs.readFile(logFile(id), 'utf8'))
		assert.strictEqual(decoded.malformedLines, 0)
		assert.deepStrictEqual(
			decoded.records.map(r => [r.i, (r.m as { displayContent: string }).displayContent]),
			[[0, 'a2'], [1, 'b2'], [2, 'x'], [3, 'y']],
			'supersedes below the boundary survive, and the replacement is one sequential line per message',
		)
	})

	test('a corrupt line is surfaced, not swallowed', async () => {
		await writeRaw('corrupt', encodeRecord(rec(0, 'a')) + 'not json\n' + encodeRecord(rec(2, 'c')))

		const read = await readAll('corrupt')
		assert.deepStrictEqual(texts(read), ['a', 'c'])
		assert.strictEqual(read.malformedLines, 1)
		assert.deepStrictEqual(read.gapIndices, [1], 'the lost row is visible as a gap')
	})

	test('deleteThread removes the log and leaves the thread\'s images', async () => {
		const dir = path.join(root, 'void', 'threads', 't-del')
		await fs.mkdir(path.join(dir, 'images'), { recursive: true })
		await fs.writeFile(path.join(dir, 'images', 'shot.png'), 'x')
		await channel.call({}, 'append', { threadId: 't-del', records: [rec(0, 'a')] })

		assert.deepStrictEqual(
			await channel.call({}, 'deleteThread', { threadId: 't-del' }),
			{ revision: 2 },
		)

		assert.strictEqual(await exists(logFile('t-del')), false)
		assert.strictEqual(await exists(path.join(dir, 'images', 'shot.png')), true, 'images are deleted by their owner, not here')
	})

	test('two appends issued together both land, in order', async () => {
		// The queue is the only thing ordering these: without it the second append can
		// start while the first is still opening, and the file interleaves.
		const first = channel.call({}, 'append', { threadId: 'q', records: [rec(0, 'a')] })
		const second = channel.call({}, 'append', { threadId: 'q', records: [rec(1, 'b')] })
		await Promise.all([first, second])

		const read = await readAll('q')
		assert.deepStrictEqual(texts(read), ['a', 'b'])
		assert.deepStrictEqual(read.indices, [0, 1])
	})

	test('an invalid thread id is refused before it touches the filesystem', async () => {
		await assert.rejects(
			channel.call({}, 'append', { threadId: '../escape', records: [rec(0, 'a')] }),
			/invalid thread id/,
		)
		assert.strictEqual(await exists(path.join(root, 'void', 'escape')), false)
	})

	test('append honours expectedRevision; a stale conflict changes no bytes', async () => {
		const id = 'cas-append'
		await channel.call({}, 'append', { threadId: id, records: [rec(0, 'a')] })

		await assertConflict(id, 'append', { records: [rec(1, 'b')] }, 0, { records: 0, revision: 1, conflict: true })
		assert.deepStrictEqual(
			await channel.call({}, 'append', { threadId: id, records: [rec(1, 'b')], expectedRevision: 1 }),
			{ records: 1, revision: 2 },
		)
		assert.deepStrictEqual(texts(await readAll(id)), ['a', 'b'])
	})

	test('writeAll honours expectedRevision; a stale conflict changes no bytes', async () => {
		const id = 'cas-write'
		await channel.call({}, 'append', { threadId: id, records: [rec(0, 'a')] })

		await assertConflict(id, 'writeAll', { messages: [message('x')] }, 0, { records: 0, revision: 1, conflict: true })
		assert.deepStrictEqual(
			await channel.call({}, 'writeAll', { threadId: id, messages: [message('x'), message('y')], expectedRevision: 1 }),
			{ records: 2, revision: 2 },
		)
		const read = await readAll(id)
		assert.deepStrictEqual(texts(read), ['x', 'y'])
		assert.strictEqual(read.revision, 2)
	})

	test('truncateFrom honours expectedRevision; a stale conflict changes no bytes', async () => {
		const id = 'cas-truncate'
		await channel.call({}, 'writeAll', { threadId: id, messages: [message('a'), message('b'), message('c')] })

		await assertConflict(id, 'truncateFrom', { boundary: 1 }, 0, { records: 0, revision: 1, conflict: true })
		assert.deepStrictEqual(
			await channel.call({}, 'truncateFrom', { threadId: id, boundary: 1, expectedRevision: 1 }),
			{ records: 1, revision: 2 },
		)
		assert.deepStrictEqual(texts(await readAll(id)), ['a'])
	})

	test('replaceFrom honours expectedRevision; a stale conflict changes no bytes', async () => {
		const id = 'cas-replace'
		await channel.call({}, 'writeAll', { threadId: id, messages: [message('a'), message('b'), message('c')] })

		await assertConflict(id, 'replaceFrom', { boundary: 1, messages: [message('x')] }, 0, { records: 0, revision: 1, conflict: true })
		assert.deepStrictEqual(
			await channel.call({}, 'replaceFrom', {
				threadId: id, boundary: 1, messages: [message('x'), message('y')], expectedRevision: 1,
			}),
			{ records: 3, revision: 2 },
		)
		const read = await readAll(id)
		assert.deepStrictEqual(texts(read), ['a', 'x', 'y'])
		assert.deepStrictEqual(read.indices, [0, 1, 2])
	})

	test('deleteThread honours expectedRevision; a stale conflict changes no bytes', async () => {
		const id = 'cas-delete'
		await channel.call({}, 'append', { threadId: id, records: [rec(0, 'a')] })

		await assertConflict(id, 'deleteThread', {}, 0, { revision: 1, conflict: true })
		assert.strictEqual(await exists(logFile(id)), true)
		assert.deepStrictEqual(
			await channel.call({}, 'deleteThread', { threadId: id, expectedRevision: 1 }),
			{ revision: 2 },
		)
		assert.strictEqual(await exists(logFile(id)), false)
		const read = await readAll(id)
		assert.strictEqual(read.exists, false)
		assert.strictEqual(read.revision, 2)
	})

	test('readChunk pagination matches readAll for dense and near-budget records', async () => {
		const mixed = [
			4096, Math.floor(THREAD_STORE_READ_CHUNK_BYTES / 2), Math.floor(THREAD_STORE_READ_CHUNK_BYTES / 2),
			THREAD_STORE_READ_CHUNK_BYTES, 8192, Math.floor(THREAD_STORE_READ_CHUNK_BYTES / 3),
		].map((bytes, i) => recordOfBytes(i, bytes).m)
		const dense = Array.from({ length: 2500 }, (_, i) => message(`dense-${i}-` + 'd'.repeat(40)))
		const utf8 = Array.from({ length: 1200 }, (_, i) => message(`${i}-汉字😀`.repeat(40)))
		const cases: Array<[string, ChatMessage[]]> = [['dense', dense], ['mixed', mixed], ['utf8', utf8]]

		for (const [name, messages] of cases) {
			const id = `chunk-parity-${name}`
			await channel.call({}, 'writeAll', { threadId: id, messages })
			await channel.call({}, 'append', { threadId: id, records: [{ i: 1, m: message('superseding') }] })

			const all = await channel.call({}, 'readAll', { threadId: id }) as ThreadStoreReadResult
			const chunks = await readChunkPages(id)
			assert.ok(chunks.pageCount > 1, `${name} records must span more than one chunk`)
			assert.strictEqual(chunks.text, all.text)
			assert.strictEqual(chunks.revision, all.revision)
		}
	})

	test('readChunk fromIndex keeps only the suffix, including later duplicate indices', async () => {
		const id = 'chunk-from-index'
		const size = Math.floor(THREAD_STORE_READ_CHUNK_BYTES / 2)
		const messages = [0, 1, 2, 3, 4].map(i => recordOfBytes(i, size).m)
		await channel.call({}, 'writeAll', { threadId: id, messages })
		await channel.call({}, 'append', { threadId: id, records: [rec(1, 'late-low'), rec(4, 'late-high')] })

		const all = await channel.call({}, 'readAll', { threadId: id }) as ThreadStoreReadResult
		const expected = decodeLog<ChatMessage>(all.text).records
			.filter(record => record.i >= 2)
			.map(encodeRecord)
			.join('')

		const suffix = await readChunkPages(id, 2)
		assert.ok(suffix.pageCount > 1)
		assert.strictEqual(suffix.text, expected)
		assert.strictEqual(suffix.revision, all.revision)
		assert.ok(suffix.text.includes('late-high'))
		assert.strictEqual(suffix.text.includes('late-low'), false)
	})

	test('readChunk returns a record larger than the chunk budget without splitting it', async () => {
		const id = 'chunk-giant'
		const giant = recordOfBytes(0, THREAD_STORE_READ_CHUNK_BYTES + 4096)
		await channel.call({}, 'writeAll', { threadId: id, messages: [giant.m, message('after')] })

		const first = await channel.call({}, 'readChunk', { threadId: id }) as ThreadStoreReadChunkResult
		assert.strictEqual(first.text, encodeRecord(giant))
		assert.strictEqual(first.done, false)
		assert.ok(first.cursor)

		const second = await channel.call({}, 'readChunk', { threadId: id, cursor: first.cursor }) as ThreadStoreReadChunkResult
		assert.strictEqual(second.text, encodeRecord(rec(1, 'after')))
		assert.strictEqual(second.done, true)
		assert.strictEqual(second.cursor, undefined)
	})

	test('readChunk pins its snapshot end when bytes are appended after the first page', async () => {
		const id = 'chunk-pinned'
		const size = Math.floor(THREAD_STORE_READ_CHUNK_BYTES * 0.6)
		await channel.call({}, 'writeAll', {
			threadId: id, messages: [recordOfBytes(0, size).m, recordOfBytes(1, size).m],
		})
		const original = await bytesOf(id)

		const first = await channel.call({}, 'readChunk', { threadId: id }) as ThreadStoreReadChunkResult
		assert.strictEqual(first.done, false)
		assert.ok(first.cursor)
		await fs.appendFile(logFile(id), encodeRecord(rec(2, 'appended after first page')), 'utf8')

		const second = await channel.call({}, 'readChunk', { threadId: id, cursor: first.cursor }) as ThreadStoreReadChunkResult
		assert.strictEqual(second.revision, first.revision)
		assert.strictEqual(second.restart, undefined)
		assert.strictEqual(second.done, true)
		assert.strictEqual(first.text + second.text, original.toString('utf8'))

		const fresh = await readChunkPages(id)
		assert.strictEqual(fresh.text, original.toString('utf8') + encodeRecord(rec(2, 'appended after first page')))
	})

	test('readChunk reports restart after a mutation advances the revision', async () => {
		const id = 'chunk-restart'
		const size = Math.floor(THREAD_STORE_READ_CHUNK_BYTES * 0.6)
		await channel.call({}, 'writeAll', {
			threadId: id, messages: [recordOfBytes(0, size).m, recordOfBytes(1, size).m],
		})

		const first = await channel.call({}, 'readChunk', { threadId: id }) as ThreadStoreReadChunkResult
		assert.strictEqual(first.done, false)
		assert.ok(first.cursor)
		assert.deepStrictEqual(
			await channel.call({}, 'append', { threadId: id, records: [rec(2, 'late')] }),
			{ records: 1, revision: 2 },
		)

		const restarted = await channel.call({}, 'readChunk', { threadId: id, cursor: first.cursor }) as ThreadStoreReadChunkResult
		assert.deepStrictEqual(restarted, { exists: true, text: '', done: true, restart: true, revision: 2 })

		const fresh = await readChunkPages(id)
		assert.strictEqual(fresh.revision, 2)
		assert.strictEqual(fresh.text, (await channel.call({}, 'readAll', { threadId: id }) as ThreadStoreReadResult).text)
	})

	test('readChunk rejects invalid or changed fromIndex, bad cursors, and accepts an unchanged fromIndex', async () => {
		const id = 'chunk-reject'
		const size = Math.floor(THREAD_STORE_READ_CHUNK_BYTES * 0.6)
		await channel.call({}, 'writeAll', {
			threadId: id, messages: [recordOfBytes(0, size).m, recordOfBytes(1, size).m],
		})
		const first = await channel.call({}, 'readChunk', { threadId: id }) as ThreadStoreReadChunkResult
		assert.strictEqual(first.done, false)
		assert.ok(first.cursor)

		const invalidCursor = Buffer.from('{}', 'utf8').toString('base64url')
		await assert.rejects(
			channel.call({}, 'readChunk', { threadId: id, cursor: invalidCursor }),
			/invalid readChunk cursor/,
		)
		for (const fromIndex of [-1, 1.5]) {
			await assert.rejects(
				channel.call({}, 'readChunk', { threadId: id, fromIndex }),
				/fromIndex must be a non-negative integer/,
			)
		}
		await assert.rejects(
			channel.call({}, 'readChunk', { threadId: id, cursor: first.cursor, fromIndex: 1 }),
			/fromIndex changed while continuing a read/,
		)

		const control = await channel.call({}, 'readChunk', {
			threadId: id, cursor: first.cursor, fromIndex: 0,
		}) as ThreadStoreReadChunkResult
		assert.strictEqual(control.restart, undefined)
		assert.strictEqual(control.revision, first.revision)
	})

	test('readTail pages cover empty tails, partial tails and multi-byte UTF-8 exactly once', async () => {
		const utf8 = 'héllo 世界 🚀 café 😀 naïve Ω'
		const cases: Array<[string, string]> = [
			['empty-tail', encodeRecord(rec(0, utf8)) + encodeRecord(rec(1, utf8)) + '\n\n'],
			['partial-tail', encodeRecord(rec(0, utf8)) + '\n' + encodeRecord(rec(1, utf8)) + '\n' + '{"i":2,"m":'],
		]

		for (const [name, content] of cases) {
			const id = `tail-${name}`
			await writeRaw(id, content)
			const pages = await readTailPages(id, 7)
			assert.ok(pages.pageCount > 1, `${name} must span more than one tail page`)
			assert.strictEqual(pages.text, content)
			for (const page of pages.pages.slice(0, -1)) {
				assert.ok(page.endsWith('\n'), `${name}: a non-tail page must end on a line boundary`)
			}
			assert.strictEqual(pages.revision, 0)
		}
	})

	test('readTail ignores bytes appended after the first tail page', async () => {
		const id = 'tail-pinned'
		await channel.call({}, 'writeAll', {
			threadId: id, messages: [message('alpha'), message('beta'), message('gamma')],
		})
		const original = await fs.readFile(logFile(id), 'utf8')
		const appended = encodeRecord(rec(3, 'appended after first tail page'))

		const first = await channel.call({}, 'readTail', { threadId: id, maxBytes: 16 }) as ThreadStoreReadTailResult
		assert.strictEqual(first.done, false)
		assert.strictEqual(first.restart, undefined)
		assert.ok(first.cursor)
		const pages = [first.text]
		let cursor = first.cursor
		await fs.appendFile(logFile(id), appended, 'utf8')

		for (;;) {
			const next = await channel.call({}, 'readTail', { threadId: id, maxBytes: 16, cursor }) as ThreadStoreReadTailResult
			assert.strictEqual(next.revision, first.revision)
			assert.strictEqual(next.restart, undefined)
			pages.unshift(next.text)
			if (next.done) {
				assert.strictEqual(next.cursor, undefined)
				break
			}
			assert.ok(next.cursor)
			cursor = next.cursor
		}
		assert.strictEqual(pages.join(''), original)

		const fresh = await readTailPages(id, 16)
		assert.strictEqual(fresh.text, original + appended)
	})

	test('readTail reports restart after a mutation advances the revision', async () => {
		const id = 'tail-restart'
		await channel.call({}, 'writeAll', {
			threadId: id, messages: [message('alpha'), message('beta'), message('gamma')],
		})

		const first = await channel.call({}, 'readTail', { threadId: id, maxBytes: 16 }) as ThreadStoreReadTailResult
		assert.strictEqual(first.done, false)
		assert.ok(first.cursor)
		assert.deepStrictEqual(
			await channel.call({}, 'append', { threadId: id, records: [rec(3, 'late')] }),
			{ records: 1, revision: 2 },
		)

		const restarted = await channel.call({}, 'readTail', {
			threadId: id, maxBytes: 16, cursor: first.cursor,
		}) as ThreadStoreReadTailResult
		assert.deepStrictEqual(restarted, { exists: true, text: '', done: true, restart: true, revision: 2 })

		const fresh = await readTailPages(id, 16)
		assert.strictEqual(fresh.revision, 2)
		assert.strictEqual(fresh.text, (await channel.call({}, 'readAll', { threadId: id }) as ThreadStoreReadResult).text)
	})

	test('readTail respects an exact-fit page budget instead of merging two records', async () => {
		const id = 'tail-exact-fit'
		const firstLine = encodeRecord({ i: 0, m: message('same-length-one') })
		const secondLine = encodeRecord({ i: 1, m: message('same-length-two') })
		const budget = Buffer.byteLength(firstLine, 'utf8')
		assert.strictEqual(Buffer.byteLength(secondLine, 'utf8'), budget, 'fixture: both records must be the same byte length')
		await channel.call({}, 'writeAll', { threadId: id, messages: [message('same-length-one'), message('same-length-two')] })

		const page = await channel.call({}, 'readTail', { threadId: id, maxBytes: budget }) as ThreadStoreReadTailResult
		assert.strictEqual(page.text, secondLine)
		assert.strictEqual(Buffer.byteLength(page.text, 'utf8'), budget)
		assert.strictEqual(page.done, false)
		assert.ok(page.cursor)

		const rest = await channel.call({}, 'readTail', { threadId: id, maxBytes: budget, cursor: page.cursor }) as ThreadStoreReadTailResult
		assert.strictEqual(rest.text, firstLine)
		assert.strictEqual(rest.done, true)
	})

	test('truncateFrom refuses a negative or fractional boundary without changing bytes', async () => {
		const id = 'truncate-invalid-boundary'
		await channel.call({}, 'writeAll', {
			threadId: id, messages: [message('alpha'), message('beta')],
		})
		const before = await channel.call({}, 'readAll', { threadId: id }) as ThreadStoreReadResult

		for (const boundary of [-1, 0.5]) {
			await assert.rejects(
				channel.call({}, 'truncateFrom', { threadId: id, boundary }),
				/non-negative integer boundary/,
			)
		}

		const after = await channel.call({}, 'readAll', { threadId: id }) as ThreadStoreReadResult
		assert.strictEqual(after.text, before.text)
		assert.strictEqual(after.revision, before.revision)
	})

	test('readTail rejects maxBytes outside the integer range', async () => {
		const id = 'tail-invalid-max-bytes'
		await channel.call({}, 'writeAll', { threadId: id, messages: [message('alpha')] })
		for (const maxBytes of [0, -1, 1.5, 16 * 1024 * 1024 + 1]) {
			await assert.rejects(
				channel.call({}, 'readTail', { threadId: id, maxBytes }),
				/maxBytes must be an integer between 1 and 16777216/,
			)
		}
		const control = await channel.call({}, 'readTail', { threadId: id, maxBytes: 1 }) as ThreadStoreReadTailResult
		assert.strictEqual(control.exists, true)
		assert.strictEqual(control.text, encodeRecord({ i: 0, m: message('alpha') }))
	})
})
