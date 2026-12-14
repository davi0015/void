import { Disposable } from '../../../../base/common/lifecycle.js';
import { deepClone } from '../../../../base/common/objects.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { registerSingleton, InstantiationType } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js'
import { IPathService } from '../../../services/path/common/pathService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ChatMessage, CompactionInfo } from '../common/chatThreadServiceTypes.js';
import { getIsReasoningEnabledState, getReservedOutputTokenSpace, getModelCapabilities } from '../common/modelCapabilities.js';
import { snapToLegalBoundary } from '../common/compactionBoundary.js';
import { formatDelegationOptions, type DelegationModelOption } from '../common/delegationOptions.js';
import { isToolAvailableInChatMode } from '../common/toolsServiceTypes.js';
import { formatSkillsIndex, skillBodyOf } from '../common/skills.js';
import { discoverRoles, discoverSkills, findRoleByName } from './tools/skillDiscovery.js';
import { reParsedToolXMLString, chat_systemMessage, chat_volatileContext, type VolatileSubagent } from '../common/prompt/prompts.js';
import { scratchRootUri } from '../common/scratchPad.js';
import { availableTools } from './tools/toolRegistry.js';
import { AnthropicLLMChatMessage, AnthropicReasoning, GeminiLLMChatMessage, LLMChatMessage, LLMFIMMessage, OpenAILLMChatMessage, RawToolParamsObj, ResponsesReasoningRef } from '../common/sendLLMMessageTypes.js';
import { IVoidSettingsService } from '../common/voidSettingsService.js';
import { ChatMode, FeatureName, ModelSelection, ProviderName } from '../common/voidSettingsTypes.js';
import { IDirectoryStrService } from '../common/directoryStrService.js';
import { ITerminalToolService } from './terminalToolService.js';
import { IVoidModelService } from '../common/voidModelService.js';
import { URI } from '../../../../base/common/uri.js';
import { EndOfLinePreference } from '../../../../editor/common/model.js';
import { levelOfChatMode, ToolName } from '../common/toolsServiceTypes.js';
import { ITerminalProfileService } from '../../terminal/common/terminal.js';
import { timeout } from '../../../../base/common/async.js';
import { IMCPService } from '../common/mcpService.js';
import { IRequestTelemetryService } from './requestTelemetryService.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { stringHash } from '../../../../base/common/hash.js';



export type ImageAttachment = {
	base64: string;
	mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
}

type SimpleLLMMessage = {
	role: 'tool';
	content: string;
	id: string;
	name: ToolName;
	rawParams: RawToolParamsObj;
	// Original serialized arguments string from the model's tool call (OpenAI-compat
	// only). When present, used verbatim on replay to keep the provider's prefix cache
	// matching across turns. Falls back to JSON.stringify(rawParams) when absent.
	rawParamsStr?: string;
	// True when the tool call failed (tool_error, invalid_params, rejected).
	// Used to set `is_error` on Anthropic tool_result blocks and to prefix
	// error content for OpenAI/XML formats so the model clearly recognises failures.
	isError?: boolean;
} | {
	role: 'user';
	content: string;
	images?: ImageAttachment[];
} | {
	role: 'assistant';
	content: string;
	anthropicReasoning: AnthropicReasoning[] | null;
	// Plain-text reasoning captured during the assistant turn (DeepSeek V4's
	// `reasoning_content`, OpenRouter's `reasoning`, etc.). Carried through
	// here so OpenAI-compat providers that require replay on tool-call turns
	// (DeepSeek V4 — see note-deepseek.md §5) can emit it on the wire.
	// Optional for backward-compat with chat history persisted before this
	// field existed (treated as "no reasoning was captured").
	reasoningContent?: string;
	// Opaque Responses API reasoning payload (see ResponsesReasoningRef).
	// Threaded through to the OpenAI assistant message for responses
	// backends; every other send path ignores it.
	responsesReasoning?: ResponsesReasoningRef | null;
}



// Fallback chars-per-token ratio when we have no calibration data yet (first
// request against a new model, or right after startup). Kept intentionally
// pessimistic at 4 so that size-based decisions err on the side of "assume
// worse density than reality" — we'd rather compact/trim a bit too early than
// overflow the context window.
const CHARS_PER_TOKEN = 4


// Calibration policy — `ConvertToLLMMessageService` observes the provider's
// reported `inputTokens` after each request and derives an actual chars/token
// ratio from what we sent. Consumers (Perf 2 compaction gate, emergency trim,
// CompactionInfo.savedTokens) read the calibrated ratio instead of the
// hardcoded 4 so their math matches the real tokenizer for the active model.
//
// EMA smoothing prevents a single atypical request (e.g. lots of JSON vs. lots
// of code) from yanking the ratio around. Clamp bounds are a defensive guard
// against garbage inputs — no real tokenizer produces ratios outside [2, 8].
const CALIBRATION_POLICY = {
	emaAlpha: 0.3,      // weight of new observation; 1.0 = replace, 0.0 = ignore
	minRatio: 2,        // clamp lower bound (very dense: CJK, base64, minified code)
	maxRatio: 8,        // clamp upper bound (very sparse: ASCII with lots of whitespace)
} as const


// ======================================================================================
// Perf 2 — Light-tier history compaction
// ======================================================================================
//
// Bodies of old data-fetching tool results (read_file / grep / ls_dir / run_command / …)
// are the single biggest source of request bloat in long agent threads. We trim those
// bodies in-place on the outgoing simple-message array *before* provider-specific
// conversion runs — keeping the tool_call envelope intact (so tool_call_id linking
// stays valid on replay) but replacing the big middle with a short header + first/last
// slice so the model can still orient without carrying full file contents forward.
//
// Design notes:
//   - Only applied to the chat flow (`prepareLLMChatMessages`), not to `prepareLLMSimpleMessages`
//     (autocomplete / apply / rewrite) which don't accumulate tool-call history.
//   - Never mutates the stored on-disk `ChatMessage[]` — operates on the in-memory
//     SimpleLLMMessage[] copy; the UI always shows the original content.
//   - Write-side tools (edit_file / rewrite_file / create / delete) are NOT trimmed:
//     their results are small event records, and they're important for continuity.
//   - MCP tools are NOT trimmed (unknown semantics; safer to leave alone until we have
//     per-server whitelisting).
//   - Two-trigger design:
//       Gate 0 (size): skip entirely on small requests — the cache-break cost from
//       trimming isn't worth it until the request is large enough that request-size
//       reduction actually matters. Tied to `contextWindow * sizeTriggerRatio`.
//       Gate 1 (structural): compute a protection boundary as the larger of
//       "last N user turns" and "last N messages". The message-count fallback is
//       critical for agent-mode threads (single user message, long tool burst)
//       where user-turn protection alone would protect nothing.
//
// See the Perf 2 entry in docs/note.md for the full rationale and deferred Heavy-tier plan.

const TRIMMABLE_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
	'read_file',
	'ls_dir',
	'get_dir_tree',
	'search_pathnames_only',
	'search_for_files',
	'search_in_file',
	'read_lint_errors',
	'run_command',
	'run_persistent_command',
])

const COMPACTION_POLICY = {
	// --- When compaction runs at all -----------------------------------------------
	// Size gate — skip compaction entirely on small/medium requests. Expressed as a
	// fraction of the model's context window (converted to chars via CHARS_PER_TOKEN).
	// Rationale: trimming breaks the provider's prefix cache at the trim point, so on
	// short threads where the cache is working well and we're nowhere near the cliff,
	// the rebuild cost outweighs the token savings. Only pay that cost once the thread
	// is big enough that reducing request size actually matters. 0.5 == "kick in once
	// roughly half the context is used" — stays well clear of MiniMax's 160k cache
	// cliff on a ~250k model while preserving the common-case fast path on short chats.
	sizeTriggerRatio: 0.5,

	// --- Protection zone (what we keep full-fidelity) ------------------------------
	// Two independent protections; the larger (more inclusive) one wins. Combined,
	// they correctly handle both chat-heavy threads (many user turns) AND agent-mode
	// threads (a single user message followed by long tool bursts).
	//
	//   protectRecentTurns    — last N user-message boundaries; the "conversation"
	//                           working memory on chat-style threads.
	//   protectLastMessages   — last N total messages regardless of role; the
	//                           "in-progress agent burst" safety net. Critical for
	//                           single-user agent flows where `protectRecentTurns`
	//                           alone would leave the entire history trimmable.
	protectRecentTurns: 5,
	protectLastMessages: 30,

	// --- Trim shape (per message) --------------------------------------------------
	// When a tool body is trimmed, keep this many lines from the start (imports /
	// top-of-file context) and the end (exports / last-modified region). Tuned so
	// a typical source file still gives the model enough shape to orient.
	keepFirstLines: 30,
	keepLastLines: 10,

	// --- Per-message eligibility ---------------------------------------------------
	// Don't bother trimming bodies smaller than BOTH thresholds — the saved tokens
	// don't justify the extra bytes the marker itself costs. These gates keep short
	// `ls_dir`, single-line `grep`, and tiny file reads fully intact.
	minBodyLinesToTrim: 60,
	minBodyCharsToTrim: 2_000,
} as const

// Pick a short, model-useful label for the trim header (e.g. `read_file src/foo.ts`).
// Falls back to just the tool name when no obvious identifying param exists.
const _labelForTrimHeader = (toolName: string, rawParams: RawToolParamsObj | undefined): string => {
	if (!rawParams) return toolName
	const rp = rawParams as { [k: string]: unknown }
	const candidate =
		(typeof rp.uri === 'string' && rp.uri) ||
		(typeof rp.path === 'string' && rp.path) ||
		(typeof rp.pattern === 'string' && rp.pattern) ||
		(typeof rp.query === 'string' && rp.query) ||
		(typeof rp.command === 'string' && rp.command) ||
		''
	return candidate ? `${toolName} ${candidate}` : toolName
}

// Total content-char count for the request, used by the size gate.
const _totalContentChars = (messages: SimpleLLMMessage[]): number => {
	let total = 0
	for (const m of messages) total += m.content?.length ?? 0
	return total
}

