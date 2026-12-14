# Agent-Driven Skills

## Problem

`.voidrules` is always-on baseline rules — every token is in every request. This is correct for rules the agent must *always* follow, but wrong for specialized knowledge that's only relevant *sometimes*. A React debugging guide, an AWS deployment runbook, or a git workflow convention shouldn't consume tokens in every request when the task doesn't involve them.

Today, users who want specialized knowledge either:
1. Paste it into chat manually each time (high friction)
2. Put it in `.voidrules` (token bloat — always in context)
3. Put it in a file and hope the agent `read_file`s it (unreliable — agent doesn't know the file exists)

## Solution

Anthropic-style skills: modular instruction files (markdown) with a name and description. The agent sees a compact **index** of available skills (names + one-line descriptions only) in the system prompt. When a skill is relevant to the current task, the agent calls a `load_skill` tool to pull in the full instructions on-demand. The full content arrives as a tool result for that turn, not permanently in the system prompt.

A workspace with 15 skills averaging 500 tokens each would add 7.5k tokens to every request if always-on. With on-demand loading, only the ~150-token index is always in context.

## Relationship to existing systems

| System | When in context | Scope | Purpose |
|---|---|---|---|
| `chat_systemMessage` | Always (frozen, prefix-cached) | Global | Persona, rules, tool definitions |
| `.voidrules` | Always (frozen via `aiInstructions`) | Workspace | Rules the agent must always follow |
| `globalSettings.aiInstructions` | Always (frozen via `aiInstructions`) | Global | Global rules (text field in settings) |
| `rulesPaths` | Always (frozen via `aiInstructions`) | Workspace | Additional rule files (`.md`/`.mdc`) |
| **Skills index** | Always (frozen via `aiInstructions`) | Workspace + global | Compact list of available skills |
| **Skill content** | On-demand (tool result) | N/A | Full instructions, loaded when relevant |

Skills are layered on top of `aiInstructions` — the index is appended to the same combined string, so it gets frozen on first send and stays byte-identical across turns for prefix cache stability — until the thread compacts, which rebuilds the whole zone (#212) because it discards the prefix anyway. No new freeze plumbing.

## Architecture

### 1. Skill files

Two file layouts are supported:

**Directory layout** (recommended — allows reference files alongside the skill):
```
.void/skills/using-confluence-cli/
├── SKILL.md          # main skill file (frontmatter + body)
└── reference/        # optional supporting files
    ├── parameters.md
    └── pull-request.md
```

**Flat file layout** (simpler, for short skills):
```
.void/skills/react-debugging.md
```

Both use optional YAML frontmatter:

```markdown
---
name: react-debugging
description: Debug React component rendering and state issues
---
When debugging React components:
1. Check the component tree with React DevTools
2. Look for stale closures in useEffect dependencies
...
```

If no frontmatter: for directory layout, the directory name is the skill name; for flat file, the filename (without `.md`) is the name. Description is empty if not specified.

**The advertised name is the loadable name.** The name is the frontmatter `name` when present, with matching YAML quotes stripped (`name: "my skill"` is `my skill`), else the directory or file name — and whichever it is, that string is what the index lists *and* what `load_skill` accepts, because both go through one parser and the loader matches the parsed name instead of rebuilding a path from the request (#211). The index is sorted by name, so two scans of one directory produce the same string; that matters because the string is frozen into a thread and re-used for the provider's prefix cache.

### 2. Skill locations

Two directories, merged into one index:

| Location | Scope | Path |
|---|---|---|
| Workspace skills | Per-workspace | `.void/skills/*.md` (relative to each workspace folder) |
| Global skills | Cross-workspace | `~/.void/skills/*.md` (user home directory) |

**Why global:** some skills are project-agnostic (personal coding conventions, debugging methodology, common tool patterns). Users shouldn't have to copy them into every workspace. Mirrors how `globalSettings.aiInstructions` (global) already coexists with `.voidrules` (workspace).

**Name collision resolution:** workspace skills override global skills with the same name. The index lists the workspace version only. `load_skill` checks workspace dir first, falls back to global.

**Path resolution:**
- Workspace: `URI.joinPath(folder.uri, '.void', 'skills')` — same pattern as `.voidrules` at `convertToLLMMessageService.ts:1025`
- Global: `joinPath(pathService.userHome(), '.void', 'skills')` — `userHome` is the OS home directory (`~` on macOS/Linux, `%USERPROFILE%` on Windows)

### 3. Skills index injection

The index flows through the existing `aiInstructions` path. `_getCombinedAIInstructionsAsync()` in `convertToLLMMessageService.ts` (line ~1124) already combines global AI instructions + `.voidrules` + `rulesPaths` into one string. Skills index is appended as a final section:

```
AVAILABLE SKILLS (call the load_skill tool with the skill name to load full instructions — do not use read_file to read skill files directly):
- react-debugging: Debug React component rendering and state issues
- git-workflow: Branch/commit/PR conventions for this repo
- deploy-aws: AWS deployment steps and configuration
```

This means the index shares the frozen zone's behaviour:
- **Frozen on first send** via `frozenAiInstructions` on the thread (`chatThreadService.ts:3992`), and **rebuilt when the thread compacts** (#212): compaction discards the prefix the freeze exists to protect, so it is the one moment the zone can be re-read for free
- **Byte-identical across turns** for prefix cache stability, which is why the index is sorted
- **Signalled, not applied**: the "rules changed" indicator compares this same content (`getCurrentVoidRulesContent`), so adding or removing a skill raises it; the new index itself reaches the thread at its next compaction, or in a new chat

### 4. `load_skill` tool

Read-only tool (no approval, not in `approvalTypeOfBuiltinToolName`). Available in agent and gather modes (same as other read-only tools like `read_file`, `search_history`).

**Params:**
```typescript
{ skill_name: string }  // the skill name from the index
```

**Result:**
```typescript
{ content: string }  // full skill file body (frontmatter stripped)
```

**Implementation:** resolves the requested name through `findSkillByName` (`browser/tools/skillDiscovery.ts`) — workspace `.void/skills` first, then `~/.void/skills`, both the `<name>/SKILL.md` and `<name>.md` layouts, each entry matched by its *parsed* name — and returns the matching file's body with the frontmatter stripped (`skillBodyOf`, `common/skills.ts`). Returns an error string if no match. Matching the parsed name instead of rebuilding a path from it is what makes an advertised name loadable by construction (#211).

**Tool description** (in `prompts.ts`):
> Loads the full instructions for a named skill. Use this when the current task matches a skill listed in the AVAILABLE SKILLS section of the system prompt. Returns the skill's full content as text. Only load skills that are relevant to the current task — don't load skills you don't need.

### 5. Discovery

`_getSkillsIndex()` in `convertToLLMMessageService.ts`, called from `_getCombinedAIInstructionsAsync()` as the final section. `discoverSkills` (`browser/tools/skillDiscovery.ts`) scans each workspace folder's `.void/skills/`, then `~/.void/skills/`, and returns one entry per name with the workspace's winning; an entry that cannot be read is skipped rather than failing the scan. `formatSkillsIndex` (`common/skills.ts`) renders it sorted, or `''` when nothing is found. `getCurrentVoidRulesContent()` includes the same index, which is what makes a skill change visible to the "rules changed" indicator rather than silent.

No file watcher for v1 — skills are read fresh on first send, frozen for the thread, and re-read at compaction (#212) along with `.voidrules`, `rulesPaths` and the global instructions.

## Design decisions

- **Index in `aiInstructions`, not a separate system-message parameter** — reuses the existing freeze + inject infrastructure with zero new plumbing. The `aiInstructions` string already combines multiple sources (global instructions, `.voidrules`, `rulesPaths`); skills index is just one more section.

- **Agent-driven, not heuristic auto-loading** — the agent decides when to call `load_skill` based on the task and the skill descriptions. Pro: zero token cost when irrelevant, no detection logic to maintain. Con: depends on model capability — weaker models (Gemma, Nemotron) may not reliably recognize when a skill applies. Same capability ceiling as LSP tools and parallel reads: strong models use it well, weaker ones won't. Consistent with existing Void philosophy.

- **Index in system prompt, not a `list_skills` tool** — injecting the compact index directly into the system prompt means the agent always knows what skills exist without an extra tool round-trip. The index is small (~150 tokens for 15 skills) and frozen (stable across turns), so it stays prefix-cached. A `list_skills` tool would require the agent to call it before knowing what's available, adding latency.

- **Skill content as tool result, not system prompt mutation** — loading a skill doesn't modify the system prompt (which would break prefix cache). The content arrives as a tool result in conversation history, which is already cache-warm territory.

- **Workspace overrides global** — follows the same precedence as `.voidrules` (workspace) over `aiInstructions` (global). More specific wins.

## Files

All within `src/vs/workbench/contrib/void`. This list moved during implementation — the tool got its own file, and the parser and the discovery walk are now shared with `roles`:

| File | What |
|---|---|
| `common/skills.ts` | `parseSkillFrontmatter`, `skillNameFromEntry`, `skillBodyOf`, `formatSkillsIndex`, `pickSkillByName` — one parser and one naming rule |
| `browser/tools/skillDiscovery.ts` | `discoverSkills`, `findSkillByName` — the roots walk (`rootsOf(roots, 'skills')`), shared with `roles` |
| `browser/tools/loadSkill.tool.ts` | the `load_skill` tool: validates `skill_name`, resolves the parsed name, returns the body |
| `browser/convertToLLMMessageService.ts` | `_getSkillsIndex()` from `_getCombinedAIInstructionsAsync()`, and the index in `getCurrentVoidRulesContent()` |
| `common/prompt/prompts.ts` | `load_skill` in `builtinTools` (description and params) |

No changes outside `src/vs/workbench/contrib/void`. No settings UI for v1 — skills are discovered automatically. No file watcher for v1 — frozen on first send, rebuilt at compaction, same as `.voidrules`.

## Risks

- **Model compliance** — weaker models may not call `load_skill` when they should. Fallback: `.voidrules` can include a hint like "If your task involves React, load the react-debugging skill first." Same empirical-testing approach as the memory system design.

- **Skill quality** — poorly written skills mislead the agent. Mitigated by: skills are user-authored (user controls quality), and skill content is visible in the conversation as a tool result (user can see what was loaded).

- **Discovery friction** — users need to know to create `.void/skills/` or `~/.void/skills/` files. Could ship a few built-in starter skills or add a "create skill" command later.
