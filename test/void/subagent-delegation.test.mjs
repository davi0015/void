/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Delegation (M2b, asynchronous since M3).
//
// `run_subagent` hands a task to a child agent and returns a handle;
// `collect_subagent` is the join that reads the bounded report. The
// child is not a new kind of object: it is a `ThreadType` naming the thread that
// spawned it, run through the same `_runChatAgent` the parent uses. What is new is
// the two-sided guarantee this file exists to pin:
//
//   * anything the child needs, it inherits from the parent — its workspace, its
//     permission grant, its frozen system prompt — because a child that resolved
//     any of those from the window would be a different agent than the one asked
//     for, in a way nothing errors about;
//   * nothing the child *learns* crosses back. The parent receives a status, a
//     capped summary and the list of files the child changed; it never receives the
//     child's messages. That separation is the entire point of delegating, and it is
//     the one property an implementation can lose by accident — copying the child's
//     history into the parent would look like a feature.
//
// Measurements are through the real dispatch entry the agent loop uses,
// `_runToolCall`, so validation, the approval gate, dispatch, `stringOfResult` and
// the persisted tool row are all the production path. Only "the model asked for
// this tool" is supplied directly, which is the one thing a stubbed transport
// cannot honestly produce.
//
// `VOID_EXPECT` does not apply here: that inversion demonstrates a *fix* by failing
// against unpatched code, and there is no unpatched code to fail against — the tool
// does not exist on the previous build.
//
//   npm run test-void -- --only=subagent-delegation

import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import * as h from './harness.mjs'

const PARENT_MARKER = 'PARENT-MARKER: find out how many tools the agent has'
const CHILD_MARKER = 'CHILD-MARKER: count the tool names and report the number'
const CHILD_REPORT = 'CHILD-REPORT: the agent has twenty-five builtin tools.'
const SECOND_TASK = 'SECOND-MARKER: now check the count again'
const SECOND_REPORT = 'SECOND-REPORT: still twenty-five.'
const ALIAS = 'counter'
/// A provider error that is not retried: a simple first request has nothing to trim,
/// so the child reaches its `error` outcome after one attempt instead of sitting out
/// three retries (`CHAT_RETRIES` * `RETRY_DELAY`).
const CHILD_OVERFLOW = 'Error: 400 This model\'s maximum context length is 8192 tokens. ' +
	'However, your messages resulted in 12000 tokens. Please reduce the length of the messages.'

/// Fixed per-request cost, so the rollup arithmetic below is exact rather than
/// approximate. One request per turn: the stubbed model returns text and no tool calls.
const STUB_USAGE = { inputTokens: 1000, outputTokens: 100, totalTokens: 1100, requestCount: 1 }

before(() => h.preflight())

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

/**
 * Answers the stub's next held request, waiting until there is one.
 *
 * `completeStubbedLLM` returns false when nothing is held, and a held request only exists
 * once the loop has reached it — which is a render or a tool run later than the call site
 * that wants to answer it. Firing once and ignoring the answer hangs the child until the
 * scenario's page is torn down.
 */
async function answerNextRequest(page) {
	for (let i = 0; i < 120; i++) {
		if (await h.completeStubbedLLM(page)) return true
		await sleep(100)
	}
	return false
}

/**
 * True when the rendered chat contains `needle`.
 *
 * This asserts the row *exists*, not that it looks right: a builtin tool with no
 * entry in `builtinToolNameToComponent` renders nothing at all, so a delegation
 * would vanish from the transcript while every state assertion still passed. Read
 * the text rather than `innerText` because the harness hides the window.
 */
function domHas(page, needle) {
	return page.evaluate((n) => (document.body.textContent ?? '').includes(n), needle)
}

/** Opens the composer's subagent list the way a pointer does. */
async function hoverSubagentChip(page) {
	await page.evaluate(() => {
		const el = document.querySelector('[data-void-running-subagents]')
		if (!(el instanceof HTMLElement)) throw new Error('the running subagents chip is not in the DOM')
		// The floating-ui hover interaction listens natively for mouseenter; React's
		// synthetic onMouseEnter is derived from mouseover. Dispatch both so either
		// listener sees the same pointer move.
		el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
		el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
	})
}

/** Puts one user message on the current thread through the real message store. */
async function seedCurrentThread(page, text) {
	return page.evaluate(async (message) => {
		const svc = globalThis.__voidChatThreadService
		const id = svc.state.currentThreadId
		// Since 1.5.0 a thread's messages are a log file the main process owns, and
		// `_storeMessageKey` appends without touching the in-memory array. The old
		// helper wrote a key and expected `messages` to be there synchronously; this
		// awaits the append and reloads, which is what the count below needs.
		await svc.ensureMessagesLoaded(id)
		const before = svc.state.allThreads[id].messages.length
		await svc._threadStore.call('append', {
			threadId: id,
			records: [{ i: before, m: { role: 'user', content: message, displayContent: message, selections: null } }],
		})
		svc._loadedMessageThreadIds.delete(id)
		await svc.ensureMessagesLoaded(id)
		return { id, messageCount: svc.state.allThreads[id].messages.length }
	}, text)
}

/**
 * Dispatches one delegation tool through `_runToolCall` — the same entry the agent
 * loop calls — and reports the parent's tool row, the child threads it can see, and
 * the parent's rolled-up spend.
 *
 * `threadId` is the *delegating* thread, which is the parent the first time and the
 * child in the depth scenario. `rawParams` is what the model would have emitted; the
 * `alias`/`task` shorthand exists because most scenarios call `run_subagent`.
 */
async function delegateFrom(page, { threadId, name = 'run_subagent', rawParams, alias, task, toolId }) {
	return page.evaluate(async ({ threadIdArg, toolName, params, id }) => {
		const svc = globalThis.__voidChatThreadService
		const delegatingThreadId = threadIdArg ?? svc.state.currentThreadId

		// Since M3 a spawn returns a handle, so the fixture spawns and then collects: the
		// report still reaches the parent, just through the join rather than the call. The
		// same is true of a continuation since send_message became non-blocking.
		const spawn = await svc._runToolCall(delegatingThreadId, toolName, id, undefined, {
			preapproved: false,
			unvalidatedToolParams: params,
		})
		let res = spawn
		if (toolName === 'run_subagent' || toolName === 'send_message') {
			const handle = svc.state.allThreads[delegatingThreadId].messages.find(m => m.role === 'tool' && m.id === id)?.result
			if (handle?.childThreadId) {
				res = await svc._runToolCall(delegatingThreadId, 'collect_subagent', id + '-collect', undefined, {
					preapproved: false,
					unvalidatedToolParams: { children: [handle.childThreadId], timeout_seconds: 60 },
				})
			}
		}

		const textOf = (m) => m.displayContent ?? m.content ?? ''
		const delegating = svc.state.allThreads[delegatingThreadId]
		const row = delegating.messages.find(m => m.role === 'tool' && m.id === id)
		// What the parent actually learns: the collected child, not the spawn handle.
		const collectRow = delegating.messages.find(m => m.role === 'tool' && m.id === id + '-collect')
		const collected = collectRow?.type === 'success' ? collectRow.result?.results?.[0] : undefined
		const children = Object.values(svc.state.allThreads).filter(x => x !== undefined && x.parentThreadId === delegatingThreadId)
		// A finished unviewed child is evicted from memory. This helper reports its transcript
		// for assertions, so load the full log back through the same path opening it uses.
		for (const c of children) await svc.ensureMessagesLoaded(c.id)
		const childrenAfterLoad = Object.values(svc.state.allThreads).filter(x => x !== undefined && x.parentThreadId === delegatingThreadId)

		return {
			delegatingThreadId,
			interrupted: res.interrupted === true,
			toolRowType: row?.type,
			toolRowContent: row?.content ?? '',
			toolRowResult: collected ?? (row?.type === 'success' ? row.result : undefined),
			delegatingWorkspaceUri: delegating.workspaceUri,
			delegatingPermissionMode: delegating.permissionMode,
			delegatingMessages: delegating.messages.map(textOf).join('\n'),
			// The rolled-up figure, which is what a user reads off the token ring.
			delegatingTotalTokens: svc.cumulativeUsageThisThreadOfThreadId[delegatingThreadId]?.totalTokens ?? 0,
			children: childrenAfterLoad.map(c => ({
				id: c.id,
				alias: c.alias,
				parentThreadId: c.parentThreadId,
				parentToolCallId: c.parentToolCallId,
				delegationDepth: c.delegationDepth,
				workspaceUri: c.workspaceUri,
				permissionMode: c.permissionMode,
				resultStatus: c.resultStatus,
				resultSummary: c.resultSummary,
				frozenAiInstructions: c.frozenAiInstructions,
				totalTokens: svc.cumulativeUsageThisThreadOfThreadId[c.id]?.totalTokens ?? 0,
				roles: c.messages.map(m => m.role),
				text: c.messages.map(textOf).join('\n'),
			})),
		}
	}, { threadIdArg: threadId, toolName: name, params: rawParams ?? { alias, task }, id: toolId })
}

/**
 * Dispatches one `run_subagent` and returns the handle it recorded.
 *
 * The tool row is read back rather than the call's return value, because the row is
 * what the transcript and the replayed conversation show; a handle that exists only
 * in the call's return would be invisible to both.
 */
async function spawnChild(page, { threadId, alias, task, toolId }) {
	return page.evaluate(async ({ threadIdArg, aliasArg, taskArg, id }) => {
		const svc = globalThis.__voidChatThreadService
		await svc._runToolCall(threadIdArg, 'run_subagent', id, undefined, {
			preapproved: false,
			unvalidatedToolParams: { alias: aliasArg, task: taskArg },
		})
		const row = svc.state.allThreads[threadIdArg].messages.find(m => m.role === 'tool' && m.id === id)
		return { rowType: row?.type, handle: row?.result ?? null }
	}, { threadIdArg: threadId, aliasArg: alias, taskArg: task, id: toolId })
}

/** The children of a thread, with the live state a parent could act on. */
const childrenState = (page, parentId) => page.evaluate((pid) => {
	const svc = globalThis.__voidChatThreadService
	return Object.values(svc.state.allThreads)
		.filter(t => t !== undefined && t.parentThreadId === pid)
		.map(t => ({
			id: t.id,
			alias: t.alias ?? null,
			createdAt: t.createdAt,
			resultStatus: t.resultStatus ?? null,
			running: svc.streamState[t.id]?.isRunning !== undefined,
		}))
}, parentId)

/** Polls until `fn` returns something truthy; returns the last value either way. */
async function waitFor(fn, { tries = 100, ms = 100 } = {}) {
	let value
	for (let i = 0; i < tries; i++) {
		value = await fn()
		if (value) return value
		await sleep(ms)
	}
	return value
}

/**
 * True once a settled child's wake has passed the batch window and is waiting to be
 * delivered — in the special pending list on the fixed build, or in the user queue on
 * the old build. The second arm is what lets the red phase observe the bug directly.
 */
async function wakeIsWaiting(page, parentId) {
	return waitFor(() => page.evaluate((id) => {
		const svc = globalThis.__voidChatThreadService
		const pending = svc._pendingWakesOfThreadId?.get(id)?.length ?? 0
		const queued = svc.getQueuedMessages(id).some(m => m.userMessage.includes('<wake'))
		return pending > 0 || queued
	}, parentId), { tries: 100, ms: 100 })
}

/**
 * Answers the held request whose body mentions `needle`.
 *
 * Answering by index is wrong once a parent turn, a child turn and a title
 * generation can all be in flight: the request that matters is identified by what it
 * was asked, not by when it arrived. The whole request is searched rather than the
 * last message's `content`, because that content is a string *or* an array of parts
 * depending on the provider shape the translator produced. False when none is held.
 */
async function answerRequestFor(page, needle) {
	return page.evaluate((n) => {
		const pending = globalThis.__voidPendingLLMRequests ?? []
		const idx = pending.findIndex(opts => JSON.stringify(opts ?? {}).includes(n))
		if (idx < 0) return false
		return globalThis.__voidCompleteLLMRequest(idx)
	}, needle)
}


/**
 * A launched app with a model selected and a stubbed transport, plus one parent message.
 *
 * The parent is put in `orchestrator` mode first: that is the only mode whose tool list
 * contains delegation — `agent` is every builtin tool *except* `run_subagent` and its two
 * companions — and these scenarios drive the tool by hand, so without this the product
 * would sit in a mode where a user could never reach what the test exercises. Whether the
 * gate itself is right is the node tier's job (`ToolAvailability`); this only makes the
 * app's state match the feature under test.
 */
async function scenario(page, { report = CHILD_REPORT } = {}) {
	const state = await page.evaluate(async () => {
		const settings = globalThis.__voidChatThreadService._settingsService
		await settings.waitForInitState
		// Waited for, then verified — and poked rather than written, both for a reason.
		//
		// Poked: `_validatedModelState` runs on every settings *write* and nulls a selection
		// whose model is not in a provider that has its keys filled in, and this profile has
		// none. Ollama needs only the endpoint it already defaults to, so a write with its
		// model list seeded would validate — but the write's storage echo reverts the state,
		// which is the separate defect `fix/whole-blob-writes` did not finish.
		//
		// Waited for: the app writes settings of its own during startup, and a poke made
		// while one of those is in flight is replaced when its echo lands (measured: a poke
		// still correct at +250 ms had reverted to the defaults by +300 ms).
		//
		// Why it matters at all: with no Chat model, `prepareLLMChatMessages` sends **no
		// messages at all**. A stubbed transport answers anyway, so nothing noticed — but a
		// test that reads the request has nothing to read.
		const poke = () => {
			settings.state.globalSettings.chatMode = 'orchestrator'
			settings.state.modelSelectionOfFeature['Chat'] = { providerName: 'ollama', modelName: 'qwen2.5-coder:7b' }
		}
		const readBack = () => {
			const model = settings.state.modelSelectionOfFeature['Chat']
			return { mode: settings.state.globalSettings.chatMode, model: model ? `${model.providerName}/${model.modelName}` : null }
		}
		for (let attempt = 0; attempt < 3; attempt++) {
			await new Promise(r => setTimeout(r, 1200))
			poke()
			await new Promise(r => setTimeout(r, 300))
			const now = readBack()
			if (now.mode === 'orchestrator' && now.model) return now
		}
		return readBack()
	})
	assert.equal(state.mode, 'orchestrator', `the app is in "${state.mode}" mode, so delegation would not be offered to a user`)
	assert.ok(state.model, 'fixture: no Chat model is selected, so every request would be sent with no messages')

	await h.stubLLM(page, report, { usage: STUB_USAGE })
	const parent = await seedCurrentThread(page, PARENT_MARKER)
	assert.equal(parent.messageCount, 1, `the parent thread did not take its message (${parent.messageCount})`)
	return parent
}

