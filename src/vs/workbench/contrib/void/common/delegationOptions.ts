/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache Source Code License. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// What a delegating agent is allowed to pass to `run_subagent`, rendered for the
// prompt: the models with the reasoning levels each exposes, and the roles with
// their descriptions.
//
// The parameters are refused when they name something that does not exist, and a
// refusal is only actionable if the model already knew the options. Before this the
// options reached the agent one failed call at a time.
//
// Pure, because the shape is the contract: the same numbers and names a user sees in
// the chat's model dropdown, and the roles the picker lists.

/** One routable model, as the prompt describes it. */
export type DelegationModelOption = {
	/** `provider/model`, the form `run_subagent`'s argument takes. */
	readonly id: string
	/** Reasoning levels the model exposes; empty when it has none. */
	readonly levels: readonly string[]
	/** The level the model picks when none is given. */
	readonly defaultLevel?: string
	/** Whether this is the chat's currently selected model. */
	readonly isDefault?: boolean
}

/** One role a child may be given. */
export type DelegationRoleOption = {
	readonly name: string
	readonly description: string
}

const HEADER = 'DELEGATION OPTIONS (the only models, reasoning levels and roles `run_subagent` accepts; anything else is refused)'

function modelLine(model: DelegationModelOption): string {
	const parts = [`- ${model.id}`]
	if (model.isDefault) parts.push('(the chat\'s current model)')
	if (model.levels.length > 0) {
		const levels = model.levels.join(', ')
		parts.push(`— reasoning_effort: ${levels}${model.defaultLevel ? ` (default: ${model.defaultLevel})` : ''}`)
	} else {
		parts.push('— no reasoning levels: do not pass reasoning_effort for it')
	}
	return parts.join(' ')
}

function roleLine(role: DelegationRoleOption): string {
	return role.description ? `- ${role.name}: ${role.description}` : `- ${role.name}`
}

/**
 * The section, or `''` when there is nothing to delegate to.
 *
 * Sorted by name so two renders of unchanged settings are byte-identical: this
 * lands in the system message, which the provider's prefix cache keys on.
 */
export function formatDelegationOptions(
	models: readonly DelegationModelOption[],
	roles: readonly DelegationRoleOption[],
): string {
	if (models.length === 0 && roles.length === 0) return ''
	const sections: string[] = [HEADER]
	if (models.length === 0) {
		sections.push('Models: none are configured, so a child cannot be started on a named model. Omit `model` to inherit yours.')
	} else {
		const sorted = [...models].sort((a, b) => a.id.localeCompare(b.id))
		sections.push(`Models (pass \`model\` as "provider/model"):\n${sorted.map(modelLine).join('\n')}`)
	}
	if (roles.length > 0) {
		const sorted = [...roles].sort((a, b) => a.name.localeCompare(b.name))
		sections.push(`Roles (pass \`role\` as the name; a child inherits yours when none is given):\n${sorted.map(roleLine).join('\n')}`)
	} else {
		sections.push('Roles: none are defined, so omit `role` — the child inherits yours. A role is one Markdown file under `.void/roles` in the workspace, or in the user home.')
	}
	return sections.join('\n\n')
}
