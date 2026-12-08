/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import assert from 'assert';
import {
	isWakeMessage,
	wakeMessageOf,
	wakeRuleFired,
	WakeChildView,
	wakeRuleLineOf,
	wakesVolatileBlockOf,
} from '../wakeRules.js';

// What a wake rule means.
//
// The failure these guard is a manager resuming at the wrong time or with the wrong
// evidence: a rule that fires while a child it watches is still working spends a turn on
// half an answer, and a rule that never fires leaves a pipeline stopped until the user
// speaks. Both are silent — nothing throws, the turn just happens or does not.

const child = (alias: string, status: WakeChildView['status'], summary = ''): WakeChildView =>
	({ alias, childThreadId: `id-${alias}`, status, summary })

const NOW = 1_000_000

suite('WakeRules', () => {

	test('all fires only when every watched child has settled', () => {
		const rule = { mode: 'all' as const, deadlineAt: null }
		assert.deepStrictEqual(wakeRuleFired(rule, [child('a', 'done'), child('b', 'running')], NOW), { fired: false, deadline: false })
		assert.deepStrictEqual(wakeRuleFired(rule, [child('a', 'done'), child('b', 'error')], NOW), { fired: true, deadline: false })
	})

	test('any and first fire on one settled child, and a running one does not', () => {
		for (const mode of ['any', 'first'] as const) {
			const rule = { mode, deadlineAt: null }
			assert.deepStrictEqual(wakeRuleFired(rule, [child('a', 'running')], NOW), { fired: false, deadline: false }, mode)
			assert.deepStrictEqual(wakeRuleFired(rule, [child('a', 'running'), child('b', 'done')], NOW), { fired: true, deadline: false }, mode)
		}
	})

	test('a deadline fires with a child still running, and loses to a child that settled first', () => {
		const rule = { mode: 'all' as const, deadlineAt: NOW }
		assert.deepStrictEqual(
			wakeRuleFired(rule, [child('a', 'done'), child('b', 'running')], NOW),
			{ fired: true, deadline: true },
			'a deadline is the escape for work that has not finished',
		)
		assert.deepStrictEqual(
			wakeRuleFired(rule, [child('a', 'done'), child('b', 'done')], NOW),
			{ fired: true, deadline: false },
			'the deadline reports absence; there is none when the children finished',
		)
		// Control: before the deadline, and with nothing settled, it must not fire early.
		assert.deepStrictEqual(wakeRuleFired({ mode: 'all', deadlineAt: NOW + 1 }, [child('a', 'running')], NOW), { fired: false, deadline: false })
	})

	test('a report is attached only for a settled child, and never under status_only', () => {
		const entry = {
			wakeId: 'ac',
			mode: 'all' as const,
			attach: 'reports' as const,
			deadline: false,
			children: [child('a', 'done', 'found the bug'), child('b', 'running')],
		}
		const text = wakeMessageOf([entry])
		assert.match(text, /^<wake rule="ac" mode="all" attach="reports">/)
		assert.match(text, /a: done\n<report>\nfound the bug\n<\/report>/, 'the settled report must cross back verbatim')
		assert.match(text, /b: running/, 'a running child is named without a report')
		assert.ok(!/b: running\n<report>/.test(text), 'a running child has no report to attach')

		const statusOnly = wakeMessageOf([{ ...entry, attach: 'status_only', deadline: true }])
		assert.ok(!statusOnly.includes('<report>'), `status_only leaked a report: ${statusOnly}`)
		assert.match(statusOnly, /deadline="fired"/, 'a deadline firing says so')
	})

	test('two rules satisfied by one batch arrive as two blocks in one message', () => {
		const text = wakeMessageOf([
			{ wakeId: 'ac', mode: 'all', attach: 'reports', deadline: false, children: [child('a', 'done')] },
			{ wakeId: 'watch', mode: 'any', attach: 'status_only', deadline: false, children: [child('b', 'error')] },
		])
		assert.strictEqual((text.match(/<wake /g) ?? []).length, 2, 'both rules must be named in the one turn')
		assert.match(text, /rule="ac"/)
		assert.match(text, /rule="watch"/)
	})

	test('a wake message is recognisable, and ordinary prose is not', () => {
		assert.strictEqual(isWakeMessage(wakeMessageOf([{ wakeId: 'x', mode: 'all', attach: 'reports', deadline: false, children: [child('a', 'done')] }])), true)
		assert.strictEqual(isWakeMessage('  <wake rule="x">'), true)
		assert.strictEqual(isWakeMessage('the wake rules I armed are in the context'), false)
		assert.strictEqual(isWakeMessage(''), false)
	})

	test('the volatile block lists armed rules, and is absent when there is nothing to wait for', () => {
		assert.strictEqual(wakesVolatileBlockOf([], NOW, false), null, 'a thread with no rules must not carry an empty block')
		const view = {
			wakeId: 'ac',
			mode: 'all' as const,
			attach: 'reports' as const,
			watching: [child('a', 'done'), child('b', 'running')],
			armedAt: NOW - 120_000,
			deadlineAt: NOW + 780_000,
		}
		const block = wakesVolatileBlockOf([view], NOW, false)
		assert.ok(block)
		assert.match(block, /^<wakes>/)
		assert.match(block, /ac: fires when all of a, b settle/)
		assert.match(block, /deadline in 13m/)
		assert.match(block, /a \(done\)/)
		assert.ok(wakeRuleLineOf(view, NOW).includes('armed 2m ago'))

		const spent = wakesVolatileBlockOf([], NOW, true)
		assert.ok(spent && spent.includes('budget'), 'an exhausted budget must be stated, not silent')
	})
})
