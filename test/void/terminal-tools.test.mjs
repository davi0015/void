/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// What the agent knows about the terminal it is driving, and what driving it costs
// the user.
//
// Three things were wrong, and this file pins the two that are observable from
// outside the tool:
//
//  1. The volatile context listed running terminals but never said what shell a
//     new command would land in, so the model had to learn PowerShell vs cmd vs
//     wsl by trial and error.
//  2. Opening and running on a persistent terminal took keyboard focus, so a user
//     typing in the chat box lost their caret mid-sentence. The reveal is needed —
//     the terminal has to be attached for its xterm and command detection to exist
//     — but the focus is not.
//
//  3. A shell VS Code cannot inject shell integration into (cmd, wsl) had no
//     completion signal at all: every command resolved only by the inactivity
//     timeout, and status was unknown forever. The tool now appends an exit-code
//     marker to the command line. The last scenario covers that path.
//
// The focus scenario drives the *chat input* rather than a synthetic element.
// That matters: the reveal re-renders the sidebar, so a probe element survives a
// broken restore that the real input does not, and an earlier version of this
// test passed while the bug was still there.
//
//   npm run test-void -- --only=terminal-tools

import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import * as h from './harness.mjs'

before(() => h.preflight())

const isWindows = process.platform === 'win32'

/** Sends one user message and lets the stubbed model answer it. */
async function send(page, userMessage) {
	await page.evaluate(async (text) => {
		const svc = globalThis.__voidChatThreadService
		await svc.addUserMessageAndStreamResponse({ userMessage: text, threadId: svc.state.currentThreadId })
	}, userMessage)
}

/**
 * Drives one tool through the same entry the agent loop uses, and returns its row.
 *
 * `validated` is the params object a preapproved call dispatches with, so the two
 * have to agree — validation is skipped on this path, so the shape is not checked
 * for us.
 */
async function callTool(page, { name, params, validated, toolId, threadId }) {
	return page.evaluate(async ({ nameArg, paramsArg, validatedArg, idArg, threadIdArg }) => {
		const svc = globalThis.__voidChatThreadService
		const threadId = threadIdArg ?? svc.state.currentThreadId
		const res = await svc._runToolCall(threadId, nameArg, idArg, undefined, {
			preapproved: true,
			unvalidatedToolParams: paramsArg,
			validatedParams: validatedArg ?? paramsArg,
		})
		const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === idArg)
		return {
			interrupted: res.interrupted === true,
			rowType: row?.type,
			rowContent: row?.content ?? '',
			rowResult: row?.type === 'success' ? row.result : undefined,
		}
	}, { nameArg: name, paramsArg: params, validatedArg: validated, idArg: toolId, threadIdArg: threadId })
}

/** True while the caret is in a chat textarea — not in xterm's hidden one. */
function focusIsInChatInput(page) {
	return page.evaluate(() => {
		const el = document.activeElement
		return !!el && el.tagName === 'TEXTAREA' && !el.closest('.xterm')
	})
}

