/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import assert from 'assert';
import { integrationMessagesChanged, integrationScanFloors } from '../integrationScan.js';

// The gate between a bound thread's stream ticks and its external-chat message scans.
// It has to be exact in both directions: a false positive stays correct but pays a
// history walk, while a false negative silently drops a tool or user update from the
// external conversation.

suite('IntegrationMessages', () => {

	test('a stream tick that leaves the messages array alone does not rescan', () => {
		const messages = [{ role: 'assistant', content: 'still streaming' }];
		assert.strictEqual(integrationMessagesChanged(messages, messages), false);
	});

	test('the first scan of a thread runs', () => {
		const messages = [{ role: 'user', content: 'first' }];
		assert.strictEqual(integrationMessagesChanged(undefined, messages), true);
	});

	test('an in-place edit below the end is scanned even when length and last row are unchanged', () => {
		// The shape a tool batch takes: the changed tool row is followed by another
		// pending row, so the array length and the last element's identity both stay
		// the same. A length/last-identity gate would skip this update.
		const last = { role: 'tool', id: 'later', type: 'tool_request' };
		const before = [{ role: 'tool', id: 'first', type: 'running_now' }, last];
		const after = [{ role: 'tool', id: 'first', type: 'success' }, last];
		assert.strictEqual(after.length, before.length);
		assert.strictEqual(after[after.length - 1], before[before.length - 1]);
		assert.strictEqual(integrationMessagesChanged(before, after), true);
	});

	test('an appended message is scanned', () => {
		const before = [{ role: 'user', content: 'one' }];
		const after = [...before, { role: 'assistant', content: 'two' }];
		assert.strictEqual(integrationMessagesChanged(before, after), true);
	});

	test('a full-history floor is the last user and the user before it', () => {
		const messages = [
			{ role: 'user', id: 'u0' }, { role: 'assistant', id: 'a1' },
			{ role: 'user', id: 'u2' }, { role: 'assistant', id: 'a3' },
			{ role: 'user', id: 'u4' }, { role: 'assistant', id: 'a5' },
		];
		assert.deepStrictEqual(integrationScanFloors(messages, 0), { scanStartIdx: 4, lastEchoedUserIdx: 2 });
	});

	test('a suffix records absolute indices, including the previous visible user', () => {
		const suffix = [
			{ role: 'user', id: 'u2' }, { role: 'assistant', id: 'a3' },
			{ role: 'user', id: 'u4' }, { role: 'assistant', id: 'a5' },
		];
		assert.deepStrictEqual(integrationScanFloors(suffix, 2), { scanStartIdx: 4, lastEchoedUserIdx: 2 });
	});

	test('a suffix whose previous user is behind the window starts just before the trigger', () => {
		const suffix = [{ role: 'user', id: 'u4' }, { role: 'assistant', id: 'a5' }];
		assert.deepStrictEqual(integrationScanFloors(suffix, 4), { scanStartIdx: 4, lastEchoedUserIdx: 3 });
	});

	test('no user message means there is no floor yet', () => {
		assert.strictEqual(integrationScanFloors([{ role: 'assistant' }, { role: 'tool' }], 3), undefined);
	});
});
