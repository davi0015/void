/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// A state change should not re-render what it cannot affect.
//
// Threads live in one global state object, and a per-thread write replaces `allThreads`.
// Two separate broadcasts used to send every write to the whole window:
//
//  - `_setState` replaced the current thread's `state.mountedInfo` on every call, so an
//    appended message in a background child replaced the orchestrator's thread object
//    and re-rendered its (possibly very long) transcript. A write to another thread now
//    leaves the current thread object identical and notifies once, and only a write to
//    the current thread or a switch refreshes the mount info.
//  - `onDidChangeCurrentThread` fired even when only a background child's object changed.
//    The React bridge forwarded that to every window-wide subscriber (the sidebar root,
//    the thread selector, the composer) although none of them reads that child. The
//    window-wide event is now only for a listed or visible thread; child writes fire
//    `onDidChangeThread`, which the delegation rows and running chip subscribe to.
//
// The last test is the second half: a running child's own write fires no window-wide
// event and exactly one per-thread event. Six long-running subagents made the window
// stop responding; these are the two channels that carried the unnecessary work.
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
				await svc._addMessageToThread(otherId, msg)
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

			const result = await s.page.evaluate(async (msg) => {
				const svc = globalThis.__voidChatThreadService
				const currentId = svc.state.currentThreadId
				let fires = 0
				const d = svc.onDidChangeCurrentThread(() => { fires++ })
				const before = svc.state.allThreads[currentId]
				const beforeMounted = before.state.mountedInfo
				await svc._addMessageToThread(currentId, msg)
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

	test('a background child writes only to its own listeners, not the window-wide state listeners', async (t) => {
		await h.withScenario('thread-state/child-thread', async (s) => {
			await h.ensureModelSelection(s.page)
			// Held open so the child is running and has no further writes during the probe.
			await h.stubLLM(s.page, 'child report', { hang: true })

			const result = await s.page.evaluate(async (msg) => {
				const svc = globalThis.__voidChatThreadService
				const parentId = svc.state.currentThreadId
				const spawned = svc.startSubagent({
					parentThreadId: parentId,
					toolCallId: 'state-isolation-child',
					alias: 'state-probe',
					task: 'hold for the probe',
				})
				const childId = spawned.childThreadId

				// Let the child get as far as its held request; its own writes from starting up
				// are over, so the measurement below sees only the probe message.
				let running = false
				for (let i = 0; i < 200; i++) {
					running = svc.streamState[childId]?.isRunning === 'LLM'
						&& (globalThis.__voidPendingLLMRequests ?? []).length > 0
					if (running) break
					await new Promise(r => setTimeout(r, 50))
				}

				let windowFires = 0
				const threadFires = []
				const dWindow = svc.onDidChangeCurrentThread(() => { windowFires++ })
				const dThread = svc.onDidChangeThread(e => { threadFires.push(e.threadId) })
				const beforeParent = svc.state.allThreads[parentId]
				const beforeChildMessages = svc.state.allThreads[childId].messages.length
				await svc._addMessageToThread(childId, msg)
				const afterParent = svc.state.allThreads[parentId]
				const afterChildMessages = svc.state.allThreads[childId].messages.length
				dWindow.dispose()
				dThread.dispose()
				return {
					parentId, childId, running, windowFires, threadFires,
					sameParentObject: beforeParent === afterParent,
					beforeChildMessages, afterChildMessages,
					parentStillCurrent: svc.state.currentThreadId === parentId,
				}
			}, userMessage('CHILD-THREAD-MARKER'))
			t.diagnostic(JSON.stringify(result))

			assert.equal(result.running, true, 'control: the child never reached its held request')
			assert.equal(result.parentStillCurrent, true, 'control: the parent remains the current thread')
			assert.equal(result.afterChildMessages, result.beforeChildMessages + 1, 'control: the child received the message')
			assert.equal(result.sameParentObject, true, 'the child write replaced the current thread object')
			assert.equal(result.windowFires, 0, 'a background child write notified the window-wide state listeners')
			assert.deepEqual(result.threadFires, [result.childId], 'a background child write did not notify the child\'s own listeners')
		})
	})
})
