/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Model-reference lifecycle of edit_file and rewrite_file.
//
// This is separate from the FileEditorInput/listener leak: VoidModelService
// holds an IReference<IResolvedTextEditorModel> in `_modelRefOfURI` — a file
// contents/tokenization/undo-history reference, not an editor input.
//
// Both tools called initializeModel before checking whether the target file was
// still streaming. When the guard rejected the call, the model reference it had
// just pinned stayed in _modelRefOfURI for the window's lifetime. The guard must
// reject before acquiring anything, while an idle edit still initializes and
// keeps its reference.
//
//   npm run test-void -- --only=model-reference-lifecycle
//   VOID_EXPECT=lost npm run test-void -- --only=model-reference-lifecycle

import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as h from './harness.mjs'

before(() => h.preflight())

describe('model reference lifecycles', () => {
	test('a blocked edit leaves no model reference behind', async () => {
		await h.withScenario('model-reference-lifecycle/blocked-tools', async (s) => {
			const files = { edit: 'blocked-edit.txt', rewrite: 'blocked-rewrite.txt', allowed: 'allowed-edit.txt' }
			for (const name of Object.values(files)) {
				writeFileSync(join(s.dirs.workspacePath, name), 'original\n')
			}

			const result = await s.page.evaluate(async (files) => {
				const svc = globalThis.__voidChatThreadService
				const tools = svc._toolsService
				const commandBar = tools.commandBarService
				const models = svc._voidModelService
				const threadId = svc.state.currentThreadId
				const base = svc._workspaceContextService.getWorkspace().folders[0].uri
				const uriOf = (name) => base.with({ path: `${base.path}/${name}` })
				const uris = {
					edit: uriOf(files.edit),
					rewrite: uriOf(files.rewrite),
					allowed: uriOf(files.allowed),
				}

				const referencesBefore = Object.fromEntries(Object.entries(uris).map(([key, uri]) => [key, models._modelRefOfURI[uri.fsPath] !== undefined]))
				const streamStatesBefore = Object.fromEntries(Object.entries(uris).map(([key, uri]) => [key, commandBar.getStreamState(uri)]))

				// Put the two target files in the streaming state the guard reads. The
				// command bar exposes getStreamState through an own bound function, so
				// drive its actual state map instead of replacing the method.
				const previousStates = {}
				for (const key of ['edit', 'rewrite']) {
					const path = uris[key].fsPath
					previousStates[key] = commandBar.stateOfURI[path]
					commandBar.stateOfURI[path] = {
						...(previousStates[key] ?? { sortedDiffIds: [], sortedDiffZoneIds: [], diffIdx: null, isStreaming: false }),
						isStreaming: true,
					}
				}
				const streamStatesOverridden = Object.fromEntries(Object.entries(uris).map(([key, uri]) => [key, commandBar.getStreamState(uri)]))

				const run = async (key, toolName, params) => {
					const id = `blocked-${toolName}`
					const validated = tools.validateParams[toolName](params)
					await svc._runToolCall(threadId, toolName, id, undefined, {
						preapproved: true,
						unvalidatedToolParams: params,
						validatedParams: validated,
					})
					const messages = svc.state.allThreads[threadId]?.messages ?? []
					const row = messages.filter((m) => m.role === 'tool' && m.id === id).at(-1)
					return {
						rowType: row?.type,
						rowContent: row?.content,
						referenceAfter: models._modelRefOfURI[validated.uri.fsPath] !== undefined,
						modelLoaded: models.getModel(validated.uri).model !== null,
					}
				}

				const edit = await run('edit', 'edit_file', {
					uri: files.edit,
					edits: JSON.stringify([{ original: 'original', updated: 'changed' }]),
				})
				const rewrite = await run('rewrite', 'rewrite_file', {
					uri: files.rewrite,
					new_content: 'changed\n',
				})

				// Control, in both directions: with the streaming override removed,
				// an idle edit succeeds and still gets the strong reference the tool
				// path needs.
				for (const key of ['edit', 'rewrite']) {
					const path = uris[key].fsPath
					if (previousStates[key] === undefined) delete commandBar.stateOfURI[path]
					else commandBar.stateOfURI[path] = previousStates[key]
				}
				const control = await run('allowed', 'edit_file', {
					uri: files.allowed,
					edits: JSON.stringify([{ original: 'original', updated: 'changed' }]),
				})

				return {
					referencesBefore,
					streamStatesBefore,
					streamStatesOverridden,
					edit,
					rewrite,
					control,
				}
			}, files)

			assert.deepEqual(result.referencesBefore, { edit: false, rewrite: false, allowed: false }, 'fixture: a model reference was already held before any tool call')
			assert.deepEqual(result.streamStatesBefore, { edit: 'idle-no-changes', rewrite: 'idle-no-changes', allowed: 'idle-no-changes' }, 'fixture: the test files are not idle before the override')
			assert.deepEqual(result.streamStatesOverridden, { edit: 'streaming', rewrite: 'streaming', allowed: 'idle-no-changes' }, 'fixture: the streaming override did not stick')

			for (const [name, call] of [['edit_file', result.edit], ['rewrite_file', result.rewrite]]) {
				assert.equal(call.rowType, 'tool_error', `fixture: the streaming guard did not reject ${name}`)
				assert.match(String(call.rowContent), /Another LLM is currently making changes/, `fixture: ${name} failed for a reason other than the streaming guard`)
			}

			assert.equal(result.control.rowType, 'success', 'control: an idle edit was rejected')
			assert.equal(result.control.referenceAfter, true, 'control: an applied edit did not initialize its model reference')
			assert.equal(result.control.modelLoaded, true, 'control: the applied edit did not load its model')

			// Subject. On the unfixed path both blocked calls pinned their model first
			// and then threw, so both references remained in _modelRefOfURI.
			const leaked = [result.edit, result.rewrite].filter((call) => call.referenceAfter).length
			h.assertPersistence(
				`a rejected streaming edit must not pin a model reference (blocked calls still holding ${leaked})`,
				leaked === 0,
				{ subject: true },
			)
		})
	})
})
