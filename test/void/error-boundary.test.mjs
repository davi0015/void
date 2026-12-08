/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// A render error clears when the current thread changes, instead of replacing the
// chat pane until the window is reloaded — and when the error is one the per-area
// boundaries cannot catch, the pane it replaces still offers a way out.
//
// The boundary that wraps the chat exists so one bad render does not take the
// sidebar with it, but it had no way back: `hasError` stayed true for the session,
// which turned any transient render failure — the 1.5.0 startup landing raced the
// first render and threw `Current thread should never be undefined` — into a pane
// that could only be recovered by restarting, which repeated the race. The service
// underneath was healthy the whole time.
//
// So the behaviour under test is recovery, not the error: the same throw is induced
// on purpose, then the current thread is changed and the pane must come back.
//
//   npm run test-void -- --only=error-boundary

import { describe, test, before } from 'node:test'
import * as h from './harness.mjs'

before(() => h.preflight())

const PROBE = 'boundary probe: render failed'

describe('chat pane error boundary', () => {

	test('a transient render error clears when the current thread changes', async () => {
		await h.withScenario('error-boundary/reset', async (s) => {
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, 'ok')
			// A thread with messages, so `openNewThread` below creates a *new* thread
			// rather than reusing the empty current one — the reset key has to change.
			await s.page.evaluate(async () => {
				const svc = globalThis.__voidChatThreadService
				await svc.addUserMessageAndStreamResponse({ userMessage: 'boundary fixture', threadId: svc.state.currentThreadId })
			})
			await h.waitForRunEnd(s.page)

			// Induce the failure the way a race does: the next render throws.
			const crashed = await s.page.evaluate(async (probe) => {
				const svc = globalThis.__voidChatThreadService
				svc.__boundaryProbeOriginal = svc.getCurrentThread
				svc.getCurrentThread = () => { throw new Error(probe) }
				svc._setState({}) // notifies the React bridge
				const deadline = Date.now() + 10000
				while (Date.now() < deadline) {
					if ((document.body?.innerText ?? '').includes(probe)) return true
					await new Promise(r => setTimeout(r, 100))
				}
				return false
			}, PROBE)
			// Control: the induced render error really did replace the pane. Without
			// this the recovery assertion below could pass by never breaking anything.
			h.assertPersistence('the pane showed the induced render error', crashed, {})

			// Repair the service and change the current thread, which is what the
			// boundary watches. The chat input coming back is what "recovered" means —
			// the error text disappearing alone would also happen if the pane stayed
			// blank.
			const recovered = await s.page.evaluate(async (probe) => {
				const svc = globalThis.__voidChatThreadService
				svc.getCurrentThread = svc.__boundaryProbeOriginal
				delete svc.__boundaryProbeOriginal
				svc.openNewThread()
				const deadline = Date.now() + 10000
				while (Date.now() < deadline) {
					const text = document.body?.innerText ?? ''
					if (!text.includes(probe) && document.querySelector('[data-void-chat-input]')) return true
					await new Promise(r => setTimeout(r, 100))
				}
				return false
			}, PROBE)

			h.assertPersistence('the chat pane came back after the current thread changed', recovered, { subject: true })
		})
	})

	// The boundary's reset key is the current thread id, and the control that changes
	// it lives *inside* the boundary. So a throw that escapes the per-area boundaries
	// used to leave a one-line box with no way to change the key and no way to send:
	// the pane could only be recovered by restarting. The fallback now carries the two
	// affordances that end the state — switch thread and retry — and this scenario
	// uses the one a user would: a click on another thread in the fallback.
	test('a render error that replaces the sidebar can be left by clicking a thread in the fallback', async () => {
		await h.withScenario('error-boundary/fallback', async (s) => {
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, 'ok')
			await s.page.evaluate(async () => {
				const svc = globalThis.__voidChatThreadService
				await svc.addUserMessageAndStreamResponse({ userMessage: 'fallback fixture', threadId: svc.state.currentThreadId })
			})
			await h.waitForRunEnd(s.page)
			// A second thread, so the fallback has somewhere to switch to.
			await s.page.evaluate(() => globalThis.__voidChatThreadService.openNewThread())
			await h.sleep(500)

			// Throw from a call the sidebar makes while rendering itself, which is the
			// case the per-area boundaries cannot catch. The control is the replacement
			// itself — the error on screen and the input gone — which is true whether the
			// boundary shows its old one-line box or the fallback under test.
			const crashed = await s.page.evaluate(async (probe) => {
				const svc = globalThis.__voidChatThreadService
				svc.__boundaryProbeOriginal = svc.getCurrentThread
				svc.getCurrentThread = () => { throw new Error(probe) }
				svc._setState({})
				const deadline = Date.now() + 10000
				while (Date.now() < deadline) {
					const replaced = (document.body?.innerText ?? '').includes(probe) && !document.querySelector('[data-void-chat-input]')
					if (replaced) return true
					await new Promise(r => setTimeout(r, 100))
				}
				return false
			}, PROBE)
			h.assertPersistence('the induced render error replaced the chat pane', crashed, {})

			// Repair the service first: the fallback's job is to get the user out, not to
			// survive a permanently broken service. A null target means the pane has no
			// way out at all, which is exactly what the subject assertion records.
			const target = await s.page.evaluate(() => {
				const svc = globalThis.__voidChatThreadService
				svc.getCurrentThread = svc.__boundaryProbeOriginal
				delete svc.__boundaryProbeOriginal
				const rows = [...document.querySelectorAll('[data-crash-fallback-thread]')]
				const other = rows.find(r => r.getAttribute('data-crash-fallback-thread') !== svc.state.currentThreadId)
				return other?.getAttribute('data-crash-fallback-thread') ?? null
			})

			// Dispatched on the element rather than hit-tested: a fresh profile still has
			// the onboarding page laid over the sidebar, so a coordinate click lands on
			// that overlay instead of the button. The element's own click handler — the
			// affordance this scenario is about — is what fires either way.
			await s.page.evaluate((id) => {
				document.querySelector(`[data-crash-fallback-thread="${id}"]`)?.click()
			}, target)

			const recovered = !!target && await s.page.evaluate(async ({ probe, wanted }) => {
				const deadline = Date.now() + 10000
				while (Date.now() < deadline) {
					const text = document.body?.innerText ?? ''
					const switched = globalThis.__voidChatThreadService.state.currentThreadId === wanted
					if (switched && !text.includes(probe) && document.querySelector('[data-void-chat-input]')) return true
					await new Promise(r => setTimeout(r, 100))
				}
				return false
			}, { probe: PROBE, wanted: target })

			h.assertPersistence(
				`clicking a thread in the fallback restored the chat pane (fallback ${target ? 'listed' : 'did not list'} another thread)`,
				recovered, { subject: true },
			)
		})
	})
})
