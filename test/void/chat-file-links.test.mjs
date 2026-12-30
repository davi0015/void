/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Clickable file links in chat replies and tool rows.
//
// Every such link goes through voidOpenFileFn, which used the core `vscode.open`
// command. For a plain file URI that command delegates to the opener service, whose
// editor opener calls ICodeEditorService.openCodeEditor(..., getFocusedCodeEditor()).
// Clicking a non-focusable link element blurs the DOM focus, but the code editor's
// focus tracker updates on a later task; at the click event it can still report the
// editor as focused. Code navigation then pins that editor (the preview-from-code-
// navigation setting defaults to false) and opens the clicked file in a new tab. Each
// such click can therefore leave another FileEditorInput2 — and another
// onDidChangeReadonly listener — open. Tool execution itself does not do this:
// read_file, edit_file and rewrite_file go through VoidModelService ->
// ITextModelService and create no editor inputs.
//
// The fixture renders a reply whose file spans resolve to clickable links plus a
// successful read_file tool row, opens and focuses one.txt, then clicks two.txt and
// three.txt in the reply and four.txt in the tool row. The link opener now asks
// IEditorService.openEditor directly, without a code-navigation source, so the
// preview editor is reused when preview editors are enabled (the default).
//
//   npm run test-void -- --only=chat-file-links
//   VOID_EXPECT=lost npm run test-void -- --only=chat-file-links

import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as h from './harness.mjs'

before(() => h.preflight())

const waitUntil = async (fn, timeoutMs = 10000) => {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		const value = await fn()
		if (value || Date.now() > deadline) return value
		await h.sleep(100)
	}
}

