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
import { ThreadStoreRecord } from '../threadStoreTypes.js';

// The channel is written for the main process but depends on nothing Electron-specific,
// which is what lets the fast tier exercise it against a real temporary directory. It
// lives in `common/test` because the node runner excludes `electron-main/**` by path, not
// because a filesystem test belongs to the common layer.
//
// What is being guarded is the part the format module cannot see: a torn final record
// left by a crashed append, a complete record that lost only its terminator, a rewrite
// that must not leave a half-written log, and two operations on one thread that must not
// interleave.

const message = (text: string): ChatMessage => ({
	role: 'assistant',
	displayContent: text,
	reasoning: '',
	anthropicReasoning: null,
})

const rec = (i: number, text: string): ThreadStoreRecord => ({ i, m: message(text) })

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

	/**
	 * `readAll` hands back the file's text — parsing belongs to whoever has the reviver —
	 * so the test decodes it the way a reader does.
	 */
	async function readAll(threadId: string) {
		const read = await channel.call({}, 'readAll', { threadId })
		if (!read.exists) {
			return {
				exists: false, messages: [] as ChatMessage[], indices: [] as number[], duplicateCount: 0,
				gapIndices: [] as number[], malformedLines: 0, tornTail: false,
			}
		}
		const decoded = decodeLog<ChatMessage>(read.text)
		const folded = foldRecords(decoded.records)
		return {
			exists: true, messages: folded.messages, indices: folded.indices,
			duplicateCount: folded.duplicateCount, gapIndices: folded.gapIndices,
			malformedLines: decoded.malformedLines, tornTail: decoded.tornTail,
		}
	}

	/** Drive `readChunk` to completion and return both the raw pages and their concatenation. */
	async function readChunked(threadId: string, fromIndex?: number) {
		let cursor: string | undefined
		const pages: { text: string, done: boolean, cursor?: string, exists: boolean, restart?: boolean }[] = []
		for (let guard = 0; guard < 1000; guard++) {
			const page = await channel.call({}, 'readChunk', {
				threadId,
				...(fromIndex !== undefined ? { fromIndex } : {}),
				...(cursor !== undefined ? { cursor } : {}),
			})
			pages.push(page)
			if (page.done) break
			assert.equal(typeof page.cursor, 'string', 'a non-final chunk must carry a cursor')
			cursor = page.cursor
		}
		assert.ok(pages.length > 0)
		const text = pages.map(p => p.text).join('')
		const exists = pages[0].exists
		const decoded = decodeLog<ChatMessage>(text)
		const folded = foldRecords(decoded.records, fromIndex ?? 0)
		return {
			pages, text, exists,
			messages: folded.messages, indices: folded.indices,
			duplicateCount: folded.duplicateCount, gapIndices: folded.gapIndices,
			malformedLines: decoded.malformedLines, tornTail: decoded.tornTail,
		}
	}

	setup(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), 'void-thread-store-'))
		channel = new ThreadStoreChannel(URI.file(root))
	})

	teardown(async () => {
		await fs.rm(root, { recursive: true, force: true })
	})

	test('append creates the log and readAll returns the messages', async () => {
		const appended = await channel.call({}, 'append', { threadId: 't1', records: [rec(0, 'a'), rec(1, 'b')] })
		assert.deepStrictEqual(appended, { records: 2 })

		const read = await readAll('t1')
		assert.strictEqual(read.exists, true)
		assert.deepStrictEqual(texts(read), ['a', 'b'])
		assert.deepStrictEqual(read.indices, [0, 1])
		assert.strictEqual(read.duplicateCount, 0)
		assert.deepStrictEqual(read.gapIndices, [])
		assert.strictEqual(read.malformedLines, 0)
		assert.strictEqual(read.tornTail, false)
	})

	test('readAll on a thread with no log says so instead of throwing', async () => {
		const read = await readAll('never-written')
		assert.strictEqual(read.exists, false)
		assert.deepStrictEqual(read.messages, [])
	})

	test('append repairs a torn final record before writing', async () => {
		const file = logFile('torn')
		await fs.mkdir(path.dirname(file), { recursive: true })
		await fs.writeFile(file, encodeRecord(rec(0, 'a')) + '{"i":1,"m":{"role":"assi', 'utf8')

		const appended = await channel.call({}, 'append', { threadId: 'torn', records: [rec(1, 'b')] })
		assert.deepStrictEqual(appended, { records: 1 })

		// Without the repair the new record would be glued onto the fragment, and both
		// lines would fail to parse.
		const read = await readAll('torn')
		assert.deepStrictEqual(texts(read), ['a', 'b'])
		assert.strictEqual(read.malformedLines, 0)
		assert.strictEqual(read.tornTail, false)
	})

	test('append terminates a complete record that lost its newline', async () => {
		const file = logFile('unterminated')
		await fs.mkdir(path.dirname(file), { recursive: true })
		await fs.writeFile(file, encodeRecord(rec(0, 'a')).trimEnd(), 'utf8')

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
		assert.deepStrictEqual(truncated, { records: 2 })

		const read = await readAll('trunc')
		assert.deepStrictEqual(texts(read), ['a', 'b2'], 'b was superseded after c was written')
	})

	test('a corrupt line is surfaced, not swallowed', async () => {
		const file = logFile('corrupt')
		await fs.mkdir(path.dirname(file), { recursive: true })
		await fs.writeFile(file, encodeRecord(rec(0, 'a')) + 'not json\n' + encodeRecord(rec(2, 'c')), 'utf8')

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

		await channel.call({}, 'deleteThread', { threadId: 't-del' })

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

	test('readChunk reassembles the whole file in bounded, newline-aligned pages', async () => {
		const body = '你'.repeat(40_000)
		const messages = Array.from({ length: 4 }, (_, i) => message(`${i}:${body}`))
		await channel.call({}, 'writeAll', { threadId: 'chunked', messages })
		const whole = await channel.call({}, 'readAll', { threadId: 'chunked' })

		const read = await readChunked('chunked')
		assert.equal(read.text, whole.text, 'chunked text must be byte-for-byte the whole file')
		assert.ok(read.pages.length > 1, `expected multiple pages, got ${read.pages.length}`)
		for (const page of read.pages.slice(0, -1)) {
			assert.ok(page.text.endsWith('\n'), 'a non-final page ends on a record boundary')
			assert.ok(Buffer.byteLength(page.text, 'utf8') <= THREAD_STORE_READ_CHUNK_BYTES,
				'a page stays within the byte budget when its records fit')
		}
		assert.deepStrictEqual(texts(read), texts({ messages }))
		assert.deepStrictEqual(read.indices, [0, 1, 2, 3])
		assert.equal(read.malformedLines, 0)
	})

	test('readChunk returns a single record larger than the budget as one page', async () => {
		const giant = message('G'.repeat(THREAD_STORE_READ_CHUNK_BYTES + 50_000))
		const messages = [giant, message('after'), message('last')]
		await channel.call({}, 'writeAll', { threadId: 'chunk-giant', messages })
		const whole = await channel.call({}, 'readAll', { threadId: 'chunk-giant' })

		const read = await readChunked('chunk-giant')
		assert.equal(read.text, whole.text)
		assert.ok(Buffer.byteLength(read.pages[0].text, 'utf8') > THREAD_STORE_READ_CHUNK_BYTES,
			'the oversized line itself is returned rather than split')
		assert.ok(read.pages.length >= 2, 'the records after the giant line are still paginated')
		assert.deepStrictEqual(texts(read), ['G'.repeat(THREAD_STORE_READ_CHUNK_BYTES + 50_000), 'after', 'last'])
	})

	test('readChunk reports a missing or empty log', async () => {
		const missing = await readChunked('never-written')
		assert.equal(missing.exists, false)
		assert.equal(missing.text, '')
		assert.equal(missing.pages.length, 1)
		assert.equal(missing.pages[0].done, true)

		await channel.call({}, 'writeAll', { threadId: 'empty', messages: [] })
		const empty = await readChunked('empty')
		assert.equal(empty.exists, true)
		assert.equal(empty.text, '')
		assert.equal(empty.pages[0].done, true)
	})

	test('readChunk fromIndex skips the prefix in the main process and folds last records first', async () => {
		await channel.call({}, 'writeAll', { threadId: 'suffix', messages: [
			message('PREFIX-A'), message('PREFIX-B'), message('PREFIX-C'), message('keep-3'), message('old-4'), message('keep-5'),
		] })
		await channel.call({}, 'append', { threadId: 'suffix', records: [
			rec(1, 'PREFIX-LATE-SUPERSEDE'),
			rec(4, 'new-4'),
		] })

		const read = await readChunked('suffix', 3)
		assert.ok(!read.text.includes('PREFIX-'), 'no bytes from records below the boundary cross the channel')
		assert.deepStrictEqual(read.indices, [3, 4, 5])
		assert.deepStrictEqual(texts(read), ['keep-3', 'new-4', 'keep-5'])
		assert.deepStrictEqual(read.gapIndices, [], 'the absent prefix is not reported as a gap')
	})

	test('readChunk fromIndex reports a gap inside the requested window only', async () => {
		const file = logFile('suffix-gap')
		await fs.mkdir(path.dirname(file), { recursive: true })
		await fs.writeFile(file,
			encodeRecord(rec(0, 'before-window')) + encodeRecord(rec(3, 'keep-3')) + encodeRecord(rec(5, 'keep-5')),
			'utf8')

		const read = await readChunked('suffix-gap', 3)
		assert.deepStrictEqual(read.indices, [3, 5])
		assert.deepStrictEqual(read.gapIndices, [4], 'only the gap inside the suffix is reported')
	})

	test('readChunk preserves a torn final line and malformed lines on a full read', async () => {
		const file = logFile('chunk-torn')
		await fs.mkdir(path.dirname(file), { recursive: true })
		const raw = encodeRecord(rec(0, 'a')) + 'not json\n' + encodeRecord(rec(2, 'c')) + '{"i":3,"m":{"role":"assi'
		await fs.writeFile(file, raw, 'utf8')

		const read = await readChunked('chunk-torn')
		assert.equal(read.text, raw)
		assert.deepStrictEqual(texts(read), ['a', 'c'])
		assert.equal(read.malformedLines, 2)
		assert.equal(read.tornTail, true)
		assert.deepStrictEqual(read.gapIndices, [1])
	})

	test('readChunk keeps an in-progress snapshot stable while the log grows', async () => {
		const big = message('x'.repeat(THREAD_STORE_READ_CHUNK_BYTES + 40_000))
		const original = [big, message('original-second')]
		await channel.call({}, 'writeAll', { threadId: 'snapshot', messages: original })
		const whole = await channel.call({}, 'readAll', { threadId: 'snapshot' })

		const first = await channel.call({}, 'readChunk', { threadId: 'snapshot' })
		assert.equal(first.done, false)
		assert.equal(typeof first.cursor, 'string')
		await channel.call({}, 'append', { threadId: 'snapshot', records: [rec(2, 'appended-later')] })

		const rest = await readChunkedFromCursor('snapshot', first.cursor)
		assert.equal(first.text + rest.text, whole.text, 'the bytes appended after the first call are not in this load')
		assert.ok(!rest.text.includes('appended-later'))
	})

	async function readChunkedFromCursor(threadId: string, initialCursor: string) {
		let cursor: string | undefined = initialCursor
		const parts: string[] = []
		for (let guard = 0; guard < 1000; guard++) {
			const page = await channel.call({}, 'readChunk', { threadId, cursor })
			parts.push(page.text)
			if (page.done) return { text: parts.join(''), pages: parts.length }
			assert.equal(typeof page.cursor, 'string')
			cursor = page.cursor
		}
		throw new Error('chunk loop did not terminate')
	}

	test('readChunk asks the caller to restart after a rewrite or truncation shrinks the snapshot', async () => {
		const big = (label: string) => message(label + ':' + 'y'.repeat(THREAD_STORE_READ_CHUNK_BYTES + 50_000))
		await channel.call({}, 'writeAll', { threadId: 'rewrite', messages: [big('one'), message('two')] })
		const first = await channel.call({}, 'readChunk', { threadId: 'rewrite' })
		assert.equal(first.done, false)

		await channel.call({}, 'writeAll', { threadId: 'rewrite', messages: [big('replacement'), message('next'), message('more')] })
		const replaced = await channel.call({}, 'readChunk', { threadId: 'rewrite', cursor: first.cursor })
		assert.equal(replaced.restart, true)
		assert.equal(replaced.done, true)
		assert.equal(replaced.cursor, undefined)

		await channel.call({}, 'writeAll', { threadId: 'shrink', messages: [big('one'), message('two')] })
		const beforeShrink = await channel.call({}, 'readChunk', { threadId: 'shrink' })
		assert.equal(beforeShrink.done, false)
		await fs.truncate(logFile('shrink'), 20)
		const shrunk = await channel.call({}, 'readChunk', { threadId: 'shrink', cursor: beforeShrink.cursor })
		assert.equal(shrunk.restart, true)
		assert.equal(shrunk.done, true)
	})

	test('readChunk rejects malformed parameters without touching disk', async () => {
		await assert.rejects(
			channel.call({}, 'readChunk', { threadId: '../escape' }),
			/invalid thread id/,
		)
		await assert.rejects(
			channel.call({}, 'readChunk', { threadId: 't1', fromIndex: -1 }),
			/non-negative integer/,
		)
		await channel.call({}, 'writeAll', { threadId: 'bad-cursor', messages: [message('a')] })
		await assert.rejects(
			channel.call({}, 'readChunk', { threadId: 'bad-cursor', cursor: 'not-a-cursor' }),
			/invalid readChunk cursor/,
		)
	})
})
