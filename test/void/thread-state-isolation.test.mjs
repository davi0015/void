/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// A state change should not re-render a transcript it cannot affect.
//
// Threads live in one global state object, and every per-thread write replaces
// `allThreads` and fires `onDidChangeCurrentThread` for the whole window. The visible
// transcript subscribes to its own thread (`useChatThread`), so it only re-renders when
// that thread object changes. The mount-info refresh did change it: `_setState` replaced
// the current thread's `state.mountedInfo` on every call, so an appended message in a
// background child replaced the orchestrator's object too, and its (long) transcript
// re-rendered for every child step. Six long-running subagents made the window stop
// responding.
//
// The subject is what fixes that: a write to another thread leaves the current thread
// object identical, and notifies the state listeners once rather than twice. It also
// pins the two cases that must still refresh the mount info — a write to the current
// thread, and a thread switch.
//
//   npm run test-void -- --only=thread-state-isolation

import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import * as h from './harness.mjs'

before(() => h.preflight())

const userMessage = (text) => ({
	role: 'user', content: text, displayContent: text, selections: null,
	state: { stagingSelections: [], isBeingEdited: false },
})

describe('thread state isolation', () => {
	test('a write to another thread leaves the current thread object alone and notifies once', async (t) => {
		await h.withScenario('thread-state/other-thread', async (s) => {
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, 'ok')

			const result = await s.page.evaluate(async (msg) => {
				const svc = globalThis.__voidChatThreadService
				const currentId = svc.state.currentThreadId
				const otherId = svc.createThread()
				await svc.switchToThread(currentId)

				let fires = 0
				const d = svc.onDidChangeCurrentThread(() => { fires++ })
				const before = svc.state.allThreads[currentId]
				const beforeMessages = before.messages.length
				svc._addMessageToThread(otherId, msg)
				const after = svc.state.allThreads[currentId]
				const other = svc.state.allThreads[otherId]
				d.dispose()
				return {
					fires,
					sameCurrentObject: before === after,
					beforeMessages,
					afterMessages: after.messages.length,
					otherMessages: other.messages.length,
					otherLast: other.messages[other.messages.length - 1]?.content,
				}
			}, userMessage('OTHER-THREAD-MARKER'))
			t.diagnostic(JSON.stringify(result))

			assert.equal(result.otherMessages, 1, 'control: the other thread received the message')
			assert.equal(result.otherLast, 'OTHER-THREAD-MARKER', 'control: the other thread message is the one written')
			assert.equal(result.afterMessages, result.beforeMessages, 'control: the current thread\'s messages did not change')
			assert.equal(result.sameCurrentObject, true, 'a write to another thread replaced the current thread object')
			assert.equal(result.fires, 1, 'a write to another thread notified the state listeners more than once')
		})
	})

	test('a write to the current thread still refreshes its mount info, with one notification', async (t) => {
		await h.withScenario('thread-state/current-thread', async (s) => {
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, 'ok')

			const result = await s.page.evaluate((msg) => {
				const svc = globalThis.__voidChatThreadService
				const currentId = svc.state.currentThreadId
				let fires = 0
				const d = svc.onDidChangeCurrentThread(() => { fires++ })
				const before = svc.state.allThreads[currentId]
				const beforeMounted = before.state.mountedInfo
				svc._addMessageToThread(currentId, msg)
				const after = svc.state.allThreads[currentId]
				d.dispose()
				return {
					fires,
					messages: after.messages.length,
					mountChanged: beforeMounted !== after.state.mountedInfo,
					mountExists: after.state.mountedInfo !== undefined,
				}
			}, userMessage('CURRENT-THREAD-MARKER'))
			t.diagnostic(JSON.stringify(result))

			assert.equal(result.messages, 1, 'control: the current thread received the message')
			assert.equal(result.mountExists, true, 'control: the current thread has mount info to refresh')
			assert.equal(result.mountChanged, true, 'a message in the current thread did not refresh its mount info')
			assert.equal(result.fires, 1, 'a write to the current thread notified the state listeners more than once')
		})
	})

	test('switching threads still refreshes the new current thread\'s mount info', async (t) => {
		await h.withScenario('thread-state/switch', async (s) => {
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, 'ok')

			const result = await s.page.evaluate(async () => {
				const svc = globalThis.__voidChatThreadService
				const firstId = svc.state.currentThreadId
				const secondId = svc.createThread()
				await svc.switchToThread(secondId)
				const second = svc.state.allThreads[secondId]
				const first = svc.state.allThreads[firstId]
				return {
					currentIsSecond: svc.state.currentThreadId === secondId,
					secondHasMount: second?.state.mountedInfo !== undefined,
					firstHasMount: first?.state.mountedInfo !== undefined,
				}
			})
			t.diagnostic(JSON.stringify(result))

			assert.equal(result.currentIsSecond, true, 'control: the switch made the second thread current')
			assert.equal(result.secondHasMount, true, 'the new current thread has no mount info')
		})
	})
})