// Protection boundary: any message at index < boundary is trim-eligible (subject to
// role/name/size checks); any message at index >= boundary is kept full-fidelity.
// We compute two boundaries and return the MORE trim-eligible (larger index) one,
// so both chat-style and agent-style threads are protected correctly.
const _computeProtectionBoundary = (messages: SimpleLLMMessage[]): number => {
	// 1) "Last N user turns" — walk back from the end, stop once we've seen N user
	//    messages; the index of the N-th is the user-turn boundary.
	let userCount = 0
	let userTurnBoundary = 0
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === 'user') {
			userCount++
			if (userCount >= COMPACTION_POLICY.protectRecentTurns) {
				userTurnBoundary = i
				break
			}
		}
	}
	// Fewer than N user messages in the whole thread → fallback to 0 (no user-turn
	// protection) and let the message-count policy below carry the weight. This is
	// the case that was silently broken before: single-user agent-mode threads.
	if (userCount < COMPACTION_POLICY.protectRecentTurns) userTurnBoundary = 0

	// 2) "Last N messages" — simple index-based protection. Critical for single-user
	//    agent bursts where the user-turn policy alone would protect nothing.
	const messageCountBoundary = Math.max(0, messages.length - COMPACTION_POLICY.protectLastMessages)

	// Take the LARGER (more trim-eligible) — whichever policy wants to protect less
	// of the tail is the binding one for this request.
	return Math.max(userTurnBoundary, messageCountBoundary)
}

// Returns a new message array with old, trimmable tool bodies replaced by a short
// trim marker, plus a summary of what was done (surfaced in the TokenUsageRing
// tooltip so the user has visibility into when/why requests shrunk).
// Pure function — does not mutate the input. `info === null` means no compaction
// happened this request (size gate not met, or no trim-eligible messages).
//
// Off by default, and only reached with `force` when the agent loop has rebuilt
// a request the provider already rejected for size — see `overflowRelief` in
// `prepareLLMChatMessages`.
const _compactToolResultsForRequest = (
	messages: SimpleLLMMessage[],
	{ contextWindow, charsPerToken, priorContentTokens, force }: { contextWindow: number, charsPerToken: number, priorContentTokens?: number, force?: boolean },
): { messages: SimpleLLMMessage[], info: CompactionInfo | null } => {
	// Gate 0 — size-based. Don't trim anything on small requests; the cache break
	// cost would outweigh the savings. Reasoned in tokens (not chars) so the
	// threshold means the same thing across models with different tokenizers.
	//
	// Estimate current-request tokens as the max of:
	//   (a) `priorContentTokens` = the previous request's `inputTokens + outputTokens`
	//       — the provider's exact tokenizer output for everything that was in
	//       play at the end of the last request. Every one of those tokens is
	//       also in THIS request's input (append-only history within a turn).
	//   (b) `totalChars / calibratedRatio` — ratio-based estimate over the full
	//       current message array, which *does* cover the delta (new tool
	//       results, new user message) that (a) doesn't know about.
	//
	// Max is the safe compromise: in the common agent-loop case where the delta
	// is small, (a) wins and we use exact numbers; when a big new tool result
	// lands, (b)'s estimate exceeds (a) and covers the jump; on a model switch
	// (a) is stale from a different tokenizer — larger-of-two is still the safer
	// (over-trim, not under-trim) side.
	const totalChars = _totalContentChars(messages)
	const estimatedTokens = Math.max(priorContentTokens ?? 0, totalChars / charsPerToken)
	const sizeTriggerTokens = contextWindow * COMPACTION_POLICY.sizeTriggerRatio
	// `force` skips Gate 0, and is only ever set for a request the provider has
	// already rejected for exceeding the context window. The gate exists to
	// protect a working prefix cache, and a rejected request has none: the
	// estimate that would have to clear the gate is the very estimate that just
	// proved too low. The protection boundary and the per-message thresholds
	// below still apply, so the recent tail stays full-fidelity either way.
	if (!force && estimatedTokens < sizeTriggerTokens) return { messages, info: null }

	// Gate 1 — structural. Compute the protection boundary (larger of the two
	// policies, see `_computeProtectionBoundary`). If nothing sits before the
	// boundary, there's nothing to trim.
	const boundaryIdx = _computeProtectionBoundary(messages)
	if (boundaryIdx <= 0) return { messages, info: null }

	let trimmedCount = 0
	let savedChars = 0
	const out = messages.map((m, idx): SimpleLLMMessage => {
		if (idx >= boundaryIdx) return m
		// IMPORTANT for DeepSeek thinking + tools: this stage trims tool-RESULT bodies
		// only — assistant messages (and their `reasoningContent`) flow through
		// untouched, so the §5 replay constraint (every prior assistant's
		// reasoning_content must round-trip) stays satisfied. If a future tier ever
		// DROPS historical messages (not just trims content), it MUST drop the
		// tool-call assistant + its `tool` followers as a unit — orphaning the tool
		// messages alone would break tool_call_id linking AND lose reasoning_content,
		// both of which are 400-triggers on DeepSeek V4. See note-deepseek.md §5.
		if (m.role !== 'tool') return m
		if (!TRIMMABLE_TOOL_NAMES.has(m.name)) return m
		const body = m.content
		if (!body) return m

		const lines = body.split('\n')
		if (lines.length < COMPACTION_POLICY.minBodyLinesToTrim && body.length < COMPACTION_POLICY.minBodyCharsToTrim) return m

		const head = lines.slice(0, COMPACTION_POLICY.keepFirstLines).join('\n')
		const tail = lines.slice(-COMPACTION_POLICY.keepLastLines).join('\n')
		const label = _labelForTrimHeader(m.name, m.rawParams)
		const newContent = `[trimmed — ${label}, originally ${lines.length} lines / ${body.length} chars. Re-run the tool if you need the full content.]
First ${COMPACTION_POLICY.keepFirstLines} lines:
${head}
... (content trimmed) ...
Last ${COMPACTION_POLICY.keepLastLines} lines:
${tail}`
		trimmedCount++
		savedChars += body.length - newContent.length
		return { ...m, content: newContent }
	})

	if (trimmedCount === 0) return { messages, info: null }

	const savedTokens = Math.round(savedChars / charsPerToken)

	// Best-effort diagnostics so the user can see compaction firing in the dev console
	// when they're tuning thresholds. Uses the same calibrated ratio that the
	// CompactionInfo reports, so log and tooltip numbers match.
	try {
		console.log(`[void compaction] trimmed ${trimmedCount} stale tool result(s); saved ~${savedChars.toLocaleString()} chars (~${savedTokens.toLocaleString()} tokens @ ${charsPerToken.toFixed(2)} chars/tok); boundary=${boundaryIdx}/${messages.length}`)
	} catch { }

	return { messages: out, info: { trimmedCount, savedChars, savedTokens } }
}
void _compactToolResultsForRequest




// convert messages as if about to send to openai
/*
reference - https://platform.openai.com/docs/guides/function-calling#function-calling-steps
openai MESSAGE (role=assistant):
"tool_calls":[{
	"type": "function",
	"id": "call_12345xyz",
	"function": {
	"name": "get_weather",
	"arguments": "{\"latitude\":48.8566,\"longitude\":2.3522}"
}]

openai RESPONSE (role=user):
{   "role": "tool",
	"tool_call_id": tool_call.id,
	"content": str(result)    }

also see
openai on prompting - https://platform.openai.com/docs/guides/reasoning#advice-on-prompting
openai on developer system message - https://cdn.openai.com/spec/model-spec-2024-05-08.html#follow-the-chain-of-command
*/


const prepareMessages_openai_tools = (
	messages: SimpleLLMMessage[],
	supportsOAICompatReasoningContent: boolean,
): AnthropicOrOpenAILLMMessage[] => {

	const newMessages: OpenAILLMChatMessage[] = [];

	for (let i = 0; i < messages.length; i += 1) {
		const currMsg = messages[i]

		if (currMsg.role === 'assistant') {
			// Push a fresh shape (don't carry SimpleLLMMessage-only fields like
			// `anthropicReasoning` onto the wire). `tool_calls` is added later in
			// the tool-walk below if this assistant called any tools.
			const out: OpenAILLMChatMessage & { role: 'assistant' } = {
				role: 'assistant',
				content: currMsg.content,
			}
			if (supportsOAICompatReasoningContent && currMsg.reasoningContent !== undefined) {
				// DeepSeek V4 thinking mode: replay reasoning_content on EVERY
				// prior assistant turn. Required by their API — omitting it causes 400.
				// For other providers using separate_reasoning=false, reasoning
				// is already embedded in content as <think> tags by the server,
				// so it naturally round-trips without this field.
				out.reasoning_content = currMsg.reasoningContent
			}
			if (currMsg.responsesReasoning) {
				// Responses API backends: the translator replays this as a
				// `reasoning` input item next turn. Every other send path
				// ignores the field.
				out.responsesReasoning = currMsg.responsesReasoning
			}
			newMessages.push(out)
			continue
		}

		if (currMsg.role === 'user') {
			if (currMsg.images && currMsg.images.length > 0) {
				const parts: ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[] = [
					{ type: 'text', text: currMsg.content },
					...currMsg.images.map(img => ({
						type: 'image_url' as const,
						image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
					})),
				]
				newMessages.push({ role: 'user', content: parts })
			} else {
				newMessages.push({ role: 'user', content: currMsg.content })
			}
			continue
		}

		if (currMsg.role !== 'tool') {
			newMessages.push(currMsg as any)
			continue
		}

		// Walk back through newMessages to find the assistant that called this tool. For a
		// solo tool this is always the immediately-prior message; for a batched response
		// (N parallel tool calls) we need to append to the same assistant across N tool
		// messages — the previous implementation overwrote tool_calls each time and only
		// the LAST tool in a batch survived, corrupting replay bytes + the provider's cache.
		let assistantIdx = -1
		for (let j = newMessages.length - 1; j >= 0; j--) {
			const m = newMessages[j]
			if (m.role === 'assistant') { assistantIdx = j; break }
			// Stop at any non-tool, non-assistant message (should never happen since we only
			// push assistant/tool/user through here in order, but keep the safety rail).
			if (m.role !== 'tool') break
		}
		if (assistantIdx >= 0) {
			const asstMsg = newMessages[assistantIdx] as OpenAILLMChatMessage & { role: 'assistant' }
			// Prefer the model's original serialized argument string when we have it
			// (OpenAI-compatible providers expose it in the streaming delta). Sending
			// byte-identical bytes back preserves the provider's prefix cache past the
			// tool call. Fall back to re-serializing when the raw string is unavailable
			// (e.g. conversations from before this field existed, or non-OpenAI provenance).
			const newCall = {
				type: 'function' as const,
				id: currMsg.id,
				function: {
					name: currMsg.name,
					arguments: currMsg.rawParamsStr ?? JSON.stringify(currMsg.rawParams)
				}
			}
			asstMsg.tool_calls = [...(asstMsg.tool_calls ?? []), newCall]
		}

		// add the tool — prefix errors so the model can distinguish them from success
		newMessages.push({
			role: 'tool',
			tool_call_id: currMsg.id,
			content: currMsg.isError ? `[TOOL ERROR]\n${currMsg.content}` : currMsg.content,
		})
	}
	return newMessages

}



