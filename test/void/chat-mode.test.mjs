/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Chat mode is per thread.
//
// The chat mode decides the thread's tool surface: `normal` and `gather` have no editing
// tools, `agent` edits files, and only `orchestrator` can delegate. It used to live on the
// window's Chat setting, so picking Orchestrator in one tab switched the tools of every
// other tab — the picker, the request, the tool-availability check and compaction all read
// the same global. The mode now lives on the thread (`chatMode`); a chat that has never
// picked one follows the window setting, and a pick writes only the thread.
//
// Scenario 1 is the service half: a pick in one chat leaves the other chat's stored field,
// resolution, window setting and next request untouched, and each chat's request carries
// its own mode. Scenario 2 is the picker: it shows the chat's own mode after a switch, and
// choosing in it does not rewrite the setting.
//
// The mapping mode -> tool list is `promptToolSurface.test.ts`'s subject (node tier); what
// is asserted here is that the request is built with the thread's mode at all.
//
//   npm run test-void -- --only=chat-mode

import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import * as h from './harness.mjs'

before(() => h.preflight())

/** Sends one message to `threadId` and waits for the run to settle. */
const send = (page, threadId, message) => page.evaluate(async ({ threadId, message }) => {
	const svc = globalThis.__voidChatThreadService
	await svc.addUserMessageAndStreamResponse({ userMessage: message, threadId })
}, { threadId, message })

const switchTo = (page, threadId) => page.evaluate((id) => globalThis.__voidChatThreadService.switchToThread(id), threadId)

/**
 * The chat request a thread issued, waited for.
 *
 * Selected by the logging fields the service puts on every chat request — `threadId` in
 * `loggingExtras` and a `Chat - <mode>` name — rather than by its text: a send also issues
 * a thread-title request, and the run can still be between its first request and its end
 * when the send resolves.
 */
const chatRequestOf = (page, threadId) => page.evaluate(async (id) => {
	const svc = globalThis.__voidChatThreadService
	const deadline = Date.now() + 20000
	for (;;) {
		const hit = (globalThis.__voidLLMRequests ?? [])
			.find(r => r.logging?.loggingExtras?.threadId === id
				&& typeof r.logging?.loggingName === 'string'
				&& r.logging.loggingName.startsWith('Chat - '))
		const running = svc.streamState[id]?.isRunning !== undefined
		if (hit && !running) return JSON.parse(JSON.stringify(hit))
		if (Date.now() > deadline) return null
		await new Promise(r => setTimeout(r, 100))
	}
}, threadId)

