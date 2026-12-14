/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache Source Code License. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// The delegation options block: what `run_subagent` will accept, rendered for the
// prompt so the agent does not learn the model, level and role list by failing.
//
//   npm run test-node

import assert from 'assert';
import { formatDelegationOptions } from '../delegationOptions.js';

suite('DelegationOptions', () => {

	test('a model with levels lists them and the default', () => {
		const out = formatDelegationOptions([{ id: 'openai/gpt-5', levels: ['low', 'high'], defaultLevel: 'high' }], []);
		assert.ok(out.includes('DELEGATION OPTIONS'), out);
		assert.ok(out.includes('- openai/gpt-5 — reasoning_effort: low, high (default: high)'), out)
	})

	test('a model without levels says not to pass the argument', () => {
		const out = formatDelegationOptions([{ id: 'ollama/qwen', levels: [] }], []);
		assert.ok(out.includes('no reasoning levels: do not pass reasoning_effort'), out)
	})

	test('the chat\'s current model is marked', () => {
		const out = formatDelegationOptions([
			{ id: 'a/one', levels: [], isDefault: true },
			{ id: 'b/two', levels: [] },
		], []);
		assert.ok(out.includes('- a/one (the chat\'s current model)'), out)
		// Exactly one line carries the mark.
		assert.strictEqual(out.split('the chat\'s current model').length - 1, 1)
	})

	test('roles carry their description when they have one and sort by name', () => {
		const out = formatDelegationOptions([], [
			{ name: 'tutor', description: '' },
			{ name: 'reviewer', description: 'Reviews changes' },
		]);
		assert.ok(out.includes('Roles (pass `role` as the name'), out)
		assert.ok(out.includes('- reviewer: Reviews changes'), out)
		assert.ok(out.includes('- tutor'), out)
		assert.ok(out.indexOf('- reviewer') < out.indexOf('- tutor'), 'roles must be sorted, not in discovery order')
	})

	test('nothing to delegate to renders as nothing', () => {
		assert.strictEqual(formatDelegationOptions([], []), '')
	})

	test('empty lists still tell the agent what to do', () => {
		const noModels = formatDelegationOptions([], [{ name: 'reviewer', description: '' }]);
		assert.ok(noModels.includes('Models: none are configured'), noModels)
		const noRoles = formatDelegationOptions([{ id: 'a/b', levels: [] }], []);
		assert.ok(noRoles.includes('Roles: none are defined'), noRoles)
	})

	test('two renders of the same settings are byte-identical', () => {
		const models = [{ id: 'b/two', levels: ['x'] }, { id: 'a/one', levels: [] }];
		const roles = [{ name: 'z', description: '' }, { name: 'a', description: 'first' }];
		assert.strictEqual(formatDelegationOptions(models, roles), formatDelegationOptions([...models].reverse(), [...roles]));
	})
});
