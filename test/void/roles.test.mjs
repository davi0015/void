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
	// A description long enough to set the menu's width on its own: the picker is sized to
	// its widest option, which is how one sentence used to stretch it past the composer.
	writeFileSync(join(root, 'long-description.md'), '---\ndescription: Reviews a diff, then the surrounding module, then the tests that cover it, and writes the findings up as a numbered list for the author\n---\nLONG-DESCRIPTION-ROLE.\n')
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

	test('the chat role picker selects a role and the next request carries it', async (t) => {
		await h.withScenario('roles/picker', async (s) => {
			seedRoles(s.dirs.workspacePath)
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, 'ok')

			const triggerText = () => s.page.evaluate(() => {
				const trigger = document.querySelector('[data-void-dropdown="chat-role-picker"]')
				return trigger ? (trigger.textContent ?? '').trim() : null
			})

			t.diagnostic(`picker at rest: ${JSON.stringify(await triggerText())}`)
			h.assertPersistence('the picker starts on the built-in persona', (await triggerText()) === 'Default role', { subject: true })

			// Opened and chosen by DOM click: a fresh profile lays the onboarding page over the
			// sidebar, so a coordinate click would land on that instead of the control.
			await s.page.evaluate(() => {
				(document.querySelector('[data-void-dropdown="chat-role-picker"]'))?.click()
			})
			// Polled: opening re-reads the roles directory, so the option list arrives a task
			// after the menu does. The two waits are reported separately so a menu that never
			// opened is not confused with a list that never refreshed.
			const menuOpened = await (async () => {
				const deadline = Date.now() + 5000
				for (;;) {
					const menu = await s.page.evaluate(() => !!document.querySelector('[data-void-dropdown-menu="chat-role-picker"]'))
					if (menu || Date.now() > deadline) return menu
					await h.sleep(100)
				}
			})()
			assert.ok(menuOpened, 'fixture: clicking the picker must open its menu')
			const listedRole = await (async () => {
				const deadline = Date.now() + 5000
				for (;;) {
					const found = await s.page.evaluate(() => [...document.querySelectorAll('[data-void-dropdown-option]')].map(el => el.getAttribute('data-void-dropdown-option')))
					if (found.includes('reviewer') || Date.now() > deadline) return found
					await h.sleep(100)
				}
			})()
			t.diagnostic(`options in the open menu: ${JSON.stringify(listedRole)}`)
			// Sizing: the menu takes its width from its widest option, and a role description is
			// a sentence. Measured rather than eyeballed: before the cap this option set the menu
			// to the description's natural width and the menu ran past the sidebar.
			// Polled: floating-ui re-applies the width on its next update, so the first frames
			// report the trigger's width; two equal reads mean the layout has settled.
			const measureMenu = () => s.page.evaluate(() => {
				const el = document.querySelector('[data-void-dropdown-menu="chat-role-picker"]')
				if (!el) return null
				const rect = el.getBoundingClientRect()
				const row = document.querySelector('[data-void-dropdown-option="long-description"]')
				const spans = row ? [...row.querySelectorAll('span')] : []
				const detail = spans.length > 0 ? spans[spans.length - 1] : null
				return {
					width: Math.round(rect.width),
					right: Math.round(rect.right),
					innerWidth: window.innerWidth,
					detailTruncated: detail ? detail.scrollWidth > detail.clientWidth + 1 : null,
				}
			})
			const menu = await (async () => {
				const deadline = Date.now() + 5000
				let last = null
				for (;;) {
					const now = await measureMenu()
					if (now && last && now.width === last.width && now.width >= 160) return now
					last = now
					if (Date.now() > deadline) return now
					await h.sleep(100)
				}
			})()
			t.diagnostic(`menu: ${JSON.stringify(menu)}`)
			assert.ok(menu, 'fixture: the open menu must be measurable')
			assert.ok(menu.width >= 160, `control: the menu must stay readable (${menu.width}px)`)
			h.assertPersistence('a long role description does not widen the menu past its cap', menu.width <= 341, { subject: true })
			h.assertPersistence('the menu stays inside the window', menu.right <= menu.innerWidth, { subject: true })
			h.assertPersistence('the long description truncates rather than widening the row', menu.detailTruncated === true, { subject: true })

			await s.page.evaluate(() => {
				[...document.querySelectorAll('[data-void-dropdown-option]')]
					.find(el => el.getAttribute('data-void-dropdown-option') === 'reviewer')
					?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
			})
			await h.sleep(300)

			const selected = await s.page.evaluate(() => {
				const svc = globalThis.__voidChatThreadService
				return svc.state.allThreads[svc.state.currentThreadId]?.roleName ?? null
			})
			t.diagnostic(`picker after choose: ${JSON.stringify(await triggerText())}, thread role: ${JSON.stringify(selected)}`)
			h.assertPersistence('choosing a role in the picker stores it on the thread', selected === 'reviewer', { subject: true })
			assert.ok((await triggerText()) === 'reviewer', 'the picker must show the selection it stored')

			// And the prompt of the very next message carries it.
			await send(s.page, 'four-marker picker')
			await h.waitForRunEnd(s.page)
			const request = await s.page.evaluate(() => {
				const requests = globalThis.__voidLLMRequests ?? []
				const hit = requests.find(r => JSON.stringify(r).includes('four-marker picker') && !JSON.stringify(r).includes('chat thread titles'))
				return hit ? JSON.stringify(hit) : null
			})
			assert.ok(request, 'fixture: the message produced no captured request')
			assert.ok(request.includes('ROLE-MARKER-REVIEWER'), 'the selected role must be the persona of the next request')
		})
	})
})
