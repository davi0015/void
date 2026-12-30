/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Service-level races created by asynchronous message commits. The controller's
// queue makes one operation transactional; these scenarios hold the storage call
// open so a second action arrives while the first is still awaiting its ack.
//
//   npm run test-void -- --only=thread-message-controller

import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import * as h from './harness.mjs'

before(() => h.preflight())

describe('thread message controller integration', () => {

	test('a double Stop and a late final answer commit only one interrupted assistant message', async (t) => {
		await h.withScenario('thread-controller/stop-llm', async (s) => {
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, 'LATE-FINAL-RESPONSE', { hang: true })

			const result = await s.page.evaluate(async () => {
				const svc = globalThis.__voidChatThreadService
				const id = svc.state.currentThreadId
				const store = svc._threadStore
				const originalCall = store.call.bind(store)
				let delayNextAppend = false
				let appendStartedResolve
				const appendStarted = new Promise(resolve => { appendStartedResolve = resolve })
				store.call = (op, params) => {
					if (op === 'append' && delayNextAppend) {
						delayNextAppend = false
						appendStartedResolve()
						return new Promise((resolve, reject) => {
							setTimeout(() => Promise.resolve(originalCall(op, params)).then(resolve, reject), 200)
						})
					}
					return originalCall(op, params)
				}

				await svc.addUserMessageAndStreamResponse({ userMessage: 'stop me', threadId: id })
				for (let i = 0; i < 200 && (globalThis.__voidPendingLLMRequests?.length ?? 0) === 0; i++) {
					await new Promise(resolve => setTimeout(resolve, 25))
				}
				const pendingBefore = globalThis.__voidPendingLLMRequests?.length ?? 0
				// Hold the interrupted assistant append. Both Stops arrive while it is in
				// flight, and the hanging provider answers before the ack comes back.
				delayNextAppend = true
				const firstAbort = svc.abortRunning(id)
				await appendStarted
				const secondAbort = svc.abortRunning(id)
				const completed = globalThis.__voidCompleteLLMRequest(0)
				await Promise.all([firstAbort, secondAbort])
				await new Promise(resolve => setTimeout(resolve, 250))

				const messages = svc.state.allThreads[id].messages
				return {
					pendingBefore,
					completed,
					stream: svc.streamState[id],
					messages: messages.map(m => ({
						role: m.role,
						type: m.role === 'tool' ? m.type : undefined,
						text: m.displayContent ?? m.content ?? '',
					})),
				}
			})
			t.diagnostic(JSON.stringify(result))

			// Guards: the provider request was live and answered while the append was held.
			assert.equal(result.pendingBefore, 1, 'fixture: the hanging LLM request never arrived')
			assert.equal(result.completed, true, 'fixture: the late answer could not be delivered')
			assert.equal(result.messages[0]?.role, 'user', 'fixture: the user message did not commit first')

			const assistants = result.messages.filter(m => m.role === 'assistant')
			assert.equal(assistants.length, 1, `expected exactly one assistant bubble, got ${JSON.stringify(result.messages)}`)
			assert.equal(
				assistants.some(m => m.text.includes('LATE-FINAL-RESPONSE')), false,
				'the late final answer was appended after Stop',
			)
			assert.equal(result.stream, undefined, 'the run state survived Stop')
		})
	})

	test('a duplicate and a copy preserve a message committed while their log write is in flight', async (t) => {
		await h.withScenario('thread-controller/duplicate-race', async (s) => {
			const result = await s.page.evaluate(async () => {
				const svc = globalThis.__voidChatThreadService
				const id = svc.state.currentThreadId
				const assistant = (text) => ({
					role: 'assistant', displayContent: text, reasoning: '', anthropicReasoning: null,
				})
				await svc._addMessageToThread(id, assistant('ONE'))
				await svc._addMessageToThread(id, assistant('TWO'))

				const store = svc._threadStore
				const originalCall = store.call.bind(store)
				let delayNextWriteAll = false
				let signalWriteStarted = () => { }
				store.call = (op, params) => {
					if (op === 'writeAll' && delayNextWriteAll) {
						delayNextWriteAll = false
						signalWriteStarted()
						return new Promise((resolve, reject) => {
							setTimeout(() => Promise.resolve(originalCall(op, params)).then(resolve, reject), 200)
						})
					}
					return originalCall(op, params)
				}
				const nextWriteStarted = () => new Promise(resolve => { signalWriteStarted = resolve })
				const textsOf = (threadId) => (svc.state.allThreads[threadId]?.messages ?? [])
					.map(m => m.displayContent ?? m.content ?? '')

				const duplicateStarted = nextWriteStarted()
				delayNextWriteAll = true
				const duplicating = svc.duplicateThread(id)
				await duplicateStarted
				await svc._addMessageToThread(id, assistant('DURING-DUPLICATE'))
				const duplicateId = await duplicating

				const copyStarted = nextWriteStarted()
				delayNextWriteAll = true
				const copying = svc.copyThreadToCurrentWorkspace(id)
				await copyStarted
				await svc._addMessageToThread(id, assistant('DURING-COPY'))
				const copyId = await copying

				return {
					source: textsOf(id),
					duplicate: textsOf(duplicateId),
					copy: textsOf(copyId),
				}
			})
			t.diagnostic(JSON.stringify(result))

			// Guards: the copies were built before the concurrent messages landed.
			assert.deepEqual(result.duplicate, ['ONE', 'TWO'], 'fixture: the duplicate did not copy the snapshot')
			assert.equal(result.copy[0], 'ONE', 'fixture: the copy did not start from the source')
			assert.equal(result.copy.includes('DURING-COPY'), false, 'fixture: the copy raced ahead of its snapshot')

			assert.ok(result.source.includes('DURING-DUPLICATE'), 'the duplicate overwrote a message committed during its write')
			assert.ok(result.source.includes('DURING-COPY'), 'the copy overwrote a message committed during its write')
			assert.deepEqual(result.source, ['ONE', 'TWO', 'DURING-DUPLICATE', 'DURING-COPY'])
		})
	})

	test('a Stop while a tool running row is committing prevents the tool from executing', async (t) => {
		await h.withScenario('thread-controller/stop-tool', async (s) => {
			const result = await s.page.evaluate(async () => {
				const svc = globalThis.__voidChatThreadService
				const id = svc.state.currentThreadId
				await svc.ensureMessagesLoaded(id)

				const store = svc._threadStore
				const originalCall = store.call.bind(store)
				let delayNextAppend = true
				let appendStartedResolve
				const appendStarted = new Promise(resolve => { appendStartedResolve = resolve })
				store.call = (op, params) => {
					if (op === 'append' && delayNextAppend) {
						delayNextAppend = false
						appendStartedResolve()
						return new Promise((resolve, reject) => {
							setTimeout(() => Promise.resolve(originalCall(op, params)).then(resolve, reject), 200)
						})
					}
					return originalCall(op, params)
				}

				let executed = 0
				let executedControl = 0
				const tools = svc._toolsService
				tools.callTool['search_history'] = async () => {
					executed++
					return { result: Promise.resolve({ matches: [], totalMatches: 0 }), interruptTool: () => { } }
				}

				svc._setStreamState(id, { isRunning: 'idle', interrupt: 'not_needed' })
				const call = svc._runToolCall(id, 'search_history', 'stop-tool-race', undefined, {
					preapproved: true,
					unvalidatedToolParams: {},
					validatedParams: { query: null, toolName: null, resultStatus: null, contextRadius: 3 },
					rawParamsStr: '{}',
				})
				await appendStarted
				const abort = svc.abortRunning(id)
				const returned = await call
				await abort
				await new Promise(resolve => setTimeout(resolve, 100))

				const row = () => svc.state.allThreads[id]?.messages.find(m => m.role === 'tool' && m.id === 'stop-tool-race')
				const stoppedRow = row()
				const stoppedStream = svc.streamState[id]

				// Control: the same tool does run when no Stop arrives.
				tools.callTool['search_history'] = async () => {
					executedControl++
					return { result: Promise.resolve({ matches: [], totalMatches: 0 }), interruptTool: () => { } }
				}
				svc._setStreamState(id, { isRunning: 'idle', interrupt: 'not_needed' })
				const control = await svc._runToolCall(id, 'search_history', 'stop-tool-control', undefined, {
					preapproved: true,
					unvalidatedToolParams: {},
					validatedParams: { query: null, toolName: null, resultStatus: null, contextRadius: 3 },
					rawParamsStr: '{}',
				})
				const controlRow = svc.state.allThreads[id]?.messages.find(m => m.role === 'tool' && m.id === 'stop-tool-control')
				svc._setStreamState(id, undefined)

				return {
					executed,
					executedControl,
					interrupted: returned.interrupted === true,
					rowType: stoppedRow?.type,
					stream: stoppedStream,
					controlResult: control,
					controlType: controlRow?.type,
				}
			})
			t.diagnostic(JSON.stringify(result))

			assert.equal(result.executed, 0, 'the tool executed after Stop')
			assert.equal(result.interrupted, true, 'the tool call did not report interruption')
			assert.equal(result.rowType, 'rejected', `the tool row is ${result.rowType}, not rejected`)
			assert.equal(result.stream, undefined, 'the tool run state survived Stop')

			// Control: the wrapped tool executes and succeeds without the Stop.
			assert.equal(result.executedControl, 1, 'fixture: the control tool did not run')
			assert.equal(result.controlType, 'success', 'fixture: the control tool row did not succeed')
		})
	})
})
