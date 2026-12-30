/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import type { ChatMessage } from '../chatThreadServiceTypes.js';
import { computeThreadMessageWindow, olderWindowTarget, tailWindowStart, THREAD_MESSAGE_WINDOW_INITIAL_MESSAGES, THREAD_MESSAGE_WINDOW_PAGE_SIZE } from '../threadMessageWindow.js';
import type { ThreadMessageSnapshot } from '../threadMessageController.js';

suite('ThreadMessageWindow', () => {
	const message = (index: number): ChatMessage => ({
		role: 'assistant',
		displayContent: `m${index}`,
		reasoning: '',
		anthropicReasoning: null,
	})

	const snapshot = (indices: number[], extra: Partial<ThreadMessageSnapshot> = {}): ThreadMessageSnapshot => ({
		threadId: 't',
		messages: indices.map(message),
		indices,
		windowStart: indices[0] ?? 0,
		nextIndex: indices.length > 0 ? indices[indices.length - 1] + 1 : 0,
		loaded: true,
		complete: false,
		maxIndexKnown: true,
		exists: true,
		deleted: false,
		revision: 1,
		version: 1,
		...extra,
	})

	test('a new window owns only the newest messages and knows older history exists', () => {
		const indices = Array.from({ length: 120 }, (_, i) => i)
		const source = snapshot(indices)
		const start = tailWindowStart(indices)

		assert.strictEqual(THREAD_MESSAGE_WINDOW_INITIAL_MESSAGES, 50)
		assert.strictEqual(start, 70)
		const window = computeThreadMessageWindow(source, start)
		assert.deepStrictEqual(window.indices, indices.slice(70))
		assert.deepStrictEqual(window.messages.map(m => m.role === 'assistant' ? m.displayContent : ''), indices.slice(70).map(i => `m${i}`))
		assert.strictEqual(window.hasOlder, true)
		assert.strictEqual(window.complete, false)
		assert.strictEqual(window.nextIndex, 120)
	})

	test('a complete snapshot from zero has no older page', () => {
		const window = computeThreadMessageWindow(snapshot([0, 1, 2], { complete: true, windowStart: 0 }), 0)
		assert.deepStrictEqual(window.indices, [0, 1, 2])
		assert.strictEqual(window.hasOlder, false)
		assert.strictEqual(window.complete, true)
	})

	test('a complete resident snapshot does not make a tail window look complete', () => {
		const indices = Array.from({ length: 100 }, (_, i) => i)
		const source = snapshot(indices, { complete: true, windowStart: 0 })
		const tail = computeThreadMessageWindow(source, 70)
		assert.deepStrictEqual(tail.indices, indices.slice(70))
		assert.strictEqual(tail.hasOlder, true)
		assert.strictEqual(tail.complete, false, 'a tail of complete resident history must not claim a total message count')

		const full = computeThreadMessageWindow(source, 0)
		assert.strictEqual(full.hasOlder, false)
		assert.strictEqual(full.complete, true)
	})

	test('older pages move the lower bound backwards over durable indices', () => {
		const indices = [0, 1, 2, 3, 4, 5]
		const target = olderWindowTarget(indices.slice(3), 2)
		assert.strictEqual(target, 1)
		const window = computeThreadMessageWindow(snapshot(indices), target)
		assert.deepStrictEqual(window.indices, [1, 2, 3, 4, 5])
		assert.strictEqual(window.hasOlder, true)
		assert.strictEqual(olderWindowTarget(window.indices, 2), 0)
	})

	test('the page arithmetic defaults to the same page size as the initial window', () => {
		assert.strictEqual(THREAD_MESSAGE_WINDOW_PAGE_SIZE, 50)
		assert.strictEqual(olderWindowTarget([100], THREAD_MESSAGE_WINDOW_PAGE_SIZE), 50)
		assert.strictEqual(olderWindowTarget([10, 20, 30]), 0)
		assert.strictEqual(olderWindowTarget([]), undefined)
	})

	test('a lower bound past the snapshot resets to the newest messages after a destructive edit', () => {
		const window = computeThreadMessageWindow(snapshot([0, 1, 2, 3, 4]), 99, false, 2)
		assert.deepStrictEqual(window.indices, [3, 4])
		assert.strictEqual(window.hasOlder, true)
	})

	test('a partial controller tail can still be paged when no resident record is below the bound', () => {
		const source = snapshot([90, 91, 92], { windowStart: 90, complete: false })
		const window = computeThreadMessageWindow(source, 90)
		assert.deepStrictEqual(window.indices, [90, 91, 92])
		assert.strictEqual(window.hasOlder, true)
	})

	test('a controller that has loaded the start but not the whole log has no older page', () => {
		const source = snapshot([0, 1, 2], { windowStart: 0, complete: false })
		const window = computeThreadMessageWindow(source, 0)
		assert.deepStrictEqual(window.indices, [0, 1, 2])
		assert.strictEqual(window.hasOlder, false)
		assert.strictEqual(window.complete, false)
		assert.strictEqual(window.nextIndex, 3)
	})

	test('a stream can compute the next global index even when the controller cannot prove the maximum', () => {
		const source = snapshot([90, 91], { windowStart: 90, complete: false, nextIndex: undefined, maxIndexKnown: false })
		const window = computeThreadMessageWindow(source, 90)
		assert.strictEqual(window.nextIndex, 92)
	})

	test('an unloaded snapshot publishes no messages and no older request', () => {
		const window = computeThreadMessageWindow({
			messages: [], indices: [], windowStart: 0, complete: false, loaded: false,
		}, 0, true)
		assert.deepStrictEqual(window.messages, [])
		assert.deepStrictEqual(window.indices, [])
		assert.strictEqual(window.hasOlder, false)
		assert.strictEqual(window.loadingOlder, true)
		assert.strictEqual(window.complete, false)
	})

	test('loading state rides with the computed window', () => {
		const window = computeThreadMessageWindow(snapshot([70, 71]), 70, true)
		assert.strictEqual(window.loadingOlder, true)
	})
})
