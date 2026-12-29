/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import assert from 'assert';
import { mergeMessageWindows } from '../messageWindow.js';

// The resident window is the live copy of the conversation. An earlier log read must
// fill in the prefix without overwriting messages that arrived, or resurrecting ones
// that were removed, while that read was in flight.

suite('MessageWindow', () => {

	test('an earlier snapshot fills the prefix while the resident suffix wins', () => {
		const snapshot = ['a', 'b', 'c', 'd'];
		const resident = ['c2', 'd2'];
		assert.deepStrictEqual(mergeMessageWindows(snapshot, 0, resident, 2), ['a', 'b', 'c2', 'd2']);
	});

	test('a snapshot that ends at the resident boundary still yields the prefix', () => {
		assert.deepStrictEqual(mergeMessageWindows(['a', 'b'], 0, ['c2', 'd2'], 2), ['a', 'b', 'c2', 'd2']);
	});

	test('snapshot records after the resident window are discarded with it', () => {
		assert.deepStrictEqual(mergeMessageWindows(['a', 'b', 'c', 'd', 'e'], 0, ['c2'], 2), ['a', 'b', 'c2']);
	});

	test('an empty resident window leaves the snapshot untouched', () => {
		assert.deepStrictEqual(mergeMessageWindows(['a', 'b'], 0, [], 2), ['a', 'b']);
	});

	test('the inputs are not mutated', () => {
		const snapshot = ['a', 'b', 'c'];
		const resident = ['c2'];
		const merged = mergeMessageWindows(snapshot, 0, resident, 2);
		merged[0] = 'changed';
		assert.deepStrictEqual(snapshot, ['a', 'b', 'c']);
		assert.deepStrictEqual(resident, ['c2']);
	});
});
