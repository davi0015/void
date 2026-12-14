/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache Source Code License. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Skill files as data: their frontmatter, the name a skill answers to, the body
// `load_skill` returns, and the index text the system prompt carries.
//
// Pure, because the prompt builder and the `load_skill` tool have to agree on all
// three, and they used not to. The index named a skill by its frontmatter `name`
// while the loader looked the requested name up *as a path* — `<skills>/<name>/SKILL.md`
// and `<skills>/<name>.md` — so a bundle whose frontmatter name differed from its
// directory was advertised under one name and unloadable under it, and a quoted
// frontmatter value (`name: "My Skill"`) was advertised with the quotes still on.
// One parser and one name rule, used by both sides, removes the class of bug.

/** One entry in a skills directory, before its frontmatter is read. */
export type SkillFileEntry = {
	/** File name for a flat `<name>.md`, directory name for a bundle. */
	readonly name: string
	readonly isDirectory: boolean
}

/** The two frontmatter fields a skill file may carry. */
export type SkillFrontmatter = {
	readonly name: string | null
	readonly description: string | null
}

/** One catalog line: what the prompt lists and what `load_skill` accepts. */
export type SkillIndexItem = {
	readonly name: string
	readonly description: string
}

const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/

/**
 * Read one unquoted YAML scalar from a frontmatter line.
 *
 * Deliberately tiny: these files are hand-written and only two fields are read, so
 * a full YAML parser would be weight for nothing. What it does handle is the shape
 * that bit — a value wrapped in matching quotes — because the quotes would otherwise
 * become part of the skill name and the name would not resolve.
 */
function scalarValue(lines: string, key: string): string | null {
	const match = new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(lines)
	if (!match) return null
	const raw = (match[1] ?? '').trim()
	const quoted = /^(['"])([\s\S]*)\1$/.exec(raw)
	const value = (quoted ? quoted[2] : raw).trim()
	return value.length > 0 ? value : null
}

/**
 * Parse the optional YAML frontmatter of a skill file.
 *
 * Missing frontmatter is not an error: the file name supplies the name and the
 * description is empty, which is what the design documents for both layouts.
 */
export function parseSkillFrontmatter(content: string): SkillFrontmatter {
	const match = FRONTMATTER.exec(content)
	if (!match) return { name: null, description: null }
	return {
		name: scalarValue(match[1], 'name'),
		description: scalarValue(match[1], 'description'),
	}
}

/** The name a skill answers to: its frontmatter name, else its path. */
export function skillNameFromEntry(entry: SkillFileEntry, frontmatter: SkillFrontmatter): string {
	if (frontmatter.name) return frontmatter.name
	return entry.isDirectory ? entry.name : entry.name.replace(/\.md$/i, '')
}

/** The instructions of a skill file, with its frontmatter removed. */
export function skillBodyOf(content: string): string {
	const match = FRONTMATTER.exec(content)
	if (!match) return content.trim()
	return content.slice(match[0].length).trim()
}

/**
 * The index block injected into the system prompt, or `''` when there is nothing
 * to list.
 *
 * Sorted by name rather than left in directory order: the block is frozen into a
 * thread's instructions and re-used byte-for-byte for the provider's prefix cache,
 * so two scans of the same directory must produce the same string.
 */
export function formatSkillsIndex(items: readonly SkillIndexItem[]): string {
	if (items.length === 0) return ''
	const lines = [...items]
		.sort((a, b) => a.name.localeCompare(b.name))
		.map(item => `- ${item.name}${item.description ? ': ' + item.description : ''}`)
	return `AVAILABLE SKILLS (call the load_skill tool with the skill name to load full instructions — do not use read_file to read skill files directly):\n${lines.join('\n')}`
}

/** The entry a requested name resolves to, or `undefined`. */
export function pickSkillByName<T extends { readonly name: string }>(requested: string, items: readonly T[]): T | undefined {
	return items.find(item => item.name === requested)
}