describe('chat mode per thread', () => {

	test('a mode picked in one chat does not become another chat\'s mode', async (t) => {
		await h.withScenario('chat-mode/per-thread', async (s) => {
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, 'ok')

			const env = await s.page.evaluate(() => {
				const chat = globalThis.__voidChatThreadService
				return {
					defaultMode: chat._settingsService.state.globalSettings.chatMode,
					first: chat.state.currentThreadId,
					second: chat.createThread(),
				}
			})
			assert.ok(env.first && env.second && env.first !== env.second, 'fixture: two threads')
			// The subject is "the pick did not leak", so the default must not already be the pick.
			assert.notEqual(env.defaultMode, 'orchestrator', 'fixture: the window default is already orchestrator')
			t.diagnostic(`default mode ${env.defaultMode}; threads ${env.first} / ${env.second}`)

			// Control: a chat that has never picked a mode follows the window setting.
			const before = await s.page.evaluate((id) => globalThis.__voidChatThreadService.getChatModeForThread(id), env.second)
			assert.equal(before, env.defaultMode, 'control: an untouched chat resolves to the setting')

			// The user picks Orchestrator in the first chat.
			await s.page.evaluate((id) => globalThis.__voidChatThreadService.setThreadChatMode(id, 'orchestrator'), env.first)

			const stored = await s.page.evaluate(({ first, second }) => {
				const chat = globalThis.__voidChatThreadService
				return {
					first: chat.state.allThreads[first]?.chatMode ?? null,
					second: chat.state.allThreads[second]?.chatMode ?? null,
					secondResolved: chat.getChatModeForThread(second),
					global: chat._settingsService.state.globalSettings.chatMode,
				}
			}, env)
			assert.equal(stored.first, 'orchestrator', 'fixture: the pick landed on the thread')
			h.assertPersistence('the other chat stores no mode of its own', stored.second === null, { subject: true })
			h.assertPersistence('the other chat still resolves to the default', stored.secondResolved === env.defaultMode, { subject: true })
			assert.equal(stored.global, env.defaultMode, 'picking a mode must not rewrite the window setting')

			// The request the other chat sends carries its own mode.
			await switchTo(s.page, env.second)
			await send(s.page, env.second, 'mode-marker-second')
			const second = await chatRequestOf(s.page, env.second)
			assert.ok(second, 'fixture: the second chat produced a request')
			t.diagnostic(`second chat request: mode=${second.chatMode} name=${second.logging?.loggingName}`)
			h.assertPersistence('the other chat\'s request does not run the first chat\'s mode', second.chatMode !== 'orchestrator', { subject: true })
			assert.equal(second.chatMode, env.defaultMode, 'the request carries the chat\'s resolved mode')
			assert.equal(second.logging?.loggingName, `Chat - ${env.defaultMode}`, 'the run names the mode it ran with')

			// And the first chat runs the mode picked in it.
			await switchTo(s.page, env.first)
			await send(s.page, env.first, 'mode-marker-first')
			const first = await chatRequestOf(s.page, env.first)
			assert.ok(first, 'fixture: the first chat produced a request')
			t.diagnostic(`first chat request: mode=${first.chatMode} name=${first.logging?.loggingName}`)
			h.assertPersistence('the first chat runs the mode picked in it', first.chatMode === 'orchestrator', { subject: true })
			assert.equal(first.logging?.loggingName, 'Chat - orchestrator', 'the run names the mode the thread picked')
		})
	})

	test('the picker shows the chat\'s own mode after a switch, and choosing does not rewrite the setting', async (t) => {
		await h.withScenario('chat-mode/picker', async (s) => {
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, 'ok')

			const env = await s.page.evaluate(() => {
				const chat = globalThis.__voidChatThreadService
				return {
					defaultMode: chat._settingsService.state.globalSettings.chatMode,
					first: chat.state.currentThreadId,
					second: chat.createThread(),
				}
			})
			assert.notEqual(env.defaultMode, 'orchestrator', 'fixture: the window default is already orchestrator')

			const triggerText = () => s.page.evaluate(() => {
				const trigger = document.querySelector('[data-void-dropdown="chat-mode-picker"]')
				return trigger ? (trigger.textContent ?? '').trim() : null
			})
			const waitForTrigger = async (wanted) => {
				const deadline = Date.now() + 5000
				for (;;) {
					const text = await triggerText()
					if (text === wanted || Date.now() > deadline) return text
					await h.sleep(100)
				}
			}

			// First chat: open the picker and choose Orchestrator.
			await switchTo(s.page, env.first)
			await s.page.evaluate(() => { document.querySelector('[data-void-dropdown="chat-mode-picker"]')?.click() })
			const menuOpened = await (async () => {
				const deadline = Date.now() + 5000
				for (;;) {
					const open = await s.page.evaluate(() => !!document.querySelector('[data-void-dropdown-menu="chat-mode-picker"]'))
					if (open || Date.now() > deadline) return open
					await h.sleep(100)
				}
			})()
			assert.ok(menuOpened, 'fixture: clicking the picker must open its menu')
			// The option attribute carries the option's display name (as the role picker's test relies on).
			const chosen = await s.page.evaluate(() => {
				const opt = [...document.querySelectorAll('[data-void-dropdown-option]')]
					.find(el => el.getAttribute('data-void-dropdown-option') === 'Orchestrator')
				opt?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
				return !!opt
			})
			assert.ok(chosen, 'fixture: the menu must list Orchestrator')
			await h.sleep(300)

			const afterPick = await s.page.evaluate(({ first }) => {
				const chat = globalThis.__voidChatThreadService
				return {
					thread: chat.state.allThreads[first]?.chatMode ?? null,
					global: chat._settingsService.state.globalSettings.chatMode,
				}
			}, env)
			t.diagnostic(`after pick: thread=${JSON.stringify(afterPick.thread)} global=${JSON.stringify(afterPick.global)} trigger=${JSON.stringify(await triggerText())}`)
			h.assertPersistence('choosing in the picker stores the mode on the chat', afterPick.thread === 'orchestrator', { subject: true })
			assert.equal(afterPick.global, env.defaultMode, 'the picker must not rewrite the window setting')
			assert.equal(await waitForTrigger('Orchestrator'), 'Orchestrator', 'the picker must show the mode it stored')

			// Switch to the other chat: its own mode, not the one just picked next door.
			await switchTo(s.page, env.second)
			const otherText = await waitForTrigger('Agent')
			t.diagnostic(`other chat trigger: ${JSON.stringify(await triggerText())}`)
			h.assertPersistence('the other chat\'s picker shows its own mode', otherText !== 'Orchestrator', { subject: true })
			assert.equal(otherText, 'Agent', 'the other chat follows the window setting')

			// Back again: the first chat kept its pick.
			await switchTo(s.page, env.first)
			assert.equal(await waitForTrigger('Orchestrator'), 'Orchestrator', 'the first chat kept the mode it picked')
		})
	})
})
