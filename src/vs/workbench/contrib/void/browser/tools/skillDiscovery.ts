/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache Source Code License. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Find skill files in the two roots the design names, and resolve one by the name
// the prompt advertises.
//
// Both callers go through here so that "what the index lists" and "what the loader
// opens" cannot drift apart again. Workspace roots come first, then the user's home,
// and a bundle's frontmatter name wins over its directory name — the rules the
// design documents, in one place.

import { URI } from '../../../../../base/common/uri.js'
import { IFileService } from '../../../../../platform/files/common/files.js'
import { parseSkillFrontmatter, skillNameFromEntry, type SkillIndexItem } from '../../common/skills.js'

export type SkillRoots = {
	/** Each open workspace folder, in order; their `.void/skills` is scanned first. */
	readonly workspaceFolderUris: readonly URI[]
	/** The OS home directory, whose `.void/skills` is the global root. Absent if it could not be resolved. */
	readonly userHomeUri: URI | undefined
}

export type DiscoveredSkill = SkillIndexItem & {
	/** The file `load_skill` reads for the body: the bundle's `SKILL.md`, or the flat `.md`. */
	readonly uri: URI
}

async function readText(fileService: IFileService, uri: URI): Promise<string | undefined> {
	try {
		if (!(await fileService.exists(uri))) return undefined
		return (await fileService.readFile(uri)).value.toString()
	} catch {
		// A skill file that became unreadable between listing and reading is skipped:
		// discovery is best-effort, and one bad entry must not hide the others.
		return undefined
	}
}

/** Every skill in one `.void/skills` directory, in the layouts the design allows. */
async function scanSkillRoot(root: URI, fileService: IFileService): Promise<DiscoveredSkill[]> {
	let children
	try {
		if (!(await fileService.exists(root))) return []
		children = (await fileService.resolve(root)).children
	} catch {
		return []
	}
	if (!children) return []

	const found: DiscoveredSkill[] = []
	for (const child of children) {
		// <name>/SKILL.md
		if (child.isDirectory) {
			const uri = URI.joinPath(child.resource, 'SKILL.md')
			const content = await readText(fileService, uri)
			if (content === undefined) continue
			const frontmatter = parseSkillFrontmatter(content)
			const name = skillNameFromEntry({ name: child.name, isDirectory: true }, frontmatter)
			if (!name) continue
			found.push({ name, description: frontmatter.description ?? '', uri })
			continue
		}
		// <name>.md
		if (!child.name.toLowerCase().endsWith('.md')) continue
		const content = await readText(fileService, child.resource)
		if (content === undefined) continue
		const frontmatter = parseSkillFrontmatter(content)
		const name = skillNameFromEntry({ name: child.name, isDirectory: false }, frontmatter)
		if (!name) continue
		found.push({ name, description: frontmatter.description ?? '', uri: child.resource })
	}
	return found
}

/** The roots to scan, in precedence order: workspace folders, then the user's home. */
function rootsOf(roots: SkillRoots, kind: 'skills' | 'roles'): URI[] {
	const uris = roots.workspaceFolderUris.map(folderUri => URI.joinPath(folderUri, '.void', kind))
	if (roots.userHomeUri) uris.push(URI.joinPath(roots.userHomeUri, '.void', kind))
	return uris
}

function skillRootsOf(roots: SkillRoots): URI[] {
	return rootsOf(roots, 'skills')
}

/**
 * Every discoverable skill, first name wins.
 *
 * Workspace before global is the documented precedence; the first entry with a name
 * is the one the index lists and the one the loader returns.
 */
export async function discoverSkills(roots: SkillRoots, fileService: IFileService): Promise<DiscoveredSkill[]> {
	return discoverFromRoots(skillRootsOf(roots), fileService)
}

/** Every discoverable role, first name wins, from `.void/roles` in the same two roots. */
export async function discoverRoles(roots: SkillRoots, fileService: IFileService): Promise<DiscoveredSkill[]> {
	return discoverFromRoots(rootsOf(roots, 'roles'), fileService)
}

async function discoverFromRoots(rootUris: readonly URI[], fileService: IFileService): Promise<DiscoveredSkill[]> {
	const byName = new Map<string, DiscoveredSkill>()
	for (const root of rootUris) {
		for (const skill of await scanSkillRoot(root, fileService)) {
			if (!byName.has(skill.name)) byName.set(skill.name, skill)
		}
	}
	return [...byName.values()]
}

/**
 * The file for a requested skill name, resolved the same way the index names it.
 *
 * The name is matched against each entry's parsed name, not against a file path: an
 * advertisement the loader cannot open is worse than not advertising at all.
 */
export async function findSkillByName(name: string, roots: SkillRoots, fileService: IFileService): Promise<DiscoveredSkill | undefined> {
	return findInRoots(name, skillRootsOf(roots), fileService)
}

/**
 * The file for a role name, from `.void/roles` in the same two roots.
 *
 * A role is one flat `<name>.md` (a directory bundle is tolerated because the scan
 * is shared with skills, but nothing documents it), and workspace shadows global.
 */
export async function findRoleByName(name: string, roots: SkillRoots, fileService: IFileService): Promise<DiscoveredSkill | undefined> {
	return findInRoots(name, rootsOf(roots, 'roles'), fileService)
}

async function findInRoots(name: string, roots: readonly URI[], fileService: IFileService): Promise<DiscoveredSkill | undefined> {
	for (const root of roots) {
		const match = (await scanSkillRoot(root, fileService)).find(entry => entry.name === name)
		if (match) return match
	}
	return undefined
}
