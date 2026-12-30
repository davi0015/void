/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// The one owner of a thread's messages in this window.
//
// Before this, the message array in `ChatThreadService` and the file owned by
// `ThreadStoreChannel` were separate pieces of state with a set of rules between them:
// last-record-wins folding here, revision checks there, window merging at the call
// sites. Every new read or write path had to remember all of them. The controller
// replaces that protocol with one serialized object per thread:
//
//   * reads fold records and replace a versioned window, never a partial prefix;
//   * a mutation waits for the backend's acknowledgement and only then changes the
//     resident messages and bumps the version;
//   * a stale expected revision reloads the authoritative state instead of letting a
//     stale renderer write over another window's work.
//
// The backend is deliberately small: it only knows how to load records and perform
// whole-file or append operations. It never decides what stays in memory.

import { ChatMessage } from './chatThreadServiceTypes.js';
import { foldRecords } from './threadLog.js';
import {
	ThreadStoreConflict, ThreadStoreRevision,
} from './threadStoreTypes.js';

export type ThreadMessageRecord = { i: number, m: ChatMessage }

export type ThreadMessageReadRequest =
	| { kind: 'all' }
	| { kind: 'fromIndex', fromIndex: number }
	| { kind: 'tail', minimumMessages: number, maxBytes?: number }

export type ThreadMessageLoadResult = {
	exists: boolean
	/** Raw records in file order. Duplicates are expected; folding is the controller's job. */
	records: ThreadMessageRecord[]
	revision: ThreadStoreRevision
	/**
	 * True when this load covered every record from the beginning of the thread through
	 * the snapshot end. A suffix load and an early tail stop are not complete.
	 */
	complete: boolean
	/** Optional override; only tail/partial reads need it. */
	maxIndexKnown?: boolean
	malformedLines?: number
	/** Backend-specific value carried along with the load (used by the legacy loader). */
	context?: unknown
}

export type ThreadMessageAppendResult = ThreadStoreConflict | {
	records: number
	revision: ThreadStoreRevision
	conflict?: undefined
}
export type ThreadMessageWriteResult = ThreadStoreConflict | {
	records: number
	revision: ThreadStoreRevision
	conflict?: undefined
}

/**
 * Persistent operations behind a controller. Every method works on one already-validated
 * thread id; the controller holds that id and never exposes a path or an offset.
 */
export interface ThreadMessageBackend {
	read(threadId: string, request: ThreadMessageReadRequest): Promise<ThreadMessageLoadResult>
	append(threadId: string, records: ThreadMessageRecord[], expectedRevision?: ThreadStoreRevision): Promise<ThreadMessageAppendResult>
	writeAll(threadId: string, messages: ChatMessage[], expectedRevision?: ThreadStoreRevision): Promise<ThreadMessageWriteResult>
	truncateFrom(threadId: string, boundary: number, expectedRevision?: ThreadStoreRevision): Promise<ThreadMessageWriteResult>
	replaceFrom(threadId: string, boundary: number, messages: ChatMessage[], expectedRevision?: ThreadStoreRevision): Promise<ThreadMessageWriteResult>
	deleteThread(threadId: string, expectedRevision?: ThreadStoreRevision): Promise<ThreadStoreConflict | { revision: ThreadStoreRevision, conflict?: undefined }>
}

export type ThreadMessageDiagnostics = {
	duplicateCount: number
	gapIndices: number[]
	malformedLines: number
}

export type ThreadMessageSnapshot = {
	threadId: string
	messages: readonly ChatMessage[]
	/** Parallel to `messages`; these are durable global indices, not array positions. */
	indices: readonly number[]
	/** Smallest global index this window was loaded from. */
	windowStart: number
	/** Undefined when a partial tail read cannot yet prove the highest message. */
	nextIndex: number | undefined
	loaded: boolean
	/** All records from the beginning through the snapshot end are represented. */
	complete: boolean
	maxIndexKnown: boolean
	exists: boolean
	deleted: boolean
	revision: ThreadStoreRevision
	/** Bumped on every committed load, mutation, eviction or delete. */
	version: number
	context?: unknown
	diagnostics?: ThreadMessageDiagnostics
}

