/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Renaming a pinned chat tab by double-clicking its title.
//
// A tab title is an inline text field: the tab's own `onDoubleClick` sets the
// editing id and the next render replaces the label with an input. When the label
// cascade was centralised into `threadLabelOf`, the tab strip's declaration of
// `customTitle` and `firstMsgLabel` was removed with the old inline cascade, but
// the rename handlers below still read those two identifiers. `.tsx` is outside the
// compiler's include, so nothing type-checked; at runtime every double-click (and
// every right-click Rename action) threw `ReferenceError` in the handler and the
// title never became editable.
//
// The test drives real pointer events at the title's coordinates. The control
// double-clicks the active empty tab to prove the pointer fixture reaches the
// handler. The subject double-clicks the older pinned tab while the empty landing
// page is current: the first click switches threads and the rename input must
// open on that tab, then accept a typed title on Enter.
//
//   npm run test-void -- --only=sidebar-thread-tabs

import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import * as h from './harness.mjs'

before(() => h.preflight())

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

async function waitFor(fn, { tries = 100, ms = 100 } = {}) {
	let value
	for (let i = 0; i < tries; i++) {
		value = await fn()
		if (value) return value
		await sleep(ms)
	}
	return value
}

/** The centre of a tab's title span, read from the live DOM. */
async function titlePoint(page, tabId) {
	const point = await page.evaluate((id) => {
		const tab = document.querySelector(`[data-tab-id="${id}"]`)
		if (!tab) return null
		// The title is the one non-empty span in the tab: the status dot and
		// provenance icons are spans without text, and the close control is a button.
		const title = [...tab.querySelectorAll('span')]
			.filter(el => (el.textContent ?? '').trim().length > 0)
			.sort((a, b) => (b.textContent ?? '').length - (a.textContent ?? '').length)[0]
		if (!title) return null
		const rect = title.getBoundingClientRect()
		return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, text: (title.textContent ?? '').trim() }
	}, tabId)
	return point
}

async function renameInputValue(page, tabId) {
	return page.evaluate((id) => {
		const input = document.querySelector(`[data-tab-id="${id}"] input`)
		return input instanceof HTMLInputElement ? input.value : null
	}, tabId)
}