// convert messages as if about to send to anthropic
/*
https://docs.anthropic.com/en/docs/build-with-claude/tool-use#tool-use-examples
anthropic MESSAGE (role=assistant):
"content": [{
	"type": "text",
	"text": "<thinking>I need to call the get_weather function, and the user wants SF, which is likely San Francisco, CA.</thinking>"
}, {
	"type": "tool_use",
	"id": "toolu_01A09q90qw90lq917835lq9",
	"name": "get_weather",
	"input": { "location": "San Francisco, CA", "unit": "celsius" }
}]
anthropic RESPONSE (role=user):
"content": [{
	"type": "tool_result",
	"tool_use_id": "toolu_01A09q90qw90lq917835lq9",
	"content": "15 degrees"
}]


Converts:
assistant: ...content
tool: (id, name, params)
->
assistant: ...content, call(name, id, params)
user: ...content, result(id, content)
*/

type AnthropicOrOpenAILLMMessage = AnthropicLLMChatMessage | OpenAILLMChatMessage

const prepareMessages_anthropic_tools = (messages: SimpleLLMMessage[], supportsAnthropicReasoning: boolean): AnthropicOrOpenAILLMMessage[] => {
	const newMessages: (AnthropicLLMChatMessage | (SimpleLLMMessage & { role: 'tool' }))[] = messages;

	for (let i = 0; i < messages.length; i += 1) {
		const currMsg = messages[i]

		// add anthropic reasoning
		if (currMsg.role === 'assistant') {
			if (currMsg.anthropicReasoning && supportsAnthropicReasoning) {
				const content = currMsg.content
				newMessages[i] = {
					role: 'assistant',
					content: content ? [...currMsg.anthropicReasoning, { type: 'text' as const, text: content }] : currMsg.anthropicReasoning
				}
			}
			else {
				newMessages[i] = {
					role: 'assistant',
					content: currMsg.content,
					// strip away anthropicReasoning
				}
			}
			continue
		}

		if (currMsg.role === 'user') {
			newMessages[i] = {
				role: 'user',
				content: currMsg.content,
			}
			continue
		}

		if (currMsg.role === 'tool') {
			// Walk back to the assistant that owned this tool call. For a batched turn
			// (multiple parallel tool calls on one assistant), each tool message appends
			// its own `tool_use` block to the same assistant's content array, and Anthropic
			// sees the full batch as one assistant turn. Previously only the first tool
			// was attached (prevMsg check) and the rest silently orphaned, which made
			// replay of batched turns fail validation.
			let assistantIdx = -1
			for (let j = i - 1; j >= 0; j--) {
				const m = newMessages[j]
				if (!m) continue
				if (m.role === 'assistant') { assistantIdx = j; break }
				// Skip over previously-converted tool rows (now user messages with tool_result);
				// anything else means we walked past the batch boundary.
				if (m.role !== 'user') break
				const isToolResultUser = Array.isArray(m.content) && m.content.some(c => c.type === 'tool_result')
				if (!isToolResultUser) break
			}
			if (assistantIdx >= 0) {
				const asstMsg = newMessages[assistantIdx] as AnthropicLLMChatMessage & { role: 'assistant' }
				if (typeof asstMsg.content === 'string') asstMsg.content = [{ type: 'text', text: asstMsg.content }]
				asstMsg.content.push({ type: 'tool_use', id: currMsg.id, name: currMsg.name, input: currMsg.rawParams })
			}

			const toolResult: { type: 'tool_result', tool_use_id: string, content: string, is_error?: boolean } = { type: 'tool_result', tool_use_id: currMsg.id, content: currMsg.content }
			if (currMsg.isError) toolResult.is_error = true

			newMessages[i] = {
				role: 'user',
				content: [toolResult]
			}
			continue
		}

	}

	// we just removed the tools
	return newMessages as AnthropicLLMChatMessage[]
}


const prepareMessages_XML_tools = (messages: SimpleLLMMessage[], supportsAnthropicReasoning: boolean): AnthropicOrOpenAILLMMessage[] => {

	const llmChatMessages: AnthropicOrOpenAILLMMessage[] = [];
	for (let i = 0; i < messages.length; i += 1) {

		const c = messages[i]
		const next = 0 <= i + 1 && i + 1 <= messages.length - 1 ? messages[i + 1] : null

		if (c.role === 'assistant') {
			// Re-serialize every consecutive tool message after this assistant as XML and
			// concatenate them back onto the assistant content. Multi-tool batches may land
			// in history (e.g. if the user switches from a native-tool-calling model into a
			// grammar-based one); only appending `next` would lose tool calls 2..N.
			let content: AnthropicOrOpenAILLMMessage['content'] = c.content
			for (let k = i + 1; k < messages.length; k++) {
				const followUp = messages[k]
				if (followUp.role !== 'tool') break
				content = `${content}\n\n${reParsedToolXMLString(followUp.name, followUp.rawParams)}`
			}
			// For backward compatibility of the void-format assumption we keep `next` only
			// reference intact below (it's still used by the batch-rebuild loop at the
			// tool-result step).
			void next

			// anthropic reasoning
			if (c.anthropicReasoning && supportsAnthropicReasoning) {
				content = content ? [...c.anthropicReasoning, { type: 'text' as const, text: content }] : c.anthropicReasoning
			}
			llmChatMessages.push({
				role: 'assistant',
				content
			})
		}
		// add user or tool to the previous user message
		else if (c.role === 'user' || c.role === 'tool') {
			if (c.role === 'tool') {
				const errorAttr = c.isError ? ' is_error="true"' : ''
				c.content = `<${c.name}_result${errorAttr}>\n${c.content}\n</${c.name}_result>`
			}

			if (llmChatMessages.length === 0 || llmChatMessages[llmChatMessages.length - 1].role !== 'user')
				llmChatMessages.push({
					role: 'user',
					content: c.content
				})
			else
				llmChatMessages[llmChatMessages.length - 1].content += '\n\n' + c.content
		}
	}
	return llmChatMessages
}


// --- CHAT ---

const prepareOpenAIOrAnthropicMessages = ({
	messages: messages_,
	systemMessage,
	aiInstructions,
	supportsSystemMessage,
	specialToolFormat,
	supportsAnthropicReasoning,
	contextWindow,
	reservedOutputTokenSpace,
	charsPerToken,
	priorContentTokens,
	replayReasoningInHistory,
	providerName,
}: {
	messages: SimpleLLMMessage[],
	systemMessage: string,
	aiInstructions: string,
	supportsSystemMessage: false | 'system-role' | 'developer-role' | 'separated',
	specialToolFormat: 'openai-style' | 'anthropic-style' | undefined,
	supportsAnthropicReasoning: boolean,
	contextWindow: number,
	reservedOutputTokenSpace: number | null | undefined,
	charsPerToken: number,
	priorContentTokens?: number,
	replayReasoningInHistory?: boolean,
	providerName?: ProviderName,
}): {
	messages: AnthropicOrOpenAILLMMessage[],
	separateSystemMessage: string | undefined,
	// Populated only when the emergency trim loop actually truncated one or more
	// messages, which nothing does today: the trim below is disabled, and the
	// Light tier no longer runs ahead of a request either — it runs only under
	// `overflowRelief`, on a request the provider has already rejected. Consumed
	// by `prepareLLMChatMessages` and merged into the returned `CompactionInfo`
	// so the tooltip can surface a dedicated "Emergency trim: …" line.
	// `undefined` when the destructive path didn't run, distinct from
	// `{…count:0}` for cheaper caller checks.
	emergencyInfo?: { emergencyTrimmedCount: number, emergencySavedChars: number, emergencySavedTokens: number },
} => {

	reservedOutputTokenSpace = reservedOutputTokenSpace ?? 4_096
	let messages: (SimpleLLMMessage | { role: 'system', content: string })[] = deepClone(messages_)

	// ================ system message ================
	// A COMPLETE HACK: last message is system message for context purposes

	const sysMsgParts: string[] = []
	if (aiInstructions) sysMsgParts.push(`GUIDELINES (from the user's .voidrules file):\n${aiInstructions}`)
	if (systemMessage) sysMsgParts.push(systemMessage)
	const combinedSystemMessage = sysMsgParts.join('\n\n')

	messages.unshift({ role: 'system', content: combinedSystemMessage })

	// ================ trim ================
	messages = messages.map(m => ({ ...m, content: m.role !== 'tool' ? m.content.trim() : m.content }))

	// ================ fit into context ================
	// Emergency trim DISABLED — let the server reject if input exceeds context.
	// Silently truncating messages breaks prefix cache and loses context without
	// the user's knowledge. Better to let the request fail so the user can
	// manually compact or start a new thread.
	const emergencyTrimmedCount = 0
	const emergencySavedChars = 0
	const emergencySavedTokens = 0

	// ================ system message hack ================
	const newSysMsg = messages.shift()!.content


	// ================ tools and anthropicReasoning ================
	// SYSTEM MESSAGE HACK: we shifted (removed) the system message role, so now SimpleLLMMessage[] is valid

	let llmChatMessages: AnthropicOrOpenAILLMMessage[] = []
	if (!specialToolFormat) { // XML tool behavior
		llmChatMessages = prepareMessages_XML_tools(messages as SimpleLLMMessage[], supportsAnthropicReasoning)
	}
	else if (specialToolFormat === 'anthropic-style') {
		llmChatMessages = prepareMessages_anthropic_tools(messages as SimpleLLMMessage[], supportsAnthropicReasoning)
	}
	else if (specialToolFormat === 'openai-style') {
		llmChatMessages = prepareMessages_openai_tools(messages as SimpleLLMMessage[], !!replayReasoningInHistory)
	}
	const llmMessages = llmChatMessages


	// ================ system message add as first llmMessage ================

	let separateSystemMessageStr: string | undefined = undefined

	// if supports system message
	if (supportsSystemMessage) {
		if (supportsSystemMessage === 'separated')
			separateSystemMessageStr = newSysMsg
		else if (supportsSystemMessage === 'system-role')
			llmMessages.unshift({ role: 'system', content: newSysMsg }) // add new first message
		else if (supportsSystemMessage === 'developer-role')
			llmMessages.unshift({ role: 'developer', content: newSysMsg }) // add new first message
	}
	// if does not support system message
	else {
		const newFirstMessage = {
			role: 'user',
			content: `<SYSTEM_MESSAGE>\n${newSysMsg}\n</SYSTEM_MESSAGE>\n${llmMessages[0].content}`
		} as const
		llmMessages.splice(0, 1) // delete first message
		llmMessages.unshift(newFirstMessage) // add new first message
	}


	// ================ clean up empty content ================
	for (let i = 0; i < llmMessages.length; i += 1) {
		const currMsg: AnthropicOrOpenAILLMMessage = llmMessages[i]
		if (currMsg.role === 'tool') continue
		// Skip assistant messages that carry reasoning — the reasoning
		// is the meaningful payload, empty text content is fine.
		if (currMsg.role === 'assistant' && 'reasoning_content' in currMsg && currMsg.reasoning_content) continue

		if (typeof currMsg.content !== 'string') {
			// Remove empty text entries from content arrays
			currMsg.content = currMsg.content.filter(c => !(c.type === 'text' && !c.text)) as any
		}
	}

	// Return emergency info only when it actually fired so callers can cheaply
	// check `if (emergencyInfo)` rather than comparing zeros.
	const emergencyInfo = emergencyTrimmedCount > 0
		? { emergencyTrimmedCount, emergencySavedChars, emergencySavedTokens }
		: undefined

	return {
		messages: llmMessages,
		separateSystemMessage: separateSystemMessageStr,
		emergencyInfo,
	} as const
}