/** A write lost to another writer. The snapshot is already the reloaded authoritative state. */
export class ThreadMessageConflictError extends Error {
	constructor(public readonly snapshot: ThreadMessageSnapshot) {
		super(`Thread ${snapshot.threadId}: messages changed in another window`)
		this.name = 'ThreadMessageConflictError'
	}
}

type MutableState = {
	messages: ChatMessage[]
	indices: number[]
	windowStart: number
	complete: boolean
	maxIndexKnown: boolean
	loaded: boolean
	exists: boolean
	deleted: boolean
	revision: ThreadStoreRevision
	version: number
	context?: unknown
	diagnostics?: ThreadMessageDiagnostics
}

export class ThreadMessageController {
	private _state: MutableState
	/** Operations run strictly in call order, including reads and deletes. */
	private _queue: Promise<unknown> = Promise.resolve()

	constructor(
		readonly threadId: string,
		private readonly _backend: ThreadMessageBackend,
		options?: { empty?: boolean },
	) {
		this._state = {
			messages: [],
			indices: [],
			windowStart: 0,
			complete: options?.empty === true,
			maxIndexKnown: options?.empty === true,
			loaded: options?.empty === true,
			exists: false,
			deleted: false,
			revision: 0,
			version: options?.empty === true ? 1 : 0,
		}
	}

	snapshot(): ThreadMessageSnapshot {
		const state = this._state
		const maxIndex = state.indices.length > 0 ? state.indices[state.indices.length - 1] : -1
		return {
			threadId: this.threadId,
			messages: state.messages,
			indices: state.indices,
			windowStart: state.windowStart,
			nextIndex: state.loaded && state.maxIndexKnown ? maxIndex + 1 : undefined,
			loaded: state.loaded,
			complete: state.complete,
			maxIndexKnown: state.maxIndexKnown,
			exists: state.exists,
			deleted: state.deleted,
			revision: state.revision,
			version: state.version,
			...(state.context !== undefined ? { context: state.context } : {}),
			...(state.diagnostics !== undefined ? { diagnostics: state.diagnostics } : {}),
		}
	}

	/** Array position in the resident window → durable message index. */
	globalIndexAt(position: number): number | undefined {
		return this._state.indices[position]
	}

	/** Durable message index → array position in the resident window. */
	positionOfIndex(index: number): number | undefined {
		const found = lowerBound(this._state.indices, index)
		return found < this._state.indices.length && this._state.indices[found] === index ? found : undefined
	}

	/** Load every record from the start, or a suffix beginning at `fromIndex`. */
	ensureLoaded(fromIndex: number = 0): Promise<ThreadMessageSnapshot> {
		validateIndex(fromIndex, 'fromIndex')
		return this._enqueue(async () => {
			await this._ensureLoadedInternal(fromIndex)
			return this.snapshot()
		})
	}

	/**
	 * Load the newest records by reading backward from the end of the file. The window
	 * is a suffix of the file, not a promise about the highest message indices: a
	 * superseding record for an older message can sit after the newest message. The
	 * controller keeps the raw winning indices and reports `maxIndexKnown` honestly.
	 */
	loadTail(minimumMessages: number = 20, maxBytes?: number): Promise<ThreadMessageSnapshot> {
		if (!Number.isSafeInteger(minimumMessages) || minimumMessages < 1) {
			throw new Error('ThreadMessageController: minimumMessages must be a positive integer')
		}
		return this._enqueue(async () => {
			this._assertNotDeleted()
			if (this._state.loaded && this._state.complete && this._state.maxIndexKnown) return this.snapshot()
			await this._loadInternal({ kind: 'tail', minimumMessages, ...(maxBytes !== undefined ? { maxBytes } : {}) })
			return this.snapshot()
		})
	}

