import { RawToolParamsObj } from '../../common/sendLLMMessageTypes.js'
import { skillBodyOf } from '../../common/skills.js'
import { findSkillByName } from './skillDiscovery.js'
import { ToolDefinitionCore, ToolCtx } from './toolTypes.js'
import { validateStr } from './toolHelpers.js'

export const loadSkillToolCore: ToolDefinitionCore<'load_skill'> = {
	name: 'load_skill',
	description: `Loads the full instructions for a named skill. Use this when the current task matches a skill listed in the AVAILABLE SKILLS section of the system prompt. Returns the skill's full content as text. Only load skills that are relevant to the current task — don't load skills you don't need.`,
	params: {
		skill_name: { description: `The name of the skill to load, as it appears in the AVAILABLE SKILLS section of the system prompt.` },
	},
	approvalType: undefined,

	validateParams: (raw: RawToolParamsObj, _ctx: ToolCtx) => {
		const { skill_name: skillNameUnknown } = raw
		const skillName = validateStr('skill_name', skillNameUnknown)
		return { skillName }
	},

	callTool: async ({ skillName }, ctx) => {
		// Resolved by the name the index advertises, through the same discovery the
		// index uses. This used to build a path from the requested name, so a bundle
		// whose frontmatter name differed from its directory — or a frontmatter value
		// that still carried its YAML quotes — was listed in the prompt and "not found"
		// when the agent asked for it.
		const found = await findSkillByName(skillName, {
			workspaceFolderUris: ctx.workspaceContextService.getWorkspace().folders.map(folder => folder.uri),
			userHomeUri: await ctx.pathService.userHome(),
		}, ctx.fileService)

		if (!found) return { result: { content: `Skill "${skillName}" not found. Check the AVAILABLE SKILLS section for the correct name.` } }

		const content = (await ctx.fileService.readFile(found.uri)).value.toString()
		return { result: { content: skillBodyOf(content) } }
	},

	stringOfResult: (_params, result) => {
		return result.content
	},

	title: { done: 'Loaded skill', proposed: 'Load skill', running: 'Loading skill' },
}