type GeminiUserPart = (GeminiLLMChatMessage & { role: 'user' })['parts'][0]
type GeminiModelPart = (GeminiLLMChatMessage & { role: 'model' })['parts'][0]
const prepareGeminiMessages = (messages: AnthropicLLMChatMessage[]) => {
	// Map tool_use id → tool name, populated as we encounter `tool_use` parts on
	// assistant turns. functionResponse entries later (on user turns) look their name up
	// by id so batched turns resolve each response to the correct call. Previously a
	// single `latestToolName` was tracked, which broke when one assistant emitted N
	// parallel tools: the Nth name won, and all earlier functionResponse parts were
	// mislabeled (Gemini rejects these with "function name mismatch").
	const toolNameById = new Map<string, ToolName>()
	const messages2: GeminiLLMChatMessage[] = messages.map((m): GeminiLLMChatMessage | null => {
		if (m.role === 'assistant') {
			if (typeof m.content === 'string') {
				return { role: 'model', parts: [{ text: m.content }] }
			}
			else {
				const parts: GeminiModelPart[] = m.content.map((c): GeminiModelPart | null => {
					if (c.type === 'text') {
						return { text: c.text }
					}
					else if (c.type === 'tool_use') {
						toolNameById.set(c.id, c.name)
						return { functionCall: { id: c.id, name: c.name, args: c.input } }
					}
					else return null
				}).filter(m => !!m)
				return { role: 'model', parts, }
			}
		}
		else if (m.role === 'user') {
			if (typeof m.content === 'string') {
				return { role: 'user', parts: [{ text: m.content }] } satisfies GeminiLLMChatMessage
			}
			else {
				const parts: GeminiUserPart[] = m.content.map((c): GeminiUserPart | null => {
					if (c.type === 'text') {
						return { text: c.text }
					}
					else if (c.type === 'tool_result') {
						const resolvedName = toolNameById.get(c.tool_use_id)
						if (!resolvedName) return null
						return { functionResponse: { id: c.tool_use_id, name: resolvedName, response: { output: c.content } } }
					}
					else return null
				}).filter(m => !!m)
				return { role: 'user', parts, }
			}

		}
		else return null
	}).filter(m => !!m)

	return messages2
}


const prepareMessages = (params: {
	messages: SimpleLLMMessage[],
	systemMessage: string,
	aiInstructions: string,
	supportsSystemMessage: false | 'system-role' | 'developer-role' | 'separated',
	specialToolFormat: 'openai-style' | 'anthropic-style' | 'gemini-style' | undefined,
	supportsAnthropicReasoning: boolean,
	contextWindow: number,
	reservedOutputTokenSpace: number | null | undefined,
	replayReasoningInHistory?: boolean,
	providerName: ProviderName,
	charsPerToken: number,
	priorContentTokens?: number,
}): {
	messages: LLMChatMessage[],
	separateSystemMessage: string | undefined,
	// Forwarded from `prepareOpenAIOrAnthropicMessages` so `prepareLLMChatMessages`
	// can merge emergency-trim counts into the returned CompactionInfo. Undefined
	// when emergency trim didn't fire (the common / expected case).
	emergencyInfo?: { emergencyTrimmedCount: number, emergencySavedChars: number, emergencySavedTokens: number },
} => {

	const specialFormat = params.specialToolFormat // this is just for ts stupidness

	// if need to convert to gemini style of messaes, do that (treat as anthropic style, then convert to gemini style)
	if (params.providerName === 'gemini' || specialFormat === 'gemini-style') {
		// Collect images from SimpleLLMMessage before the intermediate Anthropic
		// conversion, then strip them so prepareOpenAIOrAnthropicMessages doesn't
		// generate image_url content parts (which Gemini and text-only providers
		// don't understand). We re-inject them as Gemini inlineData below.
		const imagesByMsgIndex = new Map<number, ImageAttachment[]>()
		let userIdx = 0
		const messagesWithoutImages = params.messages.map(m => {
			if (m.role === 'user') {
				if (m.images && m.images.length > 0) imagesByMsgIndex.set(userIdx, m.images)
				userIdx++
				return { ...m, images: undefined }
			}
			return m
		})

		const res = prepareOpenAIOrAnthropicMessages({ ...params, messages: messagesWithoutImages, specialToolFormat: specialFormat === 'gemini-style' ? 'anthropic-style' : undefined })
		const messages = res.messages as AnthropicLLMChatMessage[]
		const messages2 = prepareGeminiMessages(messages)

		// Inject images into Gemini user messages
		if (imagesByMsgIndex.size > 0) {
			let geminiUserIdx = 0
			for (const m of messages2) {
				if (m.role === 'user') {
					const imgs = imagesByMsgIndex.get(geminiUserIdx)
					if (imgs) {
						for (const img of imgs) {
							m.parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } })
						}
					}
					geminiUserIdx++
				}
			}
		}
		return { messages: messages2, separateSystemMessage: res.separateSystemMessage, emergencyInfo: res.emergencyInfo }
	}

	return prepareOpenAIOrAnthropicMessages({ ...params, specialToolFormat: specialFormat })
}




export interface IConvertToLLMMessageService {
	readonly _serviceBrand: undefined;
	prepareLLMSimpleMessages: (opts: { simpleMessages: SimpleLLMMessage[], systemMessage: string, modelSelection: ModelSelection | null, featureName: FeatureName }) => { messages: LLMChatMessage[], separateSystemMessage: string | undefined }
	// prepareLLMChatMessages also returns `sentChars` — the character count we
	// measured on the final messages array — so the caller (chatThreadService)
	// can feed it back into `recordTokenUsageCalibration` once the provider
	// reports `inputTokens`, closing the calibration loop.
	//
	// `priorContentTokens` is the token count of everything that was in play at
	// the end of the *previous* request on this thread: `inputTokens` (what the
	// last request sent) + `outputTokens` (the assistant reply that was generated
	// and is now in history). Together they're the exact token count of the
	// conversation state at the moment the last request completed — every one of
	// those tokens is also in THIS request's input (history is append-only within
	// a turn). The only thing we're still estimating is the delta added since
	// (new tool results, new user message), which the chars/ratio floor covers.
	// Undefined on the first request of a thread.
	// `threadId` is optional only so existing callers compile — pass it whenever
	// you have it (chat agent loop always does) so the per-request telemetry log
	// can route the entry to the right thread file. `telemetryRequestId` in the
	// result is the rid the caller must echo back to `IRequestTelemetryService.logResponse`
	// so request and response lines can be paired during analysis.
	prepareLLMChatMessages: (opts: { chatMessages: ChatMessage[], chatMode: ChatMode, modelSelection: ModelSelection | null, priorContentTokens?: number, threadId?: string, pendingImageBytes?: Map<string, Uint8Array>, frozenAiInstructions?: string, roleName?: string, manualCompaction?: { summary: string, boundaryIdx: number }, overflowRelief?: boolean }) => Promise<{ messages: LLMChatMessage[], separateSystemMessage: string | undefined, compactionInfo: CompactionInfo | null, sentChars: number, telemetryRequestId?: string }>
	prepareFIMMessage(opts: { messages: LLMFIMMessage, }): { prefix: string, suffix: string, stopTokens: string[] }
	// Called by chat creation paths to snapshot runtime grounding (date, open files,
	// active URI, directory listing, terminal IDs) into a user message at storage time.
	// Turn 1 includes the full directory listing; subsequent turns include only a
	// compact diff of added/removed files (compared against prevDirectorySnapshot).
	// Returns the volatile string and the updated snapshot for the caller to persist.
	generateChatVolatileContext: (opts: { chatMode: ChatMode, includeDirectoryListing?: boolean, prevDirectorySnapshot?: string[], threadId?: string, children?: VolatileSubagent[], wakes?: string | null }) => Promise<{ volatile: string, directorySnapshot: string[] | undefined }>