describe('terminal tooling', () => {

	test('the prompt names the shell a new command will run in', async (t) => {
		await h.withScenario('terminal-tools/shell', async (s) => {
			const page = s.page
			await h.ensureModelSelection(page)
			await h.stubLLM(page, 'ok')
			await send(page, 'what shell will you use?')
			await h.waitForRunEnd(page)

			const requests = await h.capturedLLMRequests(page)
			const named = /Default shell/i.test(requests)
			const at = requests.indexOf('Open files:')
			t.diagnostic('context: ' + (at < 0 ? 'NO SYSTEM_INFO IN REQUEST' : requests.slice(at, at + 160)))

			assert.ok(
				named,
				'the volatile context never says which shell a command will run in, so the model has to ' +
				'discover PowerShell vs cmd vs wsl by running something and reading the error',
			)
		})
	})

	test('opening and running a persistent command leaves focus in the chat input', async (t) => {
		await h.withScenario('terminal-tools/focus-' + Date.now(), async (s) => {
			const page = s.page


			const focusedBefore = await page.evaluate(() => {
				const chat = [...document.querySelectorAll('textarea')].find(el => !el.closest('.xterm') && el.offsetParent !== null)
				chat?.focus()
				const el = document.activeElement
				return !!el && el.tagName === 'TEXTAREA' && !el.closest('.xterm')
			})
			assert.ok(focusedBefore, 'the fixture could not focus the chat input, so the scenario proves nothing')

			const focusedBeforeTool = await focusIsInChatInput(page)
			t.diagnostic('focus just before open: ' + focusedBeforeTool)
			const opened = await callTool(page, {
				name: 'open_persistent_terminal',
				params: { cwd: null },
				validated: { cwd: null },
				toolId: 'call-open',
			})
			t.diagnostic(`open: ${opened.rowType} ${JSON.stringify(opened.rowResult)}`)
			assert.equal(opened.rowType, 'success', `the terminal did not open: ${opened.rowContent.slice(0, 300)}`)
			const terminalId = opened.rowResult?.persistentTerminalId
			assert.ok(terminalId, 'the tool returned no terminal id')




			const afterOpen = await focusIsInChatInput(page)
			t.diagnostic(`focus in the chat after open: ${afterOpen}`)
			assert.ok(afterOpen, 'opening the terminal moved keyboard focus out of the chat input')

			const ran = await callTool(page, {
				name: 'run_persistent_command',
				params: { command: 'echo focus-probe', persistentTerminalId: terminalId, timeoutSeconds: 8 },
				validated: { command: 'echo focus-probe', persistentTerminalId: terminalId, timeoutSeconds: 8 },
				toolId: 'call-run',
			})
			t.diagnostic(`run: ${ran.rowType} interrupted=${ran.interrupted}`)

			// What the agent reads about this terminal on its next turn. A finished
			// command must leave a state the model can act on: idle, or a running-
			// prefixed line while one executes; unknown tells it nothing about
			// whether the terminal is free.
			await h.ensureModelSelection(page)
			await h.stubLLM(page, 'ok')
			await send(page, 'what terminals do you see?')
			await h.waitForRunEnd(page)
			const reqs = await h.capturedLLMRequests(page)
			const at = reqs.indexOf('- Terminals:')
			const block = at < 0 ? '' : reqs.slice(at, at + 200)
			t.diagnostic('terminals block: ' + (block || 'NOT PRESENT'))
			assert.ok(block, 'the prompt does not list the terminal at all')
			assert.ok(
				!/Void Agent: unknown/.test(block),
				'a terminal that just ran a command is reported as unknown, so the model cannot tell whether it is free',
			)
			const afterRun = await focusIsInChatInput(page)
			t.diagnostic(`focus in the chat after run: ${afterRun}`)
			assert.ok(
				afterRun,
				'running a command moved keyboard focus into the terminal, so a user typing in the chat box ' +
				'loses their caret mid-sentence',
			)
		})
	})

	/**
	 * Completion in a shell VS Code cannot inject shell integration into.
	 *
	 * cmd and wsl never get a CommandDetection capability, so `onCommandFinished`
	 * never fires and a command used to resolve only when the inactivity timeout
	 * expired: an `echo` cost the whole `timeout_seconds` and came back as
	 * unanswered. The tool appends an exit-code marker to the command line
	 * (`& call echo ...` for cmd, `; echo "...:$?"` for a POSIX shell) and
	 * resolves on it, which also gives the terminal a status again.
	 */
	test('a shell without shell integration still reports completion', async (t) => {
		await h.withScenario('terminal-tools/sentinel-' + Date.now(), async (s) => {
			const page = s.page

			const setup = await page.evaluate(async () => {
				const tts = globalThis.__voidChatThreadService._terminalToolService
				const termService = tts.terminalService
				const profileService = termService._terminalProfileService
				await profileService.profilesReady
				const find = (re) => profileService.availableProfiles.find(p => re.test(p.profileName))
				const cmdProfile = find(/^Command Prompt$/)
				if (!cmdProfile) return { error: 'no Command Prompt profile in this build' }
				// WSL profiles come from `wsl.exe -l -q`, which is given one second and
				// times out on a loaded machine. Retry instead of quietly dropping the
				// POSIX subject — a skipped subject proves nothing.
				let wslProfile = find(/\(WSL\)$/)
				for (let attempt = 0; !wslProfile && attempt < 3; attempt++) {
					profileService.refreshAvailableProfiles()
					await new Promise(r => setTimeout(r, 2000))
					wslProfile = find(/\(WSL\)$/)
				}
				const cmd = await termService.createTerminal({ config: cmdProfile })
				const undriven = await termService.createTerminal({ config: cmdProfile })
				const wsl = wslProfile ? await termService.createTerminal({ config: wslProfile }) : undefined
				tts.persistentTerminalInstanceOfId['71'] = cmd
				tts.persistentTerminalInstanceOfId['72'] = undriven
				if (wsl) tts.persistentTerminalInstanceOfId['73'] = wsl
				// Let the shells reach their prompt before the tool writes to them.
				await new Promise(r => setTimeout(r, 4000))
				return {
					hasWsl: !!wsl,
					undriven: tts._getTerminalStatus(undriven),
					cmd: tts._getTerminalStatus(cmd),
				}
			})
			t.diagnostic('setup: ' + JSON.stringify(setup))
			assert.ok(!setup.error, setup.error)

			// Controls: a shell we have never driven has nothing to report, and must
			// keep saying so. They pass whatever the marker does.
			assert.equal(setup.undriven, 'unknown', 'a terminal that has never run a command must not claim a state')
			assert.equal(setup.cmd, 'unknown', 'a fresh cmd terminal has no completion to report either')

			const run = (terminalId, command, timeoutSeconds) => page.evaluate(async ({ id, cmd, timeout }) => {
				const tts = globalThis.__voidChatThreadService._terminalToolService
				const started = Date.now()
				const { resPromise } = await tts.runCommand(cmd, { type: 'persistent', persistentTerminalId: id, timeoutSeconds: timeout })
				const res = await resPromise
				return {
					ms: Date.now() - started,
					reason: res.resolveReason,
					result: String(res.result),
					status: tts._getTerminalStatus(tts.persistentTerminalInstanceOfId[id]),
				}
			}, { id: terminalId, cmd: command, timeout: timeoutSeconds })

			const wanted = h.expectedPersistence()
			const check = async (label, terminalId, timeoutSeconds) => {
				const out = await run(terminalId, 'echo sentinel-probe', timeoutSeconds)
				t.diagnostic(`${label}: ${out.ms}ms reason=${JSON.stringify(out.reason)} status=${out.status} result=${JSON.stringify(out.result.slice(-120))}`)
				// True in both directions: the command's output reached the model and
				// the marker itself did not.
				assert.ok(out.result.includes('sentinel-probe'), `${label}: the output of the command is missing`)
				assert.ok(!out.result.includes('__VOID_DONE_'), `${label}: the completion marker leaked into the result`)
				assert.equal(
					out.reason.type === 'done' && out.status === 'idle',
					wanted,
					`${label}: ${wanted ? 'the command must report completion and leave the terminal idle' : 'with no marker the command can only fall back to the timeout'} (VOID_EXPECT=${process.env.VOID_EXPECT ?? 'present'})`,
				)
			}

			await check('cmd', '71', 8)

			// A command that times out is still running. It must not read idle just
			// because an earlier command in the same terminal completed — the state a
			// long-running `sleep` used to be reported in.
			const slow = await page.evaluate(async () => {
				const tts = globalThis.__voidChatThreadService._terminalToolService
				const { resPromise } = await tts.runCommand('ping -n 6 127.0.0.1 >nul', { type: 'persistent', persistentTerminalId: '71', timeoutSeconds: 1 })
				const res = await resPromise
				const term = tts.persistentTerminalInstanceOfId['71']
				const running = tts._getTerminalStatus(term)
				// Ctrl+C is input, and input means we can no longer say anything.
				await term.sendText('\x03', false)
				await new Promise(r => setTimeout(r, 400))
				return { reason: res.resolveReason, running, afterInput: tts._getTerminalStatus(term) }
			})
			t.diagnostic('slow command: ' + JSON.stringify(slow))
			assert.equal(slow.reason.type, 'timeout', 'the fixture did not produce a timeout, so the scenario proves nothing')
			assert.equal(
				slow.running === 'running: ping -n 6 127.0.0.1 >nul',
				wanted,
				`cmd: ${wanted ? 'a command that timed out while still running must read running' : 'without a marker a timed-out command cannot be reported as running'} (VOID_EXPECT=${process.env.VOID_EXPECT ?? 'present'})`,
			)
			// Control: on code with no marker at all this is already unknown, so it
			// passes in both directions — it guards against the fix inventing state.
			assert.equal(slow.afterInput, 'unknown', 'typing into the terminal must leave nothing claimed about it')

			if (setup.hasWsl) await check('wsl', '73', 12)
			else t.diagnostic('wsl: no WSL profile in this build — the cmd subject still covers completion, but not the POSIX marker')
		})
	})

	// A temporary terminal is created before the default profile finishes
	// resolving, and `shellLaunchConfig.executable` is what decides whether the
	// command-detection capability is waited for. Reading `undefined` as "this
	// shell cannot have integration" skipped the wait; the capability attached a
	// second later with nothing listening, so the command finished, its output sat
	// on screen, and the call still resolved by the inactivity timeout.
	test('a temporary command settles on completion, not on the timeout', async (t) => {
		await h.withScenario('terminal-tools/temporary-settle', async (s) => {
			const out = await s.page.evaluate(async () => {
				const tts = globalThis.__voidChatThreadService._terminalToolService
				const started = Date.now()
				const { resPromise } = await tts.runCommand('echo temporary-probe', { type: 'temporary', cwd: null, terminalId: 'e2e-temporary-settle', timeoutSeconds: 20 })
				const res = await resPromise
				return { ms: Date.now() - started, reason: res.resolveReason, result: String(res.result) }
			})
			t.diagnostic(`temporary: ${out.ms}ms reason=${JSON.stringify(out.reason)}`)
			// Control: the output has to be there either way, so a setup that never
			// ran the command cannot masquerade as a completion bug.
			assert.ok(out.result.includes('temporary-probe'), 'the command did not run')
			assert.equal(out.reason.type, 'done', 'a command that finished must not resolve as a timeout')
			assert.ok(out.ms < 10_000, `completion took ${out.ms} ms, which is the timeout path`)
		})
	})

	test('a startup empty completion cannot settle the first persistent command', async (t) => {
		await h.withScenario('terminal-tools/startup-empty-completion', async (s) => {
			const out = await s.page.evaluate(async (isWindows) => {
				const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
				const tts = globalThis.__voidChatThreadService._terminalToolService
				const id = await tts.createPersistentTerminal({ cwd: null })
				const terminal = tts.getPersistentTerminal(id)

				// TerminalCapability.CommandDetection is const enum value 2 at runtime.
				let capability
				for (let i = 0; i < 250 && !capability; i++) {
					capability = terminal.capabilities.get(2)
					if (!capability) await sleep(20)
				}
				if (!capability) return { error: 'no CommandDetection capability' }

				const marker = 'startup-race-probe'
				const command = isWindows
					? `Start-Sleep -Seconds 2; Write-Output ${marker}`
					: `sleep 2; echo ${marker}`

				// Capture runCommand's listener and forward genuine completions to it.
				// Injecting into the real emitter would also notify the terminal's other
				// subscribers and perturb the fixture.
				const originalOnFinished = capability.onCommandFinished
				const callbacks = new Set()
				capability.onCommandFinished = (listener) => {
					callbacks.add(listener)
					return { dispose: () => callbacks.delete(listener) }
				}
				const realSubscription = originalOnFinished((cmd) => {
					for (const listener of [...callbacks]) listener(cmd)
				})

				try {
					const { resPromise } = await tts.runCommand(command, { type: 'persistent', persistentTerminalId: id, timeoutSeconds: 10 })
					let executing = null
					for (let i = 0; i < 200; i++) {
						executing = capability.executingCommand ?? null
						if (executing && executing.includes(marker)) break
						await sleep(25)
					}
					const callbacksBeforeInject = callbacks.size
					const beforeInject = Date.now()
					// The empty startup command a new shell reports can finish just after
					// sendText. This is the completion that made the first real command
					// look like an empty exit-0 success while it was still running.
					for (const listener of [...callbacks]) listener({
						command: '',
						exitCode: 0,
						getOutput: () => '',
						timestamp: Date.now(),
						duration: 0,
					})
					const res = await resPromise
					return {
						executing,
						rich: capability.hasRichCommandDetection,
						callbacksBeforeInject,
						elapsedAfterInject: Date.now() - beforeInject,
						reason: res.resolveReason,
						out: String(res.result),
					}
				} finally {
					capability.onCommandFinished = originalOnFinished
					realSubscription.dispose?.()
					if (tts.persistentTerminalExists(id)) await tts.killPersistentTerminal(id)
				}
			}, isWindows)
			t.diagnostic(`startup completion: ${JSON.stringify(out)}`)
			assert.ok(!out.error, out.error)
			assert.ok(out.executing, 'fixture: the real command never started')
			assert.ok(out.rich, 'fixture: the shell is not using rich command detection')
			assert.ok(out.callbacksBeforeInject > 0, 'fixture: the running command had no completion listener')
			assert.equal(out.reason.type, 'done', `the command did not finish: ${JSON.stringify(out.reason)}`)
			assert.ok(out.out.includes('startup-race-probe'), 'the startup empty completion satisfied the call before the real command finished')
		})
	})

	test('concurrent persistent terminal opens receive distinct ids', async (t) => {
		await h.withScenario('terminal-tools/concurrent-opens', async (s) => {
			const out = await s.page.evaluate(async () => {
				const tts = globalThis.__voidChatThreadService._terminalToolService
				const ids = await Promise.all([
					tts.createPersistentTerminal({ cwd: null }),
					tts.createPersistentTerminal({ cwd: null }),
				])
				const instanceIds = ids.map(id => tts.getPersistentTerminal(id)?.instanceId ?? null)
				for (const id of new Set(ids)) {
					try { await tts.killPersistentTerminal(id) } catch { /* no terminal behind a duplicate id */ }
				}
				return { ids, instanceIds }
			})
			t.diagnostic(`parallel opens: ${JSON.stringify(out)}`)
			assert.equal(new Set(out.ids).size, 2, `parallel opens returned duplicate ids: ${JSON.stringify(out.ids)}`)
			assert.ok(out.instanceIds.every(id => id !== null), `an id returned by a parallel open has no terminal: ${JSON.stringify(out.instanceIds)}`)
			assert.equal(new Set(out.instanceIds).size, 2, `both ids resolved to the same terminal: ${JSON.stringify(out.instanceIds)}`)
		})
	})

	test('read_terminal takes the id open_persistent_terminal returned', async (t) => {
		await h.withScenario('terminal-tools/read-by-id', async (s) => {
			const page = s.page
			await h.ensureModelSelection(page)
			await h.stubLLM(page, 'ok')

			const opened = await callTool(page, {
				name: 'open_persistent_terminal',
				params: { cwd: null },
				validated: { cwd: null },
				toolId: 'call-open',
			})
			assert.equal(opened.rowType, 'success', `the terminal did not open: ${opened.rowContent.slice(0, 300)}`)
			const terminalId = opened.rowResult?.persistentTerminalId
			assert.ok(terminalId, 'the tool returned no terminal id')

			const ran = await callTool(page, {
				name: 'run_persistent_command',
				params: { persistent_terminal_id: terminalId, command: 'echo read-by-id-marker', timeout_seconds: 20 },
				validated: { persistentTerminalId: terminalId, command: 'echo read-by-id-marker', timeoutSeconds: 20 },
				toolId: 'call-run',
			})
			t.diagnostic(`run: ${ran.rowType} ${ran.rowContent.slice(0, 120)}`)

			// The id the tool itself returned, which the previous signature could not use: it
			// resolved by display title only, and the title of this terminal is "Void Agent (n)"
			// — so the documented follow-up ("check it later with read_terminal") always failed.
			const byId = await callTool(page, {
				name: 'read_terminal',
				params: { terminal_id: terminalId },
				validated: { terminalId, terminalName: undefined, lastNCommands: null },
				toolId: 'call-read-id',
			})
			t.diagnostic(`read by id: ${byId.rowType} ${byId.rowContent.slice(0, 160)}`)
			assert.equal(byId.rowType, 'success', `reading by the id the tool returned failed: ${byId.rowContent.slice(0, 300)}`)
			assert.ok(byId.rowContent.includes('read-by-id-marker'), 'the scrollback read by id did not contain the command output')

			// A wrong id must fail with the ids that would work, or the model has nothing to
			// correct itself with.
			const bogus = await callTool(page, {
				name: 'read_terminal',
				params: { terminal_id: '9999' },
				validated: { terminalId: '9999', terminalName: undefined, lastNCommands: null },
				toolId: 'call-read-bogus',
			})
			assert.equal(bogus.rowType, 'tool_error', 'a terminal id that does not exist was accepted')
			assert.ok(bogus.rowContent.includes(String(terminalId)), `the error does not list the open ids: ${bogus.rowContent.slice(0, 200)}`)

			// Close what the scenario opened: a live terminal keeps its profile directory busy
			// for a moment after the window closes, and the teardown then fails on the rm.
			await callTool(page, {
				name: 'kill_persistent_terminal',
				params: { persistent_terminal_id: terminalId },
				validated: { persistentTerminalId: terminalId },
				toolId: 'call-kill',
			})
		})
	})

	test('interrupt_first sends Ctrl-C so a command runs on a fresh prompt', async (t) => {
		await h.withScenario('terminal-tools/interrupt-first', async (s) => {
			const page = s.page
			await h.ensureModelSelection(page)
			await h.stubLLM(page, 'ok')

			const opened = await callTool(page, {
				name: 'open_persistent_terminal',
				params: { cwd: null },
				validated: { cwd: null },
				toolId: 'call-open',
			})
			assert.equal(opened.rowType, 'success', `the terminal did not open: ${opened.rowContent.slice(0, 300)}`)
			const terminalId = opened.rowResult?.persistentTerminalId
			assert.ok(terminalId, 'the tool returned no terminal id')

			// Something long and silent is running: the call times out and the terminal is still
			// busy with it. That is the state the escape exists for — a stuck foreground process,
			// a pager, a REPL, or a line left open at a continuation prompt.
			const busyCommand = 'node -e "setTimeout(()=>{},30000)"'
			const busy = await callTool(page, {
				name: 'run_persistent_command',
				params: { persistent_terminal_id: terminalId, command: busyCommand, timeout_seconds: 3 },
				validated: { persistentTerminalId: terminalId, command: busyCommand, timeoutSeconds: 3 },
				toolId: 'call-busy',
			})
			const busyReason = busy.rowResult?.resolveReason?.type
			t.diagnostic(`busy: ${busy.rowType} reason=${busyReason}`)
			assert.equal(busyReason, 'timeout', `the fixture did not leave the terminal busy (${busyReason})`)

			// The escape: Ctrl-C first, then the command, all in one call.
			const recovered = await callTool(page, {
				name: 'run_persistent_command',
				params: { persistent_terminal_id: terminalId, command: 'echo interrupt-recovered', timeout_seconds: 15, interrupt_first: true },
				validated: { persistentTerminalId: terminalId, command: 'echo interrupt-recovered', timeoutSeconds: 15, interruptFirst: true },
				toolId: 'call-recovered',
			})
			t.diagnostic(`recovered: ${recovered.rowType} ${String(recovered.rowResult?.result ?? '').slice(-160)}`)
			assert.equal(recovered.rowType, 'success', `the command after Ctrl-C did not run: ${recovered.rowContent.slice(0, 300)}`)
			assert.ok(String(recovered.rowResult?.result ?? '').includes('interrupt-recovered'), 'the command after Ctrl-C produced no output')

			await callTool(page, {
				name: 'kill_persistent_terminal',
				params: { persistent_terminal_id: terminalId },
				validated: { persistentTerminalId: terminalId },
				toolId: 'call-kill',
			})
		})
	})

	// `timeout_seconds` is a bound on the WAIT, measured from the send. The old contract had
	// an inactivity window plus a 600 s backstop, so the same number meant different waits
	// depending on how chatty the command was: this scenario is the chatty case that used to
	// run to completion.
	test('timeout_seconds bounds the wait, chatty or silent', async (t) => {
		await h.withScenario('terminal-tools/deadline-' + Date.now(), async (s) => {
			const page = s.page

			const setup = await page.evaluate(async () => {
				const tts = globalThis.__voidChatThreadService._terminalToolService
				const id = await tts.createPersistentTerminal({ cwd: null })
				// Revealed, so the terminal's xterm and command detection exist and each call does
				// not pay the shell-integration wait: this measures the bound, not the setup.
				await tts.focusPersistentTerminal(id)
				await new Promise(r => setTimeout(r, 4000))
				return { terminalId: id }
			})

			const run = (command, timeoutSeconds, interruptFirst = false) => page.evaluate(async ({ id, cmd, timeout, interrupt }) => {
				const tts = globalThis.__voidChatThreadService._terminalToolService
				const started = Date.now()
				const { resPromise } = await tts.runCommand(cmd, { type: 'persistent', persistentTerminalId: id, timeoutSeconds: timeout, interruptFirst: interrupt })
				const res = await resPromise
				return { ms: Date.now() - started, reason: res.resolveReason, elapsedMs: res.elapsedMs, silenceMs: res.silenceMs, out: String(res.result).slice(-120) }
			}, { id: setup.terminalId, cmd: command, timeout: timeoutSeconds, interrupt: interruptFirst })

			// Warm-up: the first call after a reveal can still attach a capability late, and its
			// cost must not be read as the command's bound.
			const warm = await run('Write-Output warm', 20)
			t.diagnostic(`warm: ${JSON.stringify(warm)}`)
			assert.equal(warm.reason.type, 'done', `the warm-up did not complete (${JSON.stringify(warm.reason)})`)

			const silent = await run('Start-Sleep -Seconds 8', 2)
			t.diagnostic(`silent: ${JSON.stringify(silent)}`)
			assert.equal(silent.reason.type, 'timeout', `a silent command finished instead of hitting the bound: ${JSON.stringify(silent.reason)}`)
			assert.equal(silent.reason.reason, 'deadline', `the old reason survived: ${JSON.stringify(silent.reason)}`)
			assert.ok(silent.ms < 3500, `a 2 s bound took ${silent.ms} ms`)
			assert.ok(silent.silenceMs >= 1500, `silence was not measured (${silent.silenceMs} ms)`)

			// The case the inactivity window got wrong: output every half second keeps the old
			// timer alive, so it ran to completion. The bound is the bound.
			// Ctrl-C first: the silent command above is still holding the shell, and text typed into it
			// would never run - the scenario would then prove the same thing twice.
			const chatty = await run('1..8 | ForEach-Object { Write-Output ("tick " + $_); Start-Sleep -Milliseconds 500 }', 2, true)
			t.diagnostic(`chatty: ${JSON.stringify(chatty)}`)
			assert.equal(chatty.reason.type, 'timeout', `a chatty command ran past the bound and ended as ${JSON.stringify(chatty.reason)}`)
			assert.equal(chatty.reason.reason, 'deadline')
			assert.ok(chatty.ms < 3500, `a 2 s bound on a chatty command took ${chatty.ms} ms`)
			// The point of the case: output arrived inside the window, so the old inactivity timer
			// would have kept resetting and let the command run to completion.
			assert.ok(String(chatty.out).includes('tick'), `the chatty command produced no output in the window: ${JSON.stringify(chatty.out)}`)
			assert.ok(chatty.silenceMs < 1500, `the output did not reach the silence measurement (${chatty.silenceMs} ms)`)
		})
	})

	// A shell VS Code cannot inject integration into has no capability history, and
	// `last_n_commands` used to refuse outright on it. The tool's own ledger answers instead.
	test('last_n_commands reads the ledger on a shell without command detection', async (t) => {
		await h.withScenario('terminal-tools/ledger-' + Date.now(), async (s) => {
			const page = s.page

			const setup = await page.evaluate(async () => {
				const tts = globalThis.__voidChatThreadService._terminalToolService
				const profileService = tts.terminalService._terminalProfileService
				await profileService.profilesReady
				const cmdProfile = profileService.availableProfiles.find(p => /^Command Prompt$/.test(p.profileName))
				if (!cmdProfile) return { error: 'no Command Prompt profile in this build' }
				const cmd = await tts.terminalService.createTerminal({ config: cmdProfile })
				tts.persistentTerminalInstanceOfId['91'] = cmd
				await new Promise(r => setTimeout(r, 4000))
				return { ok: true }
			})
			t.diagnostic(`setup: ${JSON.stringify(setup)}`)
			assert.ok(!setup.error, setup.error)

			const run = (command) => page.evaluate(async (cmd) => {
				const tts = globalThis.__voidChatThreadService._terminalToolService
				const { resPromise } = await tts.runCommand(cmd, { type: 'persistent', persistentTerminalId: '91', timeoutSeconds: 20 })
				const res = await resPromise
				return { reason: res.resolveReason, out: String(res.result).slice(-80) }
			}, command)

			const first = await run('echo first-probe')
			assert.equal(first.reason.type, 'done', `the first command did not complete: ${JSON.stringify(first)}`)
			const second = await run('echo second-probe')
			assert.equal(second.reason.type, 'done', `the second command did not complete: ${JSON.stringify(second)}`)

			const read = await page.evaluate(async () => {
				const tts = globalThis.__voidChatThreadService._terminalToolService
				const res = await tts.readTerminalByHandle({ terminalId: '91' }, 2)
				return { commands: res.commands, status: res.status, output: res.output.slice(-200) }
			})
			t.diagnostic(`ledger read: ${JSON.stringify(read)}`)
			assert.equal(read.commands.length, 2, `the ledger returned ${read.commands.length} commands`)
			assert.ok(read.commands.some(c => c.command.includes('first-probe')), 'the first command is missing from the ledger')
			assert.ok(read.commands.every(c => c.exitCode === 0), 'the ledger lost an exit code')
			assert.ok(read.output.includes('second-probe'), 'the output slice does not cover the requested commands')
		})
	})
})