/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// The sidebar does not need the whole transcript to show the end of a long chat.
// This module turns a controller snapshot into the bounded UI window: the newest
// `initialCount` messages on first open, then an older prefix as the reader pages
// up. It is pure so the tail/older arithmetic can be tested without a window.

import type { ChatMessage } from './chatThreadServiceTypes.js';
import type { ThreadMessageSnapshot } from './threadMessageController.js';

/** Messages present in a newly opened long thread before the reader pages up. */
export const THREAD_MESSAGE_WINDOW_INITIAL_MESSAGES = 50
/** Older messages added by one paging request. */
export const THREAD_MESSAGE_WINDOW_PAGE_SIZE = 50

export type ThreadMessageWindow = {
	/** The slice of the controller's resident messages the transcript may show. */
	messages: ChatMessage[]
	/** Durable global indices, parallel to `messages`. */
	indices: number[]
	/** True when more history exists before the window, resident or on disk. */
	hasOlder: boolean
	/** True while this thread has an older-page read in flight. */
	loadingOlder: boolean
	/** True when this window itself holds the whole conversation (not just a tail of it). */
	complete: boolean
	/** Global index the next appended message will receive, when known. */
	nextIndex?: number
}

type WindowSource = Pick<ThreadMessageSnapshot,
	'messages' | 'indices' | 'windowStart' | 'complete' | 'loaded'> & { nextIndex?: number }

/** The start index for the newest `count` messages in a snapshot. */
export function tailWindowStart(indices: readonly number[], count: number = THREAD_MESSAGE_WINDOW_INITIAL_MESSAGES): number {
	if (indices.length === 0) return 0
	const startPosition = Math.max(0, indices.length - Math.max(1, count))
	return indices[startPosition]
}

/** Where the next older page should begin reading, based on the first visible message. */
export function olderWindowTarget(windowIndices: readonly number[], pageSize: number = THREAD_MESSAGE_WINDOW_PAGE_SIZE): number | undefined {
	if (windowIndices.length === 0) return undefined
	return Math.max(0, windowIndices[0] - Math.max(1, pageSize))
}

/**
 * Cut the visible transcript from a controller snapshot.
 *
 * `startIndex` is a lower bound: a message at that global index or above is shown.
 * When the requested start is past the snapshot's end (for example an edit removed
 * the old tail), the window resets to the newest messages rather than becoming empty.
 * The controller can hold more messages than the UI window; `hasOlder` also accounts
 * for history the controller has not loaded yet.
 */
export function computeThreadMessageWindow(
	snapshot: WindowSource,
	startIndex: number,
	loadingOlder: boolean = false,
	initialCount: number = THREAD_MESSAGE_WINDOW_INITIAL_MESSAGES,
): ThreadMessageWindow {
	if (!snapshot.loaded || snapshot.indices.length === 0) {
		const nextIndex = snapshot.nextIndex
		const hasOlder = snapshot.loaded
			? !snapshot.complete && snapshot.windowStart > 0
			: false
		return {
			messages: [],
			indices: [],
			hasOlder,
			loadingOlder,
			complete: snapshot.complete && !hasOlder,
			...(nextIndex !== undefined ? { nextIndex } : {}),
		}
	}

	let effectiveStart = startIndex
	let position = lowerBound(snapshot.indices, effectiveStart)
	if (position >= snapshot.indices.length) {
		effectiveStart = tailWindowStart(snapshot.indices, initialCount)
		position = lowerBound(snapshot.indices, effectiveStart)
	}

	const indices = snapshot.indices.slice(position)
	const messages = snapshot.messages.slice(position)
	const lastIndex = indices[indices.length - 1]
	const nextIndex = snapshot.nextIndex ?? (lastIndex !== undefined ? lastIndex + 1 : undefined)
	return {
		messages,
		indices,
		hasOlder: position > 0 || (!snapshot.complete && snapshot.windowStart > 0),
		loadingOlder,
		complete: snapshot.complete && position === 0,
		...(nextIndex !== undefined ? { nextIndex } : {}),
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