describe('subagent delegation', () => {

	test('a delegated child runs in its own thread and reports back a summary', async (t) => {
		await h.withScenario('subagent/basic', async (s) => {
			const parent = await scenario(s.page)

			const out = await delegateFrom(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-basic' })
			for (const line of s.log.slice(-5)) t.diagnostic(line)
			t.diagnostic(`tool row: ${out.toolRowType}; child: ${out.children.map(c => `${c.alias}/${c.resultStatus}`).join(', ')}`)

			// Guards: one child was created and the tool completed, so every assertion
			// below is about a delegation that actually happened.
			assert.equal(out.children.length, 1, `expected exactly one child thread, got ${out.children.length}`)
			assert.equal(out.toolRowType, 'success', `the tool did not succeed: ${out.toolRowContent.slice(0, 400)}`)
			const child = out.children[0]
			const result = out.toolRowResult

			// The child is linked to the thread and the call that spawned it.
			assert.equal(child.parentThreadId, parent.id, 'the child does not name the thread that spawned it')
			assert.equal(child.parentToolCallId, 'call-basic', 'the child does not name the run_subagent call')
			assert.equal(child.alias, ALIAS)
			assert.equal(child.delegationDepth, 1)

			// Inheritance, copied not resolved: same workspace and same grant. A child
			// that fell back to the default read-only mode would be narrower than its
			// parent, which is the direction the design forbids moving by accident.
			assert.equal(child.workspaceUri, out.delegatingWorkspaceUri, 'the child resolved a different workspace than its parent')
			assert.equal(child.permissionMode, out.delegatingPermissionMode, 'the child changed permission grant')

			// The child knows what it is. Nothing else in the inherited prompt says the reader
			// is an agent that sees only the final message, and a child that believes it is
			// talking to a user writes a plan and stops, or asks a question nobody answers.
			assert.ok(child.frozenAiInstructions, 'the child has no frozen prompt to carry the framing')
			assert.match(child.frozenAiInstructions, /subagent/i, 'the child was never told it is a subagent')
			assert.ok(child.frozenAiInstructions.includes(ALIAS), 'the child was not told its own name')

			// The result contract: bounded fields only.
			assert.equal(result?.status, 'done', `the outcome status was ${result?.status}`)
			assert.equal(result?.childThreadId, child.id)
			// Exactly the child's final message, not a concatenation of its turns: what the
			// parent receives is one report, and the whole of it is the last thing the child said.
			assert.equal(result.summary, CHILD_REPORT, `the summary is not the child's final message: ${result.summary.slice(0, 300)}`)
			assert.ok(Array.isArray(result.filesTouched), 'filesTouched is not an array')

			// The child really did receive and answer the task, so "the parent never saw
			// the transcript" is not the uninteresting case of a child that never ran.
			assert.deepEqual(child.roles, ['user', 'assistant'], `unexpected child transcript shape: ${child.roles.join(',')}`)
			assert.ok(child.text.includes('CHILD-MARKER'), 'the child never received its task')

			// Isolation. The parent's transcript carries the tool row and nothing of the
			// child's conversation: not its task, and not the child's message stream.
			assert.ok(
				!out.delegatingMessages.includes('CHILD-MARKER'),
				'the child\'s task text reached the parent thread — delegation is not isolated',
			)
			// Since M3 the spawn's row is a handle and the report renders on the collect row.
			// Both halves are asserted: the handle names the child, the join carries the words.
			assert.ok(
				out.toolRowContent.includes(child.id),
				`the spawn row is not a handle naming the child: ${out.toolRowContent.slice(0, 300)}`,
			)
			assert.equal(result.summary, CHILD_REPORT, 'the collected report was not what the child wrote')

			// The child records how it ended, which is what makes its thread a record
			// rather than a transcript the parent happens to have dropped.
			assert.equal(child.resultStatus, 'done')
			assert.ok(child.resultSummary?.includes('CHILD-REPORT'), 'the child did not persist its own result summary')

			// And the row has to render at all. `builtinToolNameToComponent` is exhaustive
			// over builtin tool names, and a name with no entry renders nothing — leaving a
			// hole in the transcript exactly where the delegation happened. This asserts
			// presence, not appearance: the harness has no opinion on how it looks.
			const dom = await s.page.evaluate((alias) => {
				const text = document.body.textContent ?? ''
				// Titles are spans; `body.textContent` also carries the workbench's stylesheet,
				// which is why the short-span list is the useful diagnostic here rather than a
				// tail of the page text.
				const spans = [...document.querySelectorAll('span')]
					.map(el => (el.textContent ?? '').trim())
					.filter(t => t.length > 0 && t.length < 48)
				return {
					hasParentMarker: text.includes('PARENT-MARKER'),
					hasDelegated: spans.includes('Delegated'),
					hasCollected: spans.includes('Collected subagents'),
					hasAlias: text.includes(alias),
					spans: spans.slice(0, 24),
				}
			}, ALIAS)
			t.diagnostic(`DOM: parentMarker=${dom.hasParentMarker} delegated=${dom.hasDelegated} collected=${dom.hasCollected} alias=${dom.hasAlias}`)
			t.diagnostic(`short spans: ${JSON.stringify(dom.spans)}`)

			// Guard: the transcript is rendered at all, so a missing row is about the row and
			// not about the chat never having painted.
			assert.ok(dom.hasParentMarker, 'the transcript itself is not in the DOM — the fixture never painted')
			assert.ok(dom.hasDelegated, 'the delegation row did not render in the chat: ' + dom.tail)
			assert.ok(dom.hasAlias, 'the delegation row did not show the child\'s alias')
		})
	})

	test('the child\'s own messages are never returned, only its report', async (t) => {
		await h.withScenario('subagent/isolation', async (s) => {
			const parent = await scenario(s.page)
			// A report that quotes nothing: if the child's task text appears in the
			// parent's tool result, it came from the transcript rather than the report.
			const out = await delegateFrom(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-isolation' })
			for (const line of s.log.slice(-5)) t.diagnostic(line)

			assert.equal(out.children.length, 1, 'the fixture did not create a child')
			const result = out.toolRowResult
			assert.ok(result, 'the tool produced no result')

			// The result object is what the parent's loop re-sends on every later
			// request, so a transcript hidden here would still be paid for on every turn.
			const serialized = JSON.stringify(result)
			assert.ok(!serialized.includes('CHILD-MARKER'), 'the child\'s task is in the result object the parent re-sends')
			assert.ok(result.summary.length <= 12_000, 'the summary was not capped')

			// And no field carries message-shaped objects: the contract has room for a
			// report, not for the child's history. Stated as a shape rather than as a
			// key list so a field added later cannot quietly become a transcript.
			for (const [key, value] of Object.entries(result)) {
				if (!Array.isArray(value)) continue
				assert.ok(
					!value.some(v => v !== null && typeof v === 'object' && 'role' in v),
					`result.${key} carries message objects — the child's transcript is crossing back`,
				)
			}

			// Control: the report itself did cross, so the assertions above are about
			// what is excluded rather than about an empty result.
			assert.ok(result.summary.includes('CHILD-REPORT'), `the report did not cross: ${result.summary.slice(0, 200)}`)
		})
	})

	// The schema is not enough on its own. A model can emit a tool name it was told about -
	// the system prompt used to name every delegation tool in every mode, and an XML-mode
	// model has no schema at all - so the gate has to exist where the call runs.
	test('agent mode cannot spawn a subagent, whoever asks for it', async (t) => {
		await h.withScenario('subagent/mode-gate', async (s) => {
			const parent = await scenario(s.page)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE })

			const out = await s.page.evaluate(async ({ threadId }) => {
				const svc = globalThis.__voidChatThreadService
				// The scenario put the parent in orchestrator mode; move it to agent, which is
				// the mode the delegation tools are deliberately absent from.
				svc._settingsService.state.globalSettings.chatMode = 'agent'
				svc._setStreamState(threadId, { isRunning: 'idle', interrupt: 'not_needed' })
				await svc._runToolCall(threadId, 'run_subagent', 'call-mode-spawn', undefined, {
					preapproved: false,
					unvalidatedToolParams: { alias: 'sneaky', task: 'TASK-SNEAK' },
				})
				const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === 'call-mode-spawn')
				return {
					type: row?.type ?? null,
					content: row?.content ?? '',
					children: Object.values(svc.state.allThreads).filter(x => x.parentThreadId === threadId).length,
				}
			}, { threadId: parent.id })

			t.diagnostic(`agent mode spawn: ${JSON.stringify(out)}`)
			assert.equal(out.type, 'tool_error', `a spawn was accepted in agent mode: ${JSON.stringify(out)}`)
			assert.match(out.content, /not available in agent mode/, 'the refusal does not name the mode')
			assert.equal(out.children, 0, 'the refused call created a child anyway')
		})
	})

	test('a child cannot spawn a child', async (t) => {
		await h.withScenario('subagent/depth', async (s) => {
			const parent = await scenario(s.page)
			const first = await delegateFrom(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-depth-1' })
			assert.equal(first.children.length, 1, 'the first delegation did not create a child')
			const child = first.children[0]

			// Depth 2, refused. It has to be a tool error rather than a hang or a
			// silently-created grandchild: the model reads the error and does the work
			// itself, which is the behaviour a cap is for.
			const second = await delegateFrom(s.page, { threadId: child.id, alias: 'grandchild', task: 'CHILD-OF-CHILD', toolId: 'call-depth-2' })
			for (const line of s.log.slice(-5)) t.diagnostic(line)
			t.diagnostic(`depth-2 tool row: ${second.toolRowType}: ${second.toolRowContent.slice(0, 200)}`)

			assert.equal(second.toolRowType, 'tool_error', `depth 2 was not refused: ${second.toolRowType}`)
			assert.match(second.toolRowContent, /cannot create subagents/i, `the refusal did not explain itself: ${second.toolRowContent.slice(0, 300)}`)

			// Control: the refusal created nothing, so "no grandchild" is about the check
			// rather than about the child being unable to delegate for some other reason.
			assert.equal(second.children.length, 0, 'a refused delegation still created a child thread')
		})
	})

	test('send_message returns a handle, runs the same child, and its report is collectable', async (t) => {
		await h.withScenario('subagent/continue', async (s) => {
			const parent = await scenario(s.page)
			const first = await delegateFrom(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-continue-1' })
			assert.equal(first.children.length, 1, 'the fixture did not create a child')
			const child = first.children[0]

			// Guards: the first turn cost what the fixture says, and it reached the parent.
			// Without them the arithmetic below would be about the stub's defaults.
			assert.equal(child.totalTokens, STUB_USAGE.totalTokens, `the child's first turn did not cost ${STUB_USAGE.totalTokens}`)
			assert.equal(first.delegatingTotalTokens, STUB_USAGE.totalTokens, 'the first turn was not rolled up into the parent')

			// The child's second turn is held open, so a blocking tool could not return.
			await h.stubLLM(s.page, SECOND_REPORT, { usage: STUB_USAGE, hang: true })
			const sent = await s.page.evaluate(async ({ threadId, alias, message, id }) => {
				const svc = globalThis.__voidChatThreadService
				const started = Date.now()
				void svc._runToolCall(threadId, 'send_message', id, undefined, {
					preapproved: false,
					unvalidatedToolParams: { alias, child_thread_id: null, message },
				})
				let row
				for (let i = 0; i < 60; i++) {
					await new Promise(r => setTimeout(r, 50))
					row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === id)
					if (row?.type !== 'tool_request' && row?.type !== 'running_now') break
				}
				return { ms: Date.now() - started, type: row?.type ?? null, result: row?.result ?? null, content: row?.content ?? '' }
			}, { threadId: parent.id, alias: ALIAS, message: SECOND_TASK, id: 'call-continue-2' })
			t.diagnostic(`send_message handle: ${JSON.stringify(sent)}`)
			assert.equal(sent.type, 'success', `send_message did not return a handle: ${sent.content.slice(0, 300)}`)
			assert.deepEqual(sent.result, { childThreadId: child.id, alias: ALIAS, status: 'running' }, 'send_message did not return the same handle shape as run_subagent')
			assert.ok(sent.ms < 3000, `send_message blocked for ${sent.ms} ms`)

			// The continued child is mid-run, so both it and the composer show it as running.
			// Its stored resultStatus is still the previous turn's `done` until this run ends;
			// a row reading only that value reports the old outcome for the whole new run.
			assert.ok(await waitFor(() => s.page.evaluate((marker) => (globalThis.__voidPendingLLMRequests ?? []).some(o => JSON.stringify(o).includes(marker)), SECOND_TASK), { tries: 100, ms: 100 }), 'fixture: the continued child never reached its held request')
			const chip = await waitFor(async () => s.page.evaluate(() => document.querySelector('[data-void-running-subagents]')?.textContent?.trim() ?? null), { tries: 100, ms: 100 })
			t.diagnostic(`continued running chip: ${JSON.stringify(chip)}`)
			assert.equal(chip, '1 running', 'control: the composer does not show the continued child as running')
			const statusesOfRows = () => s.page.evaluate(() => [...document.querySelectorAll('[data-void-subagent-status]')].map(el => el.getAttribute('data-void-subagent-status')))
			const runningStatuses = await waitFor(async () => {
				const labels = await statusesOfRows()
				return labels.includes('running') ? labels : null
			}, { tries: 100, ms: 100 })
			t.diagnostic(`continued row statuses: ${JSON.stringify(runningStatuses ?? await statusesOfRows())}`)
			assert.ok(runningStatuses?.includes('running'), `the continued child's row shows its previous result instead of running: ${JSON.stringify(runningStatuses ?? await statusesOfRows())}`)

			// The held request proves the child really runs while the parent is elsewhere.
			assert.ok(await waitFor(() => answerRequestFor(s.page, SECOND_TASK)), 'the continued child never reached its held request')
			assert.ok(await waitFor(async () => {
				const state = await childrenState(s.page, parent.id)
				return state[0]?.resultStatus === 'done' ? state[0] : null
			}), 'the child did not settle its second turn')

			const continued = (await childrenState(s.page, parent.id))[0]
			assert.equal(continued.id, child.id, 'the message reached a different child')
			const childThread = await s.page.evaluate(async (id) => {
				const svc = globalThis.__voidChatThreadService
				// The finished continuation was evicted as an unviewed child; read it
				// back through the full-load path before inspecting the transcript.
				await svc.ensureMessagesLoaded(id)
				const t = svc.state.allThreads[id]
				return {
					roles: t.messages.map(m => m.role),
					text: t.messages.map(m => m.displayContent ?? m.content ?? '').join('\n'),
				}
			}, child.id)
			assert.deepEqual(childThread.roles, ['user', 'assistant', 'user', 'assistant'], `unexpected child transcript shape: ${childThread.roles.join(',')}`)
			assert.ok(childThread.text.includes(SECOND_REPORT), 'the second reply is not in the child thread')
			assert.ok(childThread.text.includes(CHILD_REPORT), 'the first turn was lost — the child did not keep its history')

			// Rolled up once per turn: twice the per-turn cost. Rolling up the child's
			// lifetime total each time instead would report three turns' worth here.
			const rolledUp = await s.page.evaluate((pid) => globalThis.__voidChatThreadService.cumulativeUsageThisThreadOfThreadId[pid]?.totalTokens ?? 0, parent.id)
			assert.equal(rolledUp, STUB_USAGE.totalTokens * 2, 'the continued turn was rolled up more or less than once')

			// The report comes through the same join as a spawned child's.
			const collected = await s.page.evaluate(async ({ threadId, id, collectId }) => {
				const svc = globalThis.__voidChatThreadService
				await svc._runToolCall(threadId, 'collect_subagent', collectId, undefined, {
					preapproved: false,
					unvalidatedToolParams: { children: [id], timeout_seconds: 30 },
				})
				const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === collectId)
				return row?.result?.results?.[0] ?? null
			}, { threadId: parent.id, id: child.id, collectId: 'call-continue-2-collect' })
			t.diagnostic(`collected after continue: ${JSON.stringify(collected)}`)
			assert.equal(collected?.status, 'done', `the continuation report was not collectable: ${JSON.stringify(collected)}`)
			assert.ok(collected.summary.includes(SECOND_REPORT), 'the parent did not receive the second reply')

			assert.ok(await domHas(s.page, 'Continued subagent'), 'the send_message row did not render')
			assert.ok(await domHas(s.page, 'Collected subagents'), 'the continuation report row did not render')
		})
	})

	test('send_message refuses a child that belongs to another thread', async (t) => {
		await h.withScenario('subagent/foreign', async (s) => {
			const parent = await scenario(s.page)
			const first = await delegateFrom(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-foreign-1' })
			assert.equal(first.children.length, 1, 'the fixture did not create a child')
			const childId = first.children[0].id

			// A second top-level thread, which is not this child's parent.
			const otherThreadId = await s.page.evaluate(() => {
				const svc = globalThis.__voidChatThreadService
				svc.openNewThread()
				return svc.state.currentThreadId
			})
			assert.notEqual(otherThreadId, parent.id, 'the fixture did not open a second thread')

			// By id: resolution is scoped to the delegating thread's own children, so this
			// is a property of the lookup rather than a check somebody has to remember.
			const foreignById = await delegateFrom(s.page, {
				threadId: otherThreadId,
				name: 'send_message',
				rawParams: { child_thread_id: childId, alias: null, message: SECOND_TASK },
				toolId: 'call-foreign-2',
			})
			assert.equal(foreignById.toolRowType, 'tool_error', 'a thread was allowed to message another thread\'s child')
			assert.match(foreignById.toolRowContent, /no subagents/i, `the refusal did not say why: ${foreignById.toolRowContent.slice(0, 300)}`)

			// And by alias, since a name is not a secret.
			const foreignByAlias = await delegateFrom(s.page, {
				threadId: otherThreadId,
				name: 'send_message',
				rawParams: { alias: ALIAS, message: SECOND_TASK },
				toolId: 'call-foreign-3',
			})
			assert.equal(foreignByAlias.toolRowType, 'tool_error', 'an alias leaked across threads')

			// Control: the owner can still reach its own child, so the two refusals above
			// are about ownership rather than about send_message being broken.
			await h.stubLLM(s.page, SECOND_REPORT, { usage: STUB_USAGE })
			const owner = await delegateFrom(s.page, {
				threadId: parent.id,
				name: 'send_message',
				rawParams: { alias: ALIAS, message: SECOND_TASK },
				toolId: 'call-foreign-4',
			})
			assert.equal(owner.toolRowType, 'success', `the owner could not message its own child: ${owner.toolRowContent.slice(0, 300)}`)
		})
	})

	test('list_children recovers the handles a summarised conversation forgot', async (t) => {
		await h.withScenario('subagent/list', async (s) => {
			const parent = await scenario(s.page)

			// Before any delegation it still answers, rather than failing: "you have none"
			// is the fact a parent needs, and an error would read as the tool being broken.
			const empty = await delegateFrom(s.page, { threadId: parent.id, name: 'list_children', rawParams: {}, toolId: 'call-list-0' })
			assert.equal(empty.toolRowType, 'success', `list_children failed: ${empty.toolRowContent.slice(0, 300)}`)
			assert.equal(empty.toolRowResult?.children.length, 0, 'list_children invented a child')
			assert.match(empty.toolRowContent, /no subagents/i)

			const first = await delegateFrom(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-list-1' })
			assert.equal(first.children.length, 1, 'the fixture did not create a child')

			const listed = await delegateFrom(s.page, { threadId: parent.id, name: 'list_children', rawParams: {}, toolId: 'call-list-2' })
			const rows = listed.toolRowResult?.children ?? []
			assert.equal(rows.length, 1, `list_children reported ${rows.length} children`)
			assert.equal(rows[0].childThreadId, first.children[0].id, 'the listed id is not the child\'s')
			assert.equal(rows[0].alias, ALIAS)
			assert.equal(rows[0].resultStatus, 'done', `the listed status was ${rows[0].resultStatus}`)
			assert.equal(rows[0].running, false, 'a settled child was listed as running')
			// The task is what a model recognises the child by — an id is not.
			assert.ok(rows[0].task.includes('CHILD-MARKER'), `the listed task did not identify the child: ${rows[0].task}`)

			// The row renders *and* its body does: the alias inside the list is text only
			// the collapsible body puts in the DOM, so its presence proves the list drew.
			assert.ok(await domHas(s.page, 'Listed subagents'), 'the list_children row did not render')
			assert.ok(await domHas(s.page, ALIAS), 'the list_children row rendered without its children')
		})
	})

	test('the parent reads the child\'s <report> block, verbatim and untrimmed', async (t) => {
		await h.withScenario('subagent/report-block', async (s) => {
			const parent = await scenario(s.page)

			// Longer than the old 12,000-character cap on purpose: "not trimmed" is the claim,
			// so the fixture is a report that would have been cut.
			const REPORT = `REPORT-MARKER ${'x'.repeat(13_000)}`
			// The child thinks out loud outside the block, which is the whole reason the block
			// exists: the parent should not pay for its working.
			const CHILD_SAYS = `Working notes the parent should not read.\n\n<report>\n${REPORT}\n</report>\n\nThat is everything.`
			await h.stubLLM(s.page, CHILD_SAYS, { usage: STUB_USAGE })

			const out = await delegateFrom(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-report-1' })
			for (const line of s.log.slice(-5)) t.diagnostic(line)

			assert.equal(out.toolRowType, 'success', `the delegation failed: ${out.toolRowContent.slice(0, 300)}`)
			assert.equal(out.children.length, 1, 'the fixture did not create a child')
			const child = out.children[0]

			// Guard: the child's own transcript really does hold the prose *and* the block, so
			// "the notes were excluded" is a distinction rather than the only text there was.
			assert.ok(child.text.includes('Working notes'), 'the child never produced prose outside the block')
			assert.ok(child.text.includes('That is everything.'), 'the child never produced a closing line')

			const result = out.toolRowResult
			assert.equal(result.summary, REPORT, 'the parent did not receive exactly the block contents')
			assert.ok(result.summary.length > 12_000, `the report was trimmed to ${result.summary.length} characters`)
			assert.equal(result.summary.includes('Working notes'), false, 'the child\'s working notes leaked into the report')
		})
	})

	test('a child that used a tool still reports through the block', async (t) => {
		await h.withScenario('subagent/report-after-tool', async (s) => {
			const parent = await scenario(s.page)

			const REPORT = 'REPORT-MARKER: the workspace root has one entry.'
			// The child calls a real tool on its first request, then answers. A delegated run
			// that takes more than one request is the ordinary case, and the block has to be
			// read from the *final* message rather than the first one.
			await h.stubLLM(s.page, `Looked around.\n<report>\n${REPORT}\n</report>`, {
				usage: STUB_USAGE,
				toolCalls: [{ name: 'ls_dir', rawParams: { uri: '.', page_number: 1 } }],
			})

			const out = await delegateFrom(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-report-2' })
			assert.equal(out.children.length, 1, 'the fixture did not create a child')
			const child = out.children[0]

			// Guard: the tool really ran inside the child, so this is a multi-step run rather
			// than the single-request case above with extra assertions.
			const toolRowStatus = await s.page.evaluate((id) => {
				const svc = globalThis.__voidChatThreadService
				const row = svc.state.allThreads[id]?.messages.find(m => m.role === 'tool' && m.name === 'ls_dir')
				return row?.type ?? null
			}, child.id)
			t.diagnostic(`child tool row: ${toolRowStatus}`)
			assert.equal(toolRowStatus, 'success', 'the child never ran the tool, so the multi-step path is untested')

			assert.equal(out.toolRowResult.summary, REPORT, 'the block from the final message was not what the parent received')
		})
	})


	test('a subagent\'s conversation opens from the row and says where it came from', async (t) => {
		await h.withScenario('subagent/transcript', async (s) => {
			const parent = await scenario(s.page)
			const out = await delegateFrom(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-open-1' })
			assert.equal(out.children.length, 1, 'the fixture did not create a child')
			const childId = out.children[0].id

			// The report arrives closed. The row is the summary — a status, the name, the way
			// in — and the report is what a reader opens when they want it. Measured as height
			// rather than as text: the body is a collapsible that renders its children and hides
			// them with `max-h-0`, so presence alone would pass for a body on screen. Since M3
			// the reports render on the collect row, not on the spawn row.
			const measured = await s.page.evaluate(() => {
				const title = [...document.querySelectorAll('span')]
					.find(el => (el.textContent ?? '').trim() === 'Subagent reports')
				if (!title) return { found: false, height: -1 }
				// The body is the header row's next sibling; querying by class would depend on
				// the scoped Tailwind names this build emits.
				const header = title.closest('div')
				const body = header?.nextElementSibling ?? null
				return { found: true, hasBody: !!body, height: body ? Math.round(body.getBoundingClientRect().height) : -1 }
			})
			t.diagnostic(`reports body: ${JSON.stringify(measured)}`)
			assert.equal(measured.found, true, 'the collect row has no reports section')
			assert.equal(measured.height, 0, `the report arrived expanded (${measured.height}px)`)

			// The way in is on the row itself, so closing the body does not close the door.
			assert.ok(await domHas(s.page, 'View'), 'the delegation row has no way into the child')

			// Guard: spawning is the agent's act, so a child must not arrive as a tab. A
			// fan-out that pinned every child is the "strip of tabs" collapse.
			const before = await s.page.evaluate(() => [...globalThis.__voidChatThreadService.state.pinnedThreadIds])
			assert.equal(before.includes(childId), false, 'the child was pinned at spawn')

			// The row's own control, clicked the way a user clicks it. It must *not* pin: the
			// strip is the user's own list of threads, and a preview of the agent's delegate does
			// not belong in it — that is the supervision collapse, one tab per child.
			assert.ok(await domHas(s.page, 'View'), 'the delegation row has no View control')
			const opened = await s.page.evaluate(async () => {
				const svc = globalThis.__voidChatThreadService
				const control = [...document.querySelectorAll('span')].find(el => (el.textContent ?? '').trim() === 'View')
				if (!control) return { clicked: false, currentThreadId: svc.state.currentThreadId, pinned: [...svc.state.pinnedThreadIds] }
				control.click()
				await new Promise(r => setTimeout(r, 300))
				return { clicked: true, currentThreadId: svc.state.currentThreadId, pinned: [...svc.state.pinnedThreadIds] }
			})
			assert.equal(opened.clicked, true, 'the View control could not be found to click')

			assert.equal(opened.currentThreadId, childId, 'the link did not switch to the child')
			assert.equal(opened.pinned.includes(childId), false, 'opening a child pinned it — it would sit in the tab strip for good')
			// Guard: the parent keeps its tab, so "the child is not in the strip" is not the
			// uninteresting case of a strip with nothing in it.
			assert.equal(opened.pinned.includes(parent.id), true, 'the parent lost its tab')

			// The banner: a badge, the name the parent coined, and a way back.
			assert.ok(await domHas(s.page, 'Subagent'), 'the child banner did not render')
			assert.ok(await domHas(s.page, ALIAS), 'the child banner did not name the subagent')
			assert.ok(await domHas(s.page, 'Back to parent'), 'the child banner has no way back')

			// And the conversation itself — the thing the whole feature exists to let you
			// audit without costing the parent any context.
			assert.ok(await domHas(s.page, CHILD_REPORT), 'the child\'s own conversation did not render')

			// Back to the parent, the way the banner does it. The switch is awaited: since
			// 1.5.0 it loads the target's messages before it publishes `currentThreadId`,
			// so reading that immediately after the call still sees the child.
			const back = await s.page.evaluate(async (id) => {
				const svc = globalThis.__voidChatThreadService
				await svc.switchToThread(id)
				return svc.state.currentThreadId
			}, parent.id)
			assert.equal(back, parent.id, 'could not return to the parent')
			assert.equal(await domHas(s.page, 'Back to parent'), false, 'the child banner still renders on the parent thread')
		})
	})

	test('a child that pauses and resumes announces nothing, while the parent still announces', async (t) => {
		await h.withScenario('subagent/no-notify', async (s) => {
			const parent = await scenario(s.page)

			// Notifications default to off on Windows (`notificationsEnabled: isMacintosh`),
			// so a scenario that never turns them on records nothing and its "the child said
			// nothing" assertion holds for the wrong reason. The control at the end of this
			// test is what caught that on the first run; this is the setup it needs. Read the
			// values back rather than assuming the write landed — a guard that silently did
			// nothing is the failure mode this whole test is about.
			// Notifications are off by default on Windows, and turning them on through the
			// settings path is wrong for this test twice over: that write is a whole-blob
			// store whose timing is unreliable under this fixture, and it is not the subject.
			// The subject is the guard in `_wrapRunAgentToNotify`, which is decided before
			// `_shouldNotify` is ever consulted. So the fixture states the premise — "this
			// user has finish notifications on" — and the control proves it took.
			const fixture = await s.page.evaluate(() => {
				const svc = globalThis.__voidChatThreadService
				svc._shouldNotify = () => true
				return typeof svc._shouldNotify === 'function'
			})
			assert.equal(fixture, true, 'could not turn notifications on for the fixture')

			// The child's first request asks for a command, which the default settings do
			// not auto-approve, so its run parks at `awaiting_user` and `run_subagent`
			// returns 'blocked'. Approving it afterwards resumes the child through the
			// approval entry rather than the send entry a spawn uses — and that second
			// entry used to announce the child as though it were a chat the user opened.
			await h.stubLLM(s.page, CHILD_REPORT, {
				usage: STUB_USAGE,
				toolCalls: [{ name: 'run_command', rawParams: { command: 'echo subagent-approval' } }],
			})

			// Record every notification the workbench would show, from here on. The native
			// host service is a `ProxyChannel` proxy — its methods are get traps, so assigning
			// over `showNotification` silently does nothing. The field on the chat service is
			// a plain property, so the whole service is replaced instead, and the recorder
			// proves itself before the scenario depends on it.
			const recorder = await s.page.evaluate(() => {
				const svc = globalThis.__voidChatThreadService
				globalThis.__voidNotifications = []
				const real = svc._nativeHostService
				const fake = {
					windowId: real?.windowId,
					showNotification: (n) => { globalThis.__voidNotifications.push(n) },
					dismissNotification: () => { },
					onNotificationAction: () => ({ dispose() { } }),
				}
				svc._nativeHostService = fake
				fake.showNotification({ id: 'probe-setup' })
				return {
					proved: (globalThis.__voidNotifications ?? []).some(n => n.id === 'probe-setup'),
					replaced: svc._nativeHostService === fake,
					realType: real?.constructor?.name ?? null,
				}
			})
			t.diagnostic(`notification recorder: ${JSON.stringify(recorder)}`)
			assert.equal(recorder.proved, true, `could not instrument notifications: ${JSON.stringify(recorder)}`)

			const out = await delegateFrom(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-blocked' })
			assert.equal(out.children.length, 1, 'the fixture did not create a child')
			const childId = out.children[0].id

			// Guard: the child really parked. Without this the scenario asserts against the
			// ordinary path, which was already suppressed, and would pass for the wrong reason.
			const parked = await s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning, childId)
			t.diagnostic(`child stream state after the blocked spawn: ${parked}`)
			assert.equal(out.toolRowResult?.status, 'blocked', `run_subagent returned "${out.toolRowResult?.status}" instead of blocking`)
			assert.equal(parked, 'awaiting_user', `the child did not park for approval (${parked}), so the resume path is untested`)

			// Approve on the child's own thread, the way its transcript button does, and wait
			// for the resumed run to settle — the notification fires when it does.
			const approved = await s.page.evaluate(async (id) => {
				const svc = globalThis.__voidChatThreadService
				const pending = svc.state.allThreads[id].messages.filter(m => m.role === 'tool' && m.type === 'tool_request')
				if (pending.length === 0) return { ok: false, reason: 'the child has no pending tool to approve' }
				svc.approveToolRequest(id, pending[pending.length - 1].id)
				for (let i = 0; i < 240; i++) {
					await new Promise(r => setTimeout(r, 50))
					if (svc.streamState[id]?.isRunning === undefined) return { ok: true }
				}
				return { ok: false, reason: `the resumed child never settled (${svc.streamState[id]?.isRunning})` }
			}, childId)
			t.diagnostic(`resume: ${JSON.stringify(approved)}`)
			assert.equal(approved.ok, true, `the child did not finish after approval: ${approved.reason}`)

			// The assertion. A child has no tab to raise and no chat waiting behind it, so it
			// must not announce *its own finish*. Approval notices are a different question —
			// a child parked at `awaiting_user` is one the user may have to go and unblock —
			// so they are reported but not asserted on here.
			const allNotes = await s.page.evaluate(() => (globalThis.__voidNotifications ?? []).map(n => String(n.id)))
			t.diagnostic(`notifications so far: ${JSON.stringify(allNotes)}`)
			const childNotes = allNotes.filter(n => n === `done:${childId}` || n === `error:${childId}`)
			assert.deepEqual(childNotes, [], `the child announced itself: ${childNotes.join(', ')}`)

			// Control: the same recorder sees a top-level thread announce. Without it the
			// assertion above could pass because nothing was recorded at all. The current
			// thread is moved to the child first, so the parent is unambiguously a thread the
			// user is not looking at — that is the condition the notification exists for, and
			// leaving it to window focus would make the control depend on the harness.
			const control = await s.page.evaluate(async ({ parentId, childId }) => {
				const svc = globalThis.__voidChatThreadService
				await svc.switchToThread(childId)
				await svc.addUserMessageAndStreamResponse({ userMessage: 'control turn', threadId: parentId })
				const ids = () => (globalThis.__voidNotifications ?? []).map(n => String(n.id))
				let found = false
				for (let i = 0; i < 160; i++) {
					await new Promise(r => setTimeout(r, 50))
					if (ids().some(x => x.startsWith('done:' + parentId))) { found = true; break }
				}
				// Whether or not the parent announced, prove the recorder itself works: a
				// patch that never took would also produce an empty list, and that would be
				// indistinguishable from a suppressed child.
				svc._nativeHostService.showNotification({ id: 'probe-direct' })
				const g = svc._settingsService.state.globalSettings
				return {
					found,
					ids: ids(),
					settings: { notificationsEnabled: g.notificationsEnabled, notifyOnDone: g.notifyOnDone },
					streamState: svc.streamState[parentId]?.isRunning ?? null,
					error: svc.streamState[parentId]?.error?.message ?? null,
				}
			}, { parentId: parent.id, childId })
			t.diagnostic(`control: ${JSON.stringify(control)}`)
			assert.equal(control.ids.includes('probe-direct'), true, 'the notification recorder never took, so no claim about the child can be made')
			assert.equal(control.found, true, `the parent did not announce (${JSON.stringify(control)}), so the recorder proves nothing about the child`)
		})
	})

	test('a collect with no timeout budget reports running instead of waiting', async (t) => {
		await h.withScenario('subagent/collect-zero', async (s) => {
			const parent = await scenario(s.page)
			// The child's first request is held open, so it is genuinely still running.
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const spawned = await s.page.evaluate(async ({ threadId, alias, task }) => {
				const svc = globalThis.__voidChatThreadService
				await svc._runToolCall(threadId, 'run_subagent', 'call-zero-spawn', undefined, {
					preapproved: false,
					unvalidatedToolParams: { alias, task },
				})
				const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === 'call-zero-spawn')
				return row?.result ?? null
			}, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER })
			assert.ok(spawned?.childThreadId, 'the spawn returned no handle')
			t.diagnostic(`handle: ${JSON.stringify(spawned)}`)

			// The spawn is asynchronous, so the child may not have reached its first await yet.
			// Poll until it is running, or the scenario would prove nothing.
			let running = false
			for (let i = 0; i < 100; i++) {
				running = await s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning !== undefined, spawned.childThreadId)
				if (running) break
				await sleep(100)
			}
			assert.ok(running, 'the child never started, so a 0 s collect would prove nothing')

			const out = await s.page.evaluate(async ({ threadId, id }) => {
				const svc = globalThis.__voidChatThreadService
				const started = Date.now()
				await svc._runToolCall(threadId, 'collect_subagent', 'call-zero-collect', undefined, {
					preapproved: false,
					unvalidatedToolParams: { children: [id], timeout_seconds: 0 },
				})
				const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === 'call-zero-collect')
				return { ms: Date.now() - started, results: row?.result?.results ?? null }
			}, { threadId: parent.id, id: spawned.childThreadId })

			t.diagnostic(`collect(0): ${out.ms}ms ${JSON.stringify(out.results)}`)
			assert.ok(out.ms < 3000, `a 0 s collect blocked for ${out.ms} ms`)
			assert.equal(out.results?.[0]?.status, 'running', 'a running child was not reported as running')

			// Clean up: stop the child so the scenario ends on a settled run.
			await s.page.evaluate(async ({ threadId, id }) => {
				const svc = globalThis.__voidChatThreadService
				await svc._runToolCall(threadId, 'cancel_subagent', 'call-zero-cancel', undefined, {
					preapproved: false,
					unvalidatedToolParams: { child_thread_id: id },
				})
			}, { threadId: parent.id, id: spawned.childThreadId })
		})
	})

	test('collect accepts the same child addresses the other child tools take', async (t) => {
		await h.withScenario('subagent/collect-addressing', async (s) => {
			const parent = await scenario(s.page)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE })

			const spawned = await spawnChild(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-addr-spawn' })
			assert.equal(spawned.rowType, 'success', `the spawn failed: ${JSON.stringify(spawned)}`)

			// Three spellings a model actually emits for one handle. `children` as a JSON
			// array string is the one that broke: split on commas it produced `["alias"` and
			// `"alias"]`, neither of which matches a child, and the error then read as though
			// the alias were wrong rather than the encoding.
			const collected = await s.page.evaluate(async ({ threadId, alias, id }) => {
				const svc = globalThis.__voidChatThreadService
				const out = {}
				const cases = {
					jsonArray: { children: JSON.stringify([alias]), timeout_seconds: 60 },
					aliasParam: { alias, timeout_seconds: 60 },
				}
				for (const [label, params] of Object.entries(cases)) {
					const rowId = `${id}-${label}`
					await svc._runToolCall(threadId, 'collect_subagent', rowId, undefined, { preapproved: false, unvalidatedToolParams: params })
					const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === rowId)
					out[label] = row?.type === 'success' ? (row.result?.results ?? []).map(r => r.status) : `error: ${row?.content ?? 'no row'}`
				}
				return out
			}, { threadId: parent.id, alias: ALIAS, id: 'call-addr' })

			t.diagnostic(`collected: ${JSON.stringify(collected)}`)
			assert.deepEqual(collected.jsonArray, ['done'], `a JSON array of handles did not collect the child: ${JSON.stringify(collected.jsonArray)}`)
			assert.deepEqual(collected.aliasParam, ['done'], `the single-child alias did not collect the child: ${JSON.stringify(collected.aliasParam)}`)
		})
	})

	test('a running child says what it is doing, and an unavailable model is refused', async (t) => {
		await h.withScenario('subagent/peek', async (s) => {
			const parent = await scenario(s.page)
			// The child's first request is held open, so it is genuinely mid-run and its step
			// is the model's turn rather than a tool's.
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const spawned = await spawnChild(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-peek-spawn' })
			assert.equal(spawned.rowType, 'success', `the spawn failed: ${JSON.stringify(spawned)}`)
			const childId = spawned.handle?.childThreadId
			assert.ok(childId, `the spawn recorded no handle: ${JSON.stringify(spawned)}`)

			let running = false
			for (let i = 0; i < 100; i++) {
				running = await s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning === 'LLM', childId)
				if (running) break
				await sleep(100)
			}
			assert.ok(running, 'the child never reached its model turn, so a peek would prove nothing')

			// The peek. A manager that is told a child is "running" cannot act; this has to say
			// what it is running on, or the cancel-and-respawn path is still a guess.
			const listed = await s.page.evaluate(async ({ threadId }) => {
				const svc = globalThis.__voidChatThreadService
				await svc._runToolCall(threadId, 'list_children', 'call-peek-list', undefined, { preapproved: false, unvalidatedToolParams: {} })
				const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === 'call-peek-list')
				return { type: row?.type, content: row?.content ?? '' }
			}, { threadId: parent.id })

			t.diagnostic(`peek: ${JSON.stringify(listed)}`)
			assert.equal(listed.type, 'success', `list_children failed: ${listed.content.slice(0, 300)}`)
			assert.match(listed.content, /now: waiting on the model \(\d+(\.\d+)?s\)/, `the step is not in the list: ${listed.content.slice(0, 400)}`)

			// A route that cannot resolve is refused at the spawn, where the manager can pick
			// another, and no child is created — a silent fallback would bill the cheap sweep to
			// the parent's model and never say so.
			const refused = await s.page.evaluate(async ({ threadId }) => {
				const svc = globalThis.__voidChatThreadService
				await svc._runToolCall(threadId, 'run_subagent', 'call-peek-model', undefined, {
					preapproved: false,
					unvalidatedToolParams: { alias: 'cheap', task: 'TASK-CHEAP', model: 'no-such-provider/no-such-model' },
				})
				const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === 'call-peek-model')
				return { type: row?.type, content: row?.content ?? '', children: Object.values(svc.state.allThreads).filter(x => x.parentThreadId === threadId).length }
			}, { threadId: parent.id })

			t.diagnostic(`refused model: ${JSON.stringify(refused)}`)
			assert.equal(refused.type, 'tool_error', `an unavailable model was accepted: ${JSON.stringify(refused)}`)
			assert.match(refused.content, /not an available model/, 'the refusal does not say why')
			assert.equal(refused.children, 1, 'the refused spawn created a child anyway')
		})
	})

	test('a wake rule starts one turn when its children settle, carrying their reports', async (t) => {
		await h.withScenario('subagent/wake', async (s) => {
			const parent = await scenario(s.page)
			// The children are held at their first request, so the rule is armed while they are
			// genuinely running; releasing them is what makes the rule fire.
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const alpha = await spawnChild(s.page, { threadId: parent.id, alias: 'alpha', task: 'TASK-ALPHA', toolId: 'call-wake-alpha' })
			const beta = await spawnChild(s.page, { threadId: parent.id, alias: 'beta', task: 'TASK-BETA', toolId: 'call-wake-beta' })
			assert.equal(alpha.rowType, 'success', `alpha spawn failed: ${JSON.stringify(alpha)}`)
			assert.equal(beta.rowType, 'success', `beta spawn failed: ${JSON.stringify(beta)}`)

			const armed = await s.page.evaluate(async ({ threadId, aliases }) => {
				const svc = globalThis.__voidChatThreadService
				await svc._runToolCall(threadId, 'wake', 'call-wake-arm', undefined, {
					preapproved: false,
					unvalidatedToolParams: { after: aliases, mode: 'all', attach: 'reports', wake_id: 'ab' },
				})
				const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === 'call-wake-arm')
				return { type: row?.type, result: row?.result ?? null, content: row?.content ?? '' }
			}, { threadId: parent.id, aliases: ['alpha', 'beta'] })
			t.diagnostic(`armed: ${JSON.stringify(armed)}`)
			assert.equal(armed.type, 'success', `wake failed: ${armed.content.slice(0, 300)}`)
			assert.equal(armed.result?.wakeId, 'ab', 'the rule did not take the id it was given')
			assert.equal(armed.result?.watching?.length, 2, 'the rule is not watching the two children')

			// `list_wakes` reads the same store back, with the children's live statuses.
			const listed = await s.page.evaluate(async ({ threadId }) => {
				const svc = globalThis.__voidChatThreadService
				await svc._runToolCall(threadId, 'list_wakes', 'call-wake-list', undefined, { preapproved: false, unvalidatedToolParams: {} })
				const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === 'call-wake-list')
				return { type: row?.type, content: row?.content ?? '' }
			}, { threadId: parent.id })
			assert.equal(listed.type, 'success', `list_wakes failed: ${listed.content.slice(0, 300)}`)
			assert.match(listed.content, /ab: fires when all of alpha, beta settle/, `list_wakes did not describe the rule: ${listed.content.slice(0, 300)}`)

			// Release both children. Their settlement events are batched, so this must arrive as
			// ONE parent turn naming both — that is the contract, not a convenience.
			// The spawn is asynchronous, so the child's first request may not be captured yet.
			// Poll for it rather than racing the tick: a release that finds nothing leaves a
			// child running forever and the wake assertion would never be reached.
			assert.ok(await waitFor(() => answerRequestFor(s.page, 'TASK-ALPHA')), 'alpha was never held, so the scenario proves nothing')
			assert.ok(await waitFor(() => answerRequestFor(s.page, 'TASK-BETA')), 'beta was never held, so the scenario proves nothing')

			// This scenario drives tools by hand, so the parent's stream state is left at 'tool'
			// by the last direct call — no loop is running to clear it. A wake would wait behind
			// a run that does not exist, so clear the running flag first: that is the state a
			// real thread has while it waits for its children.
			await s.page.evaluate((threadId) => {
				globalThis.__voidChatThreadService._setStreamState(threadId, undefined)
			}, parent.id)

			const wakeTurn = await waitFor(async () => {
				const texts = await s.page.evaluate((threadId) => globalThis.__voidChatThreadService.state.allThreads[threadId].messages
					.filter(m => m.role === 'user')
					.map(m => m.displayContent ?? m.content ?? ''), parent.id)
				return texts.find(text => text.includes('<wake rule="ab"')) ?? null
			}, { tries: 200, ms: 100 })
			// A held parent request would make a second turn impossible to see, so assert on the
			// input it was started with rather than on its reply.
			t.diagnostic(`wake turn: ${JSON.stringify(wakeTurn)}`)
			assert.ok(wakeTurn, 'no wake turn was started')
			assert.match(wakeTurn, /alpha: done/, 'the settled child is not named')
			assert.match(wakeTurn, /beta: done/, 'the second settled child is not named')
			assert.match(wakeTurn, /<report>/, 'the reports were not attached')
			assert.match(wakeTurn, /attach="reports"/, 'the wake does not say what it carries')

			const wakeTurns = await s.page.evaluate((threadId) => globalThis.__voidChatThreadService.state.allThreads[threadId].messages
				.filter(m => m.role === 'user' && (m.displayContent ?? m.content ?? '').includes('<wake rule="ab"')).length, parent.id)
			assert.equal(wakeTurns, 1, `the rule started ${wakeTurns} turns; it must fire once`)
		})
	})

	test('wake rules keep firing past the old per-thread budget', async (t) => {
		await h.withScenario('subagent/wake-no-budget', async (s) => {
			const parent = await scenario(s.page)
			const spawned = await spawnChild(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-budget-spawn' })
			const childId = spawned.handle?.childThreadId
			assert.ok(childId, `the spawn returned no child handle: ${JSON.stringify(spawned)}`)
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.state.allThreads[id]?.resultStatus === 'done', childId)), 'fixture: the child never settled')

			// Collect it so the automatic settled-child report does not add an entry to
			// each flush; the only entries delivered below are the rules this loop arms.
			const collected = await s.page.evaluate(async ({ pid, id }) => {
				const svc = globalThis.__voidChatThreadService
				const results = await svc.collectSubagents({ parentThreadId: pid, children: [id], timeoutSeconds: 1 }).promise
				return results[0]?.status ?? null
			}, { pid: parent.id, id: childId })
			assert.equal(collected, 'done', 'fixture: the settled child did not collect as done')

			// Every rule watches a child that already settled, so each flush fires it. Patch
			// delivery so the budget is observed without starting 21 model turns: the old cap
			// stopped calling `_deliverWake` once 20 wake turns had been spent.
			const out = await s.page.evaluate(({ pid, childId }) => {
				const svc = globalThis.__voidChatThreadService
				const delivered = []
				const original = svc._deliverWake
				svc._deliverWake = (_threadId, entries) => {
					for (const entry of entries) delivered.push(entry.wakeId)
				}
				try {
					for (let i = 1; i <= 21; i++) {
						svc.addWakeRule({ parentThreadId: pid, watching: [childId], mode: 'all', attach: 'reports', wakeId: `budget-${i}`, bySeconds: null })
						svc._flushWakes(pid)
					}
				} finally {
					svc._deliverWake = original
				}
				return {
					delivered,
					armed: svc.listWakeRules(pid).map(rule => rule.wakeId),
					volatile: svc._wakesVolatileOf(pid),
				}
			}, { pid: parent.id, childId })
			t.diagnostic(`wake deliveries past old budget: ${JSON.stringify(out)}`)
			assert.equal(out.delivered.length, 21, `only ${out.delivered.length} of 21 wake rules were delivered; the wake budget cut the rest`)
			assert.ok(out.delivered.includes('budget-21'), 'the 21st wake never reached delivery')
			assert.equal(out.volatile, null, 'the volatile context still reports a wake budget after all rules are spent')
		})
	})

	test('a thread may arm more than 8 wake rules and watch more than 16 children', async (t) => {
		await h.withScenario('subagent/wake-no-limits', async (s) => {
			const parent = await scenario(s.page)
			const out = await s.page.evaluate(({ pid }) => {
				const svc = globalThis.__voidChatThreadService
				const parentThread = svc.state.allThreads[pid]
				const fake = {}
				const aliases = []
				for (let i = 0; i < 17; i++) {
					const id = `limit-child-${i + 1}`
					const alias = `limit-child-${i + 1}`
					aliases.push(alias)
					fake[id] = {
						...parentThread,
						id,
						alias,
						parentThreadId: pid,
						createdAt: new Date(Date.now() + i).toISOString(),
						messages: [],
						resultStatus: 'done',
						resultSummary: '',
					}
				}
				svc._setState({ allThreads: { ...svc.state.allThreads, ...fake } })

				let manyChildren = null
				let manyChildrenError = null
				try {
					manyChildren = svc.addWakeRule({ parentThreadId: pid, watching: aliases, mode: 'all', attach: 'reports', wakeId: 'limit-many-children', bySeconds: null })
				} catch (e) {
					manyChildrenError = String(e?.message ?? e)
				}
				let nineRules = null
				let nineRulesError = null
				try {
					let n = svc.listWakeRules(pid).length
					while (n < 9) {
						n++
						svc.addWakeRule({ parentThreadId: pid, watching: [aliases[0]], mode: 'all', attach: 'reports', wakeId: `limit-rule-${n}`, bySeconds: null })
					}
					nineRules = svc.listWakeRules(pid).length
				} catch (e) {
					nineRulesError = String(e?.message ?? e)
				}
				return {
					watched: manyChildren?.watching?.length ?? null,
					manyChildrenError,
					nineRules,
					nineRulesError,
				}
			}, { pid: parent.id })
			t.diagnostic(`wake limits: ${JSON.stringify(out)}`)
			assert.equal(out.manyChildrenError, null, `a rule watching 17 children was refused: ${out.manyChildrenError}`)
			assert.equal(out.watched, 17, `the rule watched ${out.watched} children instead of 17`)
			assert.equal(out.nineRulesError, null, `a 9th wake rule was refused: ${out.nineRulesError}`)
			assert.equal(out.nineRules, 9, `only ${out.nineRules} wake rules were accepted instead of 9`)
		})
	})

	test('cancelling a child stops it and reports cancelled, not rejected', async (t) => {
		await h.withScenario('subagent/cancel', async (s) => {
			const parent = await scenario(s.page)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const spawned = await s.page.evaluate(async ({ threadId, alias, task }) => {
				const svc = globalThis.__voidChatThreadService
				await svc._runToolCall(threadId, 'run_subagent', 'call-cancel-spawn', undefined, {
					preapproved: false,
					unvalidatedToolParams: { alias, task },
				})
				const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === 'call-cancel-spawn')
				return row?.result ?? null
			}, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER })
			assert.ok(spawned?.childThreadId, 'the spawn returned no handle')

			let running = false
			for (let i = 0; i < 100; i++) {
				running = await s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning !== undefined, spawned.childThreadId)
				if (running) break
				await sleep(100)
			}
			assert.ok(running, 'the child never started, so cancelling it would prove nothing')

			const cancelled = await s.page.evaluate(async ({ threadId, id }) => {
				const svc = globalThis.__voidChatThreadService
				await svc._runToolCall(threadId, 'cancel_subagent', 'call-cancel', undefined, {
					preapproved: false,
					unvalidatedToolParams: { child_thread_id: id },
				})
				const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === 'call-cancel')
				// The run writes its own terminal status asynchronously; wait for it so the
				// assertion is about the settled record rather than about the abort call.
				for (let i = 0; i < 100; i++) {
					if (svc.state.allThreads[id]?.resultStatus !== undefined) break
					await new Promise(r => setTimeout(r, 50))
				}
				return { rowResult: row?.result ?? null, status: svc.state.allThreads[id]?.resultStatus ?? null }
			}, { threadId: parent.id, id: spawned.childThreadId })

			t.diagnostic(`cancel: ${JSON.stringify(cancelled)}`)
			assert.equal(cancelled.rowResult?.status, 'cancelled', 'the cancel tool did not report a cancellation')
			assert.equal(cancelled.status, 'cancelled', `the child settled as "${cancelled.status}" instead of cancelled`)
		})
	})

	test('two spawns in one turn start children that run together', async (t) => {
		await h.withScenario('subagent/parallel', async (s) => {
			const parent = await scenario(s.page)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			// The loop runs one tool call at a time, so this is its shape: each spawn returns
			// a handle before the next call starts. Under M2 the first call held the loop until
			// its child finished, so the second child could not exist while the first worked.
			const alpha = await spawnChild(s.page, { threadId: parent.id, alias: 'alpha', task: 'TASK-ALPHA: count the tool names.', toolId: 'call-par-alpha' })
			const beta = await spawnChild(s.page, { threadId: parent.id, alias: 'beta', task: 'TASK-BETA: count the tool names.', toolId: 'call-par-beta' })
			assert.equal(alpha.rowType, 'success', `the first spawn failed: ${JSON.stringify(alpha)}`)
			assert.equal(beta.rowType, 'success', `the second spawn failed: ${JSON.stringify(beta)}`)

			const together = await waitFor(async () => {
				const state = await childrenState(s.page, parent.id)
				return state.length === 2 && state.every(c => c.running) ? state : null
			})
			assert.ok(together, `the two children never ran at the same time (${JSON.stringify(await childrenState(s.page, parent.id))})`)

			const [first, second] = [...together].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
			const gapMs = Date.parse(second.createdAt) - Date.parse(first.createdAt)
			t.diagnostic(`children created ${gapMs} ms apart: ${JSON.stringify(together)}`)
			assert.ok(gapMs >= 0 && gapMs < 3000, `the second child was created ${gapMs} ms after the first, so it waited for the first's run`)
			assert.deepEqual([first.alias, second.alias], ['alpha', 'beta'], 'the children are not the two that were spawned')

			// Both finish, and one collect joins them: the fan-out the design describes.
			for (const marker of ['TASK-ALPHA', 'TASK-BETA']) {
				assert.ok(await waitFor(() => answerRequestFor(s.page, marker)), `the request for ${marker} was never held`)
			}
			const settled = await waitFor(async () => {
				const state = await childrenState(s.page, parent.id)
				return state.length === 2 && state.every(c => c.resultStatus === 'done') ? state : null
			})
			assert.ok(settled, `the children did not both settle: ${JSON.stringify(await childrenState(s.page, parent.id))}`)

			const joined = await s.page.evaluate(async ({ threadId, handles }) => {
				const svc = globalThis.__voidChatThreadService
				await svc._runToolCall(threadId, 'collect_subagent', 'call-par-collect', undefined, {
					preapproved: false,
					unvalidatedToolParams: { children: handles, timeout_seconds: 30 },
				})
				const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === 'call-par-collect')
				return row?.result?.results ?? null
			}, { threadId: parent.id, handles: ['alpha', 'beta'] })

			assert.equal(joined?.length, 2, `one collect did not join both children: ${JSON.stringify(joined)}`)
			assert.deepEqual(joined.map(r => r.status), ['done', 'done'], `a joined child did not report done: ${JSON.stringify(joined)}`)
			assert.ok(joined.every(r => r.summary.includes('CHILD-REPORT')), `a report did not cross back: ${JSON.stringify(joined)}`)
		})
	})

	test('a batch that collects one child and starts another runs both tools at once', async (t) => {
		await h.withScenario('subagent/batch-concurrency', async (s) => {
			const parent = await scenario(s.page)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			// One child is already running. Its request is held open, so a collect on it
			// genuinely waits; the batch below puts that collect beside a fresh spawn.
			const existing = await s.page.evaluate((parentId) => {
				const svc = globalThis.__voidChatThreadService
				return svc.startSubagent({
					parentThreadId: parentId,
					toolCallId: 'call-batch-existing',
					alias: 'existing',
					task: 'TASK-EXISTING',
				}).childThreadId
			}, parent.id)
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning === 'LLM', existing)), 'the existing child never reached its held request')

			const out = await s.page.evaluate(async ({ parentId, existingId }) => {
				const svc = globalThis.__voidChatThreadService
				svc._setStreamState(parentId, { isRunning: 'idle', interrupt: 'not_needed' })
				const add = (name, id, rawParams) => svc._addMessageToThread(parentId, {
					role: 'tool', type: 'tool_request', content: '(Pending...)', result: null,
					name, params: rawParams, rawParamsStr: JSON.stringify(rawParams), id, rawParams,
				})
				add('collect_subagent', 'call-batch-collect', { children: [existingId], timeout_seconds: 60 })
				add('run_subagent', 'call-batch-spawn', { alias: 'newbie', task: 'TASK-NEW' })
				// The real loop awaits this. On unpatched code it blocks on the collect,
				// so the spawn behind it is never reached.
				void svc._tryDrainPendingBatch(parentId)
				await new Promise(r => setTimeout(r, 150))
				const rows = svc.state.allThreads[parentId].messages
					.filter(m => m.role === 'tool' && m.id.startsWith('call-batch-'))
					.map(m => ({ id: m.id, type: m.type }))
				return {
					rows,
					existingRunning: svc.streamState[existingId]?.isRunning !== undefined,
				}
			}, { parentId: parent.id, existingId: existing })
			t.diagnostic(`batch dispatch: ${JSON.stringify(out)}`)
			assert.equal(out.existingRunning, true, 'control: the existing child is still running, so the collect has something to wait for')
			assert.equal(
				out.rows.find(r => r.id === 'call-batch-collect')?.type,
				'running_now',
				`the collect never started: ${JSON.stringify(out.rows)}`,
			)

			const spawned = await waitFor(() => s.page.evaluate((parentId) => {
				const svc = globalThis.__voidChatThreadService
				const child = Object.values(svc.state.allThreads)
					.find(t => t.parentThreadId === parentId && t.alias === 'newbie')
				return child ? child.id : null
			}, parent.id), { tries: 60, ms: 100 })
			assert.ok(spawned, 'the spawn never started while the collect was waiting on the existing child')
			assert.equal(
				await s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning !== undefined, spawned),
				true,
				'the spawned child did not start a run',
			)
		})
	})

	test('stopping a batch with two waiting collects ends both waits, not the child', async (t) => {
		await h.withScenario('subagent/batch-stop', async (s) => {
			const parent = await scenario(s.page)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const existing = await s.page.evaluate((parentId) => {
				const svc = globalThis.__voidChatThreadService
				return svc.startSubagent({
					parentThreadId: parentId,
					toolCallId: 'call-batch-stop-existing',
					alias: 'existing',
					task: 'TASK-STOP-BATCH',
				}).childThreadId
			}, parent.id)
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning === 'LLM', existing)), 'the existing child never reached its held request')

			await s.page.evaluate(async ({ parentId, existingId }) => {
				const svc = globalThis.__voidChatThreadService
				svc._setStreamState(parentId, { isRunning: 'idle', interrupt: 'not_needed' })
				const add = (id) => {
					const rawParams = { children: [existingId], timeout_seconds: 60 }
					svc._addMessageToThread(parentId, {
						role: 'tool', type: 'tool_request', content: '(Pending...)', result: null,
						name: 'collect_subagent', params: { children: [existingId], timeoutSeconds: 60 },
						rawParams, rawParamsStr: JSON.stringify(rawParams), id,
					})
				}
				add('call-batch-stop-1')
				add('call-batch-stop-2')
				void svc._tryDrainPendingBatch(parentId)
			}, { parentId: parent.id, existingId: existing })

			const bothWaiting = await waitFor(() => s.page.evaluate((parentId) => {
				const svc = globalThis.__voidChatThreadService
				const rows = svc.state.allThreads[parentId].messages
					.filter(m => m.role === 'tool' && m.id.startsWith('call-batch-stop-'))
				return rows.length === 2 && rows.every(m => m.type === 'running_now') ? rows.map(m => m.type) : null
			}, parent.id), { tries: 60, ms: 100 })
			assert.ok(bothWaiting, 'fixture: both collects did not reach their wait')

			const after = await s.page.evaluate(async ({ parentId, childId }) => {
				const svc = globalThis.__voidChatThreadService
				await svc.abortRunning(parentId)
				let rows = []
				for (let i = 0; i < 80; i++) {
					rows = svc.state.allThreads[parentId].messages
						.filter(m => m.role === 'tool' && m.id.startsWith('call-batch-stop-'))
						.map(m => m.type)
					if (rows.length === 2 && rows.every(t => t === 'rejected' || t === 'tool_error')) break
					await new Promise(r => setTimeout(r, 50))
				}
				return {
					rows,
					childRunning: svc.streamState[childId]?.isRunning !== undefined,
					stream: svc.streamState[parentId]?.isRunning ?? null,
				}
			}, { parentId: parent.id, childId: existing })
			t.diagnostic(`batch stop: ${JSON.stringify(after)}`)
			assert.deepEqual(after.rows, ['rejected', 'rejected'], 'stopping the batch did not end both collect waits')
			assert.equal(after.childRunning, true, 'stopping the waits also stopped the child')
			assert.equal(after.stream, null, 'the stopped thread did not clear its stream state')
		})
	})

	test('a user message while a child runs carries that child in its context', async (t) => {
		await h.withScenario('subagent/context-line', async (s) => {
			const parent = await scenario(s.page)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const spawned = await spawnChild(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-ctx-spawn' })
			assert.ok(spawned.handle?.childThreadId, `the spawn returned no handle: ${JSON.stringify(spawned)}`)
			const childId = spawned.handle.childThreadId
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning !== undefined, childId)), 'the child never started, so its status could not be in the parent\'s context')

			// Nothing wakes the parent when a child settles. The next turn simply knows
			// (design §3) — so the child has to be visible in what the model is sent.
			await s.page.evaluate(async ({ threadId, message }) => {
				const svc = globalThis.__voidChatThreadService
				await svc.addUserMessageAndStreamResponse({ userMessage: message, threadId })
			}, { threadId: parent.id, message: 'STATUS-MARKER: what are my subagents doing?' })

			const firstTurn = await waitFor(async () => {
				const captured = JSON.parse(await h.capturedLLMRequests(s.page))
				const request = captured.find(o => JSON.stringify(o ?? {}).includes('STATUS-MARKER'))
				return request ? JSON.stringify(request) : null
			})
			assert.ok(firstTurn, 'the parent never reached the model, so its context was never built')
			assert.ok(firstTurn.includes('<subagents>'), `the parent's context carries no subagent block: ${firstTurn.slice(0, 600)}`)
			assert.ok(firstTurn.includes(`${ALIAS}: running`), `the running child is missing from the parent's context: ${firstTurn.slice(0, 600)}`)

			// Let the parent's turn finish and the child's run end, then collect the report.
			assert.ok(await waitFor(() => answerRequestFor(s.page, 'STATUS-MARKER')), 'the parent\'s held request could not be answered')
			assert.ok(await waitFor(() => answerRequestFor(s.page, CHILD_MARKER)), 'the child\'s held request could not be answered')
			const settled = await waitFor(async () => {
				const state = await childrenState(s.page, parent.id)
				return state[0]?.resultStatus === 'done' ? state[0] : null
			})
			assert.ok(settled, `the child did not settle: ${JSON.stringify(await childrenState(s.page, parent.id))}`)

			const collected = await s.page.evaluate(async ({ threadId, id }) => {
				const svc = globalThis.__voidChatThreadService
				await svc._runToolCall(threadId, 'collect_subagent', 'call-ctx-collect', undefined, {
					preapproved: false,
					unvalidatedToolParams: { children: [id], timeout_seconds: 30 },
				})
				const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === 'call-ctx-collect')
				return row?.result?.results?.[0] ?? null
			}, { threadId: parent.id, id: childId })
			assert.equal(collected?.status, 'done', `the report did not arrive at a later collect: ${JSON.stringify(collected)}`)
			assert.ok(collected.summary.includes('CHILD-REPORT'), 'the collected report is not the child\'s')

			// A settled, collected child must not read like work still to do.
			await s.page.evaluate(async ({ threadId, message }) => {
				const svc = globalThis.__voidChatThreadService
				await svc.addUserMessageAndStreamResponse({ userMessage: message, threadId })
			}, { threadId: parent.id, message: 'REPORT-MARKER: anything left?' })
			const secondTurn = await waitFor(async () => {
				const captured = JSON.parse(await h.capturedLLMRequests(s.page))
				const request = captured.find(o => JSON.stringify(o ?? {}).includes('REPORT-MARKER'))
				return request ? JSON.stringify(request) : null
			})
			assert.ok(secondTurn, 'the second parent turn never reached the model')
			assert.ok(secondTurn.includes(`${ALIAS}: done (report collected)`), `a collected child does not read as collected: ${secondTurn.slice(0, 600)}`)
			await answerRequestFor(s.page, 'REPORT-MARKER')
		})
	})

	test('stopping a collect ends the wait, not the child', async (t) => {
		await h.withScenario('subagent/collect-stop', async (s) => {
			const parent = await scenario(s.page)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const spawned = await spawnChild(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-stop-spawn' })
			assert.ok(spawned.handle?.childThreadId, `the spawn returned no handle: ${JSON.stringify(spawned)}`)
			const childId = spawned.handle.childThreadId
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning !== undefined, childId)), 'the child never started')

			const out = await s.page.evaluate(async ({ threadId, id }) => {
				const svc = globalThis.__voidChatThreadService
				const collect = svc._runToolCall(threadId, 'collect_subagent', 'call-stop-collect', undefined, {
					preapproved: false,
					unvalidatedToolParams: { children: [id], timeout_seconds: 60 },
				})
				// Park the join in the tool, then stop the turn the way the Stop button does.
				let parked = false
				for (let i = 0; i < 100; i++) {
					if (svc.streamState[threadId]?.isRunning === 'tool') { parked = true; break }
					await new Promise(r => setTimeout(r, 20))
				}
				await svc.abortRunning(threadId)
				const res = await collect
				const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === 'call-stop-collect')
				return {
					parked,
					interrupted: res.interrupted === true,
					childRunning: svc.streamState[id]?.isRunning !== undefined,
					childStatus: svc.state.allThreads[id]?.resultStatus ?? null,
				}
			}, { threadId: parent.id, id: childId })

			t.diagnostic(`stop during collect: ${JSON.stringify(out)}`)
			assert.ok(out.parked, 'the collect never parked in the tool, so stopping it would prove nothing')
			assert.equal(out.interrupted, true, 'stopping the parent\'s turn did not end the collect wait')
			assert.equal(out.childRunning, true, 'stopping the wait also stopped the child')
			assert.equal(out.childStatus, null, 'the child recorded an outcome even though its run never ended')

			// The work continued, so its report is still there for a later collect.
			assert.ok(await waitFor(() => answerRequestFor(s.page, CHILD_MARKER)), 'the child\'s request was never held')
			assert.ok(await waitFor(async () => (await childrenState(s.page, parent.id))[0]?.resultStatus === 'done'), 'the child did not settle after the wait ended')
			const later = await s.page.evaluate(async ({ threadId, id }) => {
				const svc = globalThis.__voidChatThreadService
				await svc._runToolCall(threadId, 'collect_subagent', 'call-stop-later', undefined, {
					preapproved: false,
					unvalidatedToolParams: { children: [id], timeout_seconds: 30 },
				})
				const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === 'call-stop-later')
				return row?.result?.results?.[0] ?? null
			}, { threadId: parent.id, id: childId })
			assert.equal(later?.status, 'done', `the report was lost with the wait: ${JSON.stringify(later)}`)
			assert.ok(later.summary.includes('CHILD-REPORT'), 'the later collect returned the wrong report')
		})
	})

	test('send_message refuses a child that is still running', async (t) => {
		await h.withScenario('subagent/running-refusal', async (s) => {
			const parent = await scenario(s.page)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const spawned = await spawnChild(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-refuse-spawn' })
			assert.ok(spawned.handle?.childThreadId, `the spawn returned no handle: ${JSON.stringify(spawned)}`)
			const childId = spawned.handle.childThreadId
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning !== undefined, childId)), 'the child never started')

			const refused = await s.page.evaluate(async ({ threadId, id, message }) => {
				const svc = globalThis.__voidChatThreadService
				const before = svc.state.allThreads[id].messages.length
				await svc._runToolCall(threadId, 'send_message', 'call-refuse', undefined, {
					preapproved: false,
					unvalidatedToolParams: { child_thread_id: id, message },
				})
				const row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === 'call-refuse')
				return { type: row?.type, content: row?.content ?? '', before, after: svc.state.allThreads[id].messages.length }
			}, { threadId: parent.id, id: childId, message: SECOND_TASK })

			t.diagnostic(`refusal: ${JSON.stringify(refused)}`)
			assert.equal(refused.type, 'tool_error', `the refusal was not reported as a tool error: ${JSON.stringify(refused)}`)
			assert.match(refused.content, /still running/, `the refusal does not say why: ${refused.content}`)
			assert.equal(refused.after, refused.before, 'the refused message was appended to the child anyway')
		})
	})

	test('a continued child reports back through the automatic wake', async (t) => {
		await h.withScenario('subagent/continue-wake', async (s) => {
			const parent = await scenario(s.page)
			const first = await delegateFrom(s.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-continue-wake-1' })
			assert.equal(first.children.length, 1, 'the fixture did not create a child')
			const childId = first.children[0].id

			await h.stubLLM(s.page, SECOND_REPORT, { usage: STUB_USAGE, hang: true })
			const sent = await s.page.evaluate(async ({ threadId, id, message }) => {
				const svc = globalThis.__voidChatThreadService
				svc._setStreamState(threadId, undefined)
				void svc._runToolCall(threadId, 'send_message', 'call-continue-wake-send', undefined, {
					preapproved: false,
					unvalidatedToolParams: { child_thread_id: id, message },
				})
				let row
				for (let i = 0; i < 60; i++) {
					await new Promise(r => setTimeout(r, 50))
					row = svc.state.allThreads[threadId].messages.find(m => m.role === 'tool' && m.id === 'call-continue-wake-send')
					if (row?.type !== 'tool_request' && row?.type !== 'running_now') break
				}
				svc._setStreamState(threadId, undefined)
				return { type: row?.type ?? null, result: row?.result ?? null }
			}, { threadId: parent.id, id: childId, message: SECOND_TASK })
			assert.equal(sent.type, 'success', `send_message did not return a handle: ${JSON.stringify(sent)}`)
			assert.equal(sent.result?.status, 'running', 'the continuation did not start a run')

			assert.ok(await waitFor(() => answerRequestFor(s.page, SECOND_TASK)), 'the continued child never reached its held request')
			assert.ok(await waitFor(async () => (await childrenState(s.page, parent.id))[0]?.resultStatus === 'done'), 'the continued child did not settle')

			const wakeTurn = await waitFor(async () => {
				const texts = await s.page.evaluate((threadId) => globalThis.__voidChatThreadService.state.allThreads[threadId].messages
					.filter(m => m.role === 'user')
					.map(m => m.displayContent ?? m.content ?? ''), parent.id)
				return texts.find(text => text.includes('<wake')) ?? null
			}, { tries: 200, ms: 100 })
			t.diagnostic(`continue wake: ${JSON.stringify(wakeTurn)}`)
			assert.ok(wakeTurn, 'the continued child settled without reporting back')
			assert.match(wakeTurn, /rule="auto"/)
			assert.ok(wakeTurn.includes(`${ALIAS}: done`), 'the automatic wake does not name the continued child')
			assert.ok(wakeTurn.includes(SECOND_REPORT), 'the automatic wake did not carry the second report')
		})
	})

	test('a child whose window closed mid-run reads interrupted after a restart', async (t) => {
		// The one state the lifecycle has to name rather than discover: stored as
		// running, and the process that ran it is gone. Nothing is retried, and the
		// stored record is not rewritten — the read is the whole feature.
		const dirs = h.createProfile('subagent/interrupted')
		const first = await h.launchVoid(dirs)
		let parentId, childId
		try {
			const parent = await scenario(first.page)
			parentId = parent.id
			await h.stubLLM(first.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })
			const spawned = await spawnChild(first.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-int-spawn' })
			childId = spawned.handle?.childThreadId
			assert.ok(childId, 'the fixture did not create a child')
			assert.ok(await waitFor(() => first.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning !== undefined, childId)), 'the child never started, so there is no mid-run state to lose')
			// The linkage must be on disk before the window dies; the outcome is the part
			// that does not get written. Closing the window is the case the design names —
			// a hard kill is the same fact with less to go wrong on the way out.
			await first.page.evaluate(() => globalThis.__voidChatThreadService._flushPendingThreadWrites())
			await sleep(300)
		} finally {
			await first.close()
		}

		const raw = first.readThread(childId)
		assert.ok(raw, 'the child thread has no storage key — nothing was persisted to be interrupted')
		assert.equal(JSON.parse(raw).resultStatus, undefined, 'the dead session recorded an outcome, so there would be nothing to read as interrupted')

		const second = await h.launchVoid(dirs)
		try {
			const out = await second.page.evaluate(async ({ pid, alias, id }) => {
				const svc = globalThis.__voidChatThreadService
				const collected = await svc.collectSubagents({ parentThreadId: pid, children: [alias], timeoutSeconds: 0 }).promise
				const listed = svc.listChildThreads(pid)
				return { collected, listed, storedStatus: svc.state.allThreads[id]?.resultStatus ?? null }
			}, { pid: parentId, alias: ALIAS, id: childId })
			t.diagnostic(`after restart: ${JSON.stringify(out)}`)
			assert.equal(out.collected?.[0]?.status, 'interrupted', `a child whose window closed reads "${out.collected?.[0]?.status}" instead of interrupted`)
			assert.equal(out.listed?.[0]?.resultStatus, 'interrupted', 'list_children disagrees with collect about the same child')
			assert.equal(out.listed?.[0]?.running, false, 'a child with no run left is reported as running')
			assert.equal(out.storedStatus, null, 'the read wrote an outcome into the stored thread')
		} finally {
			await second.close()
		}
		assert.equal(JSON.parse(second.readThread(childId)).resultStatus, undefined, 'reading the status persisted it')
	})

	test('a lost child from a previous window does not ride a later auto wake', async (t) => {
		const dirs = h.createProfile('subagent/lost-wake')
		const first = await h.launchVoid(dirs)
		let parentId, lostId
		try {
			const parent = await scenario(first.page)
			parentId = parent.id
			await h.stubLLM(first.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })
			const lost = await spawnChild(first.page, { threadId: parent.id, alias: 'lost', task: 'TASK-LOST', toolId: 'call-lost-spawn' })
			lostId = lost.handle?.childThreadId
			assert.ok(lostId, 'the fixture did not create the child that will be lost')
			assert.ok(await waitFor(() => first.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning !== undefined, lostId)), 'the lost child never started')
			await first.page.evaluate(() => globalThis.__voidChatThreadService._flushPendingThreadWrites())
			await sleep(300)
		} finally {
			await first.close()
		}
		assert.equal(JSON.parse(first.readThread(lostId)).resultStatus, undefined, 'the lost child recorded an outcome instead of being lost')

		const second = await h.launchVoid(dirs)
		try {
			await second.page.evaluate((pid) => globalThis.__voidChatThreadService.switchToThread(pid), parentId)
			assert.ok(await h.ensureModelSelection(second.page), 'fixture: no Chat model selected after the relaunch')
			await h.stubLLM(second.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })
			const freshId = await second.page.evaluate((pid) => {
				const svc = globalThis.__voidChatThreadService
				return svc.startSubagent({
					parentThreadId: pid,
					toolCallId: 'call-fresh-spawn',
					alias: 'fresh',
					task: 'TASK-FRESH',
				}).childThreadId
			}, parentId)
			assert.ok(freshId, 'the fixture did not create the fresh child')
			assert.ok(await waitFor(() => second.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning === 'LLM', freshId)), 'the fresh child never reached its held request')
			await second.page.evaluate((pid) => globalThis.__voidChatThreadService._setStreamState(pid, undefined), parentId)
			assert.ok(await waitFor(() => answerRequestFor(second.page, 'TASK-FRESH')), 'the fresh child was never held')
			assert.ok(await waitFor(() => second.page.evaluate((id) => globalThis.__voidChatThreadService.state.allThreads[id]?.resultStatus === 'done', freshId)), 'the fresh child did not settle')

			const wakeTurn = await waitFor(async () => {
				const texts = await second.page.evaluate((pid) => globalThis.__voidChatThreadService.state.allThreads[pid].messages
					.filter(m => m.role === 'user')
					.map(m => m.displayContent ?? m.content ?? ''), parentId)
				return texts.find(text => text.includes('<wake')) ?? null
			}, { tries: 200, ms: 100 })
			t.diagnostic(`lost-child wake: ${JSON.stringify(wakeTurn)}`)
			assert.ok(wakeTurn, 'the fresh child did not trigger the automatic wake')
			assert.ok(wakeTurn.includes('fresh: done'), 'the automatic wake did not carry the fresh child')
			assert.ok(!wakeTurn.includes('lost:'), 'a lost child from a previous window rode the later automatic wake')
		} finally {
			await second.close()
		}
	})

	test('a child thread and its linkage survive a restart', async (t) => {
		// Two sessions on one profile: the point is that the child is durable like any
		// other thread, because a delegation whose result cannot be read again is not a
		// record of what was done. The index is the thing being tested — a child left
		// out of it is written to disk and never reloaded, which is the quiet way this
		// could ship broken.
		const dirs = h.createProfile('subagent/restart')
		const first = await h.launchVoid(dirs)
		let childId
		let parentId
		let stored
		try {
			const parent = await scenario(first.page)
			parentId = parent.id
			const out = await delegateFrom(first.page, { threadId: parent.id, alias: ALIAS, task: CHILD_MARKER, toolId: 'call-restart' })
			assert.equal(out.children.length, 1, 'the fixture did not create a child')
			childId = out.children[0].id

			await first.page.evaluate(() => globalThis.__voidChatThreadService._flushPendingThreadWrites())
			await sleep(300)
		} finally {
			await first.close()
		}

		// Read from the profile after the app is gone: this is what the next launch
		// actually has, rather than what the closing session believed it wrote.
		const storedRaw = first.readThread(childId)
		assert.ok(storedRaw, 'the child thread has no storage key — nothing was persisted')
		stored = JSON.parse(storedRaw)
		assert.equal(stored.parentThreadId, parentId, 'the stored blob lost the child\'s parent')
		assert.equal(stored.alias, ALIAS, 'the stored blob lost the alias')
		assert.equal(stored.delegationDepth, 1, 'the stored blob lost the depth')
		assert.equal(stored.resultStatus, 'done', 'the stored blob lost the recorded status')

		const second = await h.launchVoid(dirs)
		try {
			const restored = await second.page.evaluate((id) => {
				const thread = globalThis.__voidChatThreadService.state.allThreads[id]
				return thread === undefined ? null : {
					alias: thread.alias,
					parentThreadId: thread.parentThreadId,
					delegationDepth: thread.delegationDepth,
					resultStatus: thread.resultStatus,
					hasSummary: !!thread.resultSummary,
				}
			}, childId)
			t.diagnostic(`restored after restart: ${JSON.stringify(restored)}`)

			assert.ok(restored, 'the child thread was not reloaded at all — it is not in the thread index')
			assert.equal(restored.alias, ALIAS, 'the alias did not survive the restart')
			assert.equal(restored.parentThreadId, parentId, 'the parent link did not survive the restart')
			assert.equal(restored.delegationDepth, 1, 'the depth did not survive the restart')
			assert.equal(restored.resultStatus, 'done', 'the child\'s recorded status did not survive the restart')
			assert.ok(restored.hasSummary, 'the child\'s summary did not survive the restart')
		} finally {
			await second.close()
		}
	})

	test('a settled child reports back with no rule armed', async (t) => {
		await h.withScenario('subagent/report-back', async (s) => {
			const parent = await scenario(s.page)
			// The chip shows the *visible* chat's children: make the parent current.
			await s.page.evaluate((id) => globalThis.__voidChatThreadService.switchToThread(id), parent.id)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const spawned = await spawnChild(s.page, { threadId: parent.id, alias: 'solo', task: 'TASK-SOLO', toolId: 'call-auto-spawn' })
			assert.equal(spawned.rowType, 'success', `spawn failed: ${JSON.stringify(spawned)}`)

			// Nothing was armed: the report must come back anyway.
			const rules = await s.page.evaluate((id) => globalThis.__voidChatThreadService.listWakeRules(id), parent.id)
			assert.equal(rules.length, 0, 'a spawn must not need to arm anything')

			// The composer says so, in the row where the chat's state lives.
			const chip = await waitFor(async () => s.page.evaluate(() => {
				const el = document.querySelector('[data-void-running-subagents]')
				return el ? (el.textContent ?? '').trim() : null
			}), { tries: 100, ms: 100 })
			t.diagnostic(`running chip: ${JSON.stringify(chip)}`)
			assert.equal(chip, '1 running', 'the composer must show the running child')

			// The delegation row says the same thing about its own child, next to View: the
			// row is what a reader scrolls back to, and "finished or not" must not require
			// opening the child's transcript.
			const rowRunning = await waitFor(async () => s.page.evaluate(() => !!document.querySelector('[data-void-subagent-status="running"]')), { tries: 100, ms: 100 })
			assert.ok(rowRunning, 'the subagent row must say the child is running')

			// Clicking the composer's running chip views the running child, like the row's View.
			const childId = spawned.handle?.childThreadId
			assert.ok(childId, 'the spawn returned no child handle')
			await s.page.evaluate(() => {
				const el = document.querySelector('[data-void-running-subagents]')
				if (el instanceof HTMLElement) el.click()
			})
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.state.currentThreadId === id, childId)), 'clicking the running chip did not open the running child')
			await s.page.evaluate((id) => globalThis.__voidChatThreadService.switchToThread(id), parent.id)
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.state.currentThreadId === id, parent.id)), 'could not return to the parent chat')

			await s.page.evaluate((threadId) => {
				globalThis.__voidChatThreadService._setStreamState(threadId, undefined)
			}, parent.id)
			assert.ok(await waitFor(() => answerRequestFor(s.page, 'TASK-SOLO')), 'the child was never held')

			const wakeTurn = await waitFor(async () => {
				const texts = await s.page.evaluate((threadId) => globalThis.__voidChatThreadService.state.allThreads[threadId].messages
					.filter(m => m.role === 'user')
					.map(m => m.displayContent ?? m.content ?? ''), parent.id)
				return texts.find(text => text.includes('<wake')) ?? null
			}, { tries: 200, ms: 100 })
			t.diagnostic(`report-back turn: ${JSON.stringify(wakeTurn)}`)
			assert.ok(wakeTurn, 'the child settled and the parent was not woken')
			assert.match(wakeTurn, /rule="auto"/)
			assert.match(wakeTurn, /<report>/, 'the wake did not carry the report')

			// Settled: the chip is gone, and the row is back to controls only.
			assert.ok(await waitFor(async () => s.page.evaluate(() => !document.querySelector('[data-void-running-subagents]')), { tries: 100, ms: 100 }), 'the running chip must clear when the child settles')
			assert.ok(await waitFor(async () => s.page.evaluate(() => !!document.querySelector('[data-void-subagent-status="done"]')), { tries: 100, ms: 100 }), 'the subagent row must say the child finished')
		})
	})

	test('an errored child reports back while its sibling is still running', async (t) => {
		await h.withScenario('subagent/error-report', async (s) => {
			const parent = await scenario(s.page)
			await s.page.evaluate((id) => globalThis.__voidChatThreadService.switchToThread(id), parent.id)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const busy = await spawnChild(s.page, { threadId: parent.id, alias: 'busy', task: 'TASK-ERROR-BUSY', toolId: 'call-error-busy' })
			assert.equal(busy.rowType, 'success', `busy spawn failed: ${JSON.stringify(busy)}`)
			const busyId = busy.handle?.childThreadId
			assert.ok(busyId, 'fixture: the busy child has no id')

			// The second child needs a failing transport, so it is spawned after the busy
			// child has already reached the held request. A fresh stub replaces the
			// function only; the held request stays held, which is what keeps the sibling
			// running while the other settles.
			assert.ok(await waitFor(() => s.page.evaluate(() => (globalThis.__voidPendingLLMRequests ?? [])
				.some(opts => JSON.stringify(opts ?? {}).includes('TASK-ERROR-BUSY')))), 'the busy child never reached its held request')
			await h.stubLLM(s.page, 'unused', { usage: STUB_USAGE, error: CHILD_OVERFLOW })
			const reported = await spawnChild(s.page, { threadId: parent.id, alias: 'failed', task: 'TASK-ERROR-FAILED', toolId: 'call-error-reported' })
			const failedId = reported.handle?.childThreadId
			assert.ok(failedId, 'fixture: the errored child has no id')

			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.state.allThreads[id]?.resultStatus === 'error', failedId), { tries: 200, ms: 100 }), 'fixture: the second child did not settle as error')
			assert.equal(await s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning === 'LLM', busyId), true, 'control: the sibling is still running')
			assert.deepEqual(await s.page.evaluate((id) => globalThis.__voidChatThreadService.listWakeRules(id).length, parent.id), 0, 'fixture: no wake rule is armed')

			// The parent was not running a turn; `_runToolCall` by hand leaves its stream state
			// at the direct-call value, so clear it to make the automatic wake deliverable.
			await s.page.evaluate((id) => globalThis.__voidChatThreadService._setStreamState(id, undefined), parent.id)
			const wakeTurn = await waitFor(async () => {
				const texts = await s.page.evaluate((threadId) => globalThis.__voidChatThreadService.state.allThreads[threadId].messages
					.filter(m => m.role === 'user')
					.map(m => m.displayContent ?? m.content ?? ''), parent.id)
				return texts.find(text => text.includes('<wake')) ?? null
			}, { tries: 100, ms: 100 })
			t.diagnostic(`error report wake: ${JSON.stringify(wakeTurn)?.slice(0, 400)}`)
			assert.ok(wakeTurn, 'the errored child was not reported while its sibling was still running')
			assert.match(wakeTurn, /rule="auto"/)
			assert.match(wakeTurn, /failed: error/, 'the automatic wake did not name the errored child')
			assert.match(wakeTurn, /maximum context length/, 'the automatic wake did not carry the error report')
			assert.equal(await s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning === 'LLM', busyId), true, 'control: the sibling stopped running during the report')
		})
	})

	test('the composer tracks running, idle, and errored children separately', async (t) => {
		await h.withScenario('subagent/status-error', async (s) => {
			const parent = await scenario(s.page)
			await s.page.evaluate((id) => globalThis.__voidChatThreadService.switchToThread(id), parent.id)

			// One child finishes, one fails, and one keeps running. Each step re-stubs the
			// transport; the held request of the running child is completed before the next
			// stub is installed, so nothing here depends on request ordering.
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })
			const idle = await spawnChild(s.page, { threadId: parent.id, alias: 'idle-one', task: 'TASK-STATUS-IDLE', toolId: 'call-status-idle' })
			assert.ok(idle.handle?.childThreadId, 'fixture: the idle child has no id')
			assert.ok(await waitFor(() => answerRequestFor(s.page, 'TASK-STATUS-IDLE'), { tries: 200, ms: 100 }), 'fixture: the idle child was never held')
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.state.allThreads[id]?.resultStatus === 'done', idle.handle.childThreadId), { tries: 200, ms: 100 }), 'fixture: the idle child did not finish')

			await h.stubLLM(s.page, 'unused', { usage: STUB_USAGE, error: CHILD_OVERFLOW })
			const failed = await spawnChild(s.page, { threadId: parent.id, alias: 'failed-one', task: 'TASK-STATUS-FAILED', toolId: 'call-status-failed' })
			assert.ok(failed.handle?.childThreadId, 'fixture: the errored child has no id')
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.state.allThreads[id]?.resultStatus === 'error', failed.handle.childThreadId), { tries: 200, ms: 100 }), 'fixture: the errored child did not settle as error')

			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })
			const running = await spawnChild(s.page, { threadId: parent.id, alias: 'running-one', task: 'TASK-STATUS-RUNNING', toolId: 'call-status-running' })
			assert.ok(running.handle?.childThreadId, 'fixture: the running child has no id')
			assert.ok(await waitFor(() => s.page.evaluate(() => (globalThis.__voidPendingLLMRequests ?? [])
				.some(opts => JSON.stringify(opts ?? {}).includes('TASK-STATUS-RUNNING')))), 'fixture: the running child never reached its held request')

			const chip = await waitFor(() => s.page.evaluate(() => {
				const el = document.querySelector('[data-void-running-subagents]')
				return el ? {
					text: (el.textContent ?? '').trim(),
					running: el.getAttribute('data-void-running-subagents'),
					error: el.getAttribute('data-void-error-subagents'),
				} : null
			}), { tries: 100, ms: 100 })
			t.diagnostic(`status chip: ${JSON.stringify(chip)}`)
			assert.ok(chip, 'the status chip disappeared while a child was running')
			assert.equal(chip.running, '1', `the chip did not count the running child: ${JSON.stringify(chip)}`)
			assert.equal(chip.error, '1', `the chip did not track the errored child: ${JSON.stringify(chip)}`)
			assert.equal(chip.text, '1 running · 1 error', `the chip did not show running and error together: ${JSON.stringify(chip)}`)

			await s.page.evaluate(() => {
				const el = document.querySelector('[data-void-running-subagents]')
				if (el instanceof HTMLElement) el.click()
			})
			const menu = await waitFor(() => s.page.evaluate(() => {
				const header = document.querySelector('[data-void-subagent-menu]')?.firstElementChild?.textContent ?? null
				const items = [...document.querySelectorAll('[data-void-subagent-menu-item]')]
					.map(el => ({ id: el.getAttribute('data-void-subagent-menu-item'), text: (el.textContent ?? '').trim() }))
				return items.length ? { header, items } : null
			}), { tries: 100, ms: 100 })
			t.diagnostic(`status menu: ${JSON.stringify(menu)}`)
			assert.ok(menu, 'the status chip did not open the child list')
			assert.equal(menu.header, '1 running · 1 idle · 1 error', `the menu header did not split the three states: ${JSON.stringify(menu.header)}`)
			const failedItem = menu.items.find(item => item.id === failed.handle.childThreadId)
			const idleItem = menu.items.find(item => item.id === idle.handle.childThreadId)
			const runningItem = menu.items.find(item => item.id === running.handle.childThreadId)
			assert.ok(failedItem && failedItem.text.includes('error'), `the errored child is not labelled error: ${JSON.stringify(failedItem)}`)
			assert.ok(idleItem && idleItem.text.includes('done'), `the idle child is not labelled with its outcome: ${JSON.stringify(idleItem)}`)
			assert.ok(runningItem && runningItem.text.includes('running'), `the running child is not labelled running: ${JSON.stringify(runningItem)}`)
			assert.ok(await waitFor(() => s.page.evaluate(() => !!document.querySelector('[data-void-subagent-status="error"]')), { tries: 100, ms: 100 }), 'the parent row did not show an error badge for the failed child')

			// Settle the last running child: the chip must stay for the error it still tracks.
			assert.ok(await waitFor(() => answerRequestFor(s.page, 'TASK-STATUS-RUNNING'), { tries: 200, ms: 100 }), 'fixture: the running child was never held')
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.state.allThreads[id]?.resultStatus === 'done', running.handle.childThreadId), { tries: 200, ms: 100 }), 'fixture: the running child did not settle')
			const after = await waitFor(() => s.page.evaluate(() => {
				const el = document.querySelector('[data-void-running-subagents]')
				return el ? {
					text: (el.textContent ?? '').trim(),
					running: el.getAttribute('data-void-running-subagents'),
					error: el.getAttribute('data-void-error-subagents'),
				} : null
			}), { tries: 100, ms: 100 })
			t.diagnostic(`status chip after settle: ${JSON.stringify(after)}`)
			assert.ok(after, 'the status chip disappeared while an errored child was still tracked')
			assert.equal(after.running, '0', `the settled running child was still counted: ${JSON.stringify(after)}`)
			assert.equal(after.error, '1', `the error count did not survive the last run settling: ${JSON.stringify(after)}`)
			assert.equal(after.text, '1 error', `the chip did not show the remaining error: ${JSON.stringify(after)}`)
		})
	})

	test('the running chip lists running and idle children with model and route, and opens the one clicked', async (t) => {
		await h.withScenario('subagent/hover-children', async (s) => {
			const parent = await scenario(s.page)
			await s.page.evaluate((id) => globalThis.__voidChatThreadService.switchToThread(id), parent.id)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const spawned = await s.page.evaluate((parentId) => {
				const svc = globalThis.__voidChatThreadService
				// One child is explicitly routed to a model with reasoning levels, the other
				// inherits the chat's model. The first stays held; the second is answered below.
				const alpha = svc.startSubagent({ parentThreadId: parentId, toolCallId: 'call-hover-alpha', alias: 'alpha', task: 'TASK-HOVER-ALPHA', model: 'openAI/o3', reasoningEffort: 'high' })
				const beta = svc.startSubagent({ parentThreadId: parentId, toolCallId: 'call-hover-beta', alias: 'beta', task: 'TASK-HOVER-BETA' })
				return { alphaId: alpha.childThreadId, betaId: beta.childThreadId }
			}, parent.id)
			t.diagnostic(`hover children: ${JSON.stringify(spawned)}`)
			assert.ok(spawned.alphaId && spawned.betaId, 'fixture: both children did not start')

			assert.ok(await waitFor(() => answerRequestFor(s.page, 'TASK-HOVER-BETA')), 'the idle child was never held')
			assert.ok(await waitFor(() => s.page.evaluate((pid) => {
				const svc = globalThis.__voidChatThreadService
				return svc.listChildThreads(pid).some(c => c.alias === 'beta' && c.running === false)
			}, parent.id), { tries: 200, ms: 100 }), 'the second child never settled')
			assert.equal(await s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning !== undefined, spawned.alphaId), true, 'control: the first child is still running')

			const chip = await waitFor(() => s.page.evaluate(() => {
				const el = document.querySelector('[data-void-running-subagents]')
				return el ? (el.textContent ?? '').trim() : null
			}), { tries: 100, ms: 100 })
			assert.equal(chip, '1 running', 'the composer chip should count only running children')

			// The chip is now a menu: with more than one child a click opens the list
			// instead of silently going to the first one.
			await s.page.evaluate(() => {
				const el = document.querySelector('[data-void-running-subagents]')
				if (el instanceof HTMLElement) el.click()
			})
			const menu = await waitFor(() => s.page.evaluate(() => {
				const items = [...document.querySelectorAll('[data-void-subagent-menu-item]')]
				return items.length ? items.map(el => ({ id: el.getAttribute('data-void-subagent-menu-item'), text: (el.textContent ?? '').trim() })) : null
			}), { tries: 100, ms: 100 })
			t.diagnostic(`subagent menu: ${JSON.stringify(menu)}`)
			assert.ok(menu, 'clicking the chip with two children did not open the subagent list')
			assert.equal(await s.page.evaluate((pid) => globalThis.__voidChatThreadService.state.currentThreadId === pid, parent.id), true, 'clicking the chip jumped to a child instead of opening the list')
			assert.equal(menu.length, 2, `the list should show both children, got ${JSON.stringify(menu)}`)
			const alphaItem = menu.find(item => item.id === spawned.alphaId)
			const betaItem = menu.find(item => item.id === spawned.betaId)
			assert.ok(alphaItem, 'the running child is missing from the list')
			assert.ok(betaItem, 'the idle child is missing from the list')
			assert.ok(alphaItem.text.includes('running'), `the running child is not labelled running: ${alphaItem.text}`)
			assert.ok(betaItem.text.includes('done'), `the idle child is not labelled with how it ended: ${betaItem.text}`)
			assert.ok(alphaItem.text.includes('openAI/o3'), `the running child does not show its model: ${alphaItem.text}`)
			assert.ok(alphaItem.text.includes('reasoning: high'), `the running child does not show its reasoning level: ${alphaItem.text}`)
			assert.ok(betaItem.text.includes('ollama/qwen2.5-coder:7b'), `the idle child does not show its model: ${betaItem.text}`)
			assert.ok(!betaItem.text.includes('reasoning:'), `a child with no reasoning level showed one: ${betaItem.text}`)

			// Picking the second child opens that one, not the first.
			await s.page.evaluate((id) => {
				document.querySelector(`[data-void-subagent-menu-item="${id}"]`)?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
			}, spawned.betaId)
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.state.currentThreadId === id, spawned.betaId)), 'clicking an idle child entry did not open it')

			// Back on the parent, hover opens the same list (no click), so with the pointer
			// either child can be picked.
			await s.page.evaluate(async (id) => { await globalThis.__voidChatThreadService.switchToThread(id) }, parent.id)
			await waitFor(() => s.page.evaluate(() => !document.querySelector('[data-void-subagent-menu]')), { tries: 100, ms: 100 })
			await hoverSubagentChip(s.page)
			const hovered = await waitFor(() => s.page.evaluate(() => {
				const items = [...document.querySelectorAll('[data-void-subagent-menu-item]')]
				return items.length ? items.map(el => el.getAttribute('data-void-subagent-menu-item')) : null
			}), { tries: 100, ms: 100 })
			t.diagnostic(`hovered list: ${JSON.stringify(hovered)}`)
			assert.ok(hovered && hovered.includes(spawned.alphaId) && hovered.includes(spawned.betaId), 'hovering the chip did not show both children')
		})
	})

	test('the status timer counts the run, not the current step', async (t) => {
		await h.withScenario('subagent/run-timer', async (s) => {
			const parent = await scenario(s.page)
			await s.page.evaluate((id) => globalThis.__voidChatThreadService.switchToThread(id), parent.id)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const childId = await s.page.evaluate((parentId) => globalThis.__voidChatThreadService.startSubagent({
				parentThreadId: parentId,
				toolCallId: 'call-timer',
				alias: 'slow',
				task: 'TASK-RUN-TIMER',
			}).childThreadId, parent.id)
			assert.ok(childId, 'fixture: the child did not start')
			assert.ok(await waitFor(() => s.page.evaluate(() => (globalThis.__voidPendingLLMRequests ?? []).length > 0), { tries: 200, ms: 100 }), 'the child never reached its held request')

			const readTimer = () => s.page.evaluate((id) => {
				const item = document.querySelector(`[data-void-subagent-menu-item="${id}"]`)
				if (!item) return null
				// The new status carries the run age as a millisecond attribute; the old
				// one printed only the current step's age, which is the resetting number
				// this test exists to catch.
				const explicit = item.querySelector('[data-void-subagent-menu-elapsed]')?.getAttribute('data-void-subagent-menu-elapsed')
				if (explicit !== null && explicit !== undefined) return Math.floor(Number(explicit) / 1000)
				const match = (item.textContent ?? '').match(/\((\d+)s\)/)
				return match ? Number(match[1]) : null
			}, childId)

			// Age the first step, open the menu, then move the per-step clock to now. A
			// timer that is the step's age drops to 1s; the run's age must not move.
			await sleep(2200)
			await hoverSubagentChip(s.page)
			const before = await waitFor(readTimer, { tries: 100, ms: 100 })
			const reset = await s.page.evaluate((id) => {
				const svc = globalThis.__voidChatThreadService
				const old = svc._stepStartedAtOfThreadId.get(id) ?? null
				svc._stepStartedAtOfThreadId.set(id, Date.now())
				svc._onDidChangeStreamState.fire({ threadId: id })
				return { old, now: svc._stepStartedAtOfThreadId.get(id) ?? null }
			}, childId)
			assert.ok(reset.old !== null && reset.now !== null && reset.now > reset.old, `fixture: the step clock did not move (${JSON.stringify(reset)})`)
			await sleep(350)
			const after = await readTimer()
			t.diagnostic(`run timer: before=${before}s after=${after}s stepClock=${JSON.stringify(reset)}`)
			assert.ok(before !== null && before >= 2, `the status did not show the run's age: ${before}`)
			assert.ok(after !== null && after >= before, `the status timer reset when the step clock moved: ${before}s -> ${after}s`)
		})
	})

	test('a wake waits separately while its thread runs, then starts a turn directly', async (t) => {
		await h.withScenario('subagent/wake-pending', async (s) => {
			const parent = await scenario(s.page)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const spawned = await spawnChild(s.page, { threadId: parent.id, alias: 'solo', task: 'TASK-PENDING', toolId: 'call-pending-spawn' })
			assert.equal(spawned.rowType, 'success', `spawn failed: ${JSON.stringify(spawned)}`)
			const childId = spawned.handle?.childThreadId
			assert.ok(childId, 'the spawn returned no child handle')
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning === 'LLM', childId)), 'the child never reached its held request')

			await s.page.evaluate((parentId) => globalThis.__voidChatThreadService._setStreamState(parentId, undefined), parent.id)
			await s.page.evaluate(async ({ parentId }) => {
				await globalThis.__voidChatThreadService.addUserMessageAndStreamResponse({ userMessage: 'PARENT-RUN-PENDING', threadId: parentId })
			}, { parentId: parent.id })
			assert.ok(await waitFor(() => s.page.evaluate(() => (globalThis.__voidPendingLLMRequests ?? [])
				.some(opts => JSON.stringify(opts ?? {}).includes('PARENT-RUN-PENDING')))), 'the parent turn never reached its held request')

			// Release the child and let its auto-report wake pass the batch window while the
			// parent is still mid-turn.
			assert.ok(await answerRequestFor(s.page, 'TASK-PENDING'), 'the child request was not held')
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.state.allThreads[id]?.resultStatus === 'done', childId)), 'the child did not settle')
			assert.ok(await wakeIsWaiting(s.page, parent.id), 'the settled child never produced a pending wake')

			const whileRunning = await s.page.evaluate((parentId) => {
				const svc = globalThis.__voidChatThreadService
				const thread = svc.state.allThreads[parentId]
				return {
					running: svc.streamState[parentId]?.isRunning ?? null,
					queued: svc.getQueuedMessages(parentId).map(m => m.userMessage),
					wakeTurns: thread.messages.filter(m => m.role === 'user' && (m.displayContent ?? m.content ?? '').includes('<wake')).length,
				}
			}, parent.id)
			t.diagnostic(`while parent runs: ${JSON.stringify(whileRunning)}`)
			assert.equal(whileRunning.running, 'LLM', 'control: the parent is still mid-turn while the wake waits')
			assert.deepEqual(whileRunning.queued, [], 'the wake was put in the user queue while the thread was running')
			assert.equal(whileRunning.wakeTurns, 0, 'the wake turn started while the parent turn was still running')

			// Finish the parent turn: with no user message queued, the wake starts directly.
			assert.ok(await answerRequestFor(s.page, 'PARENT-RUN-PENDING'), 'the parent request was not held')
			const wakeRequest = await waitFor(() => s.page.evaluate(() => {
				const hit = (globalThis.__voidPendingLLMRequests ?? [])
					.find(opts => JSON.stringify(opts ?? {}).includes('<wake'))
				return hit ? JSON.stringify(hit).replace(/\\"/g, '"') : null
			}), { tries: 100, ms: 100 })
			assert.ok(wakeRequest, 'the pending wake did not start a turn after the parent run ended')
			assert.ok(wakeRequest.includes('rule="auto"'), 'the wake turn did not name the automatic rule')
			assert.match(wakeRequest, /solo: done/, 'the wake turn did not carry the settled child')

			const wakeTurns = await s.page.evaluate((parentId) => globalThis.__voidChatThreadService.state.allThreads[parentId].messages
				.filter(m => m.role === 'user' && (m.displayContent ?? m.content ?? '').includes('<wake')).length, parent.id)
			assert.equal(wakeTurns, 1, 'the wake did not become exactly one user-role turn')
		})
	})

	test('a wake pending before a user message is sent together with it, user text first', async (t) => {
		await h.withScenario('subagent/wake-merge', async (s) => {
			const parent = await scenario(s.page)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const spawned = await spawnChild(s.page, { threadId: parent.id, alias: 'solo', task: 'TASK-QUEUE', toolId: 'call-queue-spawn' })
			assert.equal(spawned.rowType, 'success', `spawn failed: ${JSON.stringify(spawned)}`)
			const childId = spawned.handle?.childThreadId
			assert.ok(childId, 'the spawn returned no child handle')
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning === 'LLM', childId)), 'the child never reached its held request')

			await s.page.evaluate((parentId) => globalThis.__voidChatThreadService._setStreamState(parentId, undefined), parent.id)
			await s.page.evaluate(async ({ parentId }) => {
				await globalThis.__voidChatThreadService.addUserMessageAndStreamResponse({ userMessage: 'PARENT-RUN-QUEUE', threadId: parentId })
			}, { parentId: parent.id })
			assert.ok(await waitFor(() => s.page.evaluate(() => (globalThis.__voidPendingLLMRequests ?? [])
				.some(opts => JSON.stringify(opts ?? {}).includes('PARENT-RUN-QUEUE')))), 'the parent turn never reached its held request')

			assert.ok(await answerRequestFor(s.page, 'TASK-QUEUE'), 'the child request was not held')
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.state.allThreads[id]?.resultStatus === 'done', childId)), 'the child did not settle')
			assert.ok(await wakeIsWaiting(s.page, parent.id), 'the settled child never produced a pending wake')

			// The user queues AFTER the wake fired. It must still be one turn, user text first.
			await s.page.evaluate((parentId) => {
				globalThis.__voidChatThreadService.queueUserMessage(parentId, {
					userMessage: 'USER-FOLLOWUP', chatSelections: [], pendingImageBytes: new Map(),
				})
			}, parent.id)
			assert.ok(await answerRequestFor(s.page, 'PARENT-RUN-QUEUE'), 'the parent request was not held')

			const nextTurn = await waitFor(() => s.page.evaluate(() => {
				const hit = (globalThis.__voidPendingLLMRequests ?? [])
					.find(opts => JSON.stringify(opts ?? {}).includes('<wake'))
				return hit ? JSON.stringify(hit) : null
			}), { tries: 100, ms: 100 })
			assert.ok(nextTurn, 'the wake did not start a turn after the parent run ended')
			assert.ok(nextTurn.includes('USER-FOLLOWUP'), 'the wake was sent as its own turn and left the queued user message behind')
			assert.ok(nextTurn.indexOf('USER-FOLLOWUP') < nextTurn.indexOf('<wake'), 'the user text must come before the wake block')
			assert.equal((nextTurn.match(/<wake/g) ?? []).length, 1, 'the merged turn must carry exactly one wake block')
			const queue = await s.page.evaluate((parentId) => globalThis.__voidChatThreadService.getQueuedMessages(parentId).length, parent.id)
			assert.equal(queue, 0, 'the queued user message was not consumed with the wake')
		})
	})

	test('wake batches that fire while a turn runs are collected into one next turn', async (t) => {
		await h.withScenario('subagent/wake-collect', async (s) => {
			const parent = await scenario(s.page)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const alpha = await spawnChild(s.page, { threadId: parent.id, alias: 'alpha', task: 'TASK-WAKE-ALPHA', toolId: 'call-wake-alpha' })
			const beta = await spawnChild(s.page, { threadId: parent.id, alias: 'beta', task: 'TASK-WAKE-BETA', toolId: 'call-wake-beta' })
			assert.equal(alpha.rowType, 'success', `alpha spawn failed: ${JSON.stringify(alpha)}`)
			assert.equal(beta.rowType, 'success', `beta spawn failed: ${JSON.stringify(beta)}`)
			const alphaId = alpha.handle?.childThreadId
			const betaId = beta.handle?.childThreadId
			assert.ok(alphaId && betaId, 'a spawn returned no child handle')
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning === 'LLM', alphaId)), 'alpha never reached its held request')
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.streamState[id]?.isRunning === 'LLM', betaId)), 'beta never reached its held request')

			await s.page.evaluate((parentId) => globalThis.__voidChatThreadService._setStreamState(parentId, undefined), parent.id)
			const armed = await s.page.evaluate((parentId) => {
				const svc = globalThis.__voidChatThreadService
				return [
					svc.addWakeRule({ parentThreadId: parentId, watching: ['alpha'], mode: 'any', attach: 'reports', wakeId: 'w1', bySeconds: null }).wakeId,
					svc.addWakeRule({ parentThreadId: parentId, watching: ['beta'], mode: 'any', attach: 'reports', wakeId: 'w2', bySeconds: null }).wakeId,
				]
			}, parent.id)
			assert.deepEqual(armed, ['w1', 'w2'], 'fixture: both wake rules must be armed')

			await s.page.evaluate(async ({ parentId }) => {
				await globalThis.__voidChatThreadService.addUserMessageAndStreamResponse({ userMessage: 'PARENT-RUN-COLLECT', threadId: parentId })
			}, { parentId: parent.id })
			assert.ok(await waitFor(() => s.page.evaluate(() => (globalThis.__voidPendingLLMRequests ?? [])
				.some(opts => JSON.stringify(opts ?? {}).includes('PARENT-RUN-COLLECT')))), 'the parent turn never reached its held request')

			// First wake batch: alpha settles alone.
			assert.ok(await answerRequestFor(s.page, 'TASK-WAKE-ALPHA'), 'alpha request was not held')
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.state.allThreads[id]?.resultStatus === 'done', alphaId)), 'alpha did not settle')
			assert.ok(await wakeIsWaiting(s.page, parent.id), 'alpha did not produce a pending wake')
			const beforeSecond = await s.page.evaluate((parentId) => {
				const svc = globalThis.__voidChatThreadService
				return {
					pending: svc._pendingWakesOfThreadId?.get(parentId)?.length ?? 0,
					queuedChars: (svc.getQueuedMessages(parentId)[0]?.userMessage ?? '').length,
				}
			}, parent.id)

			// Second wake batch: beta settles later, and its wake must join the first list.
			assert.ok(await answerRequestFor(s.page, 'TASK-WAKE-BETA'), 'beta request was not held')
			assert.ok(await waitFor(() => s.page.evaluate((id) => globalThis.__voidChatThreadService.state.allThreads[id]?.resultStatus === 'done', betaId)), 'beta did not settle')
			assert.ok(await waitFor(() => s.page.evaluate(({ parentId, before }) => {
				const svc = globalThis.__voidChatThreadService
				const pending = svc._pendingWakesOfThreadId?.get(parentId)?.length ?? 0
				const queuedChars = (svc.getQueuedMessages(parentId)[0]?.userMessage ?? '').length
				return pending > before.pending || queuedChars > before.queuedChars
			}, { parentId: parent.id, before: beforeSecond }), { tries: 100, ms: 100 }), 'the second wake batch never arrived')

			const whileRunning = await s.page.evaluate((parentId) => {
				const svc = globalThis.__voidChatThreadService
				const thread = svc.state.allThreads[parentId]
				return {
					running: svc.streamState[parentId]?.isRunning ?? null,
					wakeTurns: thread.messages.filter(m => m.role === 'user' && (m.displayContent ?? m.content ?? '').includes('<wake')).length,
				}
			}, parent.id)
			assert.equal(whileRunning.running, 'LLM', 'control: the parent is still mid-turn while both wakes wait')
			assert.equal(whileRunning.wakeTurns, 0, 'a wake turn started while the parent turn was still running')

			assert.ok(await answerRequestFor(s.page, 'PARENT-RUN-COLLECT'), 'the parent request was not held')
			const nextTurn = await waitFor(() => s.page.evaluate(() => {
				const hit = (globalThis.__voidPendingLLMRequests ?? [])
					.find(opts => JSON.stringify(opts ?? {}).includes('<wake'))
				return hit ? JSON.stringify(hit).replace(/\\"/g, '"') : null
			}), { tries: 100, ms: 100 })
			assert.ok(nextTurn, 'the collected wakes did not start a turn after the parent run ended')
			assert.ok(nextTurn.includes('rule="w1"'), 'the first wake batch was lost')
			assert.ok(nextTurn.includes('rule="w2"'), 'the second wake batch was not collected with its rule header')
			assert.ok((nextTurn.match(/<wake/g) ?? []).length >= 2, 'the collected wakes were not sent in one turn')
			const wakeTurns = await s.page.evaluate((parentId) => globalThis.__voidChatThreadService.state.allThreads[parentId].messages
				.filter(m => m.role === 'user' && (m.displayContent ?? m.content ?? '').includes('<wake')).length, parent.id)
			assert.equal(wakeTurns, 1, 'the collected wakes were split into more than one user-role turn')
		})
	})

	test('delete_subagent warns and waits for approval, and refuses a child still running', async (t) => {
		await h.withScenario('subagent/delete', async (s) => {
			const parent = await scenario(s.page)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const spawned = await spawnChild(s.page, { threadId: parent.id, alias: 'doomed', task: 'TASK-DELETE', toolId: 'call-delete-spawn' })
			assert.equal(spawned.rowType, 'success', `spawn failed: ${JSON.stringify(spawned)}`)
			const childId = spawned.handle?.childThreadId
			assert.ok(childId, 'the spawn returned no child handle')

			// A working child cannot be deleted. The service check is what the tool will hit
			// after any approval, so exercising it directly keeps the refusal observable here.
			const refusal = await s.page.evaluate(({ parentId }) => {
				const svc = globalThis.__voidChatThreadService
				try {
					svc.deleteSubagent({ parentThreadId: parentId, alias: 'doomed' })
					return null
				} catch (e) {
					return String(e?.message ?? e)
				}
			}, { parentId: parent.id })
			t.diagnostic(`delete while running: ${JSON.stringify(refusal)}`)
			assert.match(refusal ?? '', /still running|waiting/, 'a running child was not refused deletion')
			assert.ok(await s.page.evaluate((id) => !!globalThis.__voidChatThreadService.state.allThreads[id], childId), 'a refused delete removed the child anyway')

			// Settle the child, then mark its report collected so the automatic wake cannot
			// start a parent turn while the deletion approval is parked.
			assert.ok(await waitFor(() => answerRequestFor(s.page, 'TASK-DELETE')), 'the child was never held')
			await waitFor(() => s.page.evaluate((pid) => globalThis.__voidChatThreadService.listChildThreads(pid).every(c => !c.running), parent.id), { tries: 200, ms: 100 })
			await s.page.evaluate(async ({ parentId, id }) => {
				const svc = globalThis.__voidChatThreadService
				await svc._runToolCall(parentId, 'collect_subagent', 'call-delete-collect', undefined, { preapproved: false, unvalidatedToolParams: { children: [id], timeout_seconds: 0 } })
			}, { parentId: parent.id, id: childId })

			const pending = await s.page.evaluate(async ({ parentId, id }) => {
				const svc = globalThis.__voidChatThreadService
				const res = await svc._runToolCall(parentId, 'delete_subagent', 'call-delete', undefined, {
					preapproved: false,
					unvalidatedToolParams: { alias: 'doomed' },
				})
				const row = svc.state.allThreads[parentId].messages.find(m => m.id === 'call-delete')
				return {
					awaiting: res.awaitingUserApproval === true,
					rowType: row?.type,
					childPresent: !!svc.state.allThreads[id],
					stream: svc.streamState[parentId]?.isRunning ?? null,
				}
			}, { parentId: parent.id, id: childId })
			t.diagnostic(`delete pending: ${JSON.stringify(pending)}`)
			assert.equal(pending.awaiting, true, 'the delete tool did not pause for approval')
			assert.equal(pending.rowType, 'tool_request', `the delete tool did not render as a pending request: ${JSON.stringify(pending)}`)
			assert.equal(pending.stream, 'awaiting_user', 'the parent did not park for the deletion approval')
			assert.equal(pending.childPresent, true, 'the child was deleted before the user approved')

			const warning = await waitFor(() => s.page.evaluate(() => {
				const el = document.querySelector('[data-void-delete-subagent-warning]')
				return el ? (el.textContent ?? '').trim() : null
			}), { tries: 100, ms: 100 })
			t.diagnostic(`delete warning: ${JSON.stringify(warning)}`)
			assert.ok(warning && /permanent/i.test(warning), `the deletion warning did not render: ${warning}`)
			assert.ok(warning.includes('Files it changed stay on disk'), `the warning did not say what survives deletion: ${warning}`)

			// Un-hang the transport so the post-approval parent turn can finish, then approve.
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE })
			await s.page.evaluate((threadId) => globalThis.__voidChatThreadService.approveLatestToolRequest(threadId), parent.id)
			const deleted = await waitFor(() => s.page.evaluate(({ parentId, id }) => {
				const svc = globalThis.__voidChatThreadService
				const row = svc.state.allThreads[parentId].messages.find(m => m.id === 'call-delete')
				if (svc.state.allThreads[id] !== undefined || row?.type !== 'success') return null
				return { rowType: row.type, children: svc.listChildThreads(parentId).map(c => c.alias) }
			}, { parentId: parent.id, id: childId }), { tries: 200, ms: 100 })
			t.diagnostic(`delete result: ${JSON.stringify(deleted)}`)
			assert.ok(deleted, 'the approved delete did not remove the child')
			assert.deepEqual(deleted.children, [], 'the deleted child is still listed')
			assert.ok(await waitFor(() => s.readThread(childId) === undefined), 'the deleted child metadata is still on disk')
			assert.ok(await waitFor(() => domHas(s.page, 'Deleted subagent'), { tries: 100, ms: 100 }), 'the delete tool row did not render')
			assert.ok(await waitFor(() => s.page.evaluate(() => !document.querySelector('[data-void-delete-subagent-warning]')), { tries: 100, ms: 100 }), 'the deletion warning stayed after the tool succeeded')
			await h.waitForRunEnd(s.page, { threadId: parent.id, timeoutMs: 30000 }).catch(() => { })
		})
	})

	test('archiving hides a finished child, unarchiving restores it, and a running one is refused', async (t) => {
		await h.withScenario('subagent/archive', async (s) => {
			const parent = await scenario(s.page)
			await h.stubLLM(s.page, CHILD_REPORT, { usage: STUB_USAGE, hang: true })

			const spawned = await spawnChild(s.page, { threadId: parent.id, alias: 'solo', task: 'TASK-ARCHIVE', toolId: 'call-archive-spawn' })
			assert.equal(spawned.rowType, 'success', `spawn failed: ${JSON.stringify(spawned)}`)

			const archive = (id) => s.page.evaluate(async ({ threadId, id }) => {
				const svc = globalThis.__voidChatThreadService
				await svc._runToolCall(threadId, 'archive_subagent', 'call-archive-' + id, undefined, {
					preapproved: false,
					unvalidatedToolParams: { alias: 'solo' },
				})
				const row = svc.state.allThreads[threadId].messages.find(m => m.id === 'call-archive-' + id)
				return { type: row?.type, content: row?.content ?? '' }
			}, { threadId: parent.id, id })

			// Running: refused, and the child stays listed.
			const refused = await archive('running')
			assert.equal(refused.type, 'tool_error', `a running child was archived: ${JSON.stringify(refused)}`)
			assert.match(refused.content, /still running/, 'the refusal does not say why')
			let listed = await s.page.evaluate((id) => globalThis.__voidChatThreadService.listChildThreads(id).map(c => c.alias), parent.id)
			assert.deepEqual(listed, ['solo'], 'the running child must still be listed')

			// Settle it, then archive: the default listing loses it, includeArchived finds it.
			assert.ok(await waitFor(() => answerRequestFor(s.page, 'TASK-ARCHIVE')), 'the child was never held')
			await waitFor(async () => s.page.evaluate((id) => globalThis.__voidChatThreadService.listChildThreads(id).every(c => !c.running), parent.id), { tries: 200, ms: 100 })

			const archived = await archive('done')
			assert.equal(archived.type, 'success', `archive failed: ${JSON.stringify(archived)}`)
			listed = await s.page.evaluate((id) => globalThis.__voidChatThreadService.listChildThreads(id).map(c => c.alias), parent.id)
			assert.deepEqual(listed, [], 'an archived child must not appear in the default listing')
			const withArchived = await s.page.evaluate((id) => globalThis.__voidChatThreadService.listChildThreads(id, { includeArchived: true }).map(c => ({ alias: c.alias, archived: c.archived })), parent.id)
			assert.deepEqual(withArchived, [{ alias: 'solo', archived: true }], 'includeArchived must return it, flagged')

			// And the listing tool says the same thing through its own flag.
			const viaTool = await s.page.evaluate(async (threadId) => {
				const svc = globalThis.__voidChatThreadService
				await svc._runToolCall(threadId, 'list_children', 'call-list-default', undefined, { preapproved: false, unvalidatedToolParams: {} })
				await svc._runToolCall(threadId, 'list_children', 'call-list-archived', undefined, { preapproved: false, unvalidatedToolParams: { include_archived: true } })
				const a = svc.state.allThreads[threadId].messages.find(m => m.id === 'call-list-default')
				const b = svc.state.allThreads[threadId].messages.find(m => m.id === 'call-list-archived')
				return { dflt: a?.result?.children?.length ?? -1, all: b?.result?.children?.length ?? -1 }
			}, parent.id)
			t.diagnostic(`list_children: default=${viaTool.dflt} archived=${viaTool.all}`)
			assert.equal(viaTool.dflt, 0, 'list_children must hide the archived child by default')
			assert.equal(viaTool.all, 1, 'list_children with include_archived must show it')

			// Unarchiving puts it back in the default listing and clears the flag. The row
			// must render too: a missing UI entry for the new tool would be silent.
			const unarchived = await s.page.evaluate(async (threadId) => {
				const svc = globalThis.__voidChatThreadService
				await svc._runToolCall(threadId, 'unarchive_subagent', 'call-unarchive', undefined, {
					preapproved: false,
					unvalidatedToolParams: { alias: 'solo' },
				})
				const row = svc.state.allThreads[threadId].messages.find(m => m.id === 'call-unarchive')
				return { type: row?.type, content: row?.content ?? '' }
			}, parent.id)
			assert.equal(unarchived.type, 'success', `unarchive failed: ${JSON.stringify(unarchived)}`)
			listed = await s.page.evaluate((id) => globalThis.__voidChatThreadService.listChildThreads(id).map(c => c.alias), parent.id)
			assert.deepEqual(listed, ['solo'], 'an unarchived child must be back in the default listing')
			const withArchivedAfter = await s.page.evaluate((id) => globalThis.__voidChatThreadService.listChildThreads(id, { includeArchived: true }).map(c => ({ alias: c.alias, archived: c.archived })), parent.id)
			assert.deepEqual(withArchivedAfter, [{ alias: 'solo', archived: false }], 'unarchiving did not clear the archived flag')
			assert.ok(await waitFor(() => domHas(s.page, 'Unarchived subagent'), { tries: 100, ms: 100 }), 'the unarchive tool row did not render')
		})
	})
})