	/** Force a read from the beginning, discarding the resident window if it fails? No: replace only after success. */
	reload(): Promise<ThreadMessageSnapshot> {
		return this._enqueue(async () => {
			this._assertNotDeleted()
			await this._loadInternal({ kind: 'all' })
			return this.snapshot()
		})
	}

	append(message: ChatMessage): Promise<ThreadMessageSnapshot> {
		return this._enqueue(() => this._appendInternal([message]))
	}

	appendMany(messages: readonly ChatMessage[]): Promise<ThreadMessageSnapshot> {
		if (!Array.isArray(messages)) throw new Error('ThreadMessageController: appendMany needs an array')
		return this._enqueue(() => this._appendInternal([...messages]))
	}

	/** Replace the record at a global index; an index equal to nextIndex appends. */
	replaceAt(index: number, message: ChatMessage): Promise<ThreadMessageSnapshot> {
		validateIndex(index, 'index')
		return this._enqueue(async () => {
			await this._ensureReplaceableIndexInternal(index)
			return this._writeRecordInternal(index, message)
		})
	}

	/** Compute a replacement from the authoritative current message inside the queue. */
	updateAt(index: number, updater: (current: ChatMessage) => ChatMessage): Promise<ThreadMessageSnapshot> {
		validateIndex(index, 'index')
		return this._enqueue(async () => {
			await this._ensureReplaceableIndexInternal(index)
			const position = this.positionOfIndex(index)
			if (position === undefined) return this.snapshot()
			const current = this._state.messages[position]
			const next = updater(current)
			if (next === current) return this.snapshot()
			return this._writeRecordInternal(index, next)
		})
	}

	/**
	 * Find the last matching resident message and replace it; absent a match, append the
	 * fallback when one is supplied. This is the tool-row transition: it is one queued
	 * transaction, so two concurrent callers cannot both append the same id.
	 */
	updateLast(
		predicate: (message: ChatMessage) => boolean,
		updater: (current: ChatMessage) => ChatMessage,
		fallback?: ChatMessage,
	): Promise<ThreadMessageSnapshot> {
		return this._enqueue(async () => {
			this._assertNotDeleted()
			if (!(this._state.loaded && this._state.complete && this._state.maxIndexKnown)) {
				await this._loadInternal({ kind: 'all' })
			}
			for (let position = this._state.messages.length - 1; position >= 0; position--) {
				const current = this._state.messages[position]
				if (!predicate(current)) continue
				const next = updater(current)
				if (next === current) return this.snapshot()
				return this._writeRecordInternal(this._state.indices[position], next)
			}
			if (fallback) return this._appendInternal([fallback])
			return this.snapshot()
		})
	}

	/**
	 * Atomically keep every winning record below `boundary` and write `messages` at
	 * consecutive indices from there. The backend performs the rewrite, so readers see
	 * the old log or the new log, never an empty gap between two calls.
	 */
	replaceFrom(boundary: number, messages: readonly ChatMessage[]): Promise<ThreadMessageSnapshot> {
		validateIndex(boundary, 'boundary')
		if (!Array.isArray(messages)) throw new Error('ThreadMessageController: replaceFrom needs an array')
		return this._enqueue(async () => {
			this._assertNotDeleted()
			await this._ensureLoadedInternal(0)
			if (boundary > this._maxIndex() + 1) {
				throw new Error(`ThreadMessageController: boundary ${boundary} leaves a gap in thread ${this.threadId}`)
			}
			const before = { ...this._state }
			const result = await this._backend.replaceFrom(this.threadId, boundary, [...messages], this._state.revision)
			if (result.conflict) {
				await this._reloadForConflictInternal(0)
				throw new ThreadMessageConflictError(this.snapshot())
			}
			try {
				this._commitReplaceFrom(boundary, messages, result.revision)
			}
			catch (error) {
				this._state = before
				throw error
			}
			return this.snapshot()
		})
	}

