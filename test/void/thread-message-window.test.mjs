/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// The transcript opens a long thread with a bounded tail window, pages older
// messages through the controller, keeps the reader's scroll position while
// prepending, and addresses messages by durable global index in the sidebar.
//
//   npm run test-void -- --only=thread-message-window

import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import * as h from './harness.mjs'

before(() => h.preflight())

const MESSAGES = 160

describe('thread message window', () => {

	test('a long log thread opens on its tail and pages older UI history without losing the reading position', async (t) => {
		await h.withScenario('thread-window/tail-and-paging', async (s) => {
			const page = s.page
			const opened = await page.evaluate(async (count) => {
				const svc = globalThis.__voidChatThreadService
				const id = svc.state.currentThreadId
				const messages = Array.from({ length: count }, (_, i) => {
					if (i % 2 === 0) {
						const text = `MESSAGE-${i} ` + 'u'.repeat(3000)
						return {
							role: 'user', content: text, displayContent: text, selections: null,
							state: { stagingSelections: [], isBeingEdited: false },
						}
					}
					const text = `MESSAGE-${i} ` + 'a'.repeat(3000)
					return { role: 'assistant', displayContent: text, reasoning: '', anthropicReasoning: null }
				})
				await svc._replaceAllMessages(id, messages)

				const other = svc.createThread()
				await svc.switchToThread(other)
				// Discard the resident window and controller as a fresh app open would,
				// but keep the persisted log on disk.
				const thread = svc.state.allThreads[id]
				const stripped = { ...thread, messages: [] }
				delete stripped.messageWindow
				svc.dangerousSetState({ ...svc.state, allThreads: { ...svc.state.allThreads, [id]: stripped } })
				svc._messageControllers.delete(id)
				svc._messageControllerFormats.delete(id)
				svc._loadedMessageThreadIds.delete(id)
				svc._loadedMessageWindowThreadIds.delete(id)
				svc._messageWindowStartByThread.delete(id)
				svc._windowLoads.delete(id)
				svc._threadLoads.delete(id)
				svc._loadingOlderThreadIds.delete(id)
				svc._olderPageLoads.delete(id)

				await svc.switchToThread(id)
				const loaded = svc.state.allThreads[id]
				const window = loaded.messageWindow
				const controller = svc._messageControllers.get(id)?.snapshot()
				return {
					id,
					windowLength: window?.messages.length,
					windowFirst: window?.indices[0],
					windowLast: window?.indices[window.indices.length - 1],
					hasOlder: window?.hasOlder,
					windowComplete: window?.complete,
					title: loaded.title,
					residentLength: loaded.messages.length,
					controllerComplete: controller?.complete,
					controllerWindowStart: controller?.windowStart,
				}
			}, MESSAGES)
			t.diagnostic(`opened ${JSON.stringify(opened)}`)

			// Guard: the log really needed paging and the initial service window is the
			// newest 50 messages, not the full 160.
			assert.equal(opened.windowLength, 50, 'the initial transcript window is not the newest 50 messages')
			assert.equal(opened.windowFirst, MESSAGES - 50)
			assert.equal(opened.windowLast, MESSAGES - 1)
			assert.equal(opened.hasOlder, true)
			assert.equal(opened.windowComplete, false)
			assert.ok(opened.title?.startsWith('MESSAGE-0 '), `the tail window renamed the thread: ${JSON.stringify(opened.title)}`)
			assert.equal(opened.controllerComplete, false, 'fixture: the initial controller load read the whole log')
			assert.ok(opened.residentLength < MESSAGES, `fixture: full history was resident (${opened.residentLength})`)

			// The sidebar renders global indices for the tail window. Start near the
			// bottom and nudge upward until the preceding user message is mounted.
			const rendered = await page.evaluate(async (id) => {
				const t0 = Date.now()
				for (;;) {
					const active = (() => {
						const content = [...document.querySelectorAll('[data-virtualized-content]')]
							.find(candidate => candidate.parentElement?.parentElement?.clientHeight > 0)
						return content ? { content, scroller: content.parentElement.parentElement } : null
					})()
					if (active) {
						const users = [...active.content.querySelectorAll('[data-user-msg-idx]')]
							.map(el => Number(el.getAttribute('data-user-msg-idx')))
						if (users.some(i => i === 158)) {
							return {
								users,
								windowFirst: globalThis.__voidChatThreadService.state.allThreads[id].messageWindow.indices[0],
							}
						}
						active.scroller.scrollTop = Math.max(0, active.scroller.scrollTop - 400)
					}
					if (Date.now() - t0 > 10000) return { users: [], timeout: true }
					await new Promise(resolve => setTimeout(resolve, 50))
				}
			}, opened.id)
			t.diagnostic(`rendered ${JSON.stringify(rendered)}`)
			assert.ok(rendered.users.includes(158), 'the tail window did not render the newest user message')
			assert.ok(
				rendered.users.every(i => i >= opened.windowFirst),
				`the DOM showed a user message outside the window: ${JSON.stringify(rendered.users)}`,
			)

			// Put the viewport inside the window, tag the message crossing its top edge,
			// then ask the sidebar's own control for the older page.
			const before = await page.evaluate(async () => {
				const active = (() => {
					const content = [...document.querySelectorAll('[data-virtualized-content]')]
						.find(candidate => candidate.parentElement?.parentElement?.clientHeight > 0)
					return content ? { content, scroller: content.parentElement.parentElement } : null
				})()
				if (!active) return null
				const { content, scroller } = active
				scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight - 600)
				await new Promise(resolve => setTimeout(resolve, 500))
				const containerTop = scroller.getBoundingClientRect().top
				for (const el of content.querySelectorAll('[data-probe-ref]')) el.removeAttribute('data-probe-ref')
				let ref = null
				for (const child of content.children) {
					const rect = child.getBoundingClientRect()
					if (rect.bottom > containerTop + 4) { ref = child; break }
				}
				if (ref) ref.setAttribute('data-probe-ref', '1')
				return {
					refTop: ref ? ref.getBoundingClientRect().top - containerTop : null,
					scrollTop: scroller.scrollTop,
					windowFirst: globalThis.__voidChatThreadService.state.allThreads[
						globalThis.__voidChatThreadService.state.currentThreadId
					].messageWindow.indices[0],
				}
			})
			t.diagnostic(`before older page ${JSON.stringify(before)}`)
			assert.ok(before && before.refTop !== null, 'fixture: no message crossed the reading position')

			const clicked = await page.evaluate(() => {
				const active = (() => {
					const content = [...document.querySelectorAll('[data-virtualized-content]')]
						.find(candidate => candidate.parentElement?.parentElement?.clientHeight > 0)
					return content ? { content, scroller: content.parentElement.parentElement } : null
				})()
				const button = active?.scroller.querySelector('[data-void-load-older]')
				if (!button) return false
				button.click()
				return true
			})
			assert.equal(clicked, true, 'the transcript did not offer the older-message control')

			const paged = await page.evaluate(async (id) => {
				const svc = globalThis.__voidChatThreadService
				const t0 = Date.now()
				while (Date.now() - t0 < 10000) {
					if (svc.state.allThreads[id].messageWindow.indices[0] < 110) break
					await new Promise(resolve => setTimeout(resolve, 50))
				}
				await new Promise(resolve => setTimeout(resolve, 500))
				const content = [...document.querySelectorAll('[data-virtualized-content]')]
					.find(candidate => candidate.parentElement?.parentElement?.clientHeight > 0)
				const scroller = content?.parentElement?.parentElement
				const ref = content?.querySelector('[data-probe-ref]')
				return {
					windowFirst: svc.state.allThreads[id].messageWindow.indices[0],
					windowLength: svc.state.allThreads[id].messageWindow.messages.length,
					hasOlder: svc.state.allThreads[id].messageWindow.hasOlder,
					refTop: ref && scroller ? ref.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null,
					scrollTop: scroller?.scrollTop ?? null,
				}
			}, opened.id)
			t.diagnostic(`after older page ${JSON.stringify(paged)}`)
			assert.equal(paged.windowFirst, 60, 'the older page did not extend the controller window')
			assert.ok(paged.windowLength > 50, 'the older page did not become visible to the UI')
			assert.equal(paged.hasOlder, true)
			assert.ok(paged.refTop !== null, 'the reading-position message disappeared after prepending older history')
			assert.ok(
				Math.abs(paged.refTop - before.refTop) < 20,
				`prepending older history moved the reading position (top ${before.refTop} -> ${paged.refTop}, scrollTop ${before.scrollTop} -> ${paged.scrollTop})`,
			)

			// A wheel at the top of the scroller must keep expanding and page again.
			const autoPaged = await page.evaluate(async (id) => {
				const svc = globalThis.__voidChatThreadService
				const t0 = Date.now()
				let wheelEvents = 0
				while (Date.now() - t0 < 12000 && svc.state.allThreads[id].messageWindow.indices[0] >= 60) {
					const content = [...document.querySelectorAll('[data-virtualized-content]')]
						.find(candidate => candidate.parentElement?.parentElement?.clientHeight > 0)
					const scroller = content?.parentElement?.parentElement
					if (!scroller) break
					scroller.scrollTop = 0
					scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }))
					wheelEvents++
					await new Promise(resolve => setTimeout(resolve, 80))
				}
				const window = svc.state.allThreads[id].messageWindow
				return { windowFirst: window.indices[0], hasOlder: window.hasOlder, wheelEvents }
			}, opened.id)
			t.diagnostic(`wheel paged ${JSON.stringify(autoPaged)}`)
			assert.ok(autoPaged.wheelEvents > 0, 'fixture: no wheel events were dispatched')
			assert.ok(autoPaged.windowFirst < 60, 'scrolling up at the top did not ask the controller for older messages')

			// Full history still belongs to the service (agent/compaction); reading it
			// must not turn the UI window into the whole transcript until it pages there.
			const full = await page.evaluate(async (id) => {
				const svc = globalThis.__voidChatThreadService
				const beforeWindow = svc.state.allThreads[id].messageWindow.indices[0]
				await svc.ensureMessagesLoaded(id)
				const resident = svc.state.allThreads[id].messages.length
				const afterFullWindow = svc.state.allThreads[id].messageWindow.indices[0]
				const fullStillPartialWindow = svc.state.allThreads[id].messageWindow.complete === false
				const grew = await svc.loadOlderMessages(id)
				const window = svc.state.allThreads[id].messageWindow
				return {
					beforeWindow, resident, afterFullWindow, fullStillPartialWindow, grew,
					windowFirst: window.indices[0], windowLength: window.messages.length, hasOlder: window.hasOlder, windowComplete: window.complete,
				}
			}, opened.id)
			t.diagnostic(`full history ${JSON.stringify(full)}`)
			assert.equal(full.resident, MESSAGES, 'the service could not materialize the complete history')
			assert.equal(full.afterFullWindow, full.beforeWindow, 'loading full history shifted the UI window')
			assert.equal(full.fullStillPartialWindow, true, 'full resident history made the tail window claim to be complete')
			assert.equal(full.grew, true, 'the final older page did not use the resident full history')
			assert.equal(full.windowFirst, 0)
			assert.equal(full.windowLength, MESSAGES)
			assert.equal(full.hasOlder, false)
			assert.equal(full.windowComplete, true)

			await h.sleep(600)
			const persisted = s.readThread(opened.id) ?? ''
			assert.ok(persisted.includes(opened.id), 'fixture: thread metadata never reached the database')
			assert.equal(persisted.includes('messageWindow'), false, 'the runtime transcript window was persisted')
		})
	})

	test('editing a message in the tail window uses its durable index, not its position in the window', async (t) => {
		await h.withScenario('thread-window/edit-durable-index', async (s) => {
			const page = s.page
			const id = await page.evaluate(async (count) => {
				const svc = globalThis.__voidChatThreadService
				const id = svc.state.currentThreadId
				const messages = Array.from({ length: count }, (_, i) => {
					if (i % 2 === 0) {
						const text = `MESSAGE-${i} ` + 'u'.repeat(3000)
						return {
							role: 'user', content: text, displayContent: text, selections: null,
							state: { stagingSelections: [], isBeingEdited: false },
						}
					}
					const text = `MESSAGE-${i} ` + 'a'.repeat(3000)
					return { role: 'assistant', displayContent: text, reasoning: '', anthropicReasoning: null }
				})
				await svc._replaceAllMessages(id, messages)
				const other = svc.createThread()
				await svc.switchToThread(other)
				const thread = svc.state.allThreads[id]
				const stripped = { ...thread, messages: [] }
				delete stripped.messageWindow
				svc.dangerousSetState({ ...svc.state, allThreads: { ...svc.state.allThreads, [id]: stripped } })
				svc._messageControllers.delete(id)
				svc._messageControllerFormats.delete(id)
				svc._loadedMessageThreadIds.delete(id)
				svc._loadedMessageWindowThreadIds.delete(id)
				svc._messageWindowStartByThread.delete(id)
				svc._windowLoads.delete(id)
				svc._threadLoads.delete(id)
				svc._loadingOlderThreadIds.delete(id)
				svc._olderPageLoads.delete(id)
				await svc.switchToThread(id)
				const window = svc.state.allThreads[id].messageWindow
				return { id, windowFirst: window.indices[0], windowLength: window.messages.length, title: svc.state.allThreads[id].title }
			}, MESSAGES)
			t.diagnostic(`tail before edit ${JSON.stringify(id)}`)
			assert.equal(id.windowFirst, 110, 'fixture: the edit scenario did not open a tail window')
			assert.equal(id.windowLength, 50)
			assert.equal(await h.ensureModelSelection(page), true, 'fixture: no model selection could be installed')
			await h.stubLLM(page, 'EDITED-ANSWER')

			// Click the real pencil control on message 150 (local position 40 in
			// the 110..159 window), replace its text and submit with Enter.
			const interaction = await page.evaluate(async () => {
				const findContent = () => [...document.querySelectorAll('[data-virtualized-content]')]
					.find(candidate => candidate.parentElement?.parentElement?.clientHeight > 0)
				let opened = false
				let submitted = false
				const t0 = Date.now()
				while (Date.now() - t0 < 15000) {
					const content = findContent()
					const bubble = content?.querySelector('[data-user-msg-idx="150"]')
					if (bubble) {
						if (!opened) {
							const pencil = bubble.querySelector('svg')
							if (pencil) {
								pencil.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
								opened = true
							}
						} else {
							const textarea = bubble.querySelector('textarea[placeholder="Edit your message..."]')
							if (textarea instanceof HTMLTextAreaElement && textarea.value.startsWith('MESSAGE-150 ')) {
								const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
								if (!setter) return { opened, submitted, error: 'textarea value setter missing' }
								setter.call(textarea, 'EDITED QUESTION')
								textarea.dispatchEvent(new Event('input', { bubbles: true }))
								textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
								submitted = true
								break
							}
						}
					} else if (content) {
						const scroller = content.parentElement?.parentElement
						if (scroller) scroller.scrollTop = Math.max(0, scroller.scrollTop - 300)
					}
					await new Promise(resolve => setTimeout(resolve, 100))
				}
				return { opened, submitted }
			})
			t.diagnostic(`edit interaction ${JSON.stringify(interaction)}`)
			assert.equal(interaction.opened, true, 'the message at global index 150 could not enter edit mode from the tail window')
			assert.equal(interaction.submitted, true, 'the edit textarea never submitted the changed question')

			const run = await h.waitForRunEnd(page, { threadId: id.id })
			t.diagnostic(`edit run ${JSON.stringify(run)}`)
			assert.equal(run.started, true, 'the edited message never started a model run')
			assert.equal(run.errorMessage, null, `editing the message failed: ${run.errorMessage}`)

			const after = await page.evaluate(async (threadId) => {
				const svc = globalThis.__voidChatThreadService
				const t0 = Date.now()
				let snapshot
				while (Date.now() - t0 < 15000) {
					snapshot = svc._messageControllers.get(threadId)?.snapshot()
					const pos151 = snapshot?.indices.indexOf(151)
					if (snapshot && pos151 !== undefined && pos151 >= 0
						&& snapshot.messages[pos151]?.role === 'assistant'
						&& (snapshot.messages[pos151].displayContent ?? '').includes('EDITED-ANSWER')) break
					await new Promise(resolve => setTimeout(resolve, 100))
				}
				const thread = svc.state.allThreads[threadId]
				const window = thread.messageWindow
				const at = (snap, index) => {
					const pos = snap.indices.indexOf(index)
					return pos === undefined || pos < 0 ? null : snap.messages[pos]
				}
				const domText = document.querySelector('[data-user-msg-idx="150"]')?.textContent ?? ''
				return {
					indices: snapshot?.indices,
					messageCount: snapshot?.messages.length,
					editedUser: at(snapshot, 150)?.displayContent ?? null,
					editedAnswer: at(snapshot, 151)?.displayContent ?? null,
					untouched140: at(snapshot, 140)?.displayContent?.slice(0, 11) ?? null,
					untouched149: at(snapshot, 149)?.displayContent?.slice(0, 11) ?? null,
					stale158: at(snapshot, 158),
					windowFirst: window?.indices[0],
					windowLast: window?.indices[window.indices.length - 1],
					windowLength: window?.messages.length,
					domText,
				}
			}, id.id)
			t.diagnostic(`after edit ${JSON.stringify({ ...after, indices: after.indices?.slice(-6), domText: after.domText.slice(0, 120) })}`)
			assert.equal(after.editedUser, 'EDITED QUESTION', 'the edit did not replace the message at durable index 150')
			assert.ok(after.editedAnswer?.includes('EDITED-ANSWER'), 'the edited question did not receive the stubbed answer')
			assert.deepEqual(after.indices, Array.from({ length: 152 }, (_, i) => i), 'editing index 150 did not keep 0..149 and append at 150..151')
			assert.equal(after.messageCount, 152)
			assert.equal(after.untouched140, 'MESSAGE-140', 'editing truncated messages before the edited position')
			assert.equal(after.untouched149, 'MESSAGE-149', 'editing truncated the message immediately before the edited position')
			assert.equal(after.stale158, null, 'the removed tail still contains message 158')
			assert.equal(after.windowFirst, 110, 'the UI window jumped when the edited message replaced the tail')
			assert.equal(after.windowLast, 151)
			assert.equal(after.windowLength, 42)
			assert.ok(after.domText.includes('EDITED QUESTION'), 'the edited message did not re-render in the transcript')
		})
	})

	test('duplicate and copy publish their own bounded transcript window immediately', async (t) => {
		await h.withScenario('thread-window/duplicate-and-copy', async (s) => {
			const page = s.page
			const copies = await page.evaluate(async (count) => {
				const svc = globalThis.__voidChatThreadService
				const id = svc.state.currentThreadId
				const messages = Array.from({ length: count }, (_, i) => ({
					role: i % 2 === 0 ? 'user' : 'assistant',
					...(i % 2 === 0
						? { content: `DUP-${i}`, displayContent: `DUP-${i}`, selections: null, state: { stagingSelections: [], isBeingEdited: false } }
						: { displayContent: `DUP-${i}`, reasoning: '', anthropicReasoning: null }),
				}))
				await svc._replaceAllMessages(id, messages)
				const duplicateId = await svc.duplicateThread(id)
				const copyId = await svc.copyThreadToCurrentWorkspace(id)
				const snapshotOf = (threadId) => {
					const thread = svc.state.allThreads[threadId]
					const window = thread?.messageWindow
					return {
						residentLength: thread?.messages.length,
						windowLength: window?.messages.length,
						windowFirst: window?.indices[0],
						windowLast: window?.indices[window.indices.length - 1],
						title: thread?.title,
					}
				}
				return { duplicateId, copyId, duplicate: snapshotOf(duplicateId), copy: snapshotOf(copyId) }
			}, MESSAGES)
			t.diagnostic(`copies ${JSON.stringify(copies)}`)
			assert.ok(copies.duplicateId, 'fixture: duplicateThread returned no thread')
			assert.ok(copies.copyId, 'fixture: copyThreadToCurrentWorkspace returned no thread')
			for (const [label, copy] of [['duplicate', copies.duplicate], ['copy', copies.copy]]) {
				assert.equal(copy.residentLength, MESSAGES, `${label}: the copied thread does not hold the complete resident history`)
				assert.equal(copy.windowLength, 50, `${label}: the copy published no bounded tail window`)
				assert.equal(copy.windowFirst, 110, `${label}: the copy's tail window starts at the wrong durable index`)
				assert.equal(copy.windowLast, 159, `${label}: the copy's tail window does not end at the newest message`)
				assert.ok(copy.title?.startsWith('DUP-0'), `${label}: the copy lost the original title`)
			}
		})
	})

	test('a legacy key-backed thread keeps its keys and still opens on the same tail window', async (t) => {
		await h.withScenario('thread-window/legacy', async (s) => {
			const page = s.page
			const opened = await page.evaluate(async () => {
				const svc = globalThis.__voidChatThreadService
				const id = svc.state.currentThreadId
				const messages = Array.from({ length: 60 }, (_, i) => {
					const text = `LEGACY-${i}`
					return i % 2 === 0
						? {
							role: 'user', content: text, displayContent: text, selections: null,
							state: { stagingSelections: [], isBeingEdited: false },
						}
						: { role: 'assistant', displayContent: text, reasoning: '', anthropicReasoning: null }
				})
				await svc._replaceAllMessages(id, messages)
				const other = svc.createThread()
				await svc.switchToThread(other)

				const old = svc.state.allThreads[id]
				const legacy = { ...old, messages: [] }
				delete legacy.storeFormatVersion
				delete legacy.messageWindow
				svc._storeThread(id, legacy)
				svc._setState({ allThreads: { ...svc.state.allThreads, [id]: legacy } })
				svc._flushPendingThreadWrites()
				for (let i = 0; i < messages.length; i++) svc._storeMessageKey(id, i, messages[i])
				svc._flushPendingThreadWrites()

				svc._messageControllers.delete(id)
				svc._messageControllerFormats.delete(id)
				svc._loadedMessageThreadIds.delete(id)
				svc._loadedMessageWindowThreadIds.delete(id)
				svc._messageWindowStartByThread.delete(id)
				svc._windowLoads.delete(id)
				svc._threadLoads.delete(id)
				svc._loadingOlderThreadIds.delete(id)
				svc._olderPageLoads.delete(id)

				await svc.switchToThread(id)
				const loaded = svc.state.allThreads[id]
				const window = loaded.messageWindow
				return {
					id,
					format: loaded.storeFormatVersion,
					residentLength: loaded.messages.length,
					windowLength: window?.messages.length,
					windowFirst: window?.indices[0],
					windowLast: window?.indices[window.indices.length - 1],
					hasOlder: window?.hasOlder,
					firstKeyPresent: svc._storageService.get(`void.chatMsg.${id}.0`, -1) !== undefined,
					lastKeyPresent: svc._storageService.get(`void.chatMsg.${id}.59`, -1) !== undefined,
				}
			})
			t.diagnostic(`legacy opened ${JSON.stringify(opened)}`)
			assert.equal(opened.format, undefined, 'the legacy thread was converted while opening it')
			assert.equal(opened.residentLength, 60, 'the legacy backend did not materialize its message keys')
			assert.equal(opened.windowLength, 50)
			assert.equal(opened.windowFirst, 10)
			assert.equal(opened.windowLast, 59)
			assert.equal(opened.hasOlder, true)
			assert.equal(opened.firstKeyPresent, true, 'the legacy first key was lost')
			assert.equal(opened.lastKeyPresent, true, 'the legacy last key was not written')

			const showedOlder = await page.evaluate(async (id) => {
				const svc = globalThis.__voidChatThreadService
				const t0 = Date.now()
				while (Date.now() - t0 < 10000) {
					const content = [...document.querySelectorAll('[data-virtualized-content]')]
						.find(candidate => candidate.parentElement?.parentElement?.clientHeight > 0)
					if (content) {
						const users = [...content.querySelectorAll('[data-user-msg-idx]')]
							.map(el => Number(el.getAttribute('data-user-msg-idx')))
						if (users.includes(0)) return { shown: true, windowFirst: svc.state.allThreads[id].messageWindow.indices[0], users }
						const scroller = content.parentElement?.parentElement
						if (scroller) {
							scroller.scrollTop = 0
							scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }))
						}
					}
					await new Promise(resolve => setTimeout(resolve, 80))
				}
				return {
					shown: false,
					windowFirst: svc.state.allThreads[id].messageWindow.indices[0],
					users: [...document.querySelectorAll('[data-user-msg-idx]')].map(el => Number(el.getAttribute('data-user-msg-idx'))),
				}
			}, opened.id)
			t.diagnostic(`legacy older shown ${JSON.stringify(showedOlder)}`)
			assert.equal(showedOlder.windowFirst, 0, 'the legacy thread could not page to the start')
			assert.equal(showedOlder.shown, true, 'the UI did not mount the oldest legacy user message after paging')
		})
	})
})
