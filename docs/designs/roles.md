# Roles

## Problem

A thread's persona is one string in `chat_systemMessage`, written for a general
pair-programmer. A user who wants a reviewer, a tutor, or a release manager for one
conversation has three options today:

1. Paste the instructions into the first message. They are then a chat message — they decay
   out of attention as the thread grows, and they are not where the persona lives.
2. Put them in `.voidrules`. That applies them to every thread in the workspace, including
   the ones that should not have them, and the file is frozen for each thread until it
   compacts.
3. Switch chat mode. That changes the tool surface and the mode's own instruction, not the
   voice, and it is a choice about capability rather than about tone.

Skills solved the same shape of problem for *knowledge*: an index in the frozen zone, the
content on demand. A role is the mirror image — it changes who the agent is, not what it
can read or call.

## Solution

One Markdown file per role, in the two roots skills already use. The body is the persona.
It replaces the built-in persona block of the system message and nothing else.

### 1. File format

```
.void/roles/reviewer.md            # workspace root — searched first
~/.void/roles/reviewer.md          # user home — the fallback
```

Precedence is the same as for skills: the **workspace root is searched first**, then the
user home, and the first name wins — one `discoverFromRoots` walk
(`browser/tools/skillDiscovery.ts`), so the two kinds of file cannot disagree about the
order their roots are scanned in. Both skill layouts work here too: `roles/<name>/SKILL.md`,
and a flat `roles/<name>.md`.

Frontmatter is optional, and only these two keys are read:

```markdown
---
name: reviewer
description: Reviews a diff for correctness, then for clarity
---
You are a meticulous reviewer. You read the diff before you read the surrounding file...
```

| key | absent means |
|---|---|
| `name` | the file name without `.md` — or the directory name inside a `<name>/SKILL.md` bundle |
| `description` | no detail line in the picker |

`name` is the name the picker lists and the name `run_subagent` accepts, with matching YAML
quotes stripped — the same rule as skills (§1 of [`skills.md`](./skills.md)), and for the
same reason: a name that is advertised has to be a name that resolves.

`extends` and `chat-modes` were sketched when this was agreed and are **not implemented**.
They are not reserved in any enforced sense — the parser ignores them — so a file carrying
them loads, silently, without the behaviour they describe. That is a deliberate stop: both
change what the persona may say relative to the mode's instruction, which is the one
boundary §3 is built to keep.

The parser is `parseSkillFrontmatter` (`common/skills.ts`) — one parser for both features,
so a role cannot be read differently from a skill.

### 2. What a role replaces, and what it does not

`chat_systemMessage` is assembled per request:

| block | from | replaced by a role? |
|---|---|---|
| persona opener ("You are a pragmatic senior software engineer…") | `builtInPersona` | **yes** — the role body |
| the chat mode's instruction | `chatModePersona[mode]` | no |
| tool definitions | `builtinTools` filtered by the mode | no |
| mechanics (`GUIDELINES`, workspace info, volatile context) | `common/prompt/prompts.ts` | no |

The rule is that a role may change the *voice* and must not change the *surface*. A
user-written persona that had to restate "you may call these tools, in this mode" would be
a second copy of the tool list, and it would drift the first time a tool was added or a
mode's ladder changed. Keeping the mode instruction and the tool block generated also means
the persona cannot claim a capability the turn does not have — a role that says "you may
delegate" is overridden by a child's turn, where `run_subagent` is not in the tools at all.

Only the persona line is replaced. The role body is inserted where the opener was, so the
header block reads `${rolePersona}\n${chatModePersona[mode]}`, and an empty or missing role
means `builtInPersona`.

### 3. Lifetime: read per request, never frozen

The frozen zone (`frozenAiInstructions`) exists so the prefix cache survives a turn, and it
is rebuilt only at compaction. A role is deliberately **outside** it:

- `_rolePersonaOf(roleName)` reads the file on every request (`convertToLLMMessageService`),
  so selecting a role in the middle of a thread changes the very next message's prompt.
- The selection is a field on the thread (`ThreadType.roleName`), written by
  `setThreadRole(threadId, roleName | undefined)`. `undefined` deletes the key, so a thread
  that never had a role is byte-identical to one written before this feature.
- No compaction is needed to apply a role, and none is spent on it. The cost is one small
  file read per request, and the persona string is stable across turns as long as the file
  is.

Why not freeze it: a role is the one prompt input a user is *expected* to change mid-chat.
Freezing it and rebuilding at compaction would make the picker feel broken — the answer to
"why is it still the old reviewer?" would be "compact the thread".

**Failure is the built-in persona.** A role whose file is missing, unreadable, or deleted
while selected yields `undefined` from `_rolePersonaOf`, and the header falls back to
`builtInPersona`. A failed read never fails the turn, and never sends a half-read persona.
The counterpart is that the fallback is silent: the picker still shows the deleted name
(§5).

### 4. Where the user picks it

`ChatRoleDropdown` (`react/src/sidebar-tsx/SidebarChat.tsx`), in the Chat composer only, in
the row after the chat-mode and permission dropdowns:

- options are `['', ...roles]`, where `''` is labelled **"Default role"** and its detail is
  "The built-in persona"; every other entry shows the role's `description` when it has one;
