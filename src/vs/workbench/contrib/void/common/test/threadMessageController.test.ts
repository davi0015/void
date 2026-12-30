/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ChatMessage } from '../chatThreadServiceTypes.js';
import { truncateFrom } from '../threadLog.js';
import {
	ThreadMessageAppendResult, ThreadMessageBackend, ThreadMessageConflictError,
	ThreadMessageController, ThreadMessageLoadResult, ThreadMessageReadRequest,
	ThreadMessageRecord, ThreadMessageWriteResult,
} from '../threadMessageController.js';
import { ThreadStoreConflict, ThreadStoreRevision } from '../threadStoreTypes.js';

// The controller is the only owner of a resident message window; the backend is a log of
// raw records. This fake keeps the log's shape — append-only records, revision checks,
// filtered suffix reads and backward tail pages — so the tests can assert on the bytes
// that reached storage as well as on what the controller published.

type AssistantMessage = Extract<ChatMessage, { role: 'assistant' }>

const msg = (text: string): AssistantMessage => ({
	role: 'assistant',
	displayContent: text,
	reasoning: '',
	anthropicReasoning: null,
})
const rec = (i: number, text: string): ThreadMessageRecord => ({ i, m: msg(text) })
const textAt = (message: ChatMessage): string => (message as AssistantMessage).displayContent
const texts = (snapshot: { messages: readonly ChatMessage[] }): string[] => snapshot.messages.map(textAt)
const recordTexts = (records: readonly ThreadMessageRecord[]): string[] => records.map(record => textAt(record.m))
const withText = (message: ChatMessage, text: string): ChatMessage => ({ ...(message as AssistantMessage), displayContent: text })

const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

type Operation = 'read' | 'append' | 'writeAll' | 'truncateFrom' | 'replaceFrom' | 'deleteThread'

type FakeCall = {
	op: Operation
	expectedRevision?: ThreadStoreRevision
	request?: ThreadMessageReadRequest
	records?: ThreadMessageRecord[]
	messages?: ChatMessage[]
	boundary?: number
}

type Gate = { promise: Promise<void>; fire: () => void }
const makeGate = (): Gate => {
	let fire!: () => void
	const promise = new Promise<void>(resolve => { fire = resolve })
	return { promise, fire }
}

class FakeThreadBackend implements ThreadMessageBackend {
	records: ThreadMessageRecord[] = []
	exists = false
	revision: ThreadStoreRevision = 0
	readonly calls: FakeCall[] = []
	tailPages = 0

	private readonly _rejections = new Map<Operation, Error[]>()
	private readonly _gates = new Map<Operation, Gate[]>()

	constructor(seed: readonly ThreadMessageRecord[] = []) {
		if (seed.length > 0) {
			this.records = this._copy(seed)
			this.exists = true
			this.revision = 1
		}
	}

	/** The next call to `op` rejects before changing any bytes. */
	rejectNext(op: Operation, error: Error = new Error(`${op} failed`)): void {
		const rejections = this._rejections.get(op) ?? []
		rejections.push(error)
		this._rejections.set(op, rejections)
	}

	/** The next call to `op` applies its change, then holds its acknowledgement. */
	holdNext(op: Operation): Gate {
		const next = makeGate()
		const gates = this._gates.get(op) ?? []
		gates.push(next)
		this._gates.set(op, gates)
		return next
	}

	/** Another window writes to the same log, moving the revision behind the controller. */
	externalAppend(records: readonly ThreadMessageRecord[]): void {
		this.records.push(...this._copy(records))
		this.exists = true
		this.revision++
	}

	count(op: Operation): number {
		return this.calls.filter(call => call.op === op).length
	}

	bytes(): string {
		return JSON.stringify(this.records)
	}

	async read(_threadId: string, request: ThreadMessageReadRequest): Promise<ThreadMessageLoadResult> {
		this._enter({ op: 'read', request })
		if (!this.exists) {
			const result: ThreadMessageLoadResult = request.kind === 'tail'
				? { exists: false, records: [], revision: this.revision, complete: true, maxIndexKnown: true }
				: { exists: false, records: [], revision: this.revision, complete: false }
			await this._ack('read')
			return result
		}
		if (request.kind === 'tail') {
			const tail = this._readTail(request.minimumMessages, request.maxBytes)
			const result: ThreadMessageLoadResult = {
				exists: true, records: tail.records, revision: this.revision,
				complete: tail.done, maxIndexKnown: tail.done,
			}
			await this._ack('read')
			return result
		}
		const fromIndex = request.kind === 'fromIndex' ? request.fromIndex : 0
		const selected = fromIndex === 0 ? this.records : this.records.filter(record => record.i >= fromIndex)
		const result: ThreadMessageLoadResult = {
			exists: true,
			records: this._copy(selected),
			revision: this.revision,
			complete: fromIndex === 0,
			...(fromIndex > 0 && selected.length > 0 ? { maxIndexKnown: true } : {}),
		}
		await this._ack('read')
		return result
	}

	async append(_threadId: string, records: ThreadMessageRecord[], expectedRevision?: ThreadStoreRevision): Promise<ThreadMessageAppendResult> {
		const copied = this._copy(records)
		this._enter({ op: 'append', expectedRevision, records: copied })
		if (this._isStale(expectedRevision)) return { conflict: true, revision: this.revision }
		this.records.push(...copied)
		this.exists = true
		const revision = ++this.revision
		await this._ack('append')
		return { records: copied.length, revision }
	}

