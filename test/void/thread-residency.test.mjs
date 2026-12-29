/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Child-thread message residency.
//
// A finished child keeps its report, task and touched files, but its message array
// does not have to stay in the window's heap. Unviewed children are evicted as soon as
// they settle; a viewed child stays resident until the user leaves it. Continuing an
// evicted child loads only the suffix from its latest compaction boundary, and the
// request the model sees starts with that summary rather than with the discarded prefix.
//
//   npm run test-void -- --only=thread-residency

import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as h from './harness.mjs'

before(() => h.preflight())

const STUB_USAGE = { inputTokens: 1000, outputTokens: 100, totalTokens: 1100, requestCount: 1 }
const TASK = 'PREFIX-TASK: inspect the child work and report back'
const INITIAL_REPORT = 'CHILD-INITIAL-REPORT: the child finished its work.'
const FOLLOWUP_TASK = 'FOLLOWUP-TASK: verify the result once more'
const FOLLOWUP_REPORT = 'CHILD-FOLLOWUP-REPORT: the follow-up passed.'
const SUMMARY = 'SUMMARY-MARKER: the earlier task and file write were compacted into this summary.'
const touchesChildNote = (files) => Array.isArray(files)
	&& files.some(f => typeof f === 'string' && (f === 'child-note.txt' || f.endsWith('/child-note.txt') || f.endsWith('\\child-note.txt')))

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const logPath = (dirs, threadId) => join(dirs.userDataDir, 'User', 'globalStorage', 'void', 'threads', threadId, 'messages.jsonl')

async function waitFor(fn, { tries = 300, ms = 100 } = {}) {
	let value
	for (let i = 0; i < tries; i++) {
		value = await fn()
		if (value) return value
		await sleep(ms)
	}
	return value
}

/** A parent in orchestrator mode with a model, full access, and a stubbed transport. */
async function setupParent(page) {
	const state = await page.evaluate(async () => {
		const svc = globalThis.__voidChatThreadService
		const settings = svc._settingsService
		await settings.waitForInitState
		const poke = () => {
			settings.state.globalSettings.chatMode = 'orchestrator'
			settings.state.modelSelectionOfFeature['Chat'] = { providerName: 'ollama', modelName: 'qwen2.5-coder:7b' }
		}
		const readBack = () => {
			const model = settings.state.modelSelectionOfFeature['Chat']
			return {
				mode: settings.state.globalSettings.chatMode,
				model: model ? `${model.providerName}/${model.modelName}` : null,
				threadId: svc.state.currentThreadId,
			}
		}
		for (let attempt = 0; attempt < 3; attempt++) {
			await new Promise(r => setTimeout(r, 1200))
			poke()
			await new Promise(r => setTimeout(r, 300))
			const now = readBack()
			if (now.mode === 'orchestrator' && now.model && now.threadId) return now
		}
		return readBack()
	})
	assert.equal(state.mode, 'orchestrator', 'fixture: the app is not in orchestrator mode')
	assert.ok(state.model, 'fixture: no Chat model is selected')
	assert.ok(state.threadId, 'fixture: no current parent thread')
	await page.evaluate((id) => globalThis.__voidChatThreadService.setThreadPermissionMode(id, 'full_access'), state.threadId)
	return { id: state.threadId }
}

async function spawnChild(page, { parentId, alias, task, toolId }) {
	return page.evaluate(async ({ parentIdArg, aliasArg, taskArg, id }) => {
		const svc = globalThis.__voidChatThreadService
		await svc._runToolCall(parentIdArg, 'run_subagent', id, undefined, {
			preapproved: false,
			unvalidatedToolParams: { alias: aliasArg, task: taskArg },
		})
		const row = svc.state.allThreads[parentIdArg].messages.find(m => m.role === 'tool' && m.id === id)
		if (row?.type !== 'success' || !row.result?.childThreadId) {
			throw new Error(`run_subagent failed: ${row?.type}: ${row?.content ?? ''}`)
		}
		return row.result.childThreadId
	}, { parentIdArg: parentId, aliasArg: alias, taskArg: task, id: toolId })
}