	/** Replace the entire log with sequential indices, as duplicate/import do. */
	replaceAll(messages: readonly ChatMessage[]): Promise<ThreadMessageSnapshot> {
		if (!Array.isArray(messages)) throw new Error('ThreadMessageController: replaceAll needs an array')
		return this._enqueue(async () => {
			this._assertNotDeleted()
			await this._ensureLoadedInternal(0)
			const result = await this._backend.writeAll(this.threadId, [...messages], this._state.revision)
			if (result.conflict) {
				await this._reloadForConflictInternal(0)
				throw new ThreadMessageConflictError(this.snapshot())
			}
			const indices = messages.map((_, i) => i)
			this._state = {
				...this._state,
				messages: [...messages],
				indices,
				windowStart: 0,
				complete: true,
				maxIndexKnown: true,
				loaded: true,
				exists: true,
				deleted: false,
				revision: result.revision,
				version: this._state.version + 1,
				context: undefined,
				diagnostics: { duplicateCount: 0, gapIndices: [], malformedLines: 0 },
			}
			return this.snapshot()
		})
	}

	truncateFrom(boundary: number): Promise<ThreadMessageSnapshot> {
		validateIndex(boundary, 'boundary')
		return this._enqueue(async () => {
			this._assertNotDeleted()
			await this._ensureLoadedInternal(0)
			const result = await this._backend.truncateFrom(this.threadId, boundary, this._state.revision)
			if (result.conflict) {
				await this._reloadForConflictInternal(0)
				throw new ThreadMessageConflictError(this.snapshot())
			}
			const keep = lowerBound(this._state.indices, boundary)
			const messages = this._state.messages.slice(0, keep)
			const indices = this._state.indices.slice(0, keep)
			this._state = {
				...this._state,
				messages,
				indices,
				complete: true,
				maxIndexKnown: true,
				loaded: true,
				exists: this._state.exists || messages.length > 0,
				deleted: false,
				revision: result.revision,
				version: this._state.version + 1,
				diagnostics: { duplicateCount: 0, gapIndices: [], malformedLines: 0 },
			}
			return this.snapshot()
		})
	}

	/** Delete the persistent log (or keys). The controller becomes a tombstone. */
	delete(): Promise<ThreadMessageSnapshot> {
		return this._enqueue(async () => {
			if (this._state.deleted) return this.snapshot()
			let result = await this._backend.deleteThread(
				this.threadId,
				this._state.loaded ? this._state.revision : undefined,
			)
			if (result.conflict) {
				// Deletion is an explicit intent. Reconcile once after another writer
				// moved the revision, then delete the now-current log.
				const current = await this._backend.read(this.threadId, { kind: 'all' })
				this._applyLoadedForDiagnostic(current)
			result = await this._backend.deleteThread(this.threadId, current.revision)
			if (result.conflict) {
				const latest = await this._backend.read(this.threadId, { kind: 'all' })
				this._applyLoadedForDiagnostic(latest)
				throw new ThreadMessageConflictError(this.snapshot())
			}
			}
			this._state = {
				messages: [],
				indices: [],
				windowStart: 0,
				complete: false,
				maxIndexKnown: false,
				loaded: false,
				exists: false,
				deleted: true,
				revision: result.revision,
				version: this._state.version + 1,
			}
			return this.snapshot()
		})
	}

	/** Drop resident messages without touching storage; the next read reloads. */
	evict(): Promise<ThreadMessageSnapshot> {
		return this._enqueue(async () => {
			if (this._state.deleted) return this.snapshot()
			this._state = {
				...this._state,
				messages: [],
				indices: [],
				windowStart: 0,
				complete: false,
				maxIndexKnown: false,
				loaded: false,
				context: undefined,
				diagnostics: undefined,
				version: this._state.version + 1,
			}
			return this.snapshot()
		})
	}

	/** Wait for every queued operation to settle, including failures. */
	flush(): Promise<void> {
		return this._queue.then(() => undefined)
	}

