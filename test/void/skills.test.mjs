/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Skills as the agent sees them: the index in the system prompt, and `load_skill`
// resolving a name from that index to a file.
//
// The two used to disagree. The index named a skill by its frontmatter `name`; the
// loader built a path from the requested name (`<skills>/<name>/SKILL.md`,
// `<skills>/<name>.md`). So a bundle whose frontmatter name differed from its
// directory was advertised under one name and answered "not found" under it, and a
// quoted frontmatter value was advertised with its YAML quotes attached. Both are
// in this scenario, because a fix that only handles the happy layout would leave the
// same class of bug behind.
//
// Workspace skills only: the global root is the real user home, and a test must not
// write there.
//
//   npm run test-void -- --only=skills

import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as h from './harness.mjs'

before(() => h.preflight())

const skillFile = (frontmatter) => `---\n${frontmatter}\n---\n\nBODY-MARKER for this skill.\n`

/** Writes the three skill layouts under the workspace's `.void/skills`. */
function seedSkills(workspacePath) {
	const root = join(workspacePath, '.void', 'skills')
	mkdirSync(join(root, 'plain-bundle'), { recursive: true })
	writeFileSync(join(root, 'plain-bundle', 'SKILL.md'), skillFile('name: plain-bundle\ndescription: A bundle named after its directory'))

	// Frontmatter name differs from the directory name: advertised as `aliased-skill`.
	mkdirSync(join(root, 'dir-name-mismatch'), { recursive: true })
	writeFileSync(join(root, 'dir-name-mismatch', 'SKILL.md'), skillFile('name: aliased-skill\ndescription: Named by frontmatter, not by its folder'))

	// Flat file whose frontmatter quote used to become part of the name.
	writeFileSync(join(root, 'flat-file.md'), skillFile('name: "quoted-name"\ndescription: A flat file with a quoted name'))
}

/** The system text of the first request the stub was handed. */
const firstRequestText = (page) => page.evaluate(() => {
	const requests = globalThis.__voidLLMRequests ?? []
	if (requests.length === 0) return null
	return JSON.stringify(requests[0])
})

describe('skills', () => {

	test('the index advertises every layout, and load_skill resolves the advertised name', async (t) => {
		await h.withScenario('skills/index-and-load', async (s) => {
			seedSkills(s.dirs.workspacePath)
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, 'loaded it', {
				toolCalls: [{ name: 'load_skill', rawParams: { skill_name: 'aliased-skill' } }],
			})

			await s.page.evaluate(async () => {
				const svc = globalThis.__voidChatThreadService
				await svc.addUserMessageAndStreamResponse({ userMessage: 'use the aliased skill', threadId: svc.state.currentThreadId })
			})
			const run = await h.waitForRunEnd(s.page)
			t.diagnostic(`run ${JSON.stringify(run)}`)

			const request = await firstRequestText(s.page)
			assert.ok(request, 'fixture: the stub was handed no request')

			// The index names each skill the way its frontmatter says, for both layouts.
			for (const expected of ['- plain-bundle:', '- aliased-skill:', '- quoted-name:']) {
				assert.ok(request.includes(expected), `the system prompt must advertise ${JSON.stringify(expected)} (index missing or named by path)`)
			}
			// The path names must not leak into the index as if they were skill names.
			assert.ok(!request.includes('dir-name-mismatch'), 'the index advertised the directory name instead of the frontmatter name')
			assert.ok(!request.includes('"quoted-name"'), 'the index kept the YAML quotes in the skill name')

			// And the loader answered with the body of the file the index named.
			const toolResult = await s.page.evaluate(() => {
				const svc = globalThis.__voidChatThreadService
				const thread = svc.state.allThreads[svc.state.currentThreadId]
				const tool = thread.messages.filter(m => m.role === 'tool').pop()
				return tool ? String(tool.content ?? tool.result ?? '') : null
			})
			t.diagnostic(`tool result ${JSON.stringify(toolResult)?.slice(0, 200)}`)
			assert.ok(toolResult, 'fixture: the load_skill call produced no tool row')
			h.assertPersistence(
				`load_skill must resolve the advertised name to its file (got ${JSON.stringify((toolResult ?? '').slice(0, 80))})`,
				(toolResult ?? '').includes('BODY-MARKER'),
				{ subject: true },
			)
		})
	})
	test('a compaction rebuilds the frozen instructions, so a skill added since the first send lands', async (t) => {
		await h.withScenario('skills/compaction-refreeze', async (s) => {
			seedSkills(s.dirs.workspacePath)
			await h.ensureModelSelection(s.page)
			await h.stubLLM(s.page, 'ok')

			// Enough history for a compaction to have something to summarise.
			await h.seedTestThread(s.page, 8)
			await s.page.evaluate(async () => {
				const svc = globalThis.__voidChatThreadService
				await svc.addUserMessageAndStreamResponse({ userMessage: 'freeze the prompt', threadId: svc.state.currentThreadId })
			})
			await h.waitForRunEnd(s.page)

			// Written after the freeze: only a re-freeze can bring it into the prompt.
			writeFileSync(join(s.dirs.workspacePath, '.void', 'skills', 'late-skill.md'), skillFile('name: late-skill\ndescription: Added after the first send'))

			const frozenOf = () => s.page.evaluate(() => {
				const svc = globalThis.__voidChatThreadService
				return svc.state.allThreads[svc.state.currentThreadId].frozenAiInstructions ?? null
			})

			const before = await frozenOf()
			assert.ok(before, 'fixture: the thread froze its instructions on the first send')
			// Control: the frozen-prompt contract is what the fix does not change.
			assert.ok(!before.includes('late-skill'), 'a skill added after the first send must not be in the frozen prompt by itself')

			const outcome = await s.page.evaluate(async () => {
				const svc = globalThis.__voidChatThreadService
				return JSON.parse(JSON.stringify(await svc.compactCurrentThread({ compactPercent: 50 }) ?? null))
			})
			t.diagnostic(`compaction ${JSON.stringify(outcome)}`)

			const after = await frozenOf()
			assert.ok(after, 'fixture: the thread still has frozen instructions')
			h.assertPersistence(
				`a compaction must rebuild the frozen zone (late-skill present: ${(after ?? '').includes('late-skill')}, outcome ${JSON.stringify(outcome)})`,
				(after ?? '').includes('- late-skill:'),
				{ subject: true },
			)
		})
	})
})
