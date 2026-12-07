/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import assert from 'assert';
import { builtinToolNames, chat_systemMessage } from '../prompt/prompts.js';
import { BuiltinToolName, chatModeOfChildThread, delegationToolNames, isToolAvailableInChatMode } from '../toolsServiceTypes.js';
import type { ChatMode } from '../voidSettingsTypes.js';

// What a mode's system message says about its tools.
//
// Capability is the schema and the schema is the truth: a tool absent from the callable set
// cannot be called. Prompt text is a second surface with no such guarantee, and the two are
// built from different inputs — the schema from the mode's level, the guidance from hand-
// written sentences. A model that reads a tool name in its system message believes it has
// the tool; its call then fails validation and the turn is lost.
//
// The leak this file exists for: the read-only list was built from `builtinToolNames`
// filtered by the approval table alone, and every delegation tool declares no approval type
// — so a child, one rung below `orchestrator`, was told it could call five tools it does not
// have. The list is now intersected with the tools the mode actually received, and these
// tests hold the whole message to that rule, not just the sentence that broke.

const ladder: ChatMode[] = ['normal', 'gather', 'agent', 'orchestrator']

const callableNamesOf = (mode: ChatMode): BuiltinToolName[] =>
	builtinToolNames.filter(name => isToolAvailableInChatMode(name, mode))

const toolsOf = (mode: ChatMode) =>
	callableNamesOf(mode).map(name => ({ name, description: '', params: {} }))

/** Whole-token match: `read_file` must not match inside `read_files`, and `_` is a word char. */
const mentions = (text: string, name: string) =>
	new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`).test(text)

suite('PromptToolSurface', () => {

	for (const mode of ladder) {
		test(`the ${mode} prompt names no tool ${mode} cannot call`, () => {
			const message = chat_systemMessage({ chatMode: mode, tools: toolsOf(mode) })
			const callable = new Set<string>(callableNamesOf(mode))
			const leaked = builtinToolNames.filter(name => !callable.has(name) && mentions(message, name))
			assert.deepStrictEqual(
				leaked,
				[],
				`the ${mode} prompt names tools it cannot call: ${leaked.join(', ')}. ` +
				'Capability is the schema; text naming a tool the mode does not have is a call the model will make and lose.',
			)
		})
	}

	// Controls. They pass whatever the exclusion rule above does, and they fail when the
	// test stops exercising the real prompt (a tool set that went empty, a message that
	// stopped carrying tool definitions at all).
	test('the orchestrator prompt does list the delegation tools', () => {
		const message = chat_systemMessage({ chatMode: 'orchestrator', tools: toolsOf('orchestrator') })
		for (const name of delegationToolNames) {
			assert.ok(mentions(message, name), `delegation is callable in orchestrator but the prompt never names ${name}`)
		}
	})

	test('an orchestrator child is told about none of them', () => {
		const child = chatModeOfChildThread('orchestrator')
		const message = chat_systemMessage({ chatMode: child, tools: toolsOf(child) })
		for (const name of delegationToolNames) {
			assert.ok(!mentions(message, name), `a child runs as ${child} but its prompt names ${name}, which it cannot call`)
		}
	})
})
