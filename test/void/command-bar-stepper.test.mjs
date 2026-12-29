/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Walking a review set with the changed-file stepper.
//
// The stepper opened each visited file through code navigation. Code navigation pins
// the editor it starts from unless workbench.editor.enablePreviewFromCodeNavigation
// is enabled; that setting defaults to false, so every step left the previous file
// pinned and opened the next in a new tab. A walk through a large diff set therefore
// left one editor input per visited file; each FileEditorInput2 registers a listener
// on FilesConfigurationService.onDidChangeReadonly, which is the count the workspace's
// "potential listener LEAK detected" warning reports. The fixture uses the default
// settings, so preview editors are enabled.
//
//   npm run test-void -- --only=command-bar-stepper
//   VOID_EXPECT=lost npm run test-void -- --only=command-bar-stepper

import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as h from './harness.mjs'

before(() => h.preflight())

describe('changed-file stepper', () => {
	test('walking files reuses one editor instead of leaving one editor per file', async (t) => {
		await h.withScenario('command-bar-stepper/preview', async (s) => {
			const names = ['one.txt', 'two.txt', 'three.txt']
			for (const [i, name] of names.entries()) {
				writeFileSync(join(s.dirs.workspacePath, name), `original ${i}\n`)
			}

			const result = await s.page.evaluate(async (names) => {
				const svc = globalThis.__voidChatThreadService
				const tools = svc._toolsService
				const commandBar = tools.commandBarService
				// The IEditorService is the same workbench singleton used by the workbench;
				// it is reached through a service Void already holds so this scenario can
				// read which editors are open.
				const editorService = svc._mcpService.editorService
				const delay = (ms) => new Promise((r) => setTimeout(r, ms))
				const basename = (fsPath) => (fsPath ?? '').replace(/\\/g, '/').split('/').pop()
				const countEditors = () => editorService.getEditors(0).length
				const activeName = () => basename(editorService.activeEditor?.resource?.fsPath)

				await editorService.closeEditors(editorService.getEditors(0))
				await delay(500)
				const beforeTools = countEditors()

				// Produce three files with pending diffs through the real tool dispatch.
				const threadId = svc.state.currentThreadId
				for (const [i, name] of names.entries()) {
					const params = { uri: name, new_content: `edited ${i}\n` }
					const validated = tools.validateParams.rewrite_file(params)
					await svc._runToolCall(threadId, 'rewrite_file', `stepper-test-${i}`, undefined, {
						preapproved: true,
						unvalidatedToolParams: params,
						validatedParams: validated,
					})
				}
				await delay(1500)
				const afterTools = countEditors()
				const sorted = (commandBar.sortedURIs ?? []).map((u) => basename(u.fsPath))
				if (sorted.length !== names.length) {
					return { beforeTools, afterTools, sorted, opened: null, steps: [] }
				}

				// An editor is open when the bar is on screen; its controls and the
				// keybinding both act on the active code editor's group.
				await editorService.openEditor({ resource: commandBar.sortedURIs[0] })
				await delay(800)
				const opened = { editors: countEditors(), active: activeName() }

				// The bar's Next button and keybinding call this same method.
				const steps = []
				for (let idx = 0; idx < names.length; idx++) {
					await commandBar.goToURIIdx(idx)
					await delay(500)
					steps.push({ idx, target: sorted[idx], editors: countEditors(), active: activeName() })
				}
				return { beforeTools, afterTools, sorted, opened, steps }
			}, names)

			// Fixture guards. The first three are preconditions for the subject: the
			// tools must create the review set without opening tabs, and the stepper
			// must actually move between the files.
			assert.equal(result.beforeTools, 0, 'fixture: an editor was already open before the review set was created')
			assert.equal(result.afterTools, 0, 'fixture: creating the review set opened an editor by itself')
			assert.deepEqual(result.sorted, names, 'fixture: the three edited files are not the stepper\'s review set')
			assert.deepEqual(result.opened, { editors: 1, active: names[0] }, 'fixture: the first changed file did not open as the active editor')
			for (const step of result.steps) {
				t.diagnostic(`step ${step.idx}: ${step.editors} editors open, active ${step.active}`)
				assert.equal(step.active, step.target, `the stepper did not activate ${step.target} at step ${step.idx}`)
			}

			// Subject. In the failing configuration each visited file is pinned and
			// left open, so three steps end with three editors (and three
			// FileEditorInput2s). The stepper should reuse one preview editor.
			const finalEditors = result.steps.at(-1)?.editors
			h.assertPersistence(
				`the stepper must leave one editor, not one per visited file (visited ${names.length}, ended with ${finalEditors})`,
				finalEditors === 1,
				{ subject: true },
			)
		})
	})
})
