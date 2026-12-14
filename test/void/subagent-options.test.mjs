/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// What a parent may say about the child it spawns: the role it runs with and the
// reasoning level of its model.
//
// Both are refused rather than ignored, for the same reason the model argument
// already was: a parent routing a job on purpose must not get a child that ran on
// the built-in persona or the default effort while the spawn reported success.
//
//   npm run test-void -- --only=subagent-options

import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as h from './harness.mjs'

before(() => h.preflight())

const ROLE_MARKER = 'ROLE-MARKER-REVIEWER'

function seedRole(workspacePath) {
	const root = join(workspacePath, '.void', 'roles')
	mkdirSync(root, { recursive: true })
	writeFileSync(join(root, 'reviewer.md'), `${ROLE_MARKER}. You review code and never edit files.\n`)
}

/** Delegation is level 3, so the run has to happen in orchestrator mode. */
const setOrchestrator = (page) => page.evaluate(async () => {
	const settings = globalThis.__voidChatThreadService._settingsService
	await settings.waitForInitState
	for (let attempt = 0; attempt < 4; attempt++) {
		await new Promise(r => setTimeout(r, 300))
		settings.state.globalSettings.chatMode = 'orchestrator'
		await new Promise(r => setTimeout(r, 200))
		if (settings.state.globalSettings.chatMode === 'orchestrator') return true
	}
	return settings.state.globalSettings.chatMode === 'orchestrator'
})

/** Rows of the current thread whose role is `tool`, newest last. */
const toolRows = (page) => page.evaluate(() => {
	const svc = globalThis.__voidChatThreadService
	const thread = svc.state.allThreads[svc.state.currentThreadId]
	// Plain text, not JSON: the assertions read the error the model would read, and JSON
	// escaping turns every quote in it into \" and hides the sentence being checked.
	return thread.messages.filter(m => m.role === 'tool').map(m => String(m.content ?? m.result ?? ''))
})

const children = (page) => page.evaluate(() => {
	const svc = globalThis.__voidChatThreadService
	const parent = svc.state.allThreads[svc.state.currentThreadId]
	return Object.values(svc.state.allThreads)
		.filter(t => t.parentThreadId === parent.id)
		.map(t => ({ id: t.id, alias: t.alias, roleName: t.roleName ?? null, model: t.draftModelSelection ? `${t.draftModelSelection.providerName}/${t.draftModelSelection.modelName}` : null }))
})

const sendWithToolCall = async (page, { message, text, tool }) => {
	await h.stubLLM(page, text, { toolCalls: [tool] })
	await page.evaluate(async (userMessage) => {
		const svc = globalThis.__voidChatThreadService
		await svc.addUserMessageAndStreamResponse({ userMessage, threadId: svc.state.currentThreadId })
	}, message)
	await h.waitForRunEnd(page)
}