describe('chat and tool file links', () => {
	test('clicking file links while a code editor is focused reuses one preview tab', async (t) => {
		const dirs = h.createProfile('chat-file-links/preview')
		// Written before launch so the workspace search can resolve them to links.
		for (const name of ['one.txt', 'two.txt', 'three.txt', 'four.txt']) {
			writeFileSync(join(dirs.workspacePath, name), `${name} contents\n`)
		}
		const s = await h.launchVoid(dirs)
		try {
			const page = s.page

			// A fresh profile lays the onboarding page over the sidebar. Let real
			// pointer clicks through it without unmounting React's node. Wait for
			// the overlay: under a loaded runner it can mount a moment after launch.
			const neutralised = await (async () => {
				const deadline = Date.now() + 10000
				for (;;) {
					const state = await page.evaluate(() => {
						const layer = document.querySelector('.void-onboarding-container')
						if (!layer) return false
						for (const el of [layer, ...layer.querySelectorAll('*')]) {
							if (el instanceof HTMLElement) el.style.pointerEvents = 'none'
						}
						return true
					})
					if (state || Date.now() > deadline) return state
					await h.sleep(100)
				}
			})()
			assert.equal(neutralised, true, 'fixture: the onboarding overlay was absent; link clicks could not reach the transcript')

			await h.seedTestThread(page, 1, 1)
			await page.evaluate(() => {
				const svc = globalThis.__voidChatThreadService
				const id = svc.state.currentThreadId
				const thread = svc.state.allThreads[id]
				const fourTxt = svc._workspaceContextService.getWorkspace().folders[0].uri.with({ path: svc._workspaceContextService.getWorkspace().folders[0].uri.path + '/four.txt' })
				const messages = thread.messages.map((m, i) => {
					if (i === 1) return {
						...m,
						displayContent: 'Files touched by the agent: `two.txt` and `three.txt`.',
					}
					if (i === 2 && m.role === 'tool' && m.name === 'read_file') return {
						...m,
						params: { ...m.params, uri: fourTxt, startLine: null, endLine: null, pageNumber: 1 },
						rawParams: { uri: 'four.txt' },
						rawParamsStr: JSON.stringify({ uri: 'four.txt' }),
					}
					return m
				})
				const messageWindow = thread.messageWindow
					? { ...thread.messageWindow, messages: thread.messageWindow.indices.map(i => messages[i]) }
					: undefined
				svc._setState({ allThreads: { ...svc.state.allThreads, [id]: { ...thread, messages, ...(messageWindow ? { messageWindow } : {}) } } })
			})

			const linksReady = await waitUntil(() => page.evaluate(() => {
				const links = [...document.querySelectorAll('code.void-underline')].map(el => el.textContent?.trim())
				return ['two.txt', 'three.txt'].every(name => links.includes(name))
			}), 30000)
			assert.ok(linksReady, 'fixture: the two file spans did not resolve to clickable links')
			const toolRowReady = await waitUntil(() => page.evaluate(() => {
				return [...document.querySelectorAll('span')].some(el => el.textContent?.trim() === 'four.txt')
			}), 10000)
			assert.ok(toolRowReady, 'fixture: the read_file tool row for four.txt did not render')

			const readState = () => page.evaluate(async () => {
				const chat = globalThis.__voidChatThreadService
				const editorService = chat._mcpService.editorService
				const folders = chat._workspaceContextService.getWorkspace().folders
				if (folders.length === 0) return { active: null, openEditors: -1, activeInEditor: false }
				return {
					active: editorService.activeEditor?.resource?.fsPath?.replace(/\\/g, '/').split('/').pop() ?? null,
					openEditors: editorService.getEditors(0).length,
					activeInEditor: !!document.activeElement?.closest('.part.editor .monaco-editor'),
				}
			})

			// Open the setup file, then focus its code editor the way a reader would.
			await page.evaluate(async () => {
				const chat = globalThis.__voidChatThreadService
				const editorService = chat._mcpService.editorService
				const folder = chat._workspaceContextService.getWorkspace().folders[0]
				await editorService.closeEditors(editorService.getEditors(0))
				await editorService.openEditor({ resource: folder.uri.with({ path: folder.uri.path + '/one.txt' }) })
			})
			await page.locator('.part.editor .monaco-editor .view-lines').first().waitFor({ state: 'visible', timeout: 10000 })
			await page.locator('.part.editor .monaco-editor .view-lines').first().click({ position: { x: 20, y: 10 } })
			const focused = await waitUntil(async () => (await readState()).activeInEditor, 5000)
			assert.ok(focused, 'fixture: the code editor did not take focus before the link clicks')

			const before = await readState()
			assert.deepEqual({ openEditors: before.openEditors, active: before.active }, { openEditors: 1, active: 'one.txt' }, 'fixture: the setup did not leave one.txt as the only open editor')

			const steps = []
			const targets = [
				{ name: 'two.txt', locator: () => page.locator('code.void-underline').filter({ hasText: /^two\.txt$/ }).first() },
				{ name: 'three.txt', locator: () => page.locator('code.void-underline').filter({ hasText: /^three\.txt$/ }).first() },
				{ name: 'four.txt', locator: () => page.locator('span').filter({ hasText: /^four\.txt$/ }).first() },
			]
			for (const { name, locator } of targets) {
				const beforeClick = await readState()
				assert.ok(beforeClick.activeInEditor, `fixture: the code editor did not hold focus before clicking ${name}`)

				await locator().click({ timeout: 5000 })

				// Control, in both configurations: the click must actually select the target.
				const activated = await waitUntil(async () => (await readState()).active === name, 10000)
				assert.ok(activated, `the link click did not activate ${name}`)
				steps.push({ name, after: await readState() })
			}

			for (const step of steps) t.diagnostic(`after ${step.name}: ${JSON.stringify(step.after)}`)

			// Subject. In the red run the unfixed path pinned one.txt before opening
			// two.txt and pinned two.txt before opening three.txt, leaving three live
			// inputs; the tool-row click then opened four.txt in that preview without
			// reducing the count. After the fix all four visited files share one tab.
			const finalEditors = steps.at(-1).after.openEditors
			h.assertPersistence(
				`clicking file links must reuse one editor, not leave one per visited file (visited 4, ended with ${finalEditors})`,
				finalEditors === 1,
				{ subject: true },
			)
		} finally {
			await s.close()
		}
	})
})