	private _enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const run = this._queue.then(operation, operation)
		this._queue = run.then(() => undefined, () => undefined)
		return run
	}

	private _assertNotDeleted(): void {
		if (this._state.deleted) throw new Error(`ThreadMessageController: thread ${this.threadId} was deleted`)
	}

	private async _ensureLoadedInternal(fromIndex: number): Promise<void> {
		this._assertNotDeleted()
		if (fromIndex === 0) {
			if (this._state.loaded && this._state.complete && this._state.maxIndexKnown) return
			await this._loadInternal({ kind: 'all' })
			return
		}
		if (this._state.loaded && this._state.maxIndexKnown && this._state.windowStart <= fromIndex) return
		await this._loadInternal({ kind: 'fromIndex', fromIndex })
	}

	private async _ensureAppendReadyInternal(): Promise<void> {
		this._assertNotDeleted()
		if (!this._state.loaded || !this._state.maxIndexKnown) {
			await this._loadInternal({ kind: 'all' })
		}
	}

	private async _ensureReplaceableIndexInternal(index: number): Promise<void> {
		this._assertNotDeleted()
		if (!(this._state.loaded && this._state.maxIndexKnown && index >= this._state.windowStart)) {
			await this._loadInternal(index === 0 ? { kind: 'all' } : { kind: 'fromIndex', fromIndex: index })
			// A suffix with no record at or above the target cannot establish the
			// highest stored index. Fall back to the full log before deciding whether
			// the target is the immediate next index or a forbidden gap.
			if (!this._state.maxIndexKnown) await this._loadInternal({ kind: 'all' })
		}
		if (index > this._maxIndex() + 1) {
			throw new Error(`ThreadMessageController: index ${index} leaves a gap in thread ${this.threadId}`)
		}
	}

	private async _loadInternal(request: ThreadMessageReadRequest): Promise<void> {
		const result = await this._backend.read(this.threadId, request)
		const folded = foldRecords(result.records)
		const exists = result.exists
		const complete = !exists || result.complete
		const windowStart = !exists
			? 0
			: request.kind === 'all'
				? 0
				: request.kind === 'fromIndex'
					? request.fromIndex
					: complete
						? 0
						: (folded.indices[0] ?? 0)
		const maxIndexKnown = !exists
			? true
			: result.maxIndexKnown !== undefined
				? result.maxIndexKnown
				: request.kind === 'fromIndex' && request.fromIndex > 0
					? folded.indices.length > 0
					: true
		const gapIndices = folded.gapIndices.filter(i => i >= windowStart)
		this._state = {
			messages: folded.messages,
			indices: folded.indices,
			windowStart,
			complete,
			maxIndexKnown,
			loaded: true,
			exists,
			deleted: false,
			revision: result.revision,
			version: this._state.version + 1,
			...(result.context !== undefined ? { context: result.context } : {}),
			diagnostics: {
				duplicateCount: folded.duplicateCount,
				gapIndices,
				malformedLines: result.malformedLines ?? 0,
			},
		}
	}

	private async _appendInternal(messages: ChatMessage[]): Promise<ThreadMessageSnapshot> {
		this._assertNotDeleted()
		await this._ensureAppendReadyInternal()
		if (messages.length === 0) return this.snapshot()

		let indices = messages.map((_, offset) => this._maxIndex() + 1 + offset)
		let result = await this._backend.append(
			this.threadId,
			messages.map((m, offset) => ({ i: indices[offset], m })),
			this._state.revision,
		)
		if (result.conflict) {
			await this._reloadForConflictInternal(this._state.complete ? 0 : this._state.windowStart)
			if (!this._state.loaded || !this._state.maxIndexKnown) {
				await this._loadInternal({ kind: 'all' })
			}
			indices = messages.map((_, offset) => this._maxIndex() + 1 + offset)
			result = await this._backend.append(
				this.threadId,
				messages.map((m, offset) => ({ i: indices[offset], m })),
				this._state.revision,
			)
			if (result.conflict) {
				await this._loadInternal({ kind: 'all' })
				throw new ThreadMessageConflictError(this.snapshot())
			}
		}

		this._state = {
			...this._state,
			messages: [...this._state.messages, ...messages],
			indices: [...this._state.indices, ...indices],
			loaded: true,
			exists: true,
			revision: result.revision,
			version: this._state.version + 1,
			context: undefined,
		}
		return this.snapshot()
	}

	private async _writeRecordInternal(index: number, message: ChatMessage): Promise<ThreadMessageSnapshot> {
		let result = await this._backend.append(this.threadId, [{ i: index, m: message }], this._state.revision)
		if (result.conflict) {
			const current = await this._backend.read(this.threadId, { kind: 'all' })
			this._applyLoadedForDiagnostic(current)
			throw new ThreadMessageConflictError(this.snapshot())
		}
		const position = lowerBound(this._state.indices, index)
		const wasPresent = position < this._state.indices.length && this._state.indices[position] === index
		const messages = [...this._state.messages]
		const indices = [...this._state.indices]
		if (wasPresent) {
			messages[position] = message
		}
		else {
			messages.splice(position, 0, message)
			indices.splice(position, 0, index)
		}
		this._state = {
			...this._state,
			messages,
			indices,
			loaded: true,
			exists: true,
			maxIndexKnown: true,
			revision: result.revision,
			version: this._state.version + 1,
			context: undefined,
			// The append may have changed the highest index (when replacing at nextIndex).
			windowStart: this._state.windowStart,
			complete: this._state.complete,
			...(this._state.diagnostics ? {
				diagnostics: {
					...this._state.diagnostics,
					duplicateCount: this._state.diagnostics.duplicateCount + (wasPresent ? 1 : 0),
					gapIndices: wasPresent
						? this._state.diagnostics.gapIndices
						: this._state.diagnostics.gapIndices.filter(gap => gap !== index),
				},
			} : {}),
		}
		return this.snapshot()
	}

	private async _reloadForConflictInternal(fromIndex: number): Promise<void> {
		await this._loadInternal(fromIndex === 0 ? { kind: 'all' } : { kind: 'fromIndex', fromIndex })
	}

	private _applyLoadedForDiagnostic(load: ThreadMessageLoadResult): void {
		// A failed write must leave the caller with the state that actually exists on
		// disk. This mirrors `_loadInternal` without going back through the queue.
		const folded = foldRecords(load.records)
		const complete = !load.exists || load.complete
		this._state = {
			messages: folded.messages,
			indices: folded.indices,
			windowStart: 0,
			complete,
			maxIndexKnown: load.maxIndexKnown ?? true,
			loaded: true,
			exists: load.exists,
			deleted: false,
			revision: load.revision,
			version: this._state.version + 1,
			...(load.context !== undefined ? { context: load.context } : {}),
			diagnostics: {
				duplicateCount: folded.duplicateCount,
				gapIndices: folded.gapIndices,
				malformedLines: load.malformedLines ?? 0,
			},
		}
	}

	private _commitReplaceFrom(boundary: number, messages: readonly ChatMessage[], revision: ThreadStoreRevision): void {
		const keep = lowerBound(this._state.indices, boundary)
		const indices = this._state.indices.slice(0, keep)
		const keptMessages = this._state.messages.slice(0, keep)
		for (let n = 0; n < messages.length; n++) {
			indices.push(boundary + n)
			keptMessages.push(messages[n])
		}
		this._state = {
			...this._state,
			messages: keptMessages,
			indices,
			complete: true,
			maxIndexKnown: true,
			loaded: true,
			exists: true,
			deleted: false,
			revision,
			version: this._state.version + 1,
			context: undefined,
			diagnostics: { duplicateCount: 0, gapIndices: [], malformedLines: 0 },
		}
	}

	private _maxIndex(): number {
		return this._state.indices.length > 0 ? this._state.indices[this._state.indices.length - 1] : -1
	}
}

function validateIndex(value: number, name: string): void {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
		throw new Error(`ThreadMessageController: ${name} must be a non-negative integer`)
	}
}

function lowerBound(sorted: readonly number[], target: number): number {
	let low = 0
	let high = sorted.length
	while (low < high) {
		const mid = (low + high) >>> 1
		if (sorted[mid] < target) low = mid + 1
		else high = mid
	}
	return low
}