describe('sidebar thread tabs', () => {

	test('double-clicking a tab title renames it from the landing page', async (t) => {
		await h.withScenario('thread-tabs/rename-from-landing', async (s) => {
			await h.ensureModelSelection(s.page)

			// Build the state: an older pinned conversation, then a fresh empty thread
			// opened on top of it. That is the landing page the app starts on.
			await h.seedTestThread(s.page, 2)
			const before = await s.page.evaluate(() => {
				const svc = globalThis.__voidChatThreadService
				const oldId = svc.state.currentThreadId
				svc.openNewThread()
				return {
					oldId,
					oldMessages: svc.state.allThreads[oldId]?.messages.length ?? 0,
					landingId: svc.state.currentThreadId,
					pinned: [...svc.state.pinnedThreadIds],
				}
			})
			t.diagnostic(`tabs before rename: ${JSON.stringify(before)}`)
			assert.ok(before.oldMessages > 0, 'fixture: the older thread has no messages, so it would render the landing tree too')
			assert.notEqual(before.landingId, before.oldId, 'fixture: openNewThread reused the thread it was supposed to leave behind')
			assert.ok(before.pinned.includes(before.oldId) && before.pinned.includes(before.landingId), 'fixture: both threads must be pinned to have tabs')

			const rendered = await waitFor(() => s.page.evaluate(({ oldId, landingId }) => {
				const svc = globalThis.__voidChatThreadService
				return {
					oldTab: !!document.querySelector(`[data-tab-id="${oldId}"]`),
					landingTab: !!document.querySelector(`[data-tab-id="${landingId}"]`),
					oldIsCurrent: svc.state.currentThreadId === oldId && svc.state.allThreads[oldId]?.messages.length > 0,
					landingIsCurrent: svc.state.currentThreadId === landingId && svc.state.allThreads[landingId]?.messages.length === 0,
				}
			}, { oldId: before.oldId, landingId: before.landingId }), { tries: 100, ms: 100 })
			t.diagnostic(`rendered tabs: ${JSON.stringify(rendered)}`)
			assert.equal(rendered.oldTab, true, 'fixture: the older thread has no tab')
			assert.equal(rendered.landingTab, true, 'fixture: the empty current thread has no tab')
			assert.equal(rendered.landingIsCurrent, true, 'fixture: the empty thread is not the current landing page')

			// A fresh profile lays the onboarding page over the sidebar. This test is about
			// real pointer events reaching the tab strip, so let them through the overlay
			// (neutralising pointer events rather than unmounting React's node).
			const neutralised = await s.page.evaluate(() => {
				const layer = document.querySelector('.void-onboarding-container')
				if (!layer) return false
				for (const el of [layer, ...layer.querySelectorAll('*')]) {
					if (el instanceof HTMLElement) el.style.pointerEvents = 'none'
				}
				return true
			})
			assert.equal(neutralised, true, 'fixture: the onboarding overlay was absent; the click pass-through is untested')

			// Control: the active empty tab's double-click opens rename mode. It proves
			// the pointer fixture reaches the tab handler; before the fix it failed like
			// the subject, because both tabs share the broken handler.
			const landingPoint = await titlePoint(s.page, before.landingId)
			assert.ok(landingPoint, 'fixture: the active tab has no title span')
			await s.page.mouse.dblclick(landingPoint.x, landingPoint.y)
			const controlValue = await waitFor(() => renameInputValue(s.page, before.landingId), { tries: 100, ms: 100 })
			t.diagnostic(`active-tab rename input: ${JSON.stringify(controlValue)}`)
			assert.notEqual(controlValue, null, 'the control double-click on the active tab did not open the rename input')
			await s.page.keyboard.press('Escape')
			assert.ok(await waitFor(async () => (await renameInputValue(s.page, before.landingId)) === null, { tries: 100, ms: 100 }), 'Escape did not leave rename mode')

			// Subject: double-click the older tab from the landing page. The first click
			// switches threads; the rename input must open and keep its value across that
			// switch.
			const oldPoint = await titlePoint(s.page, before.oldId)
			assert.ok(oldPoint, 'fixture: the older tab has no title span')
			await s.page.mouse.dblclick(oldPoint.x, oldPoint.y)
			const editing = await waitFor(() => s.page.evaluate((id) => {
				const svc = globalThis.__voidChatThreadService
				const input = document.querySelector(`[data-tab-id="${id}"] input`)
				return input instanceof HTMLInputElement
					? { current: svc.state.currentThreadId, value: input.value, focused: document.activeElement === input }
					: null
			}, before.oldId), { tries: 100, ms: 100 })
			t.diagnostic(`inactive-tab rename input: ${JSON.stringify(editing)}`)
			assert.ok(editing, 'double-clicking an inactive tab title from the landing page did not open the rename input')
			assert.equal(editing.current, before.oldId, 'fixture: the first click did not switch to the older thread')

			const renamed = 'Renamed from landing'
			const input = s.page.locator(`[data-tab-id="${before.oldId}"] input`)
			await input.fill(renamed)
			await s.page.keyboard.press('Enter')
			const committed = await waitFor(() => s.page.evaluate(({ id, title }) => {
				const svc = globalThis.__voidChatThreadService
				const tab = document.querySelector(`[data-tab-id="${id}"]`)
				return svc.state.allThreads[id]?.customTitle === title && !tab?.querySelector('input')
					? { customTitle: svc.state.allThreads[id].customTitle, tabText: tab?.textContent ?? '' }
					: null
			}, { id: before.oldId, title: renamed }), { tries: 100, ms: 100 })
			t.diagnostic(`renamed: ${JSON.stringify(committed)}`)
			assert.ok(committed, 'the rename was not stored, or the input did not close on Enter')
			assert.ok(committed.tabText.includes(renamed), `the tab does not show its custom title: ${committed.tabText}`)
		})
	})
})
