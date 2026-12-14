/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Roles: a persona the user writes, selected per thread, taking effect on the next
// request.
//
// A role replaces the built-in persona block and nothing else — the chat mode's own
// instruction, the tool definitions and the mechanics stay generated, because a
// user-written persona that had to restate them would drift from what the agent can
// actually call. These scenarios assert both halves: the role's text arrives, and the
// non-persona text survives it.
//
// Workspace roles only: the global root is the real user home, and a test must not
// write there.
//
//   npm run test-void -- --only=roles

import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as h from './harness.mjs'

before(() => h.preflight())

const BUILT_IN_PERSONA = 'pragmatic senior software engineer'
const MECHANICS = "NEVER reject the user's query."

function seedRoles(workspacePath) {
	const root = join(workspacePath, '.void', 'roles')
	mkdirSync(root, { recursive: true })
	// No frontmatter at all: the name comes from the file name, the body is the persona.
	writeFileSync(join(root, 'reviewer.md'), 'ROLE-MARKER-REVIEWER. You review code and never edit files.\n')
	// Frontmatter for the description only; it must not leak into the persona.
	writeFileSync(join(root, 'tutor.md'), '---\ndescription: Teaches instead of doing\n---\nROLE-MARKER-TUTOR. You explain every step.\n')
}

/**
 * The chat request that carried `marker`, as text.
 *
 * Not simply the last request: a send also triggers the thread-title request, whose
 * system message is the title generator's, so the last capture is the wrong one. The
 * marker is the user message this scenario sent, which only the chat request carries.
 */
const requestOf = (page, marker) => page.evaluate((needle) => {
	const requests = globalThis.__voidLLMRequests ?? []
	const hit = requests.find(request => JSON.stringify(request).includes(needle))
	return hit ? JSON.stringify(hit) : null
}, marker)

const send = (page, message) => page.evaluate(async (text) => {
	const svc = globalThis.__voidChatThreadService
	await svc.addUserMessageAndStreamResponse({ userMessage: text, threadId: svc.state.currentThreadId })
}, message)

describe('roles', () => {

	test('no selection uses the built-in persona', async () => {
		await h.withScenario('roles/built-in', async (s) => {
			seedRoles(s.dirs.workspacePath)
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, 'ok')

			await send(s.page, 'turn-one-marker')
			await h.waitForRunEnd(s.page)

			const request = await requestOf(s.page, 'turn-one-marker')
			assert.ok(request, 'fixture: the stub was handed a request')
			// Control, in both directions: a role on disk is not a role in use.
			assert.ok(request.includes(BUILT_IN_PERSONA), 'the built-in persona must be the default')
			assert.ok(!request.includes('ROLE-MARKER-REVIEWER'), 'a role file on disk must not be applied without a selection')
		})
	})

	test('switching a role mid-thread changes the next request, and only the persona', async (t) => {
		await h.withScenario('roles/switch', async (s) => {
			seedRoles(s.dirs.workspacePath)
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, 'ok')
			const setRole = (name) => s.page.evaluate((roleName) => {
				const svc = globalThis.__voidChatThreadService
				svc.setThreadRole(svc.state.currentThreadId, roleName)
			}, name)

			await send(s.page, 'turn-two-marker')
			await h.waitForRunEnd(s.page)
			const before = await requestOf(s.page, 'turn-two-marker')
			assert.ok(before?.includes(BUILT_IN_PERSONA), 'fixture: the thread started on the built-in persona')

			await setRole('reviewer')
			await send(s.page, 'turn-three-marker')
			await h.waitForRunEnd(s.page)
			const reviewer = await requestOf(s.page, 'turn-three-marker')
			t.diagnostic(`reviewer request ${(reviewer ?? '').length} chars`)

			// Same thread, no new chat: the selection reached the very next request.
			h.assertPersistence('a selected role is the persona of the next request in the same thread', !!reviewer?.includes('ROLE-MARKER-REVIEWER'), { subject: true })
			assert.ok(!reviewer.includes(BUILT_IN_PERSONA), 'the role must replace the built-in persona, not stack on it')
			// Not the persona: the mechanics and the tool surface are generated, not authored.
			assert.ok(reviewer.includes(MECHANICS), 'the mechanics must survive a role')
			assert.ok(reviewer.includes('Available tools') || reviewer.includes('read_file'), 'the tool surface must survive a role')

			// And switching again replaces the previous persona rather than appending to it.
			await setRole('tutor')
			await send(s.page, 'turn-four-marker')
			await h.waitForRunEnd(s.page)
			const tutor = await requestOf(s.page, 'turn-four-marker')
			h.assertPersistence('switching again replaces the previous role text', !!tutor?.includes('ROLE-MARKER-TUTOR'), { subject: true })
			assert.ok(!tutor.includes('ROLE-MARKER-REVIEWER'), 'the previous role must be gone, not accumulated')
			assert.ok(!tutor.includes('description: Teaches'), 'frontmatter is not part of the persona')
			assert.ok(tutor.includes(MECHANICS), 'the mechanics must survive a switch')
		})
	})
})