describe('subagent options', () => {

	test('a named role reaches the child, and only the child', async (t) => {
		await h.withScenario('subagent-options/role', async (s) => {
			seedRole(s.dirs.workspacePath)
			await h.ensureModelSelection(s.page)
			assert.ok(await setOrchestrator(s.page), 'fixture: the run must be in orchestrator mode for a delegation')
			await h.waitForRunEnd(s.page, { timeoutMs: 2000 }).catch(() => { })

			await sendWithToolCall(s.page, {
				message: 'spawn a reviewer',
				text: 'child finished',
				tool: { name: 'run_subagent', rawParams: { alias: 'rev', task: 'TASK-MARKER review the diff', role: 'reviewer' } },
			})

			const kids = await children(s.page)
			t.diagnostic(`children ${JSON.stringify(kids)}`)
			assert.equal(kids.length, 1, 'fixture: exactly one child must have been started')
			h.assertPersistence('the child runs with the role its parent named', kids[0].roleName === 'reviewer', { subject: true })

			// The child runs beside the parent, so its own request is issued after this one
			// ends; without waiting, the only request carrying the task is the parent's.
			const childRun = await h.waitForRunEnd(s.page, { threadId: kids[0].id, timeoutMs: 30000 })
			t.diagnostic(`child run ${JSON.stringify(childRun)}`)

			// The child's own request carries the role's persona; the parent's does not.
			const requests = await s.page.evaluate(() => (globalThis.__voidLLMRequests ?? []).map(r => JSON.stringify(r)))
			const withTask = requests.filter(text => text.includes('TASK-MARKER'))
			t.diagnostic(`requests carrying the task: ${withTask.length}`)

			// The child's request is identified by its mode, not by the text it carries: the
			// parent continues at 'orchestrator' with the task inside the tool result, the
			// child runs one rung down at 'agent', and the child's title request has no
			// chatMode at all. Polled because the child runs beside the parent and its first
			// request may land after the parent's turn ends — the same race
			// subagent-delegation.test.mjs:1055 documents.
			const childRequest = await (async () => {
				const deadline = Date.now() + 20000
				for (;;) {
					const found = await s.page.evaluate(() => {
						const requests = globalThis.__voidLLMRequests ?? []
						const child = requests.find(request => request.chatMode === 'agent' && JSON.stringify(request).includes('TASK-MARKER'))
						return child ? JSON.stringify(child) : null
					})
					if (found || Date.now() > deadline) return found
					await h.sleep(200)
				}
			})()
			h.assertPersistence(
				'the request the child was actually sent carries the role as its persona',
				!!childRequest && childRequest.includes(ROLE_MARKER),
				{ subject: true },
			)
			assert.ok(!requests[0].includes(ROLE_MARKER), 'control: the parent never selected a role, so its own prompt has none')
			assert.ok(!requests[0].includes(ROLE_MARKER), 'control: the parent never selected a role, so its own prompt has none')
		})
	})

	test('an unknown role and a level the model does not have are refused', async (t) => {
		await h.withScenario('subagent-options/refusals', async (s) => {
			seedRole(s.dirs.workspacePath)
			await h.ensureModelSelection(s.page)
			assert.ok(await setOrchestrator(s.page), 'fixture: the run must be in orchestrator mode for a delegation')

			await sendWithToolCall(s.page, {
				message: 'spawn with a bad role',
				text: 'could not spawn',
				tool: { name: 'run_subagent', rawParams: { alias: 'bad-role', task: 'TASK-REFUSED-ROLE', role: 'not-a-role' } },
			})
			const rowsAfterRole = await toolRows(s.page)
			t.diagnostic(`role rows ${JSON.stringify(rowsAfterRole).slice(0, 600)}`)
			assert.equal((await children(s.page)).length, 0, 'control: a refused role must not create a child')
			h.assertPersistence(
				'an unknown role is refused with the roles that exist',
				rowsAfterRole.some(row => row.includes('role "not-a-role" is not defined') && row.includes('reviewer')),
				{ subject: true },
			)

			// The selected model has no reasoning levels (a plain ollama model), so a level
			// cannot be honoured — and refusing is the point, not falling back.
			await sendWithToolCall(s.page, {
				message: 'spawn with a level',
				text: 'could not spawn either',
				tool: { name: 'run_subagent', rawParams: { alias: 'bad-effort', task: 'TASK-REFUSED-EFFORT', reasoning_effort: 'high' } },
			})
			const rowsAfterEffort = await toolRows(s.page)
			t.diagnostic(`effort rows ${JSON.stringify(rowsAfterEffort).slice(0, 600)}`)
			assert.equal((await children(s.page)).length, 0, 'control: a refused level must not create a child')
			h.assertPersistence(
				'a reasoning level the model does not expose is refused',
				rowsAfterEffort.some(row => row.includes('has no reasoning levels')),
				{ subject: true },
			)
		})
	})

	test('the delegating prompt lists the models, levels and roles, and a child is not given the list', async (t) => {
		await h.withScenario('subagent-options/catalogue', async (s) => {
			seedRole(s.dirs.workspacePath)
			await h.ensureModelSelection(s.page)
			assert.ok(await setOrchestrator(s.page), 'fixture: the run must be in orchestrator mode for a delegation')

			// A model the fixture knows is in the settings list: the catalogue reads what the
			// user's dropdown reads, and in a test profile that list is the static defaults.
			// Selected as the chat model too, so the "current model" mark is exercised.
			const seededModel = await s.page.evaluate(() => {
				const settings = globalThis.__voidChatThreadService._settingsService
				const provider = settings.state.settingsOfProvider.ollama
				const modelName = 'catalog-probe-model'
				if (!provider.models.some(m => m.modelName === modelName)) {
					provider.models.push({ modelName, type: 'custom', isHidden: false })
				}
				settings.state.modelSelectionOfFeature['Chat'] = { providerName: 'ollama', modelName }
				return modelName
			})

			// A plain turn first, so the delegating prompt is captured without a child in flight.
			await h.stubLLM(s.page, 'ok')
			await s.page.evaluate(async () => {
				const svc = globalThis.__voidChatThreadService
				await svc.addUserMessageAndStreamResponse({ userMessage: 'what can I delegate', threadId: svc.state.currentThreadId })
			})
			await h.waitForRunEnd(s.page)

			const parentRequest = await s.page.evaluate(() => {
				const requests = globalThis.__voidLLMRequests ?? []
				const hit = requests.find(request => request.chatMode === 'orchestrator')
				return hit ? JSON.stringify(hit) : null
			})
			assert.ok(parentRequest, 'fixture: the orchestrator request was not captured')
			t.diagnostic(`catalogue present: ${parentRequest.includes('DELEGATION OPTIONS')}`)

			h.assertPersistence('the delegating prompt carries the delegation options', parentRequest.includes('DELEGATION OPTIONS'), { subject: true })
			// The model the fixture seeded is listed and marked as the chat's current one.
			assert.ok(parentRequest.includes(`ollama/${seededModel}`), 'a configured model must be listed by "provider/model"')
			assert.ok(parentRequest.includes("the chat's current model"), 'the selected model must be marked as the current one')
			// A role with no description is still listed.
			assert.ok(parentRequest.includes('- reviewer'), 'a role with no description must still be listed')

			// A child cannot delegate, so it is not told about options it cannot use.
			await sendWithToolCall(s.page, {
				message: 'spawn a reviewer',
				text: 'child finished',
				tool: { name: 'run_subagent', rawParams: { alias: 'rev', task: 'TASK-CATALOGUE review the diff', role: 'reviewer' } },
			})
			const childRequest = await (async () => {
				const deadline = Date.now() + 20000
				for (;;) {
					const found = await s.page.evaluate(() => {
						const requests = globalThis.__voidLLMRequests ?? []
						const child = requests.find(request => request.chatMode === 'agent' && JSON.stringify(request).includes('TASK-CATALOGUE'))
						return child ? JSON.stringify(child) : null
					})
					if (found || Date.now() > deadline) return found
					await h.sleep(200)
				}
			})()
			assert.ok(childRequest, 'fixture: the child request was not captured')
			assert.ok(!childRequest.includes('DELEGATION OPTIONS'), 'control: a child cannot delegate, so its prompt must not offer delegation options')
		})
	})
})