	// Called by `chatThreadService` after each LLM response resolves with a
	// reported `inputTokens`. Updates the per-model chars/token ratio via EMA
	// so subsequent compaction and emergency-trim decisions use data from the
	// actual tokenizer instead of the hardcoded 4 fallback. Silently no-ops on
	// missing/invalid inputs so callers can pass what they have without
	// guarding every field.
	recordTokenUsageCalibration(opts: { providerName: string, modelName: string, sentChars: number, reportedInputTokens: number | undefined }): void
	getCharsPerToken(providerName: string, modelName: string): number

	// Returns the current combined `.voidrules` file content (all workspace
	// folders concatenated, `\n\n` separated). Reads fresh from disk on every
	// call — see `_getVoidRulesFileContentsFromDisk` for the rationale. Used
	// by chatThreadService for per-thread rule-change detection so a UI chip
	// can be rendered on user messages sent after a rule edit. The LLM
	// already receives current rules via the system message on every
	// request — this getter exists purely to drive the UI affordance.
	getCurrentVoidRulesContent(): Promise<string>

	// Returns globalAIInstructions + .voidrules combined. Used by
	// chatThreadService to freeze instructions on a thread's first send so
	// subsequent turns reuse the same prefix (keeps provider cache warm).
	// Every role a thread can select, workspace shadows global by name.
	listRoles(): Promise<{ name: string, description: string }[]>
	getCombinedAIInstructionsAsync(): Promise<string>
}

export const IConvertToLLMMessageService = createDecorator<IConvertToLLMMessageService>('ConvertToLLMMessageService');


class ConvertToLLMMessageService extends Disposable implements IConvertToLLMMessageService {
	_serviceBrand: undefined;

	// Calibrated chars/token ratio, keyed by `${providerName}:${modelName}`.
	// Populated by `recordTokenUsageCalibration`. Not persisted across reloads
	// (first request after startup uses the fallback 4; ratio converges within
	// 2-3 requests thanks to EMA weighting).
	private readonly _charsPerTokenByModel = new Map<string, number>()

	constructor(
		@IModelService private readonly modelService: IModelService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@ITerminalProfileService private readonly terminalProfileService: ITerminalProfileService,
		@IEditorService private readonly editorService: IEditorService,
		@IDirectoryStrService private readonly directoryStrService: IDirectoryStrService,
		@ITerminalToolService private readonly terminalToolService: ITerminalToolService,
		@IVoidSettingsService private readonly voidSettingsService: IVoidSettingsService,
		@IVoidModelService private readonly voidModelService: IVoidModelService,
		@IMCPService private readonly mcpService: IMCPService,
		@IFileService private readonly fileService: IFileService,
		@IRequestTelemetryService private readonly requestTelemetryService: IRequestTelemetryService,
		@IPathService private readonly pathService: IPathService,
	) {
		super()
	}

	private _calibrationKey(providerName: string, modelName: string): string {
		return `${providerName}:${modelName}`
	}

	// Returns the calibrated chars/token ratio for the given model, falling back
	// to the conservative `CHARS_PER_TOKEN` default if we haven't observed a
	// request against this model yet in the current session.
	private _getCharsPerToken(providerName: string, modelName: string): number {
		return this._charsPerTokenByModel.get(this._calibrationKey(providerName, modelName)) ?? CHARS_PER_TOKEN
	}

	getCharsPerToken: IConvertToLLMMessageService['getCharsPerToken'] = (providerName, modelName) => {
		return this._getCharsPerToken(providerName, modelName)
	}

	recordTokenUsageCalibration: IConvertToLLMMessageService['recordTokenUsageCalibration'] = ({ providerName, modelName, sentChars, reportedInputTokens }) => {
		// Defensive: skip garbage inputs. `reportedInputTokens` is optional upstream
		// (some providers don't send usage). Tiny `sentChars` (<1k) yields noisy
		// ratios — skip until we have meaningful data to average over.
		if (!reportedInputTokens || reportedInputTokens <= 0) return
		if (sentChars < 1_000) return

		const observed = sentChars / reportedInputTokens
		// Defensive clamp against outliers (compression bugs, encoding surprises,
		// provider double-counting). Real tokenizers sit in ~[2.5, 6].
		const clamped = Math.max(CALIBRATION_POLICY.minRatio, Math.min(CALIBRATION_POLICY.maxRatio, observed))

		const key = this._calibrationKey(providerName, modelName)
		const prev = this._charsPerTokenByModel.get(key)
		// First observation = adopt-as-is; subsequent observations blend with EMA.
		// Blending prevents a single outlier request (e.g. a turn dominated by
		// base64-encoded content) from permanently warping the ratio.
		const next = prev === undefined
			? clamped
			: CALIBRATION_POLICY.emaAlpha * clamped + (1 - CALIBRATION_POLICY.emaAlpha) * prev
		this._charsPerTokenByModel.set(key, next)

		// Dev diagnostic — helpful when debugging "why did compaction fire at
		// different sizes on different models". Low volume (one log per request).
		try {
			console.log(`[void calibration] ${key}: observed=${observed.toFixed(2)} (clamped=${clamped.toFixed(2)}) → ratio=${next.toFixed(2)} chars/token`)
		} catch { }
	}

	// Read .voidrules files fresh from disk on every call. Previously backed by a
	// cached ITextModel (initialized once at startup), which had two silent-failure
	// modes: (1) if `.voidrules` didn't exist at launch the model reference was
	// never created and creating the file later wouldn't re-init; (2) even with a
	// live model reference, external disk edits weren't always propagated to the
	// cached `model.getValue()` in practice. Direct file read is ~sub-ms for this
	// tiny file and eliminates both failure modes: editing `.voidrules` mid-session
	// is picked up by the very next request, no restart needed.
	//
	// Kept sync variant `_getVoidRulesFileContentsSync` below for `prepareLLMSimpleMessages`
	// (Fast Apply / Quick Edit / SCM) which is called from sync control flow —
	// retains prior cached-model behavior (no behavior change for those flows).
	private _lastLoggedRulesContent: string | undefined = undefined // for change-log only, not correctness
	private async _getVoidRulesFileContentsFromDisk(): Promise<string> {
		const workspaceFolders = this.workspaceContextService.getWorkspace().folders;
		const parts: string[] = [];
		for (const folder of workspaceFolders) {
			const uri = URI.joinPath(folder.uri, '.voidrules')
			try {
				if (!(await this.fileService.exists(uri))) continue
				const content = await this.fileService.readFile(uri)
				const text = content.value.toString()
				parts.push(workspaceFolders.length > 1 ? `[Rules for ${folder.name}/]:\n${text}` : text)
			} catch { /* unreadable — skip this folder */ }
		}
		const combined = parts.join('\n\n').trim()

		// Dev-visible rule logging (Option A). Silent when rules are empty; logs
		// char count on every read (for "were rules applied?"); logs a change
		// marker when content differs from the last read (for "did my edit take?").
		try {
			if (combined) {
				if (this._lastLoggedRulesContent !== undefined && this._lastLoggedRulesContent !== combined) {
					console.log(`[void rules] .voidrules changed (was ${this._lastLoggedRulesContent.length} → ${combined.length} chars)`)
				} else if (this._lastLoggedRulesContent === undefined) {
					console.log(`[void rules] loaded .voidrules (${combined.length} chars)`)
				}
			}
		} catch { }
		this._lastLoggedRulesContent = combined

		return combined
	}

	// Read rules from configured paths (comma-separated). Each path can be a
	// folder (reads all .md/.mdc files inside) or an individual file. Supports
	// `.mdc` frontmatter (description, alwaysApply, globs). Only files with
	// `alwaysApply: true` (or no frontmatter) are included.
	private async _getRulesPathsContents(): Promise<string> {
		const rulesPaths = this.voidSettingsService.state.globalSettings.rulesPaths
		if (!rulesPaths) return ''

		const entries = rulesPaths.split(',').map(s => s.trim()).filter(Boolean)
		if (!entries.length) return ''

		const workspaceFolders = this.workspaceContextService.getWorkspace().folders
		const parts: string[] = []

		for (const wsFolder of workspaceFolders) {
			for (const entry of entries) {
				const uri = URI.joinPath(wsFolder.uri, entry)
				try {
					if (!(await this.fileService.exists(uri))) continue
					const stat = await this.fileService.resolve(uri)

					if (stat.isDirectory) {
						if (!stat.children) continue
						for (const child of stat.children) {
							if (child.isDirectory) continue
							if (!child.name.endsWith('.md') && !child.name.endsWith('.mdc')) continue
							try {
								const content = await this.fileService.readFile(child.resource)
								const parsed = this._parseMdcFile(content.value.toString(), child.name)
								if (parsed) parts.push(parsed)
							} catch { /* unreadable file — skip */ }
						}
					} else {
						const content = await this.fileService.readFile(uri)
						const name = uri.path.split('/').pop() || entry
						const parsed = this._parseMdcFile(content.value.toString(), name)
						if (parsed) parts.push(parsed)
					}
				} catch { /* path not readable — skip */ }
			}
		}

		return parts.join('\n\n').trim()
	}

	// Parse .mdc frontmatter. Returns the body if alwaysApply is true (or
	// no frontmatter present). Returns null to skip the file.
	private _parseMdcFile(content: string, filename: string): string | null {
		const fmMatch = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/)
		if (!fmMatch) return content.trim() || null // no frontmatter — include as-is

		const frontmatter = fmMatch[1]
		const body = fmMatch[2].trim()
		if (!body) return null

		const alwaysApplyMatch = frontmatter.match(/alwaysApply\s*:\s*(true|false)/)
		const alwaysApply = alwaysApplyMatch ? alwaysApplyMatch[1] === 'true' : true

		if (!alwaysApply) return null

		const descMatch = frontmatter.match(/description\s*:\s*(.+)/)
		const desc = descMatch ? descMatch[1].trim() : filename.replace(/\.(md|mdc)$/, '')