- choosing `''` calls `setThreadRole(id, undefined)`;
- the list is re-read from `getAvailableRoles()` whenever the menu opens, because roles are
  files and nothing watches them — opening the picker is the moment a fresh list is
  expected. A thread switch also refreshes it;
- Quick Edit and the inline Ctrl+K surface have no picker, so those threads always run the
  built-in persona.

No settings key is involved. The selection is thread state, like `chatMode`, and it travels
with the thread.

### 5. Known gaps

- A role deleted while selected keeps its name in the closed picker and silently falls back
  to `builtInPersona` on the next request. The menu no longer lists it, so the entry cannot
  be re-chosen — but the control lies until the user picks something else.
- `extends` and `chat-modes` are not implemented (§1).
- A role cannot set a model, a reasoning level, or a tool allowlist. Routing by model and
  effort is the spawn call's job (§6), and a per-role default would be a capability
  declaration, which is what this feature deliberately is not.

### 6. Delegation

A parent routes a child's role and reasoning level through `run_subagent`, and the catalogue
of what exists is in its prompt.

```ts
'run_subagent': {
	alias: string
	task: string
	model?: string              // one of the configured models, as "provider/model"
	reasoning_effort?: string   // one of the levels that model exposes
	role?: string               // a role name from .void/roles (workspace shadows home)
}
```

- **The new arguments are refused, never dropped**, for the reason `model` already was: a
  parent routing a sweep to a cheap tier at low effort must not get a child that ran at the
  default effort while the spawn reported success. The refusal names what exists —
  `role "x" is not defined, so the subagent was not started. Available roles: …` and
  `"<provider>/<model>" has no reasoning levels; … Available: …`.
- **A child with no role named inherits its parent's `roleName`**, so a fan-out of one job
  sounds like the conversation that started it. It is the role name that is inherited, not
  the persona text: the child reads the same file per request.
- **The level is stored on the child thread** (`modelSelectionOptionsOverride`, a
  `ThreadType` field) and merged in the send path when a send carries no override of its
  own, so a continued child keeps the level it was spawned with.
- **The catalogue** is `formatDelegationOptions` (`common/delegationOptions.ts`): every
  configured, non-hidden model as `provider/model`, the reasoning levels its capabilities
  expose (or an explicit "no reasoning levels: do not pass `reasoning_effort` for it"), the
  chat's current model marked, and every role with its description. It is **sorted** so an
  unchanged configuration renders byte-identically — it lands in a system message the prefix
  cache keys on. It is appended only where `run_subagent` exists
  (`isToolAvailableInChatMode('run_subagent', chatMode)`, i.e. `orchestrator`), because a
  child one rung down cannot delegate and would be told about options it cannot use.

The models come from the same settings and capability lookup the chat's own model dropdown
reads, so the two lists cannot drift.

## Non-goals

- **A capability system.** A role cannot add or remove tools, narrow permissions, change the
  model, or set a budget. `multiagent-assistant.md` §1 rejects agent definition files for
  two reasons — a declaration is staler than the task, and reduced capability makes the work
  impossible rather than safer — and neither applies to a persona that grants nothing.
- **A role library.** Nothing ships a default set; `.void/roles` is where a user writes
  one.
- **Role-scoped knowledge.** That is what skills are for, and the two are independent: a
  reviewer role can load a `code-review` skill.

## Files

| File | What |
|---|---|
| `common/skills.ts` | `parseSkillFrontmatter`, `skillNameFromEntry`, `skillBodyOf` — shared with skills |
| `browser/tools/skillDiscovery.ts` | `discoverRoles`, `findRoleByName` — the `roles` root of the same walk |
| `common/prompt/prompts.ts` | `chat_systemMessage({ rolePersona })`, `builtInPersona` fallback |
| `browser/convertToLLMMessageService.ts` | `listRoles`, `_rolePersonaOf`, `_delegationModelOptions` |
| `browser/chatThreadService.ts` | `ThreadType.roleName`, `setThreadRole`, `getAvailableRoles`, child inheritance in `startSubagent`, `modelSelectionOptionsOverride` merge in the send path |
| `browser/tools/runSubagent.tool.ts` | `role` / `reasoning_effort` params and their refusals |
| `common/delegationOptions.ts` | the catalogue |
| `react/src/sidebar-tsx/SidebarChat.tsx` | `ChatRoleDropdown` |

## Tests

- `src/vs/workbench/contrib/void/common/test/delegationOptions.test.ts` — rendering, the
  no-levels sentence, the current-model mark, ordering, both empty cases, determinism.
- `test/void/roles.test.mjs` — the built-in persona with roles on disk and none selected
  (control), a mid-thread switch that replaces the persona while the mechanics and tool
  surface survive and frontmatter does not leak in, and the picker end to end: "Default
  role" at rest, the menu listing every role, a choice that persists on the thread, and the
  next request carrying that role's marker.
- `test/void/subagent-options.test.mjs` — a child spawned with a role is sent that persona
  (identified by `chatMode: 'agent'`), an unknown role and an impossible level are refused
  with the list of what exists and no child is created, and the catalogue is present in an
  orchestrator's prompt while absent from a child's.