	async writeAll(_threadId: string, messages: ChatMessage[], expectedRevision?: ThreadStoreRevision): Promise<ThreadMessageWriteResult> {
		const copied = [...messages]
		this._enter({ op: 'writeAll', expectedRevision, messages: copied })
		if (this._isStale(expectedRevision)) return { conflict: true, revision: this.revision }
		this.records = copied.map((message, i) => ({ i, m: message }))
		this.exists = true
		const revision = ++this.revision
		await this._ack('writeAll')
		return { records: copied.length, revision }
	}

	async truncateFrom(_threadId: string, boundary: number, expectedRevision?: ThreadStoreRevision): Promise<ThreadMessageWriteResult> {
		this._enter({ op: 'truncateFrom', expectedRevision, boundary })
		if (this._isStale(expectedRevision)) return { conflict: true, revision: this.revision }
		const kept = this.exists ? truncateFrom(this.records, boundary) : []
		this.records = this._copy(kept)
		const revision = ++this.revision
		await this._ack('truncateFrom')
		return { records: kept.length, revision }
	}

	async replaceFrom(_threadId: string, boundary: number, messages: ChatMessage[], expectedRevision?: ThreadStoreRevision): Promise<ThreadMessageWriteResult> {
		const copied = [...messages]
		this._enter({ op: 'replaceFrom', expectedRevision, boundary, messages: copied })
		if (this._isStale(expectedRevision)) return { conflict: true, revision: this.revision }
		const kept = this.exists ? truncateFrom(this.records, boundary) : []
		const replacement = copied.map((message, offset) => ({ i: boundary + offset, m: message }))
		this.records = [...this._copy(kept), ...replacement]
		this.exists = true
		const revision = ++this.revision
		await this._ack('replaceFrom')
		return { records: kept.length + replacement.length, revision }
	}

	async deleteThread(_threadId: string, expectedRevision?: ThreadStoreRevision): Promise<ThreadStoreConflict | { revision: ThreadStoreRevision }> {
		this._enter({ op: 'deleteThread', expectedRevision })
		if (this._isStale(expectedRevision)) return { conflict: true, revision: this.revision }
		this.records = []
		this.exists = false
		const revision = ++this.revision
		await this._ack('deleteThread')
		return { revision }
	}

	private _enter(call: FakeCall): void {
		this.calls.push(call)
		const failure = this._rejections.get(call.op)?.shift()
		if (failure) throw failure
	}

	private async _ack(op: Operation): Promise<void> {
		const next = this._gates.get(op)?.shift()
		if (next) await next.promise
	}

	private _isStale(expectedRevision: ThreadStoreRevision | undefined): boolean {
		return expectedRevision !== undefined && expectedRevision !== this.revision
	}

	private _copy(records: readonly ThreadMessageRecord[]): ThreadMessageRecord[] {
		return records.map(record => ({ i: record.i, m: record.m }))
	}

	/**
	 * Pages backward from the end of the file, returning whole raw records in forward
	 * file order. A page holds as many records as fit in maxBytes (at least one), and
	 * paging stops once `minimumMessages` distinct indices have been seen from the end:
	 * the newest occurrence of an index is the one that counts there.
	 */
	private _readTail(minimumMessages: number, maxBytes?: number): { records: ThreadMessageRecord[]; done: boolean } {
		const all = this.records
		const pages: ThreadMessageRecord[][] = []
		const newest = new Set<number>()
		const budget = maxBytes ?? Number.POSITIVE_INFINITY
		let end = all.length
		let done = end === 0
		while (!done) {
			let start = end
			let bytes = 0
			while (start > 0) {
				const candidate = all[start - 1]
				const size = JSON.stringify(candidate).length + 1
				if (start < end && bytes + size > budget) break
				start--
				bytes += size
				newest.add(candidate.i)
			}
			pages.unshift(all.slice(start, end))
			end = start
			done = end === 0
			this.tailPages++
			if (newest.size >= minimumMessages) break
		}
		const records: ThreadMessageRecord[] = []
		for (const page of pages) records.push(...page)
		return { records: this._copy(records), done }
	}
}

/** Lets a test move the log after one read returns, before the next mutation starts. */
class HookedReadBackend extends FakeThreadBackend {
	afterRead?: () => void

	override async read(threadId: string, request: ThreadMessageReadRequest): Promise<ThreadMessageLoadResult> {
		const result = await super.read(threadId, request)
		const hook = this.afterRead
		this.afterRead = undefined
		hook?.()
		return result
	}
}