function childSnapshot(page, childId) {
	return page.evaluate((id) => {
		const svc = globalThis.__voidChatThreadService
		const t = svc.state.allThreads[id]
		if (!t) return null
		return {
			id,
			messages: t.messages.map(m => ({ role: m.role, content: m.displayContent ?? m.content ?? '' })),
			loaded: svc._loadedMessageThreadIds.has(id),
			windowStart: svc._messageWindowStartOfThreadId.get(id) ?? null,
			resultStatus: t.resultStatus ?? null,
			resultSummary: t.resultSummary ?? null,
			initialTask: t.initialTask ?? null,
			resultFilesTouched: t.resultFilesTouched ?? null,
			running: svc._runningChildIds.has(id) || svc.streamState[id]?.isRunning !== undefined,
			current: svc.state.currentThreadId === id,
		}
	}, childId)
}

async function readRecordsThrough(file, maxIndex) {
	const value = await waitFor(() => {
		if (!existsSync(file)) return null
		const records = readFileSync(file, 'utf8').trimEnd().split('\n').filter(Boolean).map(line => JSON.parse(line))
		return records.some(r => r.i === maxIndex) ? records : null
	}, { tries: 100, ms: 100 })
	assert.ok(value, `fixture: ${file} never reached record index ${maxIndex}`)
	return value
}

/** Last record wins per index, the same fold the log reader performs. */
function foldRecords(records) {
	const winner = new Map()
	for (const record of records) winner.set(record.i, record.m)
	return Array.from(winner.keys()).sort((a, b) => a - b).map(i => ({ i, m: winner.get(i) }))
}

async function flushThreadWrites(page) {
	await page.evaluate(() => globalThis.__voidChatThreadService._flushPendingThreadWrites())
	await sleep(400)
}

