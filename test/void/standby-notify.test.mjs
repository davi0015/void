/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// A thread on standby with a wake rule must send a desktop notification when the user
// is not on its tab: when the turn ends while another tab is current, or when the user
// switches away from a tab that is already on standby. A wake-driven turn still sends
// the ordinary completion notification when it finishes, after the rule has fired.
//
//   npm run test-void -- --only=standby-notify

import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import * as h from './harness.mjs'

before(() => h.preflight())

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

async function waitFor(fn, { tries = 150, ms = 100 } = {}) {
	let value
	for (let i = 0; i < tries; i++) {
		value = await fn()
		if (value) return value
		await sleep(ms)
	}
	return value
}

describe('standby notification', () => {

	test('a turn that leaves the orchestrator on standby notifies when another tab is current', async (t) => {
		await h.withScenario('standby-notify/standby-entry', async (s) => {
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, 'CHILD-HELD', { hang: true })

			const fixture = await s.page.evaluate(() => {
				const svc = globalThis.__voidChatThreadService
				const parentId = svc.state.currentThreadId
				const child = svc.startSubagent({ parentThreadId: parentId, toolCallId: 'call-standby-child', alias: 'standby-kid', task: 'TASK-STANDBY-CHILD' })

				globalThis.__voidNotificationLog = []
				const real = svc._nativeHostService
				svc._nativeHostService = {
					windowId: real?.windowId,
					showNotification: (n) => { globalThis.__voidNotificationLog.push({ id: n.id, title: n.title, body: n.body }) },
					dismissNotification: () => { },
					onNotificationAction: () => ({ dispose() { } }),
				}
				svc._shouldNotify = () => true
				return { parentId, childId: child.childThreadId, otherId: svc.createThread() }
			})
			assert.ok(await waitFor(() => s.page.evaluate(() => (globalThis.__voidPendingLLMRequests ?? []).some(o => JSON.stringify(o).includes('TASK-STANDBY-CHILD')))), 'fixture: the child never reached its held request')
			await s.page.evaluate(async (id) => { await globalThis.__voidChatThreadService.switchToThread(id) }, fixture.otherId)
			// Arm the rule after leaving the thread so the notification under test is the
			// one the *run ending* produces, not the one switching away from a standby tab
			// produces.
			await s.page.evaluate(({ pid, childId }) => {
				globalThis.__voidChatThreadService.addWakeRule({ parentThreadId: pid, watching: [childId], mode: 'all', attach: 'reports', wakeId: 'standby-rule', bySeconds: null })
			}, { pid: fixture.parentId, childId: fixture.childId })
			await h.stubLLM(s.page, 'STANDBY-TURN-REPLY')
			await s.page.evaluate(async (pid) => {
				await globalThis.__voidChatThreadService.addUserMessageAndStreamResponse({ userMessage: 'TURN-STANDBY', threadId: pid })
			}, fixture.parentId)
			await h.waitForRunEnd(s.page, fixture.parentId)
			assert.equal(await s.page.evaluate((pid) => globalThis.__voidChatThreadService.listWakeRules(pid).length, fixture.parentId) > 0, true, 'control: the parent is on standby with a rule armed')

			const standby = await waitFor(() => s.page.evaluate((pid) => (globalThis.__voidNotificationLog ?? []).find(n => n.id === `standby:${pid}`) ?? null, fixture.parentId), { tries: 100, ms: 100 })
			const log = await s.page.evaluate(() => globalThis.__voidNotificationLog)
			t.diagnostic(`notifications: ${JSON.stringify(log)}`)
			assert.ok(standby, 'the turn ended on standby without a desktop notification')
			assert.equal(standby.title, 'Void is on standby', 'the standby notification did not say it was waiting')
			assert.match(standby.body, /STANDBY-TURN-REPLY/, 'the standby notification did not carry the assistant message like the completion notification')
			assert.match(standby.body, /standby-kid/, 'the standby notification dropped the child it is waiting on')
			assert.equal(log.filter(n => n.id === `standby:${fixture.parentId}`).length, 1, 'the standby notification was shown more than once for one turn')
			const done = log.find(n => n.id === `done:${fixture.parentId}`)
			assert.equal(done, undefined, 'a standby turn also claimed the chat had finished')
		})
	})

	test('a wake-driven orchestrator turn notifies on completion', async (t) => {
		await h.withScenario('standby-notify/wake-turn', async (s) => {
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, 'WAKE-REPLY', { hang: true })

			const fixture = await s.page.evaluate(() => {
				const svc = globalThis.__voidChatThreadService
				const parentId = svc.state.currentThreadId
				const child = svc.startSubagent({ parentThreadId: parentId, toolCallId: 'call-notify-child', alias: 'notify-kid', task: 'TASK-NOTIFY-CHILD' })
				svc.addWakeRule({ parentThreadId: parentId, watching: [child.childThreadId], mode: 'all', attach: 'reports', wakeId: 'notify-rule', bySeconds: null })

				// Record notifications instead of letting the native host show them, and
				// force the setting on (Windows defaults notificationsEnabled to false).
				globalThis.__voidNotificationLog = []
				const real = svc._nativeHostService
				svc._nativeHostService = {
					windowId: real?.windowId,
					showNotification: (n) => { globalThis.__voidNotificationLog.push({ id: n.id, title: n.title }) },
					dismissNotification: () => { },
					onNotificationAction: () => ({ dispose() { } }),
				}
				svc._shouldNotify = () => true
				return { parentId, childId: child.childThreadId, otherId: svc.createThread() }
			})
			t.diagnostic(`fixture: ${JSON.stringify(fixture)}`)
			await s.page.evaluate(async (id) => { await globalThis.__voidChatThreadService.switchToThread(id) }, fixture.otherId)
			assert.ok(await waitFor(() => s.page.evaluate(() => (globalThis.__voidPendingLLMRequests ?? []).some(o => JSON.stringify(o).includes('TASK-NOTIFY-CHILD')))), 'fixture: the child never reached its held request')
			assert.equal(await s.page.evaluate((pid) => globalThis.__voidChatThreadService.state.currentThreadId !== pid, fixture.parentId), true, 'control: the orchestrator is not the visible thread')

			// Release the child: it settles, its wake rule fires, and the orchestrator
			// starts a wake turn whose request the hang stub holds open.
			assert.ok(await h.completeStubbedLLM(s.page), 'fixture: the child request could not be completed')
			const wakeHeld = await waitFor(() => s.page.evaluate(() => {
				const pending = globalThis.__voidPendingLLMRequests ?? []
				const idx = pending.findIndex(o => JSON.stringify(o).includes('<wake'))
				return idx >= 0 ? idx : null
			}), { tries: 200, ms: 100 })
			t.diagnostic(`wake request held at index: ${JSON.stringify(wakeHeld)}`)
			assert.notEqual(wakeHeld, null, 'the wake turn never started')
			assert.ok(await h.completeStubbedLLM(s.page, wakeHeld), 'fixture: the wake request could not be completed')

			const done = await waitFor(() => s.page.evaluate((pid) => (globalThis.__voidNotificationLog ?? []).find(n => n.id === `done:${pid}`) ?? null, fixture.parentId), { tries: 200, ms: 100 })
			t.diagnostic(`notifications: ${JSON.stringify(await s.page.evaluate(() => globalThis.__voidNotificationLog))}`)
			assert.ok(done, 'the orchestrator finished its wake turn without a desktop notification')
		})
	})

	test('switching away from a standby tab notifies, once', async (t) => {
		await h.withScenario('standby-notify/switch-away', async (s) => {
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, 'CHILD-HELD-2', { hang: true })

			const fixture = await s.page.evaluate(() => {
				const svc = globalThis.__voidChatThreadService
				const parentId = svc.state.currentThreadId
				const child = svc.startSubagent({ parentThreadId: parentId, toolCallId: 'call-switch-child', alias: 'switch-kid', task: 'TASK-SWITCH-CHILD' })
				svc.addWakeRule({ parentThreadId: parentId, watching: [child.childThreadId], mode: 'all', attach: 'reports', wakeId: 'switch-rule', bySeconds: null })

				globalThis.__voidNotificationLog = []
				const real = svc._nativeHostService
				svc._nativeHostService = {
					windowId: real?.windowId,
					showNotification: (n) => { globalThis.__voidNotificationLog.push({ id: n.id, title: n.title, body: n.body }) },
					dismissNotification: () => { },
					onNotificationAction: () => ({ dispose() { } }),
				}
				svc._shouldNotify = () => true
				// The window is focused while the user is on the tab; only leaving the tab
				// should make the standby thread notify.
				Object.defineProperty(svc._hostService, 'hasFocus', { configurable: true, get: () => true })
				return { parentId, childId: child.childThreadId, otherId: svc.createThread() }
			})
			assert.ok(await waitFor(() => s.page.evaluate(() => (globalThis.__voidPendingLLMRequests ?? []).some(o => JSON.stringify(o).includes('TASK-SWITCH-CHILD')))), 'fixture: the child never reached its held request')
			await h.stubLLM(s.page, 'PARENT-READY')
			await s.page.evaluate(async (pid) => {
				await globalThis.__voidChatThreadService.addUserMessageAndStreamResponse({ userMessage: 'TURN-SWITCH', threadId: pid })
			}, fixture.parentId)
			await h.waitForRunEnd(s.page, fixture.parentId)

			const before = await s.page.evaluate((pid) => {
				const svc = globalThis.__voidChatThreadService
				return {
					current: svc.state.currentThreadId === pid,
					rules: svc.listWakeRules(pid).length,
					notifications: globalThis.__voidNotificationLog,
				}
			}, fixture.parentId)
			t.diagnostic(`on the standby tab: ${JSON.stringify(before)}`)
			assert.equal(before.current, true, 'fixture: the standby thread is not current')
			assert.ok(before.rules > 0, 'fixture: no wake rule is armed')
			assert.equal(before.notifications.length, 0, 'a notification was shown while the user was still on the standby tab')

			await s.page.evaluate(async (id) => { await globalThis.__voidChatThreadService.switchToThread(id) }, fixture.otherId)
			const standby = await waitFor(() => s.page.evaluate((pid) => (globalThis.__voidNotificationLog ?? []).find(n => n.id === `standby:${pid}`) ?? null, fixture.parentId), { tries: 100, ms: 100 })
			t.diagnostic(`after leaving: ${JSON.stringify(await s.page.evaluate(() => globalThis.__voidNotificationLog))}`)
			assert.ok(standby, 'switching away from the standby tab did not notify')
			assert.match(standby.body, /PARENT-READY/, 'the switch-away notification did not carry the assistant message')

			// Returning and leaving again within the same standby period must not stack a
			// second notification.
			await s.page.evaluate(async (pid) => { await globalThis.__voidChatThreadService.switchToThread(pid) }, fixture.parentId)
			await s.page.evaluate(async (id) => { await globalThis.__voidChatThreadService.switchToThread(id) }, fixture.otherId)
			const count = await s.page.evaluate((pid) => (globalThis.__voidNotificationLog ?? []).filter(n => n.id === `standby:${pid}`).length, fixture.parentId)
			assert.equal(count, 1, 'leaving the standby tab twice stacked duplicate notifications')
		})
	})
})