		return `[${desc}]\n${body}`
	}

	// Legacy sync reader — preserved for `prepareLLMSimpleMessages` call sites
	// (Fast Apply / Quick Edit / SCM) that run from sync control flow. Uses the
	// cached ITextModel populated by the workbench contribution at startup; picks
	// up in-editor edits to `.voidrules` but not mid-session file-creation. The
	// chat flow uses the async disk-read variant above which has no such caveat.
	private _getVoidRulesFileContentsSync(): string {
		try {
			const workspaceFolders = this.workspaceContextService.getWorkspace().folders;
			const multiRoot = workspaceFolders.length > 1
			let voidRules = '';
			for (const folder of workspaceFolders) {
				const uri = URI.joinPath(folder.uri, '.voidrules')
				const { model } = this.voidModelService.getModel(uri)
				if (!model) continue
				const text = model.getValue(EndOfLinePreference.LF)
				voidRules += (multiRoot ? `[Rules for ${folder.name}/]:\n${text}` : text) + '\n\n';
			}
			return voidRules.trim();
		}
		catch (e) {
			return ''
		}
	}

	// The AVAILABLE SKILLS block, discovered through the same module `load_skill`
	// resolves with, so the advertised names and the loadable names are one list.
	// Appended to `aiInstructions`, which the thread freezes on its first send.
	/**
	 * The persona of a named role, or `undefined` when it is unknown or unreadable.
	 *
	 * Resolution is the same two-root lookup as skills, so a workspace role shadows a
	 * global one with the same name. An unknown name is not an error: a thread whose
	 * role file was deleted keeps working on the built-in persona instead of failing
	 * every request.
	 */
	/**
	 * The models a delegation may route a child to, with the reasoning levels each exposes.
	 *
	 * The same source the chat's model dropdown reads (`settingsOfProvider` filtered by
	 * `isHidden`, plus the model capabilities that decide whether a level slider exists),
	 * so the list the agent is offered and the list the user sees cannot drift.
	 */
	private _delegationModelOptions(): DelegationModelOption[] {
		const state = this.voidSettingsService.state
		const currentSelection = state.modelSelectionOfFeature['Chat']
		const models: DelegationModelOption[] = []
		for (const [providerName, provider] of Object.entries(state.settingsOfProvider)) {
			if (!provider) continue
			for (const model of provider.models) {
				if (model.isHidden) continue
				const capabilities = getModelCapabilities(providerName as ModelSelection['providerName'], model.modelName, state.overridesOfModel)
				const reasoning = capabilities.reasoningCapabilities
				const slider = reasoning ? reasoning.reasoningSlider : undefined
				const sliderValues = slider && slider.type === 'effort_slider' ? [...slider.values] : []
				models.push({
					id: `${providerName}/${model.modelName}`,
					levels: sliderValues,
					...(slider && slider.type === 'effort_slider' ? { defaultLevel: slider.default } : {}),
					...(currentSelection && currentSelection.providerName === providerName && currentSelection.modelName === model.modelName ? { isDefault: true } : {}),
				})
			}
		}
		return models
	}

	/**
	 * Every selectable role, workspace ones shadowing the user's by name.
	 *
	 * Used by the picker and by `run_subagent`, which refuses a role it cannot find
	 * rather than letting a child run on the built-in persona while its parent believes
	 * it configured one.
	 */
	listRoles: IConvertToLLMMessageService['listRoles'] = async () => {
		const workspaceFolderUris = this.workspaceContextService.getWorkspace().folders.map(folder => folder.uri)
		let userHomeUri
		try { userHomeUri = await this.pathService.userHome() } catch { userHomeUri = undefined }
		const found = await discoverRoles({ workspaceFolderUris, userHomeUri }, this.fileService)
		return found.map(role => ({ name: role.name, description: role.description }))
	}

	private async _rolePersonaOf(roleName: string): Promise<string | undefined> {
		const workspaceFolderUris = this.workspaceContextService.getWorkspace().folders.map(folder => folder.uri)
		let userHomeUri
		try { userHomeUri = await this.pathService.userHome() } catch { userHomeUri = undefined }
		const found = await findRoleByName(roleName, { workspaceFolderUris, userHomeUri }, this.fileService)
		if (!found) return undefined
		try {
			const content = (await this.fileService.readFile(found.uri)).value.toString()
			const body = skillBodyOf(content)
			return body || undefined
		} catch {
			return undefined
		}
	}

	private async _getSkillsIndex(): Promise<string> {
		const workspaceFolderUris = this.workspaceContextService.getWorkspace().folders.map(folder => folder.uri)
		let userHomeUri
		try { userHomeUri = await this.pathService.userHome() } catch { userHomeUri = undefined }
		const skills = await discoverSkills({ workspaceFolderUris, userHomeUri }, this.fileService)
		return formatSkillsIndex(skills)
	}

	// Async combined-instructions getter used by the chat flow. Reads `.voidrules`
	// fresh on every request so rules edits take effect immediately on the next
	// user message (no Void restart, no thread recreate).
	private async _getCombinedAIInstructionsAsync(): Promise<string> {
		const globalAIInstructions = this.voidSettingsService.state.globalSettings.aiInstructions;
		const voidRulesFileContent = await this._getVoidRulesFileContentsFromDisk();
		const folderRulesContent = await this._getRulesPathsContents();

		const ans: string[] = []
		if (globalAIInstructions) ans.push(globalAIInstructions)
		if (voidRulesFileContent) ans.push(voidRulesFileContent)
		if (folderRulesContent) ans.push(folderRulesContent)
		const skillsIndex = await this._getSkillsIndex()
		if (skillsIndex) ans.push(skillsIndex)
		return ans.join('\n\n')
	}

	// Sync combined-instructions getter — same shape as the async version but
	// reads `.voidrules` from the cached ITextModel. See
	// `_getVoidRulesFileContentsSync` for the caching caveat.
	private _getCombinedAIInstructions(): string {
		const globalAIInstructions = this.voidSettingsService.state.globalSettings.aiInstructions;
		const voidRulesFileContent = this._getVoidRulesFileContentsSync();

		const ans: string[] = []
		if (globalAIInstructions) ans.push(globalAIInstructions)
		if (voidRulesFileContent) ans.push(voidRulesFileContent)
		return ans.join('\n\n')
	}

	// Exposed so chatThreadService can compare current rules against the per-thread
	// `lastAppliedRules` snapshot and mark a user message with `rulesChangedBefore`
	// when content differs. Purely a UI affordance — the rule content reaches the
	// LLM via the system message in `prepareLLMChatMessages` regardless.
	// Compared against the thread's `lastAppliedRules` to mark a message with the
	// "rules changed" indicator. The skills index belongs in the comparison: adding
	// or removing a skill changes the frozen instructions exactly the way editing
	// `.voidrules` does, and it used to produce no indicator at all.
	getCurrentVoidRulesContent: IConvertToLLMMessageService['getCurrentVoidRulesContent'] = async () => {
		const parts: string[] = []
		const voidRules = await this._getVoidRulesFileContentsFromDisk()
		const folderRules = await this._getRulesPathsContents()
		const skillsIndex = await this._getSkillsIndex()
		if (voidRules) parts.push(voidRules)
		if (folderRules) parts.push(folderRules)
		if (skillsIndex) parts.push(skillsIndex)
		return parts.join('\n\n')
	}

	getCombinedAIInstructionsAsync: IConvertToLLMMessageService['getCombinedAIInstructionsAsync'] = async () => {
		return this._getCombinedAIInstructionsAsync();
	}


	// Computes the stable system message and the volatile-context block in one pass.
	// The stable system message contains only cacheable content (persona, rules, tool
	// definitions). The volatile block (runtime grounding: date, open files, active
	// URI, directory listing, terminal IDs) is generated separately via
	// `generateChatVolatileContext` and baked into the user message at storage time
	// by the chat thread creation path — that keeps historical turns byte-identical
	// across requests so the provider's prefix cache stays warm.
	private _generateChatSystemMessage = (chatMode: ChatMode, specialToolFormat: 'openai-style' | 'anthropic-style' | 'gemini-style' | undefined, rolePersona?: string, delegationOptions?: string) => {
		const mcpTools = this.mcpService.getMCPTools()
		// When the provider supports native tool calling (specialToolFormat set),
		// tools are sent via the provider's API and should NOT be embedded in the
		// system prompt. Otherwise, tool definitions are embedded as XML.
		const tools = specialToolFormat ? undefined : availableTools(chatMode, mcpTools)
		return chat_systemMessage({ chatMode, tools, rolePersona, delegationOptions })
	}

	private async _getDirectoryPaths(): Promise<string[]> {
		const paths: string[] = []
		const folders = this.workspaceContextService.getWorkspace().folders
		for (const f of folders) {
			try {
				const uris = await this.directoryStrService.getAllURIsInDirectory(f.uri, { maxResults: 2000 })
				for (const u of uris) paths.push(u.fsPath)
			} catch { /* folder may not exist */ }
		}
		return paths
	}

	private _computeDirectoryDiff(prev: Set<string>, curr: Set<string>): string | null {
		const added: string[] = []
		const removed: string[] = []
		for (const p of curr) { if (!prev.has(p)) added.push(p) }
		for (const p of prev) { if (!curr.has(p)) removed.push(p) }
		if (added.length === 0 && removed.length === 0) return null
		const lines: string[] = []
		if (added.length > 0) {
			lines.push(`New files/directories since last turn:`)
			for (const p of added.slice(0, 50)) lines.push(`  + ${p}`)
			if (added.length > 50) lines.push(`  ... and ${added.length - 50} more`)
		}
		if (removed.length > 0) {
			lines.push(`Removed files/directories since last turn:`)
			for (const p of removed.slice(0, 50)) lines.push(`  - ${p}`)
			if (removed.length > 50) lines.push(`  ... and ${removed.length - 50} more`)
		}
		return lines.join('\n')
	}

	/**
	 * The name of the profile a new terminal would open with, for the prompt.
	 *
	 * Profiles are detected asynchronously, and the first message of a window can
	 * arrive before that finishes — exactly the turn where the model has to choose
	 * PowerShell vs cmd syntax. So wait for them, capped: this is a label, and a
	 * slow detection must not delay the user's first message.
	 */
	private async _defaultShellName(): Promise<string | undefined> {
		try {
			await Promise.race([this.terminalProfileService.profilesReady, timeout(1000)])
		} catch {
			// A failed detection leaves the shell unnamed below, which is the
			// pre-existing behaviour rather than an error worth surfacing.
		}
		return this.terminalProfileService.getDefaultProfileName() ?? this.terminalProfileService.availableProfiles[0]?.profileName
	}

	generateChatVolatileContext: IConvertToLLMMessageService['generateChatVolatileContext'] = async ({ chatMode, includeDirectoryListing = true, prevDirectorySnapshot, threadId, children, wakes }) => {
		const workspaceFolders = this.workspaceContextService.getWorkspace().folders.map(f => f.uri.fsPath)
		const openedURIs = this.modelService.getModels().filter(m => m.isAttachedToEditor()).map(m => m.uri.fsPath) || [];
		const activeURI = this.editorService.activeEditor?.resource?.fsPath;
		const allTerminals = this.terminalToolService.listAllTerminals()

		let directoryStr = ''
		let directoryDiff: string | null = null
		let directorySnapshot: string[] | undefined

		if (includeDirectoryListing) {
			directoryStr = await this.directoryStrService.getAllDirectoriesStr({
				// A mode with tools is told to use them; `normal` has none, so it is told to
				// ask. The ladder answers this rather than a list of mode names.
				cutOffMessage: levelOfChatMode[chatMode] >= levelOfChatMode['gather'] ?
					`...Directories string cut off, use tools to read more...`
					: `...Directories string cut off, ask user for more if necessary...`
			})
			directorySnapshot = await this._getDirectoryPaths()
		} else if (prevDirectorySnapshot) {
			const currPaths = await this._getDirectoryPaths()
			directoryDiff = this._computeDirectoryDiff(new Set(prevDirectorySnapshot), new Set(currPaths))
			directorySnapshot = currPaths
		}

		// Grounds the model in the path it should write scratch files to. The
		// tools compute the same path from the first workspace folder and the
		// thread, so the prompt cannot drift from where `write_scratch` lands.
		const firstFolder = this.workspaceContextService.getWorkspace().folders[0]?.uri
		const scratchPath = threadId && firstFolder ? scratchRootUri(firstFolder, threadId).fsPath : undefined

		const volatile = chat_volatileContext({ workspaceFolders, openedURIs, activeURI, allTerminals, directoryStr, chatMode, includeDirectoryListing, directoryDiff, defaultShell: await this._defaultShellName(), scratchPath, children, wakes })
		return { volatile, directorySnapshot }
	}




	// --- LLM Chat messages ---

	private async _chatMessagesToSimpleMessages(chatMessages: ChatMessage[], opts?: { supportsVision?: boolean, pendingImageBytes?: Map<string, Uint8Array> }): Promise<SimpleLLMMessage[]> {
		const simpleLLMMessages: SimpleLLMMessage[] = []
		const attachImages = opts?.supportsVision === true

		for (const m of chatMessages) {
			if (m.role === 'interrupted_streaming_tool') continue
			if (m.role === 'assistant') {
				simpleLLMMessages.push({
					role: m.role,
					content: m.displayContent,
					anthropicReasoning: m.anthropicReasoning,
					// Opaque Responses API reasoning payload for replay (see
					// ResponsesReasoningRef). Absent on non-responses turns.
					responsesReasoning: m.responsesReasoning,
					// Pass the persisted `reasoning` text through verbatim, including
					// `""`. The downstream `prepareMessages_openai_tools` gate distinguishes
					// `undefined` (no reasoning field captured — old history from before
					// this feature, or non-thinking-mode turns) from `""` (captured under
					// thinking mode but the model emitted no reasoning text — common on
					// short follow-up replies after a tool round-trip). DeepSeek V4
					// thinking mode requires `reasoning_content` to be present on EVERY
					// prior thinking-mode assistant message, even if empty, so we must
					// preserve the empty-string signal here.
					reasoningContent: m.reasoning,
				})
			}
			else if (m.role === 'tool') {
				simpleLLMMessages.push({
					role: m.role,
					content: m.content,
					name: m.name,
					id: m.id,
					rawParams: m.rawParams,
					rawParamsStr: m.rawParamsStr,
					isError: m.type === 'tool_error' || m.type === 'invalid_params' || m.type === 'rejected',
				})
			}
			else if (m.role === 'user') {
				const images: ImageAttachment[] = []
				if (attachImages) {
					const imageSelections = m.selections?.filter(s => s.type === 'Image') ?? []
					for (const s of imageSelections) {
						if (s.type !== 'Image') continue
						try {
							const pending = opts?.pendingImageBytes?.get(s.uri.path)
							let bytes: Uint8Array
							if (pending) {
								bytes = pending
							} else {
								const content = await this.fileService.readFile(s.uri)
								bytes = content.value.buffer
							}
							let binary = ''
							for (let bi = 0; bi < bytes.length; bi++) binary += String.fromCharCode(bytes[bi])
							const base64 = btoa(binary)
							images.push({ base64, mimeType: s.mimeType })
						} catch {
							// image file may have been deleted; skip silently
						}
					}
				}
				simpleLLMMessages.push({
					role: m.role,
					content: m.content,
					images: images.length > 0 ? images : undefined,
				})
			}
		}
		return simpleLLMMessages
	}

	prepareLLMSimpleMessages: IConvertToLLMMessageService['prepareLLMSimpleMessages'] = ({ simpleMessages, systemMessage, modelSelection, featureName }) => {
		if (modelSelection === null) return { messages: [], separateSystemMessage: undefined }

		const { overridesOfModel } = this.voidSettingsService.state

		const { providerName, modelName } = modelSelection
		const {
			specialToolFormat,
			contextWindow,
			supportsSystemMessage,
			reasoningCapabilities,
		} = getModelCapabilities(providerName, modelName, overridesOfModel)

		const modelSelectionOptions = this.voidSettingsService.state.optionsOfModelSelection[featureName]?.[modelSelection.providerName]?.[modelSelection.modelName]

		// Get combined AI instructions
		const aiInstructions = this._getCombinedAIInstructions();

		const isReasoningEnabled = getIsReasoningEnabledState(featureName, providerName, modelName, modelSelectionOptions, overridesOfModel)
		const reservedOutputTokenSpace = getReservedOutputTokenSpace(providerName, modelName, { isReasoningEnabled, overridesOfModel })

		const { messages, separateSystemMessage } = prepareMessages({
			messages: simpleMessages,
			systemMessage,
			aiInstructions,
			supportsSystemMessage,
			specialToolFormat,
			supportsAnthropicReasoning: providerName === 'anthropic',
			contextWindow,
			reservedOutputTokenSpace,
			replayReasoningInHistory: reasoningCapabilities ? reasoningCapabilities.replayReasoningInHistory : false,
			providerName,
			charsPerToken: this._getCharsPerToken(providerName, modelName),
		})
		return { messages, separateSystemMessage };
	}
	prepareLLMChatMessages: IConvertToLLMMessageService['prepareLLMChatMessages'] = async ({ chatMessages, chatMode, modelSelection, priorContentTokens, threadId, pendingImageBytes, frozenAiInstructions, roleName, manualCompaction, overflowRelief }) => {
		if (modelSelection === null) return { messages: [], separateSystemMessage: undefined, compactionInfo: null, sentChars: 0 }

		const { overridesOfModel } = this.voidSettingsService.state

		const { providerName, modelName } = modelSelection
		const {
			specialToolFormat,
			contextWindow,
			supportsSystemMessage,
			supportsVision,
			reasoningCapabilities,
		} = getModelCapabilities(providerName, modelName, overridesOfModel)

		const { disableSystemMessage } = this.voidSettingsService.state.globalSettings;
		// Read fresh on every request: switching a role mid-chat is a deliberate act and
		// has to change the prompt on the next message, not at the next compaction.
		const rolePersona = roleName ? await this._rolePersonaOf(roleName) : undefined
		// What a delegation may name, offered only where the tool exists: the level and role
		// arguments are refused when unknown, so the agent has to be told the options rather
		// than discovering them one failed call at a time.
		const delegationOptions = isToolAvailableInChatMode('run_subagent', chatMode)
			? formatDelegationOptions(this._delegationModelOptions(), await this.listRoles())
			: undefined
		const fullSystemMessage = this._generateChatSystemMessage(chatMode, specialToolFormat, rolePersona, delegationOptions)
		const systemMessage = disableSystemMessage ? '' : fullSystemMessage;

		const modelSelectionOptions = this.voidSettingsService.state.optionsOfModelSelection['Chat'][modelSelection.providerName]?.[modelSelection.modelName]

		// Use the thread's frozen rules snapshot when available (rules are
		// frozen on first send so edits don't bust the prefix cache mid-thread).
		// Falls back to a fresh disk read for the first send or when the caller
		// doesn't provide a snapshot.
		const aiInstructions = frozenAiInstructions ?? await this._getCombinedAIInstructionsAsync();
		const isReasoningEnabled = getIsReasoningEnabledState('Chat', providerName, modelName, modelSelectionOptions, overridesOfModel)
		const reservedOutputTokenSpace = getReservedOutputTokenSpace(providerName, modelName, { isReasoningEnabled, overridesOfModel })
		// Model-calibrated chars/token ratio for the active model. Shared across
		// compaction gate, emergency trim, and savedTokens display so all three
		// agree on what "a token" means for this specific model. First request
		// against a new model falls back to 4; subsequent requests use EMA-smoothed
		// observations (see `recordTokenUsageCalibration`).
		const charsPerToken = this._getCharsPerToken(providerName, modelName)
		// Volatile context is baked into user messages at thread-creation time
		// (see `chatThreadService._addUserMessageAndStreamResponse`). At send time
		// the stored content is passed through verbatim so each past turn is
		// byte-identical to what was sent before, keeping the provider's prefix
		// cache warm across turns.
		const llmMessagesRaw = await this._chatMessagesToSimpleMessages(chatMessages, { supportsVision, pendingImageBytes })

		// Manual compaction — if the thread has an LLM-generated summary,
		// replace all messages before the boundary with a single user message
		// containing the summary + an assistant acknowledgement. Messages at/
		// after the boundary pass through unchanged.
		//
		// `boundaryIdx` is an index into the ChatMessage[] array, but
		// `llmMessagesRaw` is a SimpleLLMMessage[] where interrupted_streaming_tool
		// entries are skipped. We must map the
		// ChatMessage boundary to the corresponding SimpleLLMMessage index.
		let llmMessages: SimpleLLMMessage[]
		if (manualCompaction && manualCompaction.boundaryIdx >= 0) {
			// A boundary can be one an older build stored, when the rule was a
			// message count that could land inside an assistant message's tool
			// batch. Snapping it back to the requesting assistant keeps those
			// results with the message that asked for them, instead of letting the
			// acknowledgement below inherit their `tool_calls`.
			const boundaryIdx = snapToLegalBoundary(chatMessages, manualCompaction.boundaryIdx)
			let llmBoundary = 0
			for (let ci = 0; ci < Math.min(boundaryIdx, chatMessages.length); ci++) {
				const role = chatMessages[ci].role
				if (role !== 'interrupted_streaming_tool') {
					llmBoundary++
				}
			}
			// `llmBoundary <= length` alone: at boundary 0 nothing is replaced, and
			// the summary must still be prepended in front of the whole history.
			// Requiring `llmBoundary > 0` dropped the compaction instead.
			if (llmBoundary <= llmMessagesRaw.length) {
				// The summary user message already has the directory listing
				// baked in at compaction time (same pattern as the first user
				// message in normal chat). Content is stable across turns.
				const summaryUser: SimpleLLMMessage = {
					role: 'user',
					content: manualCompaction.summary,
				}
				const summaryAssistant: SimpleLLMMessage = {
					role: 'assistant',
					content: 'Understood. Continuing with the context above.',
					anthropicReasoning: null,
				}
				llmMessages = [summaryUser, summaryAssistant, ...llmMessagesRaw.slice(llmBoundary)]
			} else {
				llmMessages = llmMessagesRaw
			}
		} else {
			llmMessages = llmMessagesRaw
		}

		// Light-tier history compaction. Normally off: trimming tool-result bodies
		// breaks the provider's prefix cache at the trim point, and at large
		// context sizes (500k+) the cache miss costs far more than the tokens
		// saved, since the whole prefix must be re-ingested.
		//
		// `overflowRelief` is the one case where that trade is not a trade: the
		// provider has already rejected this request for exceeding the context
		// window, so there is no cache to keep warm and a smaller request is the
		// only version of it that can succeed. The stored messages are untouched —
		// this rewrites the request image only.
		let llmMessagesFinal = llmMessages
		let compactionInfo: CompactionInfo | null = null
		if (overflowRelief) {
			const relieved = _compactToolResultsForRequest(llmMessages, { contextWindow, charsPerToken, priorContentTokens, force: true })
			llmMessagesFinal = relieved.messages
			compactionInfo = relieved.info
		}

		const { messages, separateSystemMessage, emergencyInfo } = prepareMessages({
			messages: llmMessagesFinal,
			systemMessage,
			aiInstructions,
			supportsSystemMessage,
			specialToolFormat,
			supportsAnthropicReasoning: providerName === 'anthropic',
			contextWindow,
			reservedOutputTokenSpace,
			replayReasoningInHistory: reasoningCapabilities ? reasoningCapabilities.replayReasoningInHistory : false,
			providerName,
			charsPerToken,
			priorContentTokens,
		})

		// Measure sentChars on the final prepared messages so the calibration loop
		// uses the same unit the emergency trim and compaction gate already reason in
		// (content.length sums). Doesn't include provider-added wrapping (tool schema,
		// system prompt formatting) — that biases the observed ratio slightly low
		// which makes `savedTokens` over-estimate by ~3-5%. Accept as "good enough".
		// Handles all three message shapes: OpenAI/Anthropic use `content`
		// (string | part[]), Gemini uses `parts`. Only counts text payloads —
		// structural fields (role, ids, function names) are ignored since they're
		// small and constant-per-message.
		// Per-message char counter; reused for both sentChars totals and the
		// history/lastMsg breakdown the telemetry log needs for cost decomposition.
		// Handles all three message shapes (OpenAI/Anthropic `content`, Gemini `parts`).
		const charsOfMessage = (m: LLMChatMessage): number => {
			let n = 0
			if ('content' in m) {
				const c = m.content
				if (typeof c === 'string') { n += c.length }
				else if (Array.isArray(c)) {
					for (const p of c) {
						if ('text' in p && typeof p.text === 'string') n += p.text.length
						else if ('content' in p && typeof p.content === 'string') n += p.content.length  // anthropic tool_result
					}
				}
			}
			else if ('parts' in m) {
				for (const p of m.parts) {
					if ('text' in p && typeof p.text === 'string') n += p.text.length
				}
			}
			return n
		}
		let sentChars = 0
		let historyLen = 0
		let lastMsgLen = 0
		let lastMsgRole = ''
		for (let i = 0; i < messages.length; i++) {
			const m = messages[i]
			const n = charsOfMessage(m)
			sentChars += n
			if (i === messages.length - 1) {
				lastMsgLen = n
				// Role field exists on every shape; cast is safe but defensive.
				lastMsgRole = (m as { role?: string }).role ?? ''
			} else {
				historyLen += n
			}
		}

		// Merge Light-tier compaction info with emergency-trim info into one
		// CompactionInfo so downstream (chatThreadService / UI) only has to carry
		// one object. Totals are summed so the "Last request: N results" line in
		// the tooltip covers both paths; emergency-specific fields are kept on
		// the side so the UI can surface a second "Emergency trim: …" line when
		// the destructive path fired (and only then).
		let mergedCompactionInfo: CompactionInfo | null = compactionInfo
		if (emergencyInfo) {
			const base = compactionInfo ?? { trimmedCount: 0, savedChars: 0, savedTokens: 0 }
			mergedCompactionInfo = {
				trimmedCount: base.trimmedCount + emergencyInfo.emergencyTrimmedCount,
				savedChars: base.savedChars + emergencyInfo.emergencySavedChars,
				savedTokens: base.savedTokens + emergencyInfo.emergencySavedTokens,
				emergencyTrimmedCount: emergencyInfo.emergencyTrimmedCount,
				emergencySavedChars: emergencyInfo.emergencySavedChars,
				emergencySavedTokens: emergencyInfo.emergencySavedTokens,
			}
		}

		// Per-request telemetry (Option A): emit a "request" line so offline analysis
		// can spot prefix-cache leaks (sysHash changing when it shouldn't), track
		// empirical chars/token ratios (sentChars vs usage.in on the response line),
		// and correlate outcomes across long dogfooding sessions. We only log when
		// the caller supplied a threadId — ephemeral/one-off callers (e.g. commit
		// message generation) stay out of the per-thread log files.
		let telemetryRequestId: string | undefined = undefined;
		if (threadId) {
			telemetryRequestId = generateUuid();
			// Hash the system message post-rules-merge, pre-folding. If this hash
			// changes across consecutive requests on the same thread while .voidrules
			// is unchanged, the system prompt is not byte-stable and the provider's
			// prefix cache will miss every turn.
			const sysHashSource = systemMessage;
			// Fold merged compactionInfo (Perf 2 light + emergency trim) into the
			// telemetry shape. Omit the whole field when no trimming fired so the
			// log only flags actual events, not "we checked and did nothing".
			const compactionForTelemetry = mergedCompactionInfo && mergedCompactionInfo.trimmedCount > 0 ? {
				trimmed: mergedCompactionInfo.trimmedCount,
				savedChars: mergedCompactionInfo.savedChars,
				savedTokens: mergedCompactionInfo.savedTokens,
				emergencyTrimmed: mergedCompactionInfo.emergencyTrimmedCount,
				emergencySavedChars: mergedCompactionInfo.emergencySavedChars,
				emergencySavedTokens: mergedCompactionInfo.emergencySavedTokens,
			} : undefined;
			this.requestTelemetryService.logRequest({
				phase: 'request',
				t: new Date().toISOString(),
				rid: telemetryRequestId,
				tid: threadId,
				mode: chatMode,
				provider: providerName,
				model: modelName,
				sysHash: stringHash(sysHashSource, 0),
				sysLen: sysHashSource.length,
				rulesLen: aiInstructions.length,
				msgCount: messages.length,
				sentChars,
				historyLen,
				lastMsgLen,
				lastMsgRole,
				compaction: compactionForTelemetry,
			}, {
				// Opt-in content capture (Option B): the service keeps this string
				// in memory only to diff against the next request. No content lands
				// in the log unless sysHash flips — which is exactly the cache-leak
				// scenario we're trying to debug.
				systemMessage: sysHashSource,
			});
		}

		return { messages, separateSystemMessage, compactionInfo: mergedCompactionInfo, sentChars, telemetryRequestId };
	}


	// --- FIM ---

	prepareFIMMessage: IConvertToLLMMessageService['prepareFIMMessage'] = ({ messages }) => {
		// For FIM, do NOT prepend AI instructions (.voidrules content).
		// Small models (7B) get confused by instruction comments in the
		// prefix and produce garbage or empty output instead of code.
		// The FIM endpoint is designed to complete code — it only needs
		// the code prefix and suffix, not instructions about behavior.
		const prefix = messages.prefix
		const suffix = messages.suffix
		const stopTokens = messages.stopTokens
		return { prefix, suffix, stopTokens }
	}


}


registerSingleton(IConvertToLLMMessageService, ConvertToLLMMessageService, InstantiationType.Eager);








/*
Gemini has this, but they're openai-compat so we don't need to implement this
gemini request:
{   "role": "assistant",
	"content": null,
	"function_call": {
		"name": "get_weather",
		"arguments": {
			"latitude": 48.8566,
			"longitude": 2.3522
		}
	}
}

gemini response:
{   "role": "assistant",
	"function_response": {
		"name": "get_weather",
			"response": {
			"temperature": "15°C",
				"condition": "Cloudy"
		}
	}
}
*/



