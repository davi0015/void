/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import type { SubagentStatus } from './childThreadLinkage.js'

// Wake rules: telling a manager its children have settled.
//
// M3 left the parent with nothing that resumes it — a child settling updates state, and the
// next turn is whatever the user happens to say. That is right for a single delegation and
// wrong for a pipeline, where a stage boundary has no user message to trigger it. A wake is
// a *rule* the manager declares: what it is waiting for, and what to do when that becomes
// true.
//
// Everything in this module is pure. The rule store, the delivery and the batching live in
// the chat service; what a rule means is here, so the node tier can pin the semantics —
// `all` vs `any`, the deadline, what a report attachment contains — without a workbench.

export type WakeMode = 'all' | 'any' | 'first'
export type WakeAttach = 'reports' | 'status_only'

/** How long settling events are collected before one turn is started. */
export const WAKE_BATCH_MS = 3_000

/** Wake turns a single thread may receive in one session. */
export const WAKE_BUDGET = 20

/** Rules a thread may have armed at once. */
export const MAX_WAKE_RULES = 8

/** Children one rule may watch. */
export const MAX_WAKE_CHILDREN = 16

/** A rule as the store keeps it. Ids are thread ids, resolved before the rule is armed. */
export type WakeRule = {
	wakeId: string
	watching: string[]
	mode: WakeMode
	attach: WakeAttach
	armedAt: number
	deadlineAt: number | null
}

export type WakeChildView = {
	alias: string
	childThreadId: string
	status: SubagentStatus | 'running'
	summary: string
}

/** A rule as the model and the UI read it: the ids plus the children's current names. */
export type WakeRuleView = {
	wakeId: string
	mode: WakeMode
	attach: WakeAttach
	watching: WakeChildView[]
	armedAt: number
	deadlineAt: number | null
}

/**
 * Whether a rule is satisfied right now.
 *
 * Two ways to be satisfied, and they are not the same event: every watched child has
 * settled (`all`), at least one has (`any` / `first`), or the deadline arrived with children
 * still running. The deadline is checked after the children so a rule that is satisfied by a
 * child at the same moment its deadline expires reports the child, not the deadline — the
 * deadline exists to report *absence*, and there is no absence to report.
 */
export const wakeRuleFired = (
	rule: Pick<WakeRule, 'mode' | 'deadlineAt'>,
	children: Pick<WakeChildView, 'status'>[],
	now: number,
): { fired: boolean, deadline: boolean } => {
	const settled = children.filter(c => c.status !== 'running').length
	const total = children.length
	if (total > 0) {
		const satisfied = rule.mode === 'all' ? settled === total : settled >= 1
		if (satisfied) return { fired: true, deadline: false }
	}
	if (rule.deadlineAt !== null && now >= rule.deadlineAt) return { fired: true, deadline: true }
	return { fired: false, deadline: false }
}

export type WakeMessageEntry = {
	wakeId: string
	mode: WakeMode
	attach: WakeAttach
	deadline: boolean
	children: WakeChildView[]
}

/**
 * The turn's input text.
 *
 * It is a user-role message — the cheapest representation that persists, replays, and
 * degrades to ordinary text on a build that predates wakes. The `<wake>` wrapper is what lets
 * the harness-authored turn be recognised as one, by the model and by the UI, without a new
 * message role.
 */
export const wakeMessageOf = (entries: WakeMessageEntry[]): string => {
	const blocks = entries.map(entry => {
		const head = `<wake rule="${entry.wakeId}" mode="${entry.mode}" attach="${entry.attach}"${entry.deadline ? ' deadline="fired"' : ''}>`
		const children = entry.children.map(child => {
			const report = entry.attach === 'reports' && child.status !== 'running' && child.summary.trim().length > 0
				? `\n<report>\n${child.summary.trim()}\n</report>`
				: ''
			return `${child.alias || child.childThreadId}: ${child.status}${report}`
		})
		return `${head}\n${children.join('\n\n')}\n</wake>`
	})
	return blocks.join('\n\n')
}

/** True for a user message the harness wrote as a wake. */
export const isWakeMessage = (text: string): boolean => /^\s*<wake\b/.test(text)

const humanMs = (ms: number): string => {
	const seconds = Math.round(ms / 1000)
	if (seconds < 60) return `${seconds}s`
	const minutes = Math.round(seconds / 60)
	return minutes < 60 ? `${minutes}m` : `${Math.round(minutes / 60)}h`
}

const modePhrase = (mode: WakeMode, watching: WakeChildView[]): string => {
	const names = watching.map(c => c.alias || c.childThreadId).join(', ')
	return mode === 'all' ? `all of ${names}` : mode === 'any' ? `any of ${names}` : `the first of ${names}`
}

/** One line per rule, for `list_wakes`. */
export const wakeRuleLineOf = (view: WakeRuleView, now: number): string => {
	const deadline = view.deadlineAt !== null ? `, deadline in ${humanMs(Math.max(0, view.deadlineAt - now))}` : ''
	const children = view.watching
		.map(c => `${c.alias || c.childThreadId} (${c.status})`)
		.join(', ')
	return `- ${view.wakeId}: fires when ${modePhrase(view.mode, view.watching)} settle — armed ${humanMs(Math.max(0, now - view.armedAt))} ago${deadline}. ${children}`
}

/** The `<wakes>` volatile block, or null when the thread has nothing waiting. */
/** A rule request as a tool passes it in: handles, not yet resolved to thread ids. */
export type AddWakeRuleRequest = {
	parentThreadId: string
	watching: string[]
	mode: WakeMode
	attach: WakeAttach
	wakeId: string | null
	bySeconds: number | null
}

/** The first free `wake-N`, so a cancelled id can be reused without colliding. */
export const nextWakeIdOf = (rules: Pick<WakeRule, 'wakeId'>[]): string => {
	for (let i = 1; ; i++) {
		const candidate = `wake-${i}`
		if (!rules.some(rule => rule.wakeId === candidate)) return candidate
	}
}

export const wakesVolatileBlockOf = (views: WakeRuleView[], now: number, budgetExhausted: boolean): string | null => {
	if (views.length === 0 && !budgetExhausted) return null
	const lines: string[] = []
	if (views.length > 0) {
		lines.push('Wake rules you have armed on this thread (each fires once, then is spent):')
		for (const view of views) lines.push(wakeRuleLineOf(view, now))
	}
	if (budgetExhausted) lines.push('The wake budget for this session is spent, so no rule will start a turn. Do not arm another; continue with the tools that block.')
	return `<wakes>\n${lines.join('\n')}\n</wakes>`
}
