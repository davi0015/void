/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// The agent reading an image file from disk, without the user pasting it into chat.
//
// `read_image` returns a detailed description produced by a vision-capable model: the
// thread's own model when it supports vision, otherwise the configured Vision Helper.
// The image is never placed in the tool result as bytes, so the feature works even
// when the Chat model has no vision channel. The three scenarios below distinguish
// the model-selection paths and the error when neither path is available.
//
//   npm run test-void -- --only=agent-read-image

import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as h from './harness.mjs'

before(() => h.preflight())

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// A valid 1x1 PNG; the stub transport never decodes it, but the file has to carry a
// real image header because read_image derives the MIME type from the bytes.
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='
const HELPER_TEXT = 'HELPER-DESCRIPTION: a tiny test image with a red pixel.'

async function waitFor(fn, { tries = 100, ms = 100 } = {}) {
	let value
	for (let i = 0; i < tries; i++) {
		value = await fn()
		if (value) return value
		await sleep(ms)
	}
	return value
}

/** Pokes model selections past the startup echo, like the harness's model fixture. */
async function selectModels(page, selections) {
	return page.evaluate(async (wanted) => {
		const settings = globalThis.__voidChatThreadService._settingsService
		await settings.waitForInitState
		for (let attempt = 0; attempt < 4; attempt++) {
			await new Promise(r => setTimeout(r, 300))
			for (const [feature, selection] of Object.entries(wanted)) {
				settings.state.modelSelectionOfFeature[feature] = selection
			}
			await new Promise(r => setTimeout(r, 200))
			const ok = Object.entries(wanted).every(([feature, selection]) => {
				const actual = settings.state.modelSelectionOfFeature[feature]
				return selection === null
					? actual === null
					: actual?.providerName === selection.providerName && actual?.modelName === selection.modelName
			})
			if (ok) return true
		}
		return false
	}, selections)
}

async function callReadImage(page, toolId, params) {
	return page.evaluate(async ({ id, args }) => {
		const svc = globalThis.__voidChatThreadService
		const threadId = svc.state.currentThreadId
		await svc._runToolCall(threadId, 'read_image', id, undefined, {
			preapproved: false,
			unvalidatedToolParams: args,
		})
		const row = svc.state.allThreads[threadId].messages.find(m => m.id === id)
		return {
			threadId,
			type: row?.type ?? null,
			content: row?.content ?? '',
			result: row?.result ?? null,
		}
	}, { id: toolId, args: params })
}

async function helperRequests(page) {
	return page.evaluate(() => {
		const requests = globalThis.__voidLLMRequests ?? []
		return requests
			.filter(request => request.modelSelection?.providerName === 'openAI' && request.modelSelection?.modelName === 'gpt-4o')
			.map(request => ({
				modelSelection: request.modelSelection,
				loggingName: request.logging?.loggingName ?? null,
				hasImage: JSON.stringify(request.messages ?? []).includes('data:image/png;base64'),
				hasQuestion: JSON.stringify(request.messages ?? []).includes('what color is the pixel?'),
			}))
	})
}

describe('agent read image', () => {

	test('read_image uses a configured Vision Helper when the chat model cannot see images', async (t) => {
		await h.withScenario('agent-read-image/vision-helper', async (s) => {
			writeFileSync(join(s.dirs.workspacePath, 'shot.png'), Buffer.from(PNG_1X1, 'base64'))
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, HELPER_TEXT)
			const selected = await selectModels(s.page, {
				Chat: { providerName: 'ollama', modelName: 'qwen2.5-coder:7b' },
				VisionHelper: { providerName: 'openAI', modelName: 'gpt-4o' },
			})
			assert.equal(selected, true, 'fixture: could not select a non-vision Chat model with a Vision Helper')

			const out = await callReadImage(s.page, 'call-read-vision-helper', { uri: 'shot.png', question: 'what color is the pixel?' })
			t.diagnostic(`read_image (helper): ${JSON.stringify(out).slice(0, 500)}`)
			assert.equal(out.type, 'success', `read_image failed: ${out.content}`)
			assert.equal(out.result?.description, HELPER_TEXT, 'the helper description did not reach the tool result')
			assert.equal(out.result?.mimeType, 'image/png')
			assert.equal(out.result?.fileName, 'shot.png')

			const requests = await helperRequests(s.page)
			t.diagnostic(`helper requests: ${JSON.stringify(requests)}`)
			assert.ok(requests.length > 0, 'no request was sent to the configured Vision Helper')
			assert.ok(requests.some(request => request.hasImage), 'the helper request did not carry the image data URL')
			assert.ok(requests.some(request => request.hasQuestion), 'the question was not passed to the vision model')
			assert.ok(requests.every(request => request.loggingName === 'VisionHelper - Image Description'), 'the image did not go through the vision-helper prompt')

			// The row has to render at all; a builtin tool without a UI entry vanishes
			// from the transcript while the state assertions still pass.
			assert.ok(await waitFor(() => s.page.evaluate(() => (document.body.textContent ?? '').includes('shot.png'))), 'the read_image row did not render in the chat')
		})
	})

	test('read_image uses the chat model itself when it supports vision', async (t) => {
		await h.withScenario('agent-read-image/vision-chat', async (s) => {
			writeFileSync(join(s.dirs.workspacePath, 'shot.png'), Buffer.from(PNG_1X1, 'base64'))
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, HELPER_TEXT)
			const selected = await selectModels(s.page, {
				Chat: { providerName: 'openAI', modelName: 'gpt-4o' },
				VisionHelper: null,
			})
			assert.equal(selected, true, 'fixture: could not select the vision-capable Chat model')

			const out = await callReadImage(s.page, 'call-read-vision-chat', { uri: 'shot.png' })
			t.diagnostic(`read_image (chat vision): ${JSON.stringify(out).slice(0, 500)}`)
			assert.equal(out.type, 'success', `read_image failed: ${out.content}`)
			assert.equal(out.result?.description, HELPER_TEXT)

			const requests = await helperRequests(s.page)
			t.diagnostic(`vision-chat requests: ${JSON.stringify(requests)}`)
			assert.ok(requests.length > 0, 'the vision-capable Chat model was not called')
			assert.ok(requests.some(request => request.hasImage), 'the Chat model request did not carry the image data URL')
		})
	})

	test('read_image says what to configure when neither model can see images', async (t) => {
		await h.withScenario('agent-read-image/no-vision', async (s) => {
			writeFileSync(join(s.dirs.workspacePath, 'shot.png'), Buffer.from(PNG_1X1, 'base64'))
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, HELPER_TEXT)
			const selected = await selectModels(s.page, {
				Chat: { providerName: 'ollama', modelName: 'qwen2.5-coder:7b' },
				VisionHelper: null,
			})
			assert.equal(selected, true, 'fixture: could not select a non-vision model without a helper')

			const out = await callReadImage(s.page, 'call-read-no-vision', { uri: 'shot.png' })
			t.diagnostic(`read_image (no vision): ${JSON.stringify(out).slice(0, 500)}`)
			assert.equal(out.type, 'tool_error', 'a text-only model with no Vision Helper accepted the image')
			assert.match(out.content, /Vision Helper/i, `the error does not say what to configure: ${out.content}`)
			assert.match(out.content, /cannot see images/i, `the error does not name the cause: ${out.content}`)
		})
	})
})