suite('ThreadMessageController', () => {

	test('queued mutations serialize behind the previous backend ack', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a')])
		const controller = new ThreadMessageController('t', backend)
		await controller.ensureLoaded()

		const held = backend.holdNext('append')
		const first = controller.append(msg('b'))
		await tick()
		const second = controller.append(msg('c'))
		await tick()

		assert.strictEqual(backend.count('append'), 1, 'the second append reached the backend before the first was acknowledged')
		assert.deepStrictEqual(texts(controller.snapshot()), ['a'], 'the unacknowledged append must not be visible')

		held.fire()
		const [firstSnapshot, secondSnapshot] = await Promise.all([first, second])

		assert.deepStrictEqual(texts(firstSnapshot), ['a', 'b'])
		assert.deepStrictEqual(texts(secondSnapshot), ['a', 'b', 'c'])
		assert.deepStrictEqual(secondSnapshot.indices, [0, 1, 2])
		assert.deepStrictEqual(backend.calls.filter(call => call.op === 'append').map(call => call.records), [
			[rec(1, 'b')],
			[rec(2, 'c')],
		])
		assert.strictEqual(secondSnapshot.revision, backend.revision)
	})

	test('append commits only after the backend ack; rejection leaves the previous state', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a')])
		const controller = new ThreadMessageController('t', backend)
		const loaded = await controller.ensureLoaded()

		const held = backend.holdNext('append')
		const pending = controller.appendMany([msg('b'), msg('c')])
		await tick()

		assert.deepStrictEqual(recordTexts(backend.records), ['a', 'b', 'c'], 'precondition: the backend holds the bytes while the ack is pending')
		const waiting = controller.snapshot()
		assert.deepStrictEqual(texts(waiting), ['a'])
		assert.deepStrictEqual(waiting.indices, [0])
		assert.strictEqual(waiting.revision, loaded.revision)
		assert.strictEqual(waiting.version, loaded.version)
		assert.strictEqual(waiting.nextIndex, 1)

		held.fire()
		const committed = await pending
		assert.deepStrictEqual(texts(committed), ['a', 'b', 'c'])
		assert.deepStrictEqual(committed.indices, [0, 1, 2])
		assert.strictEqual(committed.revision, backend.revision)
		assert.strictEqual(committed.version, loaded.version + 1)
		assert.deepStrictEqual(backend.calls.filter(call => call.op === 'append').map(call => call.records), [[rec(1, 'b'), rec(2, 'c')]])

		const bytesBeforeFailure = backend.bytes()
		backend.rejectNext('append', new Error('disk full'))
		await assert.rejects(controller.append(msg('d')), /disk full/)
		const afterFailure = controller.snapshot()
		assert.deepStrictEqual(texts(afterFailure), ['a', 'b', 'c'])
		assert.deepStrictEqual(afterFailure.indices, [0, 1, 2])
		assert.strictEqual(afterFailure.revision, committed.revision)
		assert.strictEqual(afterFailure.version, committed.version)
		assert.strictEqual(backend.bytes(), bytesBeforeFailure)
		assert.strictEqual(backend.revision, committed.revision)

		const recovered = await controller.append(msg('d2'))
		assert.deepStrictEqual(texts(recovered), ['a', 'b', 'c', 'd2'], 'the failed append must not consume an index or poison the queue')
		assert.deepStrictEqual(recovered.indices, [0, 1, 2, 3])
		assert.strictEqual(recovered.revision, backend.revision)
	})

	test('a full load folds duplicates last-wins and reports gaps', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(2, 'c'), rec(0, 'a2'), rec(3, 'd')])
		const controller = new ThreadMessageController('t', backend)

		const snapshot = await controller.ensureLoaded()

		assert.deepStrictEqual(texts(snapshot), ['a2', 'c', 'd'])
		assert.deepStrictEqual(snapshot.indices, [0, 2, 3])
		assert.strictEqual(snapshot.windowStart, 0)
		assert.strictEqual(snapshot.nextIndex, 4)
		assert.strictEqual(snapshot.loaded, true)
		assert.strictEqual(snapshot.complete, true)
		assert.strictEqual(snapshot.maxIndexKnown, true)
		assert.strictEqual(snapshot.exists, true)
		assert.strictEqual(snapshot.deleted, false)
		assert.strictEqual(snapshot.revision, backend.revision)
		assert.deepStrictEqual(snapshot.diagnostics, { duplicateCount: 1, gapIndices: [1], malformedLines: 0 })
		assert.deepStrictEqual(backend.calls.map(call => call.request), [{ kind: 'all' }])
	})

	test('a suffix load is incomplete until a full load replaces it', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(1, 'b'), rec(2, 'c'), rec(3, 'd')])
		const controller = new ThreadMessageController('t', backend)

		const suffix = await controller.ensureLoaded(2)
		assert.deepStrictEqual(texts(suffix), ['c', 'd'])
		assert.deepStrictEqual(suffix.indices, [2, 3])
		assert.strictEqual(suffix.windowStart, 2)
		assert.strictEqual(suffix.complete, false)
		assert.strictEqual(suffix.maxIndexKnown, true)
		assert.strictEqual(suffix.nextIndex, 4)
		assert.deepStrictEqual(backend.calls.map(call => call.request), [{ kind: 'fromIndex', fromIndex: 2 }])

		const full = await controller.ensureLoaded()
		assert.deepStrictEqual(texts(full), ['a', 'b', 'c', 'd'])
		assert.deepStrictEqual(full.indices, [0, 1, 2, 3])
		assert.strictEqual(full.windowStart, 0)
		assert.strictEqual(full.complete, true)
		assert.strictEqual(full.maxIndexKnown, true)
		assert.strictEqual(full.nextIndex, 4)
		assert.deepStrictEqual(backend.calls.map(call => call.request), [{ kind: 'fromIndex', fromIndex: 2 }, { kind: 'all' }])

		const reads = backend.count('read')
		const repeated = await controller.ensureLoaded(2)
		assert.strictEqual(backend.count('read'), reads, 'a covered suffix read must not hit the backend again')
		assert.strictEqual(repeated.version, full.version)
	})

	test('a tail load pages backward and folds duplicate records', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(1, 'b'), rec(2, 'c'), rec(2, 'c2'), rec(3, 'd')])
		const controller = new ThreadMessageController('t', backend)

		const snapshot = await controller.loadTail(3, 1)

		assert.deepStrictEqual(backend.calls.map(call => call.request), [{ kind: 'tail', minimumMessages: 3, maxBytes: 1 }])
		assert.strictEqual(backend.tailPages, 4, 'the page containing the superseded c must not count as a third message')
		assert.deepStrictEqual(snapshot.indices, [1, 2, 3])
		assert.deepStrictEqual(texts(snapshot), ['b', 'c2', 'd'])
		assert.strictEqual(snapshot.windowStart, 1)
		assert.strictEqual(snapshot.complete, false)
		assert.strictEqual(snapshot.maxIndexKnown, false)
		assert.strictEqual(snapshot.nextIndex, undefined)
		assert.strictEqual(snapshot.loaded, true)
		assert.strictEqual(snapshot.exists, true)
		assert.strictEqual(snapshot.revision, backend.revision)
		assert.deepStrictEqual(snapshot.diagnostics, { duplicateCount: 1, gapIndices: [], malformedLines: 0 })
	})

	test('a tail load that reaches the start reports a complete window', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(1, 'b'), rec(2, 'c'), rec(2, 'c2'), rec(3, 'd')])
		const controller = new ThreadMessageController('t', backend)

		const snapshot = await controller.loadTail(10, 1)

		assert.strictEqual(backend.tailPages, 5)
		assert.deepStrictEqual(snapshot.indices, [0, 1, 2, 3])
		assert.deepStrictEqual(texts(snapshot), ['a', 'b', 'c2', 'd'])
		assert.strictEqual(snapshot.windowStart, 0)
		assert.strictEqual(snapshot.complete, true)
		assert.strictEqual(snapshot.maxIndexKnown, true)
		assert.strictEqual(snapshot.nextIndex, 4)
		assert.deepStrictEqual(snapshot.diagnostics, { duplicateCount: 1, gapIndices: [], malformedLines: 0 })
	})

	test('a complete tail load of a leading-gap log still reports the leading gap', async () => {
		const backend = new FakeThreadBackend([rec(2, 'c'), rec(3, 'd')])
		const controller = new ThreadMessageController('t', backend)

		const snapshot = await controller.loadTail(10, 1)

		assert.strictEqual(snapshot.complete, true)
		assert.deepStrictEqual(snapshot.indices, [2, 3])
		assert.strictEqual(snapshot.windowStart, 0, 'a complete load starts before the first stored record, not at it')
		assert.deepStrictEqual(snapshot.diagnostics, { duplicateCount: 0, gapIndices: [0, 1], malformedLines: 0 })
	})

	test('append continues after the highest stored index across a gap', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(2, 'c')])
		const controller = new ThreadMessageController('t', backend)
		const loaded = await controller.ensureLoaded()
		assert.deepStrictEqual(loaded.indices, [0, 2])
		assert.strictEqual(loaded.nextIndex, 3)

		const snapshot = await controller.append(msg('d'))

		assert.deepStrictEqual(snapshot.indices, [0, 2, 3])
		assert.deepStrictEqual(texts(snapshot), ['a', 'c', 'd'])
		assert.strictEqual(snapshot.nextIndex, 4)
		assert.deepStrictEqual(snapshot.diagnostics, { duplicateCount: 0, gapIndices: [1], malformedLines: 0 })
		assert.deepStrictEqual(backend.calls.filter(call => call.op === 'append').map(call => call.records), [[rec(3, 'd')]])
	})

	test('replaceAt replaces, appends at nextIndex, and refuses a gap', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(1, 'b'), rec(2, 'c')])
		const controller = new ThreadMessageController('t', backend)
		const loaded = await controller.ensureLoaded()

		const replaced = await controller.replaceAt(1, msg('b2'))
		assert.deepStrictEqual(texts(replaced), ['a', 'b2', 'c'])
		assert.deepStrictEqual(replaced.indices, [0, 1, 2])
		assert.strictEqual(replaced.version, loaded.version + 1)

		const appended = await controller.replaceAt(3, msg('d'))
		assert.deepStrictEqual(texts(appended), ['a', 'b2', 'c', 'd'])
		assert.deepStrictEqual(appended.indices, [0, 1, 2, 3])
		assert.strictEqual(appended.nextIndex, 4)
		assert.deepStrictEqual(recordTexts(backend.records), ['a', 'b', 'c', 'b2', 'd'], 'replacing an existing index appends a superseding record')
		assert.deepStrictEqual(backend.records.map(record => record.i), [0, 1, 2, 1, 3])
		assert.deepStrictEqual(backend.calls.filter(call => call.op === 'append').map(call => call.records), [
			[rec(1, 'b2')],
			[rec(3, 'd')],
		])

		const before = controller.snapshot()
		await assert.rejects(controller.replaceAt(5, msg('far')), /leaves a gap/)
		assert.strictEqual(backend.count('append'), 2)
		assert.strictEqual(controller.snapshot().version, before.version)
		assert.deepStrictEqual(texts(controller.snapshot()), ['a', 'b2', 'c', 'd'])
	})

	test('replaceAt at nextIndex resolves the true end of an unloaded thread', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(1, 'b'), rec(2, 'c'), rec(3, 'd'), rec(4, 'e')])
		const controller = new ThreadMessageController('t', backend)

		const snapshot = await controller.replaceAt(5, msg('x'))

		assert.deepStrictEqual(backend.calls.filter(call => call.op === 'append').map(call => call.records), [[rec(5, 'x')]])
		const position = snapshot.indices.indexOf(5)
		assert.notStrictEqual(position, -1, 'the appended record is reachable at its durable index')
		assert.strictEqual(textAt(snapshot.messages[position]), 'x')
		assert.strictEqual(snapshot.nextIndex, 6)
	})

	test('updateAt derives each replacement inside the queue and skips no-op updates', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(1, 'b')])
		const controller = new ThreadMessageController('t', backend)
		const loaded = await controller.ensureLoaded()

		const seen: string[] = []
		const first = controller.updateAt(1, current => { seen.push(textAt(current)); return withText(current, textAt(current) + '!') })
		const second = controller.updateAt(1, current => { seen.push(textAt(current)); return withText(current, textAt(current) + '?') })
		const [, final] = await Promise.all([first, second])

		assert.deepStrictEqual(seen, ['b', 'b!'], 'the second updater must see the first update, not the stale resident value')
		assert.deepStrictEqual(texts(final), ['a', 'b!?'])
		assert.deepStrictEqual(final.indices, [0, 1])
		assert.strictEqual(final.version, loaded.version + 2)
		assert.deepStrictEqual(backend.calls.filter(call => call.op === 'append').map(call => call.records), [
			[rec(1, 'b!')],
			[rec(1, 'b!?')],
		])

		let currentSeen: string | undefined
		const unchanged = await controller.updateAt(1, current => {
			currentSeen = textAt(current)
			return current
		})
		assert.strictEqual(currentSeen, 'b!?')
		assert.strictEqual(unchanged.version, final.version)
		assert.strictEqual(backend.count('append'), 2, 'a no-op update must not write a record')
	})

	test('replaceFrom rewrites the log in one atomic backend call', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(1, 'b'), rec(2, 'c'), rec(1, 'b2'), rec(3, 'd'), rec(0, 'a2')])
		const controller = new ThreadMessageController('t', backend)
		const loaded = await controller.ensureLoaded()

		const snapshot = await controller.replaceFrom(2, [msg('x'), msg('y')])

		assert.deepStrictEqual(recordTexts(backend.records), ['a2', 'b2', 'x', 'y'])
		assert.deepStrictEqual(backend.records.map(record => record.i), [0, 1, 2, 3])
		const replaceCalls = backend.calls.filter(call => call.op === 'replaceFrom')
		assert.strictEqual(replaceCalls.length, 1)
		assert.strictEqual(replaceCalls[0].boundary, 2)
		assert.strictEqual(replaceCalls[0].expectedRevision, loaded.revision)
		assert.deepStrictEqual(replaceCalls[0].messages, [msg('x'), msg('y')])
		assert.strictEqual(backend.count('append'), 0)
		assert.strictEqual(backend.count('truncateFrom'), 0)
		assert.strictEqual(backend.count('writeAll'), 0)

		assert.deepStrictEqual(texts(snapshot), ['a2', 'b2', 'x', 'y'])
		assert.deepStrictEqual(snapshot.indices, [0, 1, 2, 3])
		assert.strictEqual(snapshot.windowStart, 0)
		assert.strictEqual(snapshot.complete, true)
		assert.strictEqual(snapshot.maxIndexKnown, true)
		assert.strictEqual(snapshot.loaded, true)
		assert.strictEqual(snapshot.exists, true)
		assert.strictEqual(snapshot.deleted, false)
		assert.strictEqual(snapshot.revision, backend.revision)
		assert.strictEqual(snapshot.version, loaded.version + 1)
	})

	test('replaceFrom and truncateFrom refresh diagnostics after compacting the log', async () => {
		const replaceBackend = new FakeThreadBackend([rec(0, 'a'), rec(2, 'c'), rec(0, 'a2')])
		const replaceController = new ThreadMessageController('t', replaceBackend)
		await replaceController.ensureLoaded()
		const replaced = await replaceController.replaceFrom(1, [msg('x')])
		assert.deepStrictEqual(recordTexts(replaceBackend.records), ['a2', 'x'])
		assert.deepStrictEqual(replaced.diagnostics, { duplicateCount: 0, gapIndices: [], malformedLines: 0 })

		const truncateBackend = new FakeThreadBackend([rec(0, 'a'), rec(2, 'c'), rec(0, 'a2')])
		const truncateController = new ThreadMessageController('t', truncateBackend)
		await truncateController.ensureLoaded()
		const truncated = await truncateController.truncateFrom(2)
		assert.deepStrictEqual(recordTexts(truncateBackend.records), ['a2'])
		assert.deepStrictEqual(truncated.diagnostics, { duplicateCount: 0, gapIndices: [], malformedLines: 0 })
	})

	test('a replaceFrom conflict reloads authoritative state and leaves the bytes untouched', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(1, 'b'), rec(2, 'c')])
		const controller = new ThreadMessageController('t', backend)
		await controller.ensureLoaded()
		backend.externalAppend([rec(3, 'd')])
		const bytes = backend.bytes()
		const revision = backend.revision

		await assert.rejects(controller.replaceFrom(1, [msg('x')]), (error: unknown) => {
			assert.ok(error instanceof ThreadMessageConflictError)
			assert.deepStrictEqual(texts(error.snapshot), ['a', 'b', 'c', 'd'])
			assert.deepStrictEqual(error.snapshot.indices, [0, 1, 2, 3])
			assert.strictEqual(error.snapshot.revision, revision)
			return true
		})

		assert.strictEqual(backend.bytes(), bytes, 'a conflicted rewrite must not change a byte')
		assert.strictEqual(backend.revision, revision)
		assert.strictEqual(backend.count('replaceFrom'), 1)
		const afterConflict = controller.snapshot()
		assert.deepStrictEqual(texts(afterConflict), ['a', 'b', 'c', 'd'])
		assert.deepStrictEqual(afterConflict.indices, [0, 1, 2, 3])
		assert.strictEqual(afterConflict.revision, revision)

		const retried = await controller.replaceFrom(1, [msg('x')])
		assert.deepStrictEqual(recordTexts(backend.records), ['a', 'x'])
		assert.deepStrictEqual(texts(retried), ['a', 'x'])
		assert.strictEqual(retried.revision, backend.revision)
	})

	test('a truncateFrom conflict reloads authoritative state and leaves the bytes untouched', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(1, 'b'), rec(2, 'c')])
		const controller = new ThreadMessageController('t', backend)
		await controller.ensureLoaded()
		backend.externalAppend([rec(3, 'd')])
		const bytes = backend.bytes()
		const revision = backend.revision

		await assert.rejects(controller.truncateFrom(2), (error: unknown) => {
			assert.ok(error instanceof ThreadMessageConflictError)
			assert.deepStrictEqual(texts(error.snapshot), ['a', 'b', 'c', 'd'])
			assert.deepStrictEqual(error.snapshot.indices, [0, 1, 2, 3])
			assert.strictEqual(error.snapshot.revision, revision)
			return true
		})

		assert.strictEqual(backend.bytes(), bytes)
		assert.strictEqual(backend.revision, revision)
		assert.strictEqual(backend.count('truncateFrom'), 1)
		assert.deepStrictEqual(texts(controller.snapshot()), ['a', 'b', 'c', 'd'])
		assert.strictEqual(controller.snapshot().revision, revision)

		const retried = await controller.truncateFrom(2)
		assert.deepStrictEqual(recordTexts(backend.records), ['a', 'b'])
		assert.deepStrictEqual(texts(retried), ['a', 'b'])
		assert.deepStrictEqual(retried.indices, [0, 1])
		assert.strictEqual(retried.revision, backend.revision)
	})

	test('truncateFrom keeps the winning prefix including supersedes below the boundary', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(1, 'b'), rec(2, 'c'), rec(1, 'b2'), rec(0, 'a2')])
		const controller = new ThreadMessageController('t', backend)
		const loaded = await controller.ensureLoaded()

		const snapshot = await controller.truncateFrom(2)

		assert.deepStrictEqual(recordTexts(backend.records), ['a2', 'b2'])
		assert.deepStrictEqual(backend.records.map(record => record.i), [0, 1])
		assert.deepStrictEqual(
			backend.calls.filter(call => call.op === 'truncateFrom').map(call => ({ boundary: call.boundary, expectedRevision: call.expectedRevision })),
			[{ boundary: 2, expectedRevision: loaded.revision }],
		)
		assert.strictEqual(backend.count('replaceFrom'), 0)
		assert.deepStrictEqual(texts(snapshot), ['a2', 'b2'])
		assert.deepStrictEqual(snapshot.indices, [0, 1])
		assert.strictEqual(snapshot.windowStart, 0)
		assert.strictEqual(snapshot.complete, true)
		assert.strictEqual(snapshot.maxIndexKnown, true)
		assert.strictEqual(snapshot.loaded, true)
		assert.strictEqual(snapshot.exists, true)
		assert.strictEqual(snapshot.nextIndex, 2)
		assert.strictEqual(snapshot.revision, backend.revision)
		assert.strictEqual(snapshot.version, loaded.version + 1)
	})

	test('an append conflict reconciles and retries once at the correct next index', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(1, 'b')])
		const controller = new ThreadMessageController('t', backend)
		const loaded = await controller.ensureLoaded()
		backend.externalAppend([rec(2, 'external')])

		const snapshot = await controller.append(msg('local'))

		const appends = backend.calls.filter(call => call.op === 'append')
		assert.strictEqual(appends.length, 2)
		assert.deepStrictEqual(appends.map(call => call.expectedRevision), [loaded.revision, loaded.revision + 1])
		assert.deepStrictEqual(appends.map(call => call.records), [
			[rec(2, 'local')],
			[rec(3, 'local')],
		])
		assert.strictEqual(backend.count('read'), 2, 'the conflict reloaded the log before the retry')
		assert.deepStrictEqual(recordTexts(backend.records), ['a', 'b', 'external', 'local'])
		assert.deepStrictEqual(snapshot.indices, [0, 1, 2, 3])
		assert.deepStrictEqual(texts(snapshot), ['a', 'b', 'external', 'local'])
		assert.strictEqual(snapshot.revision, backend.revision)
		assert.strictEqual(snapshot.nextIndex, 4)
	})

	test('replaceAll replaces the whole log and resets diagnostics', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(2, 'c'), rec(0, 'a2')])
		const controller = new ThreadMessageController('t', backend)
		const loaded = await controller.ensureLoaded()
		assert.deepStrictEqual(loaded.diagnostics?.gapIndices, [1])

		const snapshot = await controller.replaceAll([msg('x'), msg('y')])

		assert.deepStrictEqual(recordTexts(backend.records), ['x', 'y'])
		assert.deepStrictEqual(backend.records.map(record => record.i), [0, 1])
		const writes = backend.calls.filter(call => call.op === 'writeAll')
		assert.strictEqual(writes.length, 1)
		assert.strictEqual(writes[0].expectedRevision, loaded.revision)
		assert.deepStrictEqual(writes[0].messages, [msg('x'), msg('y')])
		assert.deepStrictEqual(texts(snapshot), ['x', 'y'])
		assert.deepStrictEqual(snapshot.indices, [0, 1])
		assert.strictEqual(snapshot.complete, true)
		assert.strictEqual(snapshot.maxIndexKnown, true)
		assert.strictEqual(snapshot.loaded, true)
		assert.strictEqual(snapshot.exists, true)
		assert.strictEqual(snapshot.nextIndex, 2)
		assert.strictEqual(snapshot.revision, backend.revision)
		assert.strictEqual(snapshot.version, loaded.version + 1)
		assert.deepStrictEqual(snapshot.diagnostics, { duplicateCount: 0, gapIndices: [], malformedLines: 0 })
	})

	test('delete tombstones the controller and a queued ensureLoaded cannot republish old data', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(1, 'b')])
		const controller = new ThreadMessageController('t', backend)
		await controller.ensureLoaded()
		const reads = backend.count('read')

		const deletion = controller.delete()
		const rejectedLoad = assert.rejects(controller.ensureLoaded(), /was deleted/)
		const tombstone = await deletion
		await rejectedLoad

		assert.deepStrictEqual(tombstone.messages, [])
		assert.deepStrictEqual(tombstone.indices, [])
		assert.strictEqual(tombstone.deleted, true)
		assert.strictEqual(tombstone.loaded, false)
		assert.strictEqual(tombstone.complete, false)
		assert.strictEqual(tombstone.maxIndexKnown, false)
		assert.strictEqual(tombstone.exists, false)
		assert.strictEqual(tombstone.nextIndex, undefined)
		assert.strictEqual(tombstone.revision, backend.revision)
		assert.strictEqual(backend.exists, false)
		assert.deepStrictEqual(backend.records, [])
		assert.strictEqual(backend.count('read'), reads, 'the rejected ensure must not read the old log back into the controller')
		assert.strictEqual(backend.count('deleteThread'), 1)

		await assert.rejects(controller.append(msg('z')), /was deleted/)
		const after = controller.snapshot()
		assert.strictEqual(after.deleted, true)
		assert.deepStrictEqual(texts(after), [])
		assert.strictEqual(after.revision, tombstone.revision)
		assert.strictEqual(backend.exists, false)
	})

	test('evict drops the resident window without touching storage and the next read reloads it', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(1, 'b')])
		const controller = new ThreadMessageController('t', backend)
		const loaded = await controller.ensureLoaded()
		const bytes = backend.bytes()
		const revision = backend.revision

		const evicted = await controller.evict()
		assert.deepStrictEqual(evicted.messages, [])
		assert.deepStrictEqual(evicted.indices, [])
		assert.strictEqual(evicted.loaded, false)
		assert.strictEqual(evicted.complete, false)
		assert.strictEqual(evicted.maxIndexKnown, false)
		assert.strictEqual(evicted.nextIndex, undefined)
		assert.strictEqual(evicted.exists, true)
		assert.strictEqual(evicted.deleted, false)
		assert.strictEqual(evicted.revision, revision)
		assert.strictEqual(evicted.version, loaded.version + 1)
		assert.strictEqual(backend.bytes(), bytes)
		assert.strictEqual(backend.revision, revision)

		const reloaded = await controller.ensureLoaded()
		assert.deepStrictEqual(texts(reloaded), ['a', 'b'])
		assert.deepStrictEqual(reloaded.indices, [0, 1])
		assert.strictEqual(reloaded.loaded, true)
		assert.strictEqual(reloaded.complete, true)
		assert.strictEqual(reloaded.maxIndexKnown, true)
		assert.strictEqual(reloaded.nextIndex, 2)
		assert.strictEqual(reloaded.version, evicted.version + 1)
		assert.strictEqual(backend.count('read'), 2)
		assert.strictEqual(backend.revision, revision)

		const forced = await controller.reload()
		assert.deepStrictEqual(texts(forced), ['a', 'b'])
		assert.strictEqual(forced.loaded, true)
		assert.strictEqual(forced.version, reloaded.version + 1)
		assert.strictEqual(backend.count('read'), 3, 'reload forces a read even when a complete window is resident')
	})

	test('concurrent ensureLoaded calls share one backend read', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(1, 'b')])
		const controller = new ThreadMessageController('t', backend)
		const held = backend.holdNext('read')

		const first = controller.ensureLoaded()
		const second = controller.ensureLoaded()
		await tick()
		assert.strictEqual(backend.count('read'), 1, 'the second queued read must not start before the first commits')
		assert.strictEqual(controller.snapshot().loaded, false)

		held.fire()
		const [a, b] = await Promise.all([first, second])
		assert.strictEqual(backend.count('read'), 1)
		assert.deepStrictEqual(texts(a), ['a', 'b'])
		assert.deepStrictEqual(texts(b), ['a', 'b'])
		assert.strictEqual(a.version, b.version)
		assert.strictEqual(a.revision, backend.revision)
		assert.strictEqual(b.revision, backend.revision)
	})

	test('a rejected load leaves the state unchanged and the queue usable', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a')])
		const controller = new ThreadMessageController('t', backend)
		backend.rejectNext('read', new Error('read failed'))

		await assert.rejects(controller.ensureLoaded(), /read failed/)
		const failed = controller.snapshot()
		assert.strictEqual(failed.loaded, false)
		assert.strictEqual(failed.exists, false)
		assert.deepStrictEqual(failed.messages, [])
		assert.strictEqual(failed.version, 0)
		assert.strictEqual(failed.revision, 0)

		const loaded = await controller.ensureLoaded()
		assert.deepStrictEqual(texts(loaded), ['a'])
		assert.strictEqual(loaded.loaded, true)
		assert.strictEqual(backend.count('read'), 2)
	})

	test('updateLast replaces the latest match, appends a fallback, and serializes concurrent starts', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a'), rec(1, 'b'), rec(2, 'c')])
		const controller = new ThreadMessageController('t', backend)
		await controller.ensureLoaded()

		const replaced = await controller.updateLast(
			message => textAt(message) === 'b',
			message => withText(message, 'b2'),
			msg('fallback'),
		)
		assert.deepStrictEqual(texts(replaced), ['a', 'b2', 'c'])
		assert.deepStrictEqual(replaced.indices, [0, 1, 2])
		assert.deepStrictEqual(backend.calls.filter(call => call.op === 'append').map(call => call.records), [[rec(1, 'b2')]])

		const appended = await controller.updateLast(
			message => textAt(message) === 'missing',
			message => message,
			msg('d'),
		)
		assert.deepStrictEqual(texts(appended), ['a', 'b2', 'c', 'd'])
		assert.deepStrictEqual(appended.indices, [0, 1, 2, 3])

		const lazyBackend = new FakeThreadBackend([rec(0, 'old')])
		const lazy = new ThreadMessageController('lazy', lazyBackend)
		const lazyReplaced = await lazy.updateLast(
			message => textAt(message) === 'old',
			message => withText(message, 'new'),
			msg('fallback'),
		)
		assert.deepStrictEqual(lazyBackend.calls.filter(call => call.op === 'read').map(call => call.request), [{ kind: 'all' }])
		assert.deepStrictEqual(texts(lazyReplaced), ['new'])

		const racing = new FakeThreadBackend([rec(0, 'keep')])
		const racingController = new ThreadMessageController('race', racing)
		await racingController.ensureLoaded()
		const held = racing.holdNext('append')
		const start = racingController.updateLast(
			message => textAt(message) === 't',
			message => withText(message, 't2'),
			msg('t'),
		)
		const finish = racingController.updateLast(
			message => textAt(message) === 't',
			message => withText(message, 't2'),
			msg('t'),
		)
		await tick()
		assert.strictEqual(racing.count('append'), 1, 'the second caller waited for the first row to commit')
		assert.deepStrictEqual(texts(racingController.snapshot()), ['keep'])

		held.fire()
		const [first, second] = await Promise.all([start, finish])
		assert.deepStrictEqual(texts(first), ['keep', 't'])
		assert.deepStrictEqual(texts(second), ['keep', 't2'])
		assert.deepStrictEqual(second.indices, [0, 1])
		assert.deepStrictEqual(racing.calls.filter(call => call.op === 'append').map(call => call.records), [
			[rec(1, 't')],
			[rec(1, 't2')],
		])
	})

	test('replaceFrom refuses a boundary past the next index without touching the log', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a')])
		const controller = new ThreadMessageController('t', backend)
		await controller.ensureLoaded()
		const bytes = backend.bytes()
		const revision = backend.revision

		await assert.rejects(controller.replaceFrom(5, [msg('x')]), /leaves a gap/)

		assert.strictEqual(backend.bytes(), bytes)
		assert.strictEqual(backend.revision, revision)
		assert.strictEqual(backend.count('replaceFrom'), 0)
		assert.deepStrictEqual(texts(controller.snapshot()), ['a'])
		assert.strictEqual(controller.snapshot().revision, revision)
	})

	test('a second append conflict reloads the authoritative log before reporting it', async () => {
		const backend = new HookedReadBackend([rec(0, 'a')])
		const controller = new ThreadMessageController('t', backend)
		await controller.ensureLoaded()
		backend.externalAppend([rec(1, 'external-1')])
		backend.afterRead = () => backend.externalAppend([rec(2, 'external-2')])

		await assert.rejects(controller.append(msg('local')), (error: unknown) => {
			assert.ok(error instanceof ThreadMessageConflictError)
			assert.deepStrictEqual(texts(error.snapshot), ['a', 'external-1', 'external-2'])
			assert.deepStrictEqual(error.snapshot.indices, [0, 1, 2])
			assert.strictEqual(error.snapshot.revision, backend.revision)
			return true
		})

		assert.strictEqual(backend.count('append'), 2)
		assert.strictEqual(backend.count('read'), 3, 'initial load, first-conflict reload, and the final authoritative read')
		assert.deepStrictEqual(recordTexts(backend.records), ['a', 'external-1', 'external-2'])
		assert.deepStrictEqual(texts(controller.snapshot()), ['a', 'external-1', 'external-2'])
		assert.strictEqual(controller.snapshot().revision, backend.revision)
	})

	test('a second delete conflict reloads the authoritative log before reporting it', async () => {
		const backend = new HookedReadBackend([rec(0, 'a')])
		const controller = new ThreadMessageController('t', backend)
		await controller.ensureLoaded()
		backend.externalAppend([rec(1, 'external-1')])
		backend.afterRead = () => backend.externalAppend([rec(2, 'external-2')])

		await assert.rejects(controller.delete(), (error: unknown) => {
			assert.ok(error instanceof ThreadMessageConflictError)
			assert.deepStrictEqual(texts(error.snapshot), ['a', 'external-1', 'external-2'])
			assert.deepStrictEqual(error.snapshot.indices, [0, 1, 2])
			assert.strictEqual(error.snapshot.revision, backend.revision)
			assert.strictEqual(error.snapshot.deleted, false)
			return true
		})

		assert.strictEqual(backend.count('deleteThread'), 2)
		assert.strictEqual(backend.count('read'), 3)
		assert.strictEqual(backend.exists, true)
		assert.deepStrictEqual(recordTexts(backend.records), ['a', 'external-1', 'external-2'])
		assert.strictEqual(backend.revision, 3)
		assert.strictEqual(controller.snapshot().deleted, false)
		assert.deepStrictEqual(texts(controller.snapshot()), ['a', 'external-1', 'external-2'])
		assert.strictEqual(controller.snapshot().revision, backend.revision)
	})

	test('a replaceAll conflict leaves every byte untouched and publishes the authoritative state', async () => {
		const backend = new FakeThreadBackend([rec(0, 'a')])
		const controller = new ThreadMessageController('t', backend)
		await controller.ensureLoaded()
		backend.externalAppend([rec(1, 'external')])
		const bytes = backend.bytes()
		const revision = backend.revision

		await assert.rejects(controller.replaceAll([msg('x')]), (error: unknown) => {
			assert.ok(error instanceof ThreadMessageConflictError)
			assert.deepStrictEqual(texts(error.snapshot), ['a', 'external'])
			assert.deepStrictEqual(error.snapshot.indices, [0, 1])
			assert.strictEqual(error.snapshot.revision, revision)
			return true
		})

		assert.strictEqual(backend.bytes(), bytes)
		assert.strictEqual(backend.revision, revision)
		assert.strictEqual(backend.count('writeAll'), 1)
		assert.deepStrictEqual(texts(controller.snapshot()), ['a', 'external'])
		assert.strictEqual(controller.snapshot().revision, revision)

		const retried = await controller.replaceAll([msg('x')])
		assert.deepStrictEqual(texts(retried), ['x'])
		assert.strictEqual(retried.revision, backend.revision)
	})
})