describe('thread message residency', () => {

	test('an unviewed finished child is evicted, keeps its report metadata, and reloads full when opened', async (t) => {
		await h.withScenario('thread-residency/unviewed-child', async (s) => {
			const parent = await setupParent(s.page)
			await h.stubLLM(s.page, INITIAL_REPORT, {
				usage: STUB_USAGE,
				toolCalls: [{ name: 'rewrite_file', rawParams: { uri: 'child-note.txt', new_content: 'written by the child\n' } }],
			})
			const childId = await spawnChild(s.page, { parentId: parent.id, alias: 'worker', task: TASK, toolId: 'call-residency-1' })

			const settled = await waitFor(async () => {
				const snap = await childSnapshot(s.page, childId)
				return snap?.resultStatus === 'done' && !snap.running && snap.messages.length === 0 ? snap : null
			})
			assert.ok(settled, `the child never settled into an evicted state: ${JSON.stringify(await childSnapshot(s.page, childId))}`)
			t.diagnostic(`settled child: ${JSON.stringify(settled)}`)

			assert.equal(settled.loaded, false, 'finished child is still marked loaded after eviction')
			assert.equal(settled.windowStart, null, 'finished child still has a residency window after eviction')
			assert.equal(settled.resultStatus, 'done')
			assert.equal(settled.resultSummary, INITIAL_REPORT, 'the report did not survive message eviction')
			assert.equal(settled.initialTask, TASK, 'the child task did not survive message eviction')
			assert.ok(touchesChildNote(settled.resultFilesTouched), 'the child did not record its successful write')
			assert.equal(existsSync(join(s.dirs.workspacePath, 'child-note.txt')), true, 'fixture: the child write did not land')

			const survivals = await s.page.evaluate(async ({ parentId, childIdArg }) => {
				const svc = globalThis.__voidChatThreadService
				const listed = svc.listChildThreads(parentId)
				const joined = await svc.collectSubagents({ parentThreadId: parentId, children: [childIdArg], timeoutSeconds: 5 }).promise
				return { listed, joined }
			}, { parentId: parent.id, childIdArg: childId })
			assert.equal(survivals.listed.length, 1)
			assert.equal(survivals.listed[0].task, TASK, 'list_children lost the task once the child was evicted')
			assert.equal(survivals.listed[0].resultStatus, 'done')
			assert.equal(survivals.joined[0].status, 'done')
			assert.equal(survivals.joined[0].summary, INITIAL_REPORT)
			assert.ok(touchesChildNote(survivals.joined[0].filesTouched), 'collect lost the touched-file list')

			await flushThreadWrites(s.page)
			const persisted = JSON.parse(s.readThread(childId) ?? '{}')
			assert.equal(persisted.resultSummary, INITIAL_REPORT, 'the report was not persisted with the child metadata')
			assert.equal(persisted.initialTask, TASK, 'the task was not persisted with the child metadata')
			assert.ok(touchesChildNote(persisted.resultFilesTouched), 'the touched-file list was not persisted')

			const log = foldRecords(await readRecordsThrough(logPath(s.dirs, childId), 3))
			assert.deepEqual(log.map(r => r.i), [0, 1, 2, 3], 'the child log should keep every record while memory is emptied')

			const opened = await s.page.evaluate(async (id) => {
				const svc = globalThis.__voidChatThreadService
				await svc.switchToThread(id)
				const t = svc.state.allThreads[id]
				return {
					current: svc.state.currentThreadId === id,
					messages: t.messages.length,
					loaded: svc._loadedMessageThreadIds.has(id),
					windowStart: svc._messageWindowStartOfThreadId.get(id) ?? null,
					text: t.messages.map(m => m.displayContent ?? m.content ?? '').join('\n'),
				}
			}, childId)
			assert.equal(opened.current, true)
			assert.equal(opened.loaded, true, 'opening the child did not reload it')
			assert.equal(opened.windowStart, 0, 'viewing a child must load from the first message, not the summary')
			assert.equal(opened.messages, log.length, 'the reopened child is missing messages')
			assert.ok(opened.text.includes(TASK) && opened.text.includes(INITIAL_REPORT), 'the reopened transcript is incomplete')

			const left = await s.page.evaluate(async (parentId) => {
				const svc = globalThis.__voidChatThreadService
				await svc.switchToThread(parentId)
				return svc.state.currentThreadId
			}, parent.id)
			assert.equal(left, parent.id)
			const evictedAgain = await childSnapshot(s.page, childId)
			assert.equal(evictedAgain.messages.length, 0, 'leaving a viewed finished child did not evict its messages')
			assert.equal(evictedAgain.loaded, false)
			assert.equal(evictedAgain.windowStart, null)
		})
	})

	test('a finished child stays resident while viewed and is evicted when the user leaves it', async (t) => {
		await h.withScenario('thread-residency/viewed-child', async (s) => {
			const parent = await setupParent(s.page)
			await h.stubLLM(s.page, INITIAL_REPORT, { usage: STUB_USAGE, hang: true })
			const childId = await spawnChild(s.page, { parentId: parent.id, alias: 'viewed', task: TASK, toolId: 'call-residency-view' })

			assert.ok(await waitFor(() => s.page.evaluate((id) => {
				const svc = globalThis.__voidChatThreadService
				return svc.streamState[id]?.isRunning !== undefined && (globalThis.__voidPendingLLMRequests ?? []).length > 0
			}, childId)), 'fixture: the child never reached its held request')

			const viewing = await s.page.evaluate(async (id) => {
				const svc = globalThis.__voidChatThreadService
				await svc.switchToThread(id)
				return svc.state.currentThreadId
			}, childId)
			assert.equal(viewing, childId)
			assert.equal(await h.completeStubbedLLM(s.page, 0), true, 'fixture: the held child request could not be completed')

			const settledViewed = await waitFor(async () => {
				const snap = await childSnapshot(s.page, childId)
				return snap?.resultStatus === 'done' && !snap.running && snap.current && snap.messages.length > 0 ? snap : null
			})
			assert.ok(settledViewed, `the viewed child settled but did not stay loaded: ${JSON.stringify(await childSnapshot(s.page, childId))}`)
			assert.equal(settledViewed.loaded, true, 'a finished child that is being viewed must stay resident')
			assert.equal(settledViewed.windowStart, 0)
			const viewedCount = settledViewed.messages.length
			t.diagnostic(`viewed settled child kept ${viewedCount} messages`)

			const left = await s.page.evaluate(async (parentId) => {
				const svc = globalThis.__voidChatThreadService
				await svc.switchToThread(parentId)
				return svc.state.currentThreadId
			}, parent.id)
			assert.equal(left, parent.id)
			const afterLeave = await childSnapshot(s.page, childId)
			assert.equal(afterLeave.messages.length, 0, 'leaving the viewed child did not evict its messages')
			assert.equal(afterLeave.loaded, false)
			assert.equal(afterLeave.windowStart, null)

			const reopened = await s.page.evaluate(async (id) => {
				const svc = globalThis.__voidChatThreadService
				await svc.switchToThread(id)
				return { count: svc.state.allThreads[id].messages.length, window: svc._messageWindowStartOfThreadId.get(id) ?? null }
			}, childId)
			assert.equal(reopened.window, 0)
			assert.equal(reopened.count, viewedCount, 'reopening the child did not restore the whole transcript')
		})
	})

	test('continuing an evicted child loads only from its summary boundary and keeps files/report metadata', async (t) => {
		await h.withScenario('thread-residency/continued-from-summary', async (s) => {
			const parent = await setupParent(s.page)
			await h.stubLLM(s.page, INITIAL_REPORT, {
				usage: STUB_USAGE,
				toolCalls: [{ name: 'rewrite_file', rawParams: { uri: 'child-note.txt', new_content: 'written by the child\n' } }],
			})
			const childId = await spawnChild(s.page, { parentId: parent.id, alias: 'continuer', task: TASK, toolId: 'call-residency-continue-1' })

			const settled = await waitFor(async () => {
				const snap = await childSnapshot(s.page, childId)
				return snap?.resultStatus === 'done' && !snap.running && snap.messages.length === 0 ? snap : null
			})
			assert.ok(settled, `fixture: the initial child did not finish evicted: ${JSON.stringify(await childSnapshot(s.page, childId))}`)
			assert.ok(touchesChildNote(settled.resultFilesTouched), 'fixture: the initial run recorded no touched file')

			// The initial transcript is [task (0), assistant+tool call (1), tool result (2),
			// final report (3)]. A boundary of 3 makes the task, call and result disappear
			// behind the summary, leaving only the final assistant message in the suffix.
			const installed = await s.page.evaluate(({ id, summary }) => {
				const svc = globalThis.__voidChatThreadService
				const t = svc.state.allThreads[id]
				const updated = { ...t, compactionSummary: summary, compactionBoundaryIdx: 3, compactionPercent: 50 }
				svc._setState({ allThreads: { ...svc.state.allThreads, [id]: updated } })
				svc._storeThreadDurably(id, updated)
				return { boundary: updated.compactionBoundaryIdx, messages: updated.messages.length, summary: updated.compactionSummary }
			}, { id: childId, summary: SUMMARY })
			assert.equal(installed.boundary, 3)
			assert.equal(installed.messages, 0, 'fixture: the child was expected to be evicted before continuation')

			await h.stubLLM(s.page, FOLLOWUP_REPORT, { usage: STUB_USAGE, hang: true })
			const startedId = await s.page.evaluate(({ parentId, id, message }) => {
				const svc = globalThis.__voidChatThreadService
				return svc.continueSubagent({ parentThreadId: parentId, childThreadId: id, message }).childThreadId
			}, { parentId: parent.id, id: childId, message: FOLLOWUP_TASK })
			assert.equal(startedId, childId)

			const during = await waitFor(async () => {
				const snap = await childSnapshot(s.page, childId)
				if (snap?.windowStart === 3 && snap.loaded && snap.messages.length === 2) {
					const pending = await s.page.evaluate(() => (globalThis.__voidPendingLLMRequests ?? []).length)
					return pending > 0 ? { ...snap, pending } : null
				}
				return null
			})
			assert.ok(during, `continuation did not load the suffix: ${JSON.stringify(await childSnapshot(s.page, childId))}`)
			assert.deepEqual(during.messages.map(m => m.role), ['assistant', 'user'])
			assert.ok(during.messages[0].content.includes(INITIAL_REPORT), 'the kept suffix did not include the previous report')
			assert.equal(during.messages[1].content, FOLLOWUP_TASK, 'the new message was not appended at the suffix end')
			assert.ok(!JSON.stringify(during.messages).includes(TASK), 'the evicted prefix was loaded for a send')
			assert.equal(touchesChildNote(during.resultFilesTouched), true)

			const requestDuring = await h.capturedLLMRequests(s.page)
			assert.ok(requestDuring.includes('SUMMARY-MARKER'), 'the request did not start from the compaction summary')
			assert.ok(requestDuring.includes(INITIAL_REPORT), 'the request lost the kept assistant message')
			assert.ok(requestDuring.includes(FOLLOWUP_TASK), 'the request lost the new user message')
			assert.equal(requestDuring.includes(TASK), false, 'the request contained the discarded task prefix')

			assert.equal(await h.completeStubbedLLM(s.page, 0), true, 'fixture: the held follow-up request could not be completed')
			const after = await waitFor(async () => {
				const snap = await childSnapshot(s.page, childId)
				return snap?.resultStatus === 'done' && !snap.running && snap.messages.length === 0
					&& snap.resultSummary?.includes(FOLLOWUP_REPORT) ? snap : null
			})
			assert.ok(after, `the continued child did not settle back into evicted state: ${JSON.stringify(await childSnapshot(s.page, childId))}`)
			assert.equal(after.loaded, false)
			assert.equal(after.windowStart, null)
			assert.equal(after.resultSummary, FOLLOWUP_REPORT)
			assert.equal(after.initialTask, TASK, 'the original task was lost across continuation and eviction')
			assert.ok(touchesChildNote(after.resultFilesTouched), 'the earlier touched file was lost across continuation')

			const records = foldRecords(await readRecordsThrough(logPath(s.dirs, childId), 5))
			assert.deepEqual(records.map(r => r.i), [0, 1, 2, 3, 4, 5], 'continuation must append at the global index after the suffix')
			assert.equal(records[0].m.displayContent ?? records[0].m.content, TASK)
			assert.equal(records[3].m.displayContent ?? records[3].m.content, INITIAL_REPORT)
			assert.equal(records[4].m.role, 'user')
			assert.equal(records[4].m.displayContent, FOLLOWUP_TASK)
			assert.equal(records[5].m.role, 'assistant')
			assert.equal(records[5].m.displayContent ?? records[5].m.content, FOLLOWUP_REPORT)

			const survivals = await s.page.evaluate(async ({ parentId, childIdArg }) => {
				const svc = globalThis.__voidChatThreadService
				return {
					listed: svc.listChildThreads(parentId),
					joined: await svc.collectSubagents({ parentThreadId: parentId, children: [childIdArg], timeoutSeconds: 5 }).promise,
				}
			}, { parentId: parent.id, childIdArg: childId })
			assert.equal(survivals.listed[0].task, TASK)
			assert.equal(survivals.joined[0].summary, FOLLOWUP_REPORT)
			assert.ok(touchesChildNote(survivals.joined[0].filesTouched))

			await flushThreadWrites(s.page)
			const persisted = JSON.parse(s.readThread(childId) ?? '{}')
			assert.equal(persisted.resultSummary, FOLLOWUP_REPORT)
			assert.equal(persisted.initialTask, TASK)
			assert.ok(touchesChildNote(persisted.resultFilesTouched))
		})
	})

	test('a full-history reload keeps messages appended while the read is in flight', async (t) => {
		await h.withScenario('thread-residency/upgrade-race', async (s) => {
			const parent = await setupParent(s.page)
			await h.stubLLM(s.page, INITIAL_REPORT, { usage: STUB_USAGE })
			const childId = await spawnChild(s.page, { parentId: parent.id, alias: 'racer', task: TASK, toolId: 'call-residency-race-1' })

			const settled = await waitFor(async () => {
				const snap = await childSnapshot(s.page, childId)
				return snap?.resultStatus === 'done' && !snap.running && snap.messages.length === 0 ? snap : null
			})
			assert.ok(settled, `fixture: the child did not settle into an evicted state: ${JSON.stringify(await childSnapshot(s.page, childId))}`)

			// The initial transcript is [task, report]. A boundary of 1 leaves the
			// report as the suffix, so continuing the child loads only that window.
			const installed = await s.page.evaluate(({ id, summary }) => {
				const svc = globalThis.__voidChatThreadService
				const thread = svc.state.allThreads[id]
				const updated = { ...thread, compactionSummary: summary, compactionBoundaryIdx: 1, compactionPercent: 50 }
				svc._setState({ allThreads: { ...svc.state.allThreads, [id]: updated } })
				svc._storeThreadDurably(id, updated)
				return { messages: updated.messages.length, windowStart: svc._messageWindowStartOfThreadId.get(id) ?? null }
			}, { id: childId, summary: SUMMARY })
			assert.equal(installed.messages, 0, 'fixture: the child should be evicted before continuation')

			await h.stubLLM(s.page, FOLLOWUP_REPORT, { usage: STUB_USAGE, hang: true })
			await s.page.evaluate(({ parentId, id, message }) => {
				globalThis.__voidChatThreadService.continueSubagent({ parentThreadId: parentId, childThreadId: id, message })
			}, { parentId: parent.id, id: childId, message: FOLLOWUP_TASK })

			const during = await waitFor(async () => {
				const snap = await childSnapshot(s.page, childId)
				if (snap?.windowStart !== 1 || !snap.loaded || snap.messages.length !== 2) return null
				const pending = await s.page.evaluate(() => (globalThis.__voidPendingLLMRequests ?? []).length)
				return pending > 0 ? snap : null
			})
			assert.ok(during, `fixture: the continuation did not hold on its suffix window: ${JSON.stringify(await childSnapshot(s.page, childId))}`)

			// Start the full-history read and hold it after its one snapshot chunk has
			// been read from the main process. The follow-up then completes while that
			// snapshot is already fixed, so the reload can only stay correct if it keeps
			// the resident suffix instead of replacing the array with the older read.
			await s.page.evaluate((id) => {
				const svc = globalThis.__voidChatThreadService
				const channel = svc._threadStore
				const gate = {}
				globalThis.__residencyUpgradeGate = gate
				gate.originalCall = channel.call
				gate.taken = new Promise(resolve => { gate.markTaken = resolve })
				gate.releasePromise = new Promise(resolve => { gate.release = resolve })
				channel.call = async function (method, params) {
					const result = await gate.originalCall.call(channel, method, params)
					if (method === 'readChunk' && params && !params.cursor) {
						gate.markTaken()
						await gate.releasePromise
					}
					return result
				}
				globalThis.__residencyUpgradeDone = svc.ensureMessagesLoaded(id)
			}, childId)
			await s.page.evaluate(() => globalThis.__residencyUpgradeGate.taken)

			assert.equal(await h.completeStubbedLLM(s.page, 0), true, 'fixture: the held follow-up request could not be completed')
			const appended = await waitFor(() => s.page.evaluate((id) => {
				const svc = globalThis.__voidChatThreadService
				const thread = svc.state.allThreads[id]
				const last = thread?.messages[thread.messages.length - 1]
				return thread
					&& (svc._messageWindowStartOfThreadId.get(id) ?? null) === 1
					&& thread.messages.length === 3
					&& String(last?.displayContent ?? last?.content ?? '').includes('CHILD-FOLLOWUP-REPORT')
					? { windowStart: 1, count: thread.messages.length }
					: null
			}, childId))
			assert.ok(appended, `fixture: the follow-up did not finish while the full read was held: ${JSON.stringify(await childSnapshot(s.page, childId))}`)

			const merged = await s.page.evaluate(async (id) => {
				const svc = globalThis.__voidChatThreadService
				const gate = globalThis.__residencyUpgradeGate
				gate.release()
				await globalThis.__residencyUpgradeDone
				svc._threadStore.call = gate.originalCall
				delete globalThis.__residencyUpgradeGate
				delete globalThis.__residencyUpgradeDone
				const thread = svc.state.allThreads[id]
				return {
					windowStart: svc._messageWindowStartOfThreadId.get(id) ?? null,
					messages: thread.messages.map(m => ({ role: m.role, text: m.displayContent ?? m.content ?? '' })),
				}
			}, childId)

			assert.equal(merged.windowStart, 0, 'the completed read did not upgrade the thread to full history')
			assert.deepEqual(merged.messages.map(m => m.role), ['user', 'assistant', 'user', 'assistant'], 'the full reload changed the conversation shape')
			assert.equal(merged.messages[0].text, TASK)
			assert.ok(merged.messages[1].text.includes(INITIAL_REPORT))
			assert.equal(merged.messages[2].text, FOLLOWUP_TASK)
			assert.ok(merged.messages[3].text.includes(FOLLOWUP_REPORT), 'the report appended during the read was lost when the full snapshot landed')
		})
	})

	test('suffix-window readers use global indices and stored titles across a full-history upgrade', async (t) => {
		await h.withScenario('thread-residency/window-readers', async (s) => {
			await setupParent(s.page)

			const created = await s.page.evaluate(() => {
				const svc = globalThis.__voidChatThreadService
				const id = svc.createThread()
				const add = (message) => svc._addMessageToThread(id, message)
				add({
					role: 'user', content: 'OLD-USER-0', displayContent: 'OLD-USER-0',
					selections: [{ type: 'File', uri: { fsPath: '/workspace/prefix-file.ts' } }],
				})
				add({ role: 'assistant', content: '', displayContent: 'ASSISTANT-1' })
				add({ role: 'user', content: 'OLD-USER-2', displayContent: 'OLD-USER-2' })
				add({ role: 'assistant', content: '', displayContent: 'ASSISTANT-3' })
				add({ role: 'user', content: 'TRIGGER-USER-4', displayContent: 'TRIGGER-USER-4' })
				add({ role: 'assistant', content: '', displayContent: 'ASSISTANT-5' })
				return { id }
			})
			await readRecordsThrough(logPath(s.dirs, created.id), 5)

			const result = await s.page.evaluate(async ({ id, summary }) => {
				const svc = globalThis.__voidChatThreadService
				const thread = svc.state.allThreads[id]
				const updated = { ...thread, title: 'Stored Thread Title', compactionSummary: summary, compactionBoundaryIdx: 4 }
				svc._setState({ allThreads: { ...svc.state.allThreads, [id]: updated } })
				svc._storeThreadDurably(id, updated)
				svc._loadedMessageThreadIds.delete(id)
				svc._messageWindowStartOfThreadId.delete(id)
				svc._setState({ allThreads: { ...svc.state.allThreads, [id]: { ...updated, messages: [] } } })
				await svc._ensureContextLoaded(id)

				const before = {
					windowStart: svc._messageWindowStartOfThreadId.get(id) ?? null,
					messages: svc.state.allThreads[id].messages.map(m => m.displayContent ?? m.content ?? ''),
				}
				const titleFromService = svc._getThreadTitle(id)

				const inst = svc._toolsService.instantiationService
				const key = [...inst._services._entries.keys()].find(k => String(k) === 'voidIntegrationService')
				const integration = inst.invokeFunction(accessor => accessor.get(key))
				const titleFromIntegration = integration._threadTitleOf(id)
				const floored = integration._ensureScanFloor(id)
				const scanStart = integration._scanStartIdxOfThreadId.get(id) ?? null
				const lastEchoed = integration._lastEchoedUserIdxOfThreadId.get(id) ?? null

				const linkBefore = svc.getCodespanLink({ codespanStr: 'SUFFIX-SPAN', messageIdx: 0, threadId: id })
				await svc.addCodespanLink({ newLinkText: 'SUFFIX-SPAN', newLinkLocation: null, messageIdx: 0, threadId: id })
				const failedCodespanKeys = [...(svc._failedCodespanLinks.get(id)?.keys() ?? [])]
				const linkAfter = svc.getCodespanLink({ codespanStr: 'SUFFIX-SPAN', messageIdx: 0, threadId: id })

				const mru = await svc._getAllSeenFileURIs(id)
				const mruPaths = mru.map(uri => uri.fsPath)
				const windowAfterMru = svc._messageWindowStartOfThreadId.get(id) ?? 0
				if (windowAfterMru !== 0) await svc.ensureMessagesLoaded(id)
				const after = {
					windowStart: svc._messageWindowStartOfThreadId.get(id) ?? null,
					messages: svc.state.allThreads[id].messages.map(m => m.displayContent ?? m.content ?? ''),
				}
				const fullLocalFour = svc.getCodespanLink({ codespanStr: 'SUFFIX-SPAN', messageIdx: 4, threadId: id })
				const fullLocalZero = svc.getCodespanLink({ codespanStr: 'SUFFIX-SPAN', messageIdx: 0, threadId: id })

				const posted = []
				const originalPostOutbound = integration._postOutbound
				integration._postOutbound = (payload) => posted.push(payload)
				integration._scanUserMessages(id, 'window-reader-conversation')
				integration._postOutbound = originalPostOutbound

				return {
					before,
					titleFromService,
					titleFromIntegration,
					floored,
					scanStart,
					lastEchoed,
					codeCache: {
						beforeUndefined: linkBefore === undefined,
						afterNull: linkAfter === null,
						failedKeys: failedCodespanKeys,
						afterFullLocalFourNull: fullLocalFour === null,
						afterFullLocalZeroUndefined: fullLocalZero === undefined,
					},
					mruPaths,
					windowAfterMru,
					after,
					echoes: posted.filter(p => p.type === 'userMessageEcho').map(p => p.text),
				}
			}, { id: created.id, summary: SUMMARY })

			assert.equal(result.before.windowStart, 4)
			assert.deepEqual(result.before.messages, ['TRIGGER-USER-4', 'ASSISTANT-5'], 'fixture: the suffix window was not loaded from the compaction boundary')
			assert.equal(result.titleFromService, 'Stored Thread Title', 'a notification title was derived from the first user message inside the suffix')
			assert.equal(result.titleFromIntegration, 'Stored Thread Title', 'the external-chat title was derived from the first user message inside the suffix')
			assert.equal(result.floored, true, 'fixture: the scan floor was not established')
			assert.equal(result.scanStart, 4, 'the scan floor stored a local array position instead of the trigger message\'s global index')
			assert.equal(result.lastEchoed, 3, 'the echo floor was not anchored immediately before the trigger')
			assert.deepEqual(result.codeCache, {
				beforeUndefined: true,
				afterNull: true,
				failedKeys: [4],
				afterFullLocalFourNull: true,
				afterFullLocalZeroUndefined: true,
			}, 'the codespan cache was keyed by the suffix-local index instead of the message\'s global index')
			assert.deepEqual(result.mruPaths, ['/workspace/prefix-file.ts'], 'file-link history missed the evicted prefix')
			assert.equal(result.windowAfterMru, 0, 'resolving file-link history did not load the full thread')
			assert.equal(result.after.windowStart, 0)
			assert.equal(result.after.messages.length, 6)
			assert.deepEqual(result.echoes, ['TRIGGER-USER-4'], 'an old user message was replayed as new after the suffix upgraded to full history')
		})
	})
})
