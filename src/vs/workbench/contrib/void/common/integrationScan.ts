/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Which thread writes can add external-chat events.
//
// A bound thread's stream state ticks while the model streams, but those ticks do not
// touch its messages. The integration service's message scans (user echo, tool status)
// read only messages, and for a long-lived bound thread re-walking history on every
// tick is the cost this gate removes.
//
// The gate compares the messages array by reference. Every message write in
// ChatThreadService replaces the array — `_addMessageToThread` appends to a copy and
// `_editMessageInThread` rebuilds the next array — while stream ticks leave the
// reference alone. Length and last-message identity are not enough: a tool transition
// edits one row in place and can leave both unchanged (a non-last row in a parallel
// batch, for example), so a gate built on them misses exactly those transitions.
// Callers keep scanning from the bind floor and dedupe with their phase and approval
// maps, so no advancing cursor can step over a row that is edited after it was first
// seen.

export const integrationMessagesChanged = (
	lastScanned: readonly unknown[] | undefined,
	messages: readonly unknown[],
): boolean => messages !== lastScanned
