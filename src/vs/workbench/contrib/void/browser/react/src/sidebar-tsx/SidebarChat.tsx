/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import React, { ButtonHTMLAttributes, FormEvent, FormHTMLAttributes, Fragment, KeyboardEvent, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { autoUpdate, flip, offset, shift, useFloating, useHover, useInteractions, safePolygon } from '@floating-ui/react';
import { flushSync } from 'react-dom';



import { useAccessor, useChatThreadsState, useChatThread, useChildThreadActivity, useCurrentWorkspaceUri, useChatThreadsStreamState, useStreamRunningState, useSettingsState, useActiveURI, useCommandBarState, useChatThreadLatestUsage, useChatThreadCumulativeUsage, useChatThreadCompaction, useAnyThreadRunning, useSemanticIndexState, useQueuedMessages } from '../util/services.js';

import { ChatMarkdownRender, ChatMessageLocation } from '../markdown/ChatMarkdownRender.js';
import { URI } from '../../../../../../../base/common/uri.js';
import { IDisposable } from '../../../../../../../base/common/lifecycle.js';
import { ErrorDisplay } from './ErrorDisplay.js';
import { TextAreaFns, VoidCustomDropdownBox, VoidInputBox2, VoidSlider, VoidSwitch } from '../util/inputs.js';
import { ModelDropdown, } from '../void-settings-tsx/ModelDropdown.js';
import { PastThreadsList, SidebarThreadTabs } from './SidebarThreadSelector.js';
import { VOID_CTRL_L_ACTION_ID } from '../../../actionIDs.js';
import { VOID_OPEN_SETTINGS_ACTION_ID } from '../../../voidSettingsPane.js';
import { ChatMode, displayInfoOfProviderName, FeatureName, isFeatureNameDisabled, ModelSelectionOptions } from '../../../../../../../workbench/contrib/void/common/voidSettingsTypes.js';
import { ICommandService } from '../../../../../../../platform/commands/common/commands.js';
import { WarningBox } from '../void-settings-tsx/WarningBox.js';
import { getModelCapabilities, getIsReasoningEnabledState } from '../../../../common/modelCapabilities.js';
import { formatRunElapsedOf, subagentLifecycleOf } from '../../../../common/childThreadLinkage.js';
import { File, Check, Dot, FileIcon, ImageIcon, Pencil, Undo, Undo2, X, Flag, Copy as CopyIcon, Info, CirclePlus, Ellipsis, Folder, ALargeSmall, TypeOutline, Text, RefreshCw, TerminalSquare, Lock, MoveRight, FileWarning, Scissors, AlertTriangle, Brain, Clock, ArrowUp } from 'lucide-react';
import { ChatMessage, CompactionInfo, StagingSelectionItem, ToolMessage } from '../../../../common/chatThreadServiceTypes.js';
import { CompactionPlan } from '../../../../common/compactionBoundary.js';
import { generateUuid } from '../../../../../../../base/common/uuid.js';
import { VSBuffer } from '../../../../../../../base/common/buffer.js';

import { approvalTypeOfBuiltinToolName, normalizeThreadPermissionMode, threadPermissionModes, ThreadPermissionMode, type ToolName } from '../../../../common/toolsServiceTypes.js';
import { IconShell1, StatusIndicator } from '../markdown/ApplyBlockHoverButtons.js';
import { IsRunningType, isThreadReadOnly, shouldShowOwnershipBanner, ThreadType } from '../../../chatThreadService.js';
import { acceptAllBg, acceptBorder, buttonFontSize, buttonTextColor, rejectAllBg, rejectBg, rejectBorder } from '../../../../common/helpers/colors.js';
import { isABuiltinToolName } from '../../../../common/prompt/prompts.js';
import { getBasename, getFolderName, getRelative, voidOpenFileFn, IconLoading, SmallProseWrapper, threadLabelOf } from './sidebarChatHelpers.js';
import { toolDefinitionOfToolName } from '../../../tools/toolRegistry.js';
import { type LLMUsage, RawToolCallObj } from '../../../../common/sendLLMMessageTypes.js';
import ErrorBoundary from './ErrorBoundary.js';
import {
	builtinToolNameToComponent,
	CanceledTool,
	EditToolChildren,
	InvalidTool,
	MCPToolWrapper,
	ToolChildrenWrapper,
	ToolHeaderWrapper,
	ToolRequestAcceptRejectButtons,
	type ResultWrapper,
} from './ToolResultComponents.js';

export { ListableToolItem, ToolChildrenWrapper } from './ToolResultComponents.js';


export const IconX = ({ size, className = '', ...props }: { size: number, className?: string } & React.SVGProps<SVGSVGElement>) => {
	return (
		<svg
			xmlns='http://www.w3.org/2000/svg'
			width={size}
			height={size}
			viewBox='0 0 24 24'
			fill='none'
			stroke='currentColor'
			className={className}
			{...props}
		>
			<path
				strokeLinecap='round'
				strokeLinejoin='round'
				d='M6 18 18 6M6 6l12 12'
			/>
		</svg>
	);
};

const IconArrowUp = ({ size, className = '' }: { size: number, className?: string }) => {
	return (
		<svg
			width={size}
			height={size}
			className={className}
			viewBox="0 0 20 20"
			fill="none"
			xmlns="http://www.w3.org/2000/svg"
		>
			<path
				fill="black"
				fillRule="evenodd"
				clipRule="evenodd"
				d="M5.293 9.707a1 1 0 010-1.414l4-4a1 1 0 011.414 0l4 4a1 1 0 01-1.414 1.414L11 7.414V15a1 1 0 11-2 0V7.414L6.707 9.707a1 1 0 01-1.414 0z"
			></path>
		</svg>
	);
};


const IconSquare = ({ size, className = '' }: { size: number, className?: string }) => {
	return (
		<svg
			className={className}
			stroke="black"
			fill="black"
			strokeWidth="0"
			viewBox="0 0 24 24"
			width={size}
			height={size}
			xmlns="http://www.w3.org/2000/svg"
		>
			<rect x="2" y="2" width="20" height="20" rx="4" ry="4" />
		</svg>
	);
};


export const IconWarning = ({ size, className = '' }: { size: number, className?: string }) => {
	return (
		<svg
			className={className}
			stroke="currentColor"
			fill="currentColor"
			strokeWidth="0"
			viewBox="0 0 16 16"
			width={size}
			height={size}
			xmlns="http://www.w3.org/2000/svg"
		>
			<path
				fillRule="evenodd"
				clipRule="evenodd"
				d="M7.56 1h.88l6.54 12.26-.44.74H1.44L1 13.26 7.56 1zM8 2.28L2.28 13H13.7L8 2.28zM8.625 12v-1h-1.25v1h1.25zm-1.25-2V6h1.25v4h-1.25z"
			/>
		</svg>
	);
};


export { IconLoading } from './sidebarChatHelpers.js';



// SLIDER ONLY:
// When `threadOptions`/`onChangeThreadOptions` are provided, the slider
// reads/writes per-thread reasoning state instead of the global settings.

// Compact token count for the Thinking slider's value label — "16k" instead
// of "16384 tokens" so the row stays narrow in a small chat sidebar.
const compactTokens = (n: number): string => n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`

const ReasoningOptionSlider = ({ featureName, threadOptions, onChangeThreadOptions }: {
	featureName: FeatureName,
	threadOptions?: ModelSelectionOptions,
	onChangeThreadOptions?: (opts: Partial<ModelSelectionOptions>) => void,
}) => {
	const accessor = useAccessor()

	const voidSettingsService = accessor.get('IVoidSettingsService')
	const voidSettingsState = useSettingsState()

	const modelSelection = voidSettingsState.modelSelectionOfFeature[featureName]
	const overridesOfModel = voidSettingsState.overridesOfModel

	if (!modelSelection) return null

	const { modelName, providerName } = modelSelection
	const { reasoningCapabilities } = getModelCapabilities(providerName, modelName, overridesOfModel)
	const { canTurnOffReasoning, reasoningSlider: reasoningBudgetSlider } = reasoningCapabilities || {}

	const globalOptions = voidSettingsState.optionsOfModelSelection[featureName][providerName]?.[modelName]
	const modelSelectionOptions = threadOptions ?? globalOptions
	const isReasoningEnabled = getIsReasoningEnabledState(featureName, providerName, modelName, modelSelectionOptions, overridesOfModel)

	const setOptions = (opts: Partial<ModelSelectionOptions>) => {
		if (onChangeThreadOptions) {
			onChangeThreadOptions(opts)
		} else {
			voidSettingsService.setOptionsOfModelSelection(featureName, modelSelection.providerName, modelSelection.modelName, opts)
		}
	}

	if (canTurnOffReasoning && !reasoningBudgetSlider) { // if it's just a on/off toggle without a power slider
		return <div className='flex items-center gap-x-1'>
			<Brain size={13} className='text-void-fg-3 pointer-events-none shrink-0' />
			<VoidSwitch
				size='xxs'
				value={isReasoningEnabled}
				onChange={(newVal) => {
					const isOff = canTurnOffReasoning && !newVal
					setOptions({ reasoningEnabled: !isOff })
				}}
			/>
		</div>
	}

	if (reasoningBudgetSlider?.type === 'budget_slider') { // if it's a slider
		const { min: min_, max, default: defaultVal } = reasoningBudgetSlider

		const nSteps = 8 // only used in calculating stepSize, stepSize is what actually matters
		const stepSize = Math.round((max - min_) / nSteps)

		const valueIfOff = min_ - stepSize
		const min = canTurnOffReasoning ? valueIfOff : min_
		const value = isReasoningEnabled ? modelSelectionOptions?.reasoningBudget ?? defaultVal
			: valueIfOff

		return <div className='flex items-center gap-x-1'>
			<Brain size={13} className='text-void-fg-3 pointer-events-none shrink-0' />
			<VoidSlider
				width={50}
				size='xs'
				min={min}
				max={max}
				step={stepSize}
				value={value}
				onChange={(newVal) => {
					const isOff = canTurnOffReasoning && newVal === valueIfOff
					setOptions({ reasoningEnabled: !isOff, reasoningBudget: newVal })
				}}
			/>
			<span className='text-void-fg-3 text-xs pointer-events-none'>{isReasoningEnabled ? compactTokens(value) : 'Off'}</span>
		</div>
	}

	if (reasoningBudgetSlider?.type === 'effort_slider') {

		const { values, default: defaultVal } = reasoningBudgetSlider

		const min = canTurnOffReasoning ? -1 : 0
		const max = values.length - 1

		const currentEffort = modelSelectionOptions?.reasoningEffort ?? defaultVal
		const valueIfOff = -1
		const value = isReasoningEnabled && currentEffort ? values.indexOf(currentEffort) : valueIfOff

		const currentEffortCapitalized = currentEffort.charAt(0).toUpperCase() + currentEffort.slice(1, Infinity)

		return <div className='flex items-center gap-x-1'>
			<Brain size={13} className='text-void-fg-3 pointer-events-none shrink-0' />
			<VoidSlider
				width={30}
				size='xs'
				min={min}
				max={max}
				step={1}
				value={value}
				onChange={(newVal) => {
					const isOff = canTurnOffReasoning && newVal === valueIfOff
					setOptions({ reasoningEnabled: !isOff, reasoningEffort: values[newVal] ?? undefined })
				}}
			/>
			<span className='text-void-fg-3 text-xs pointer-events-none'>{isReasoningEnabled ? `${currentEffortCapitalized}` : 'Off'}</span>
		</div>
	}

	return null
}



const nameOfChatMode = {
	'normal': 'Chat',
	'gather': 'Gather',
	'agent': 'Agent',
	'orchestrator': 'Orchestrator',
}

const detailOfChatMode = {
	'normal': 'Normal chat',
	'gather': 'Reads files, but can\'t edit',
	'agent': 'Edits files and uses tools',
	'orchestrator': 'Edits files, and delegates to subagents',
}


// Per-chat mode selector. The mode decides the chat's tool surface — which builtin
// tools are offered and what the model is told it can do — so it lives on the thread
// (`chatMode`), the way the permission mode and the model do. Writing the window's
// Chat setting here made a choice in one tab switch the tools of every other tab; a
// chat that has never picked a mode still follows that setting.
const ChatModeDropdown = ({ className }: { className: string }) => {
	const accessor = useAccessor()

	const chatThreadsService = accessor.get('IChatThreadService')
	const chatThreadsState = useChatThreadsState()
	const settingsState = useSettingsState()
	const currentThreadId = chatThreadsState.currentThreadId
	const currentThread = chatThreadsState.allThreads[currentThreadId]

	const options: ChatMode[] = useMemo(() => ['normal', 'gather', 'agent', 'orchestrator'], [])
	const selectedMode = currentThread?.chatMode ?? settingsState.globalSettings.chatMode

	const onChangeOption = useCallback((newVal: ChatMode) => {
		if (!currentThreadId) return
		chatThreadsService.setThreadChatMode(currentThreadId, newVal)
	}, [chatThreadsService, currentThreadId])

	return <VoidCustomDropdownBox
		testId='chat-mode-picker'
		className={className}
		options={options}
		selectedOption={selectedMode}
		onChangeOption={onChangeOption}
		getOptionDisplayName={(val) => nameOfChatMode[val]}
		getOptionDropdownName={(val) => nameOfChatMode[val]}
		getOptionDropdownDetail={(val) => detailOfChatMode[val]}
		getOptionsEqual={(a, b) => a === b}
	/>

}


// Per-chat role selector: the persona this chat's requests carry, from `.void/roles` in
// the workspace or the user's home. '' is the built-in persona, so a chat that never
// picks one behaves exactly as before roles existed. Unlike the model and the rules,
// the role is read fresh on every request, so switching here changes the prompt on the
// next message rather than at the next compaction.
// How subagents of this chat are doing, in the composer row beside the setting chips:
// "two of my children are working" and "one failed" are facts about this chat, and that
// row is where the chat's state is written. Running and error are counted separately;
// a settled child is idle. One dot and the counts keep the idle row small. Hover or
// click opens the list of all the chat's non-archived children — running, failed, and
// idle — each row showing its status, model, reasoning level and live step and opening
// that child on click. A single child still opens on a click of the chip itself. The
// chip stays while an error is tracked after its siblings finish, so a failure does not
// disappear when the last run settles. A running row's timer is the run's age, not the
// current step's: the step clock resets at every model/tool boundary, which is why the
// old tooltip's number never got large.
const RunningSubagentsChip = () => {
	const accessor = useAccessor()
	const chatThreadsService = accessor.get('IChatThreadService')
	const chatThreadsState = useChatThreadsState()
	const threadId = chatThreadsState.currentThreadId
	// A child's write is no longer a window-wide state change, so the chip re-renders on
	// its children's state and stream transitions directly: `running` is derived from
	// the stream state, not written on the thread.
	useChildThreadActivity(threadId ?? '')

	const children = threadId ? chatThreadsService.listChildThreads(threadId) : []
	const withState = children.map(child => ({ child, state: subagentLifecycleOf(child) }))
	const running = withState.filter(entry => entry.state === 'running').map(entry => entry.child)
	const errored = withState.filter(entry => entry.state === 'error').map(entry => entry.child)
	const idleCount = withState.filter(entry => entry.state === 'idle').length
	const visible = running.length > 0 || errored.length > 0
	const [isOpen, setIsOpen] = useState(false)
	// An open menu must tick even when the child is silent (a long model call or tool
	// emits no state change), so the run age on screen keeps moving.
	const [, setClockTick] = useState(0)
	const { refs, floatingStyles, context } = useFloating({
		open: isOpen,
		onOpenChange: setIsOpen,
		placement: 'top-start',
		strategy: 'fixed',
		middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 })],
		whileElementsMounted: autoUpdate,
	})
	const hover = useHover(context, { enabled: visible, move: false, handleClose: safePolygon() })
	const { getReferenceProps, getFloatingProps } = useInteractions([hover])

	useEffect(() => {
		if (!visible) setIsOpen(false)
	}, [visible])

	useEffect(() => {
		if (!isOpen) return
		const timer = setInterval(() => setClockTick(tick => tick + 1), 1000)
		return () => clearInterval(timer)
	}, [isOpen])

	if (!visible) return null

	const openChild = (childThreadId: string) => {
		setIsOpen(false)
		void chatThreadsService.switchToThread(childThreadId)
	}
	const ordered = withState
		.sort((a, b) => {
			const rank = { running: 0, error: 1, idle: 2 } as const
			return rank[a.state] - rank[b.state]
		})
		.map(entry => entry.child)

	return <>
		<button
			ref={refs.setReference}
			{...getReferenceProps({
				type: 'button',
				className: 'flex items-center gap-1 shrink-0 text-xs text-void-fg-3 select-none cursor-pointer bg-transparent border-0 p-0 hover:text-void-fg-1 transition-colors',
				// One child is still a direct jump, as before. With several, the chip is a
				// menu: clicking must not silently pick the first one.
				onClick: () => {
					if (children.length === 1) openChild(children[0].childThreadId)
					else setIsOpen(open => !open)
				},
				'aria-haspopup': 'menu',
				'aria-expanded': isOpen,
			})}
			data-void-running-subagents={running.length}
			data-void-error-subagents={errored.length}
		>
			<span className={`size-1.5 rounded-full ${running.length > 0 ? 'bg-blue-500 animate-pulse' : 'bg-red-500'}`} />
			<span className='whitespace-nowrap'>
				{[
					running.length > 0 ? `${running.length} running` : null,
					errored.length > 0 ? `${errored.length} error` : null,
				].filter(Boolean).join(' · ')}
			</span>
		</button>
		{isOpen && ordered.length > 0 && (
			<div
				ref={refs.setFloating}
				style={floatingStyles}
				{...getFloatingProps()}
				data-void-subagent-menu=''
				className='z-[100] w-80 max-h-80 overflow-y-auto rounded border border-void-border-3 bg-void-bg-1 shadow-lg py-1'
			>
				<div className='px-2 py-1 text-[11px] text-void-fg-4'>
					{running.length} running · {idleCount} idle{errored.length > 0 ? ` · ${errored.length} error` : ''}
				</div>
				{ordered.map(child => {
					const status = child.running ? 'running' : (child.resultStatus ?? 'idle')
					const tone = child.running
						? 'bg-blue-500 animate-pulse'
						: child.resultStatus === 'error'
							? 'bg-red-500'
							: child.resultStatus === 'done' ? 'bg-green-500' : 'bg-yellow-500'
					const route = [child.lastRunModel, child.lastRunReasoningEffort ? `reasoning: ${child.lastRunReasoningEffort}` : null]
						.filter((part): part is string => !!part)
						.join(' · ')
					const step = child.running && child.current
						? `${child.current.tool ?? child.current.detail ?? child.current.phase}`
						: ''
					return <button
						key={child.childThreadId}
						type='button'
						data-void-subagent-menu-item={child.childThreadId}
						className='w-full text-left px-2 py-1.5 hover:bg-void-bg-3 transition-colors flex flex-col gap-0.5'
						onClick={() => openChild(child.childThreadId)}
					>
						<span className='flex items-center gap-1.5 min-w-0'>
							<span className={`size-1.5 rounded-full flex-shrink-0 ${tone}`} />
							<span className='truncate text-xs text-void-fg-2'>{child.alias ?? 'subagent'}</span>
							<span className='ml-auto text-[11px] text-void-fg-4 flex-shrink-0'>
								{status}
								{child.running && child.runElapsedMs !== null && (
									<span data-void-subagent-menu-elapsed={child.runElapsedMs}> · {formatRunElapsedOf(child.runElapsedMs)}</span>
								)}
							</span>
						</span>
						{route && <span className='pl-3 text-[11px] text-void-fg-4 truncate' title={route}>{route}</span>}
						{step && <span className='pl-3 text-[11px] text-void-fg-4 truncate'>{step}</span>}
					</button>
				})}
			</div>
		)}
	</>
}

const ChatRoleDropdown = ({ className }: { className: string }) => {
	const accessor = useAccessor()

	const chatThreadsService = accessor.get('IChatThreadService')
	const chatThreadsState = useChatThreadsState()
	const currentThreadId = chatThreadsState.currentThreadId
	const currentThread = chatThreadsState.allThreads[currentThreadId]
	const selectedRole = currentThread?.roleName ?? ''

	// Roles are files and nothing watches them, so the list is loaded when the chat
	// changes and when the picker mounts; a role written while the chat is open appears
	// after the next switch, the same staleness `.voidrules` has.
	const [roles, setRoles] = useState<{ name: string, description: string }[]>([])
	const refreshRoles = useCallback(() => {
		chatThreadsService.getAvailableRoles()
			.then(found => setRoles(found))
			.catch(() => setRoles([]))
	}, [chatThreadsService])
	useEffect(() => { refreshRoles() }, [refreshRoles, currentThreadId])

	const options = useMemo(() => ['', ...roles.map(role => role.name)], [roles])
	const descriptionOf = useMemo(() => new Map(roles.map(role => [role.name, role.description])), [roles])

	const onChangeOption = useCallback((roleName: string) => {
		if (!currentThreadId) return
		chatThreadsService.setThreadRole(currentThreadId, roleName === '' ? undefined : roleName)
	}, [chatThreadsService, currentThreadId])

	const labelOf = (roleName: string) => roleName === '' ? 'Default role' : roleName

	return <VoidCustomDropdownBox
		testId='chat-role-picker'
		// A role description is a sentence: without a cap the menu widens past the composer.
		maxWidthPx={340}
		// Opened: re-read the directory, so a role written while this chat was open appears
		// without a switch. Roles are files and nothing watches them.
		onOpenChange={(open) => { if (open) refreshRoles() }}
		className={className}
		options={options}
		selectedOption={selectedRole}
		onChangeOption={onChangeOption}
		getOptionDisplayName={labelOf}
		getOptionDropdownName={labelOf}
		getOptionDropdownDetail={(roleName) => roleName === '' ? 'The built-in persona' : (descriptionOf.get(roleName) || '')}
		getOptionsEqual={(a, b) => a === b}
	/>
}


const nameOfPermissionMode: { [mode in ThreadPermissionMode]: string } = {
	'read_only': 'Read Only',
	'workspace_write': 'Workspace Write',
	'full_access': 'Full Access',
}

const detailOfPermissionMode: { [mode in ThreadPermissionMode]: string } = {
	'read_only': 'Always ask before edits',
	'workspace_write': 'Auto-approve workspace file edits',
	'full_access': 'Auto-approve all tools and commands',
}

// Per-chat permission selector (Read Only / Workspace Write / Full Access).
// Lives in the chat input row next to the model dropdown. The mode is stored
// on the thread and acts as an additional auto-approval source on top of the
// global settings: the more permissive of config and this grant applies, so
// raising a chat's level can skip approvals, but lowering it never restricts
// below what your global settings already allow. Terminal commands remain
// governed by your settings + the command allowlist until 'Full Access'.
const ThreadPermissionDropdown = ({ className }: { className: string }) => {
	const accessor = useAccessor()

	const chatThreadsService = accessor.get('IChatThreadService')
	const chatThreadsState = useChatThreadsState()

	const currentThreadId = chatThreadsState.currentThreadId
	const currentThread = chatThreadsState.allThreads[currentThreadId]
	const permissionMode = normalizeThreadPermissionMode(currentThread?.permissionMode)

	const options: ThreadPermissionMode[] = useMemo(() => threadPermissionModes, [])

	const onChangeOption = useCallback((newVal: ThreadPermissionMode) => {
		if (currentThreadId) chatThreadsService.setThreadPermissionMode(currentThreadId, newVal)
	}, [chatThreadsService, currentThreadId])

	return <VoidCustomDropdownBox
		className={className}
		options={options}
		selectedOption={permissionMode}
		onChangeOption={onChangeOption}
		getOptionDisplayName={(val) => nameOfPermissionMode[val]}
		getOptionDropdownName={(val) => nameOfPermissionMode[val]}
		getOptionDropdownDetail={(val) => detailOfPermissionMode[val]}
		getOptionsEqual={(a, b) => a === b}
	/>

}





// ----- Token usage ring -----
// Wraps the send/stop button with an SVG donut showing totalTokens / contextWindow.
// On hover: shows percentage + per-bucket breakdown (input / output / reasoning / total).

const formatTokenCount = (n: number | undefined): string => {
	if (n === undefined || n === null) return '-'
	if (n < 1_000) return `${n}`
	if (n < 1_000_000) return `${(n / 1_000).toFixed(n < 10_000 ? 2 : 1)}k`
	return `${(n / 1_000_000).toFixed(2)}M`
}

const colorForUsagePct = (pct: number) => {
	if (pct < 50) return '#6d28d9'   // violet-700 (normal)
	if (pct < 80) return '#a16207'   // yellow-700 (warning)
	return '#b91c1c'                  // red-700 (critical)
}

interface TokenUsageRingProps {
	// when usage is undefined the wrapper still renders at the same size, but no
	// ring is drawn — this prevents the send button from shifting once usage arrives
	usage: LLMUsage | undefined;
	contextWindow: number; // model's max input context, in tokens
	cumulativeThisTurn?: LLMUsage | undefined;
	cumulativeThisThread?: LLMUsage | undefined;
	// Perf 2 compaction summary — `latestCompaction` is undefined when the last
	// request didn't trim anything; `cumulativeCompactionThisTurn` /
	// `cumulativeCompactionThisThread` are running totals. All three are optional
	// so callers that don't care about compaction visibility can omit them.
	latestCompaction?: CompactionInfo | undefined;
	cumulativeCompactionThisTurn?: CompactionInfo | undefined;
	cumulativeCompactionThisThread?: CompactionInfo | undefined;
	manualCompactionSavedTokens?: number;
	children: React.ReactNode;
	size?: number;
}

// Format a single LLMUsage block for the tooltip. Returns an array of plain
// text lines (no HTML — react-tooltip's html mode is blocked by Trusted Types).
const formatDuration = (ms: number | undefined): string => {
	if (ms === undefined) return ''
	if (ms < 1000) return `${Math.round(ms)}ms`
	return `${(ms / 1000).toFixed(1)}s`
}

const formatTokenRate = (tokens: number | undefined, ms: number | undefined): string => {
	if (tokens === undefined || !ms || ms === 0) return ''
	const rate = tokens / (ms / 1000)
	return `${rate.toFixed(1)} tok/s`
}

const formatUsageBlock = (label: string, u: LLMUsage | undefined, mode: 'single' | 'cumulative' = 'single'): (string | null)[] => {
	if (!u) return [`${label}: -`]
	const total = u.totalTokens ?? ((u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.reasoningTokens ?? 0))
	const inputLine = u.cachedInputTokens !== undefined
		? `  Input: ${formatTokenCount(u.inputTokens)} (${formatTokenCount(u.cachedInputTokens)} cached)`
		: `  Input: ${formatTokenCount(u.inputTokens)}`
	// Generation rate (excludes TTFT) vs effective rate (includes TTFT).
	// Generation rate is the model's actual throughput; effective rate is what
	// the user experiences end-to-end.
	const rateMs = u.wallMs ?? u.totalMs
	const genMs = (u.wallMs ?? u.totalMs) !== undefined && u.ttftMsSum !== undefined && u.requestCount
		? (u.wallMs ?? u.totalMs)! - u.ttftMsSum : u.totalMs !== undefined && u.ttftMs !== undefined
		? u.totalMs - u.ttftMs : undefined
	const genRate = formatTokenRate(u.outputTokens, genMs)
	const effRate = formatTokenRate(u.outputTokens, rateMs)
	const outputLine = genRate && effRate
		? `  Output: ${formatTokenCount(u.outputTokens)} (${genRate} gen, ${effRate} eff)`
		: effRate
		? `  Output: ${formatTokenCount(u.outputTokens)} (${effRate})`
		: `  Output: ${formatTokenCount(u.outputTokens)}`
	const timingLine: (string | null)[] = []
	if (mode === 'single') {
		// Per-request: TTFT and total duration only
		if (u.ttftMs !== undefined || u.totalMs !== undefined) {
			timingLine.push(`  TTFT: ${formatDuration(u.ttftMs)}, Total: ${formatDuration(u.totalMs)}`)
		}
	} else if (mode === 'cumulative' && u.requestCount !== undefined && u.requestCount > 0) {
		// Cumulative: request count, average TTFT, wall time
		const avgTtft = u.ttftMsSum !== undefined ? Math.round(u.ttftMsSum / u.requestCount) : undefined
		timingLine.push(`  ${u.requestCount} request${u.requestCount !== 1 ? 's' : ''}${avgTtft !== undefined ? `, avg TTFT: ${formatDuration(avgTtft)}` : ''}, ${formatDuration(u.wallMs)}`)
	}
	return [
		`${label}:`,
		inputLine,
		outputLine,
		u.reasoningTokens !== undefined ? `  Reasoning: ${formatTokenCount(u.reasoningTokens)}` : null,
		`  Total: ${formatTokenCount(total)}`,
		...timingLine,
	]
}

// Format one compaction block for the tooltip. `savedTokens` is pre-computed at
// compaction time using the model's calibrated chars/token ratio (see
// `recordTokenUsageCalibration` in ConvertToLLMMessageService) — we don't
// re-divide here so UI numbers stay consistent with the dev-console log even
// as the ratio updates on subsequent requests.
// Legacy fallback: threads persisted before the `savedTokens` field existed
// only carry `savedChars` — fall back to `savedChars/4` in that case so the
// tooltip doesn't show `~- tokens`. 4 is the conservative default (matches the
// `CHARS_PER_TOKEN` fallback in ConvertToLLMMessageService.ts).
// Returns 1 or 3 lines:
//   • Only Light tier fired (the common case): a single total line.
//   • Emergency also fired: total + two indented sub-lines breaking Light vs.
//     Emergency apart. Light = Total − Emergency (derived from totals — we
//     deliberately don't persist Light separately since "Light = what didn't
//     trigger the destructive path" is always a subtraction). The breakdown
//     matters because the two paths have different cost/safety profiles: Light
//     only touches whitelisted tool result bodies (safe, reversible on re-read);
//     Emergency truncates the heaviest-weight message of any role (can chop a
//     user message or assistant reply down to 120 chars).
const formatCompactionBlock = (label: string, c: CompactionInfo | undefined): string[] => {
	if (!c || c.trimmedCount === 0) return [`${label}: none`]
	// Treat NaN as "missing" too, not just `undefined`. A thread that was
	// persisted with a NaN-poisoned cumulative counter from an earlier build
	// would otherwise keep rendering `~NaNM tokens` forever — falling back to
	// savedChars/4 lets those threads self-heal on the next render.
	const approxTokens = (t: number | undefined, chars: number) =>
		t !== undefined && Number.isFinite(t) ? t : Math.round(chars / 4)
	const pluralResult = (n: number) => n === 1 ? 'result' : 'results'
	const pluralMessage = (n: number) => n === 1 ? 'message' : 'messages'
	const rawTotalTokens = approxTokens(c.savedTokens, c.savedChars)
	const emTrim = c.emergencyTrimmedCount ?? 0
	const emChars = c.emergencySavedChars ?? 0
	const emTokens = approxTokens(c.emergencySavedTokens, emChars)
	// Invariant: Total = Light + Emergency, Light ≥ 0 → Total ≥ Emergency.
	// If the stored total violates this (can happen on threads that were
	// active during the NaN-poisoned `_addCompaction` build — `safe()` zeroed
	// the corrupt `savedTokens` on load, while `emergencySavedTokens`
	// preserved its full history across the same runs), clamp the displayed
	// total up to Emergency so the tooltip stays internally consistent.
	// Same clamp applied to trimmedCount in case the same drift affected it.
	// Better than showing `Total: 309k / Emergency: 326k` which looks like a
	// bug; still undercounted vs. reality (lost Light history can't be
	// recovered), but the displayed numbers now satisfy the invariant and
	// self-heal once new Light compactions push Total past Emergency naturally.
	const totalTokens = Math.max(rawTotalTokens, emTokens)
	const totalTrim = Math.max(c.trimmedCount, emTrim)
	const totalLine = `${label}: ${totalTrim} ${pluralResult(totalTrim)}, saved ~${formatTokenCount(totalTokens)} tokens`
	if (emTrim === 0) return [totalLine]
	const lightTrim = totalTrim - emTrim
	const lightTokens = totalTokens - emTokens
	const emLine = `  ↳ emergency trim: ${emTrim} ${pluralMessage(emTrim)}, saved ~${formatTokenCount(emTokens)} tokens`
	// Skip the Light sub-line when derivation collapses to zero — normal when
	// only Emergency actually did work this request, or (historically) when
	// the Total clamp above kicked in and erased the delta. In either case a
	// `saved ~0 tokens` line would be misleading.
	if (lightTrim <= 0 || lightTokens <= 0) return [totalLine, emLine]
	const lightLine = `  ↳ light tier: ${lightTrim} ${pluralResult(lightTrim)}, saved ~${formatTokenCount(lightTokens)} tokens`
	return [totalLine, lightLine, emLine]
}

const TokenUsageRing: React.FC<TokenUsageRingProps> = ({ usage, contextWindow, cumulativeThisTurn, cumulativeThisThread, latestCompaction, cumulativeCompactionThisTurn, cumulativeCompactionThisThread, manualCompactionSavedTokens, children, size = 34 }) => {
	const strokeWidth = 3
	const radius = (size - strokeWidth) / 2
	const hasData = !!usage && contextWindow > 0

	let svgEl: React.ReactNode = null
	let tooltipContent: string | undefined = undefined

	if (hasData && usage) {
		const total = usage.totalTokens ?? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.reasoningTokens ?? 0))
		const rawPct = (total / contextWindow) * 100
		const clampedPct = Math.max(0, Math.min(100, rawPct))
		const circumference = 2 * Math.PI * radius
		const dashOffset = circumference * (1 - clampedPct / 100)
		const color = colorForUsagePct(clampedPct)

		const displayPct = rawPct < 0.01 ? '<0.01%' : rawPct < 1 ? `${rawPct.toFixed(2)}%` : `${rawPct.toFixed(1)}%`
		// Use plain text (no HTML) because the renderer enforces Trusted Types and
		// react-tooltip's html mode would set innerHTML directly, which is blocked.
		// `cachedInputTokens` is the portion of `inputTokens` served from the provider's
		// prompt cache (OpenAI `prompt_tokens_details.cached_tokens`, mirrored by OpenRouter,
		// DeepSeek, etc.). Only show the line when the server actually reported a value —
		// an undefined field means the server doesn't expose it, which is different from 0.
		// Tooltip layout:
		//   1. Context-window ring summary (per-request, drives the ring color)
		//   2. Last request breakdown (the per-request snapshot the ring is based on)
		//   3. Cumulative this turn (sum across all loop iterations of the current user turn)
		//   4. Cumulative this thread (lifetime sum across the whole chat history)
		// The cumulative blocks are critical because agent loops issue many requests
		// per turn — total billed tokens grow ~O(N²) while the ring only shows the
		// last request's input.
		// Only render the compaction section when something has ever been
		// compacted on this thread — on short threads with no compaction this
		// keeps the tooltip compact. We gate on cumulative-this-thread because
		// per-turn and latest reset to undefined during quiet periods.
		const manualCompactionLines = manualCompactionSavedTokens && manualCompactionSavedTokens > 0
			? [``, `Manual compaction: saved ~${formatTokenCount(manualCompactionSavedTokens)} tokens per turn`]
			: []
		const hasAnyCompaction = !!cumulativeCompactionThisThread && cumulativeCompactionThisThread.trimmedCount > 0
		// Each `formatCompactionBlock` returns 1–2 lines (2 when the emergency
		// trim fired — see block comment on that fn). Flatten + indent here so
		// the "Emergency trim" sub-line sits visually nested under its parent.
		const indent = (lines: string[]) => lines.map(l => `  ${l}`)
		// `cumulativeThisTurn` is in-memory only — it resets on each new user
		// message, so persisting it would desync with the "turn boundary" logic.
		// After a window restart there's no active turn yet, so this value is
		// undefined even though `usage` (last request, which IS persisted) has
		// data. Falling back to `usage` here means the "this turn" block shows
		// at minimum the last-known request — truthful ("we know at least this
		// much happened in the latest turn") and keeps the tooltip informative
		// immediately after restart instead of showing a bare dash.
		// Same reasoning for `cumulativeCompactionThisTurn`.
		const effectiveThisTurn = cumulativeThisTurn ?? usage
		const effectiveCompactionThisTurn = cumulativeCompactionThisTurn ?? latestCompaction
		const compactionLines = hasAnyCompaction ? [
			``,
			`History compaction`,
			...indent(formatCompactionBlock('Last request', latestCompaction)),
			...indent(formatCompactionBlock('This turn', effectiveCompactionThisTurn)),
			...indent(formatCompactionBlock('This thread', cumulativeCompactionThisThread)),
		] : []
		tooltipContent = [
			`Context window usage`,
			`${formatTokenCount(total)} / ${formatTokenCount(contextWindow)} (${displayPct})`,
			``,
			...formatUsageBlock('Last request', usage, 'single'),
			``,
			...formatUsageBlock('Cumulative this turn', effectiveThisTurn, 'cumulative'),
			``,
			...formatUsageBlock('Cumulative this thread', cumulativeThisThread, 'cumulative'),
			...manualCompactionLines,
			...compactionLines,
		].filter(s => s !== null).join('\n')

		svgEl = (
			<svg
				className='absolute inset-0'
				width={size}
				height={size}
				style={{ transform: 'rotate(-90deg)' }}
			>
				<circle
					cx={size / 2}
					cy={size / 2}
					r={radius}
					stroke='rgba(180,180,180,0.45)'
					strokeWidth={strokeWidth}
					fill='none'
				/>
				<circle
					cx={size / 2}
					cy={size / 2}
					r={radius}
					stroke={color}
					strokeWidth={strokeWidth}
					fill='none'
					strokeDasharray={circumference}
					strokeDashoffset={dashOffset}
					strokeLinecap='butt'
					style={{ transition: 'stroke-dashoffset 250ms ease, stroke 250ms ease' }}
				/>
			</svg>
		)
	}

	return (
		<div
			className='relative flex items-center justify-center flex-shrink-0'
			style={{ width: size, height: size }}
			data-tooltip-id={hasData ? 'void-tooltip' : undefined}
			data-tooltip-content={tooltipContent}
			data-tooltip-place={hasData ? 'left' : undefined}
		>
			{svgEl}
			<div className='relative z-1 flex items-center justify-center'>{children}</div>
		</div>
	)
}

// Chooses whether to wrap the send/stop button in a ring based on the current chat
// thread's latest usage and the active model's context window.
const SubmitButtonWithUsageRing: React.FC<{ threadId: string; featureName: FeatureName; children: React.ReactNode }> = ({ threadId, featureName, children }) => {
	const settingsState = useSettingsState()
	const usage = useChatThreadLatestUsage(threadId)
	const cumulative = useChatThreadCumulativeUsage(threadId)
	const compaction = useChatThreadCompaction(threadId)
	const { allThreads } = useChatThreadsState()
	const manualCompactionSavedTokens = allThreads[threadId]?.compactionSavedTokens

	const modelSelection = settingsState.modelSelectionOfFeature[featureName]
	// Always render the wrapper so the send button doesn't jump sideways when
	// usage first becomes available. TokenUsageRing hides the SVG when there's
	// no data, but keeps the size reserved.
	const contextWindow = modelSelection
		? getModelCapabilities(modelSelection.providerName, modelSelection.modelName, settingsState.overridesOfModel).contextWindow
		: 0

	return (
		<TokenUsageRing
			usage={usage}
			contextWindow={contextWindow}
			cumulativeThisTurn={cumulative.thisTurn}
			cumulativeThisThread={cumulative.thisThread}
			latestCompaction={compaction.latest}
			cumulativeCompactionThisTurn={compaction.thisTurn}
			cumulativeCompactionThisThread={compaction.thisThread}
			manualCompactionSavedTokens={manualCompactionSavedTokens}
		>
			{children}
		</TokenUsageRing>
	)
}


const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
type ImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
const extForMime: Record<ImageMimeType, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }

const IMAGE_MAX_DIMENSION = 1024
const IMAGE_JPEG_QUALITY = 0.85

const compressImage = (file: File, mimeType: ImageMimeType): Promise<{ bytes: Uint8Array, mimeType: ImageMimeType }> => {
	// GIFs: skip resize to preserve animation
	if (mimeType === 'image/gif') {
		return file.arrayBuffer().then(ab => ({ bytes: new Uint8Array(ab), mimeType }))
	}
	return new Promise((resolve, reject) => {
		const img = new Image()
		const url = URL.createObjectURL(file)
		img.onload = () => {
			URL.revokeObjectURL(url)
			let { width, height } = img
			const longest = Math.max(width, height)
			if (longest > IMAGE_MAX_DIMENSION) {
				const scale = IMAGE_MAX_DIMENSION / longest
				width = Math.round(width * scale)
				height = Math.round(height * scale)
			}

			const canvas = document.createElement('canvas')
			canvas.width = width
			canvas.height = height
			const ctx = canvas.getContext('2d')!
			ctx.drawImage(img, 0, 0, width, height)

			// Re-encode PNGs as WebP for smaller size; JPEG/WebP keep their format
			const outputMime: ImageMimeType = mimeType === 'image/png' ? 'image/webp' : mimeType
			const quality = outputMime === 'image/webp' || outputMime === 'image/jpeg' ? IMAGE_JPEG_QUALITY : undefined
			canvas.toBlob(
				blob => {
					if (!blob) { reject(new Error('Canvas toBlob failed')); return }
					blob.arrayBuffer().then(ab => resolve({ bytes: new Uint8Array(ab), mimeType: outputMime }))
				},
				outputMime,
				quality,
			)
		}
		img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Failed to load image')) }
		img.src = url
	})
}

const pendingImageData = new Map<string, { blobUrl: string, bytes: Uint8Array | null }>()

const cleanupPendingImage = (uriPath: string) => {
	const entry = pendingImageData.get(uriPath)
	if (entry) {
		URL.revokeObjectURL(entry.blobUrl)
		pendingImageData.delete(uriPath)
	}
}

// Free the raw bytes but keep the blob URL alive for thumbnails.
const releasePendingImageBytes = (uriPath: string) => {
	const entry = pendingImageData.get(uriPath)
	if (entry) entry.bytes = null
}

const flushPendingImages = async (selections: StagingSelectionItem[], fileService: { writeFile(uri: URI, content: any): Promise<any> }) => {
	for (const s of selections) {
		if (s.type !== 'Image') continue
		const entry = pendingImageData.get(s.uri.path)
		if (!entry?.bytes) continue
		await fileService.writeFile(s.uri, VSBuffer.wrap(entry.bytes))
		cleanupPendingImage(s.uri.path)
	}
}

const useImageUploadEnabled = () => {
	const settingsState = useSettingsState()
	return useMemo(() => {
		const chatModel = settingsState.modelSelectionOfFeature['Chat']
		if (!chatModel) return false
		const caps = getModelCapabilities(chatModel.providerName, chatModel.modelName, settingsState.overridesOfModel)
		if (caps.supportsVision) return true
		return settingsState.modelSelectionOfFeature['VisionHelper'] !== null
	}, [settingsState.modelSelectionOfFeature, settingsState.overridesOfModel])
}

const useImageAttach = (selections: StagingSelectionItem[] | undefined, setSelections: ((s: StagingSelectionItem[]) => void) | undefined) => {
	const accessor = useAccessor()
	const fileInputRef = useRef<HTMLInputElement>(null)

	const handleImageFiles = useCallback(async (files: FileList | File[]) => {
		if (!setSelections || !selections) return
		// The image belongs to the thread that attached it, so it is written inside
		// that thread's own directory under global storage — not into one flat
		// folder shared by every thread in the roaming profile, where deleting one
		// thread could delete an image another was still rendering. The service owns
		// that path; see common/threadImagePaths.ts.
		const chatThreadsService = accessor.get('IChatThreadService')

		const newSelections: StagingSelectionItem[] = []
		for (const file of files) {
			if (!IMAGE_MIME_TYPES.has(file.type)) continue
			const srcMime = file.type as ImageMimeType
			const id = generateUuid()
			const fileName = file.name || `pasted-image.${extForMime[srcMime]}`

			const { bytes, mimeType } = await compressImage(file, srcMime)
			const ext = extForMime[mimeType]
			const fileUri = chatThreadsService.newImageUriInCurrentThread(`${id}.${ext}`)

			const blob = new Blob([bytes], { type: mimeType })
			const blobUrl = URL.createObjectURL(blob)
			pendingImageData.set(fileUri.path, { blobUrl, bytes })

			newSelections.push({
				type: 'Image',
				uri: fileUri,
				mimeType,
				fileName,
				state: { wasAddedAsCurrentFile: false },
			})
		}
		if (newSelections.length > 0) {
			setSelections([...selections, ...newSelections])
		}
	}, [accessor, selections, setSelections])

	const onPaste = useCallback((e: React.ClipboardEvent) => {
		const items = e.clipboardData?.items
		if (!items) return
		const imageFiles: File[] = []
		for (const item of items) {
			if (item.kind === 'file' && IMAGE_MIME_TYPES.has(item.type)) {
				const file = item.getAsFile()
				if (file) imageFiles.push(file)
			}
		}
		if (imageFiles.length > 0) {
			e.preventDefault()
			handleImageFiles(imageFiles)
		}
	}, [handleImageFiles])

	const onDrop = useCallback((e: React.DragEvent) => {
		const files = e.dataTransfer?.files
		if (!files) return
		const imageFiles: File[] = []
		for (const file of files) {
			if (IMAGE_MIME_TYPES.has(file.type)) imageFiles.push(file)
		}
		if (imageFiles.length > 0) {
			e.preventDefault()
			e.stopPropagation()
			handleImageFiles(imageFiles)
		}
	}, [handleImageFiles])

	const onDragOver = useCallback((e: React.DragEvent) => {
		if (e.dataTransfer?.types?.includes('Files')) {
			e.preventDefault()
		}
	}, [])

	return { onPaste, onDrop, onDragOver, handleImageFiles, fileInputRef }
}

interface VoidChatAreaProps {
	// Required
	children: React.ReactNode; // This will be the input component

	// Form controls
	onSubmit: () => void;
	onAbort: () => void;

	isStreaming: boolean;
	isDisabled?: boolean;
	divRef?: React.RefObject<HTMLDivElement | null>;

	// when provided, the send/stop button is wrapped with a ring showing
	// totalTokens / model.contextWindow for the latest LLM usage on this thread
	threadIdForUsageRing?: string;

	// UI customization
	className?: string;
	showModelDropdown?: boolean;
	showSelections?: boolean;
	showProspectiveSelections?: boolean;
	loadingIcon?: React.ReactNode;

	selections?: StagingSelectionItem[]
	setSelections?: (s: StagingSelectionItem[]) => void

	imageAttach?: ReturnType<typeof useImageAttach>;

	onClickAnywhere?: () => void;
	// Optional close button
	onClose?: () => void;

	featureName: FeatureName;

	// Per-thread reasoning overrides (independent toggle per tab)
	threadReasoningOptions?: ModelSelectionOptions;
	onChangeThreadReasoningOptions?: (opts: Partial<ModelSelectionOptions>) => void;
}

export const VoidChatArea: React.FC<VoidChatAreaProps> = ({
	children,
	onSubmit,
	onAbort,
	onClose,
	onClickAnywhere,
	divRef,
	isStreaming = false,
	isDisabled = false,
	className = '',
	showModelDropdown = true,
	showSelections = false,
	showProspectiveSelections = false,
	selections,
	setSelections,
	featureName,
	loadingIcon,
	threadIdForUsageRing,
	imageAttach,
	threadReasoningOptions,
	onChangeThreadReasoningOptions,
}) => {
	const _fallbackImageAttach = useImageAttach(selections, setSelections)
	const { onPaste, onDrop, onDragOver, handleImageFiles, fileInputRef } = imageAttach ?? _fallbackImageAttach
	const imageUploadEnabled = useImageUploadEnabled()

	return (
		<div
			ref={divRef}
			className={`
				gap-x-1
                flex flex-col p-2 relative input text-left shrink-0
                rounded-md
                bg-void-bg-1
				transition-all duration-200
				border border-void-border-3 focus-within:border-void-border-1 hover:border-void-border-1
				max-h-[80vh] overflow-y-auto
                ${className}
            `}
			onClick={(e) => {
				onClickAnywhere?.()
			}}
			onPaste={imageUploadEnabled ? onPaste : undefined}
			onDrop={imageUploadEnabled ? onDrop : undefined}
			onDragOver={imageUploadEnabled ? onDragOver : undefined}
		>
			{/* Selections section */}
			{showSelections && selections && setSelections && (
				<SelectedFiles
					type='staging'
					selections={selections}
					setSelections={setSelections}
					showProspectiveSelections={showProspectiveSelections}
				/>
			)}

			{/* Input section */}
			<div className="relative w-full">
				{children}

				{/* Close button (X) if onClose is provided */}
				{onClose && (
					<div className='absolute -top-1 -right-1 cursor-pointer z-1'>
						<IconX
							size={12}
							className="stroke-[2] opacity-80 text-void-fg-3 hover:brightness-95"
							onClick={onClose}
						/>
					</div>
				)}
			</div>

			{/* Bottom row */}
			<div className='flex flex-row justify-between items-end gap-1'>
				{showModelDropdown && (
					// One wrapping row holding all input-row controls. Order is
					// grouped semantically: behavior chips first (chat mode,
					// permission), then the model pair (thinking level, model) —
					// thinking is a property of the selected model, so they stay
					// adjacent. The pair sits in its own nested flex container,
					// so when the row is too narrow the pair moves to the next
					// line TOGETHER (behavior chips stay on line 1) instead of
					// the model drifting down alone. The pair has `flex-auto`
					// and the model inside it `flex-auto min-w-0`, so the model
					// still stretches to the row's right edge and ellipsizes
					// long names (its dropdown menu still shows full names).
					// `flex-1 min-w-0` on the row lets it shrink below its
					// content instead of overflowing the chat area horizontally.
					<div className='flex flex-wrap items-center gap-x-1.5 gap-y-1 flex-1 min-w-0 text-nowrap'>
						{featureName === 'Chat' && <ChatModeDropdown className='text-xs text-void-fg-3 bg-void-bg-1 border border-void-border-2 rounded py-0.5 px-1' />}
						{featureName === 'Chat' && <ThreadPermissionDropdown className='text-xs text-void-fg-3 bg-void-bg-1 border border-void-border-2 rounded py-0.5 px-1' />}
						{featureName === 'Chat' && <ChatRoleDropdown className='text-xs text-void-fg-3 bg-void-bg-1 border border-void-border-2 rounded py-0.5 px-1' />}
						{featureName === 'Chat' && <RunningSubagentsChip />}
						<div className='flex flex-wrap items-center gap-x-1.5 gap-y-1 flex-auto min-w-0'>
							<ReasoningOptionSlider featureName={featureName} threadOptions={threadReasoningOptions} onChangeThreadOptions={onChangeThreadReasoningOptions} />
							<ModelDropdown featureName={featureName} className='text-xs text-void-fg-3 bg-void-bg-1 rounded flex-auto min-w-0' />
						</div>
					</div>
				)}

				<div className="flex items-center gap-1.5 shrink-0">

					{isStreaming && loadingIcon}

					{setSelections && imageUploadEnabled && (
						<>
							<input
								ref={fileInputRef}
								type='file'
								accept='image/png,image/jpeg,image/webp,image/gif'
								multiple
								className='hidden'
								onChange={(e) => {
									if (e.target.files && e.target.files.length > 0) {
										handleImageFiles(Array.from(e.target.files))
									}
									e.target.value = ''
								}}
							/>
							<button
								type='button'
								className='flex items-center justify-center cursor-pointer rounded-md p-1 text-void-fg-3 hover:text-void-fg-1 hover:bg-void-bg-2 transition-colors duration-150'
								onClick={() => fileInputRef.current?.click()}
								data-tooltip-id='void-tooltip'
								data-tooltip-content='Attach image'
								data-tooltip-place='top'
							>
								<ImageIcon size={18} className='stroke-[1.5]' />
							</button>
						</>
					)}

					{(() => {
						// One button only: Stop when streaming and empty,
						// otherwise Submit (streaming + typing queues on press).
						// Esc still aborts any run; clearing the input brings
						// Stop back.
						const submitBtn = isStreaming
							? <ButtonSubmit onClick={onSubmit} disabled={isDisabled} data-tooltip-id='void-tooltip' data-tooltip-content='Queue message' data-tooltip-place='top' />
							: <ButtonSubmit onClick={onSubmit} disabled={isDisabled} />
						const button = isStreaming && isDisabled
							? <ButtonStop onClick={onAbort} />
							: submitBtn
						if (!threadIdForUsageRing) return button
						return (
							<SubmitButtonWithUsageRing threadId={threadIdForUsageRing} featureName={featureName}>
								{button}
							</SubmitButtonWithUsageRing>
						)
					})()}
				</div>

			</div>
		</div>
	);
};




type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement>
const DEFAULT_BUTTON_SIZE = 22;
export const ButtonSubmit = ({ className, disabled, ...props }: ButtonProps & Required<Pick<ButtonProps, 'disabled'>>) => {

	return <button
		type='button'
		className={`rounded-full flex-shrink-0 flex-grow-0 flex items-center justify-center
			${disabled ? 'bg-vscode-disabled-fg cursor-default' : 'bg-white cursor-pointer'}
			${className}
		`}
		// data-tooltip-id='void-tooltip'
		// data-tooltip-content={'Send'}
		// data-tooltip-place='left'
		{...props}
	>
		<IconArrowUp size={DEFAULT_BUTTON_SIZE} className="stroke-[2] p-[2px]" />
	</button>
}

export const ButtonStop = ({ className, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => {
	return <button
		className={`rounded-full flex-shrink-0 flex-grow-0 cursor-pointer flex items-center justify-center
			bg-white
			${className}
		`}
		type='button'
		{...props}
	>
		<IconSquare size={DEFAULT_BUTTON_SIZE} className="stroke-[3] p-[7px]" />
	</button>
}



// ── Manual compaction dialog ──────────────────────────────────────────
const CompactDialog = ({ onConfirm, onCancel, getPlan }: {
	onConfirm: (percent: number, protectTurns: number) => void
	onCancel: () => void
	// The plan the compaction would follow, asked for the currently selected turn
	// count. It comes from the same function the compaction runs, so the preview
	// below cannot disagree with what the button does.
	getPlan: (turns: number) => (CompactionPlan & { charsPerToken: number }) | null
}) => {
	const [percent, setPercent] = useState(70)
	const [protectTurns, setProtectTurns] = useState(3)
	const plan = getPlan(protectTurns)
	const approx = (chars: number) => chars >= 1000 ? `${Math.round(chars / 1000).toLocaleString()}k` : `${chars}`
	const turnWord = (n: number) => `${n} turn${n === 1 ? '' : 's'}`
	return (
		<div className='flex flex-col gap-2 p-3 rounded-md border border-void-border-1 bg-void-bg-1 text-sm'>
			<div className='flex items-center justify-between'>
				<span className='text-void-fg-2 font-medium'>Compact conversation</span>
				<button type='button' onClick={onCancel} className='text-void-fg-3 hover:text-void-fg-1 cursor-pointer'>
					<X size={14} />
				</button>
			</div>
			<div className='text-void-fg-3 text-xs'>
				Summarize old messages using the current model. Recent conversations are kept intact.
			</div>
			<div className='flex items-center gap-2'>
				<span className='text-void-fg-3 text-xs w-20 shrink-0'>Compression</span>
				<input
					type='range'
					min={50}
					max={95}
					step={5}
					value={percent}
					onChange={(e) => setPercent(Number(e.target.value))}
					className='flex-1 accent-white h-1 cursor-pointer'
				/>
				<span className='text-void-fg-3 text-xs w-10 text-right'>{percent}%</span>
			</div>
			<div className='text-void-fg-3 text-xs'>
				Summary will target ~{Math.round(100 - percent)}% of original size
			</div>
			<div className='flex items-center gap-2'>
				<span className='text-void-fg-3 text-xs w-20 shrink-0'>Keep last</span>
				<input
					type='range'
					min={1}
					max={10}
					step={1}
					value={protectTurns}
					onChange={(e) => setProtectTurns(Number(e.target.value))}
					className='flex-1 accent-white h-1 cursor-pointer'
				/>
				<span className='text-void-fg-3 text-xs w-10 text-right'>{protectTurns} turn{protectTurns !== 1 ? 's' : ''}</span>
			</div>
			{plan && (
				<div className='flex flex-col gap-0.5 text-xs'>
					{plan.canCompact ? (
						<>
							<span className='text-void-fg-3'>
								{/* The turn count is shown only when the turn rule won. Under
								    `cutInsideTurn` the boundary moved inside the newest turn,
								    so whole turns kept can be 0 while messages are still
								    kept — and the warning below is the honest description. */}
								{plan.cutInsideTurn
									? `Keeps ${plan.keptMessages} message${plan.keptMessages !== 1 ? 's' : ''}`
									: `Keeps the last ${turnWord(plan.turnsKept)} · ${plan.keptMessages} message${plan.keptMessages !== 1 ? 's' : ''}`}
								{' '}(~{approx(plan.keptChars)} chars, ~{Math.round(plan.keptChars / plan.charsPerToken).toLocaleString()} tokens)
								{' '}· summarises {plan.droppedMessages} (~{approx(plan.droppedChars)} chars)
							</span>
							{plan.cutInsideTurn && (
								<span className='text-void-warning'>
									The last {turnWord(protectTurns)} exceed the retention budget, so the older
									steps of the newest turn are summarised too — the newest steps stay intact.
								</span>
							)}
						</>
					) : (
						<span className='text-void-warning'>
							{plan.userTurns < protectTurns
								? `This thread has ${turnWord(plan.userTurns)}; keeping the last ${protectTurns} keeps all of it.`
								: `Nothing to compact outside the last ${turnWord(protectTurns)}.`}
						</span>
					)}
				</div>
			)}
			<div className='flex justify-end gap-2 mt-1'>
				<button
					type='button'
					onClick={onCancel}
					className='px-2 py-1 text-xs text-void-fg-3 hover:text-void-fg-1 cursor-pointer rounded border border-void-border-2 hover:border-void-border-1'
				>
					Cancel
				</button>
				<button
					type='button'
					disabled={!plan?.canCompact}
					onClick={() => onConfirm(percent, protectTurns)}
					className='px-2 py-1 text-xs text-white bg-void-fg-3 hover:bg-void-fg-2 cursor-pointer rounded'
				>
					Compact
				</button>
			</div>
		</div>
	)
}

const scrollToBottom = (divRef: { current: HTMLElement | null }) => {
	if (divRef.current) {
		const el = divRef.current
		el.scrollTop = el.scrollHeight - el.clientHeight
	}
};



export { getRelative, getFolderName, getBasename } from './sidebarChatHelpers.js';



export { voidOpenFileFn } from './sidebarChatHelpers.js';


const ImageThumbnail = ({ uri, mimeType, fileName, onRemove }: { uri: URI, mimeType: string, fileName: string, onRemove?: () => void }) => {
	const accessor = useAccessor()
	const [blobUrl, setBlobUrl] = useState<string | null>(() => pendingImageData.get(uri.path)?.blobUrl ?? null)
	const [expanded, setExpanded] = useState(false)
	useEffect(() => {
		const pending = pendingImageData.get(uri.path)
		if (pending) {
			setBlobUrl(pending.blobUrl)
			// Also try loading from disk in the background. Once the file is
			// available, swap to a fresh blob URL and free the pending entry.
			const fileService = accessor.get('IFileService')
			let cancelled = false
			fileService.readFile(uri).then(content => {
				if (cancelled) return
				const blob = new Blob([content.value.buffer], { type: mimeType })
				setBlobUrl(URL.createObjectURL(blob))
				cleanupPendingImage(uri.path)
			}).catch(() => { })
			return () => { cancelled = true }
		}
		let revoked = false
		const fileService = accessor.get('IFileService')
		fileService.readFile(uri).then(content => {
			if (revoked) return
			const blob = new Blob([content.value.buffer], { type: mimeType })
			setBlobUrl(URL.createObjectURL(blob))
		}).catch(e => {
			console.warn('[ImageThumbnail] Failed to read image:', uri.toString(), e)
			// Retry with file:// scheme in case the URI scheme changed
			if (uri.scheme !== 'file' && uri.path) {
				const fileUri = URI.file(uri.path)
				fileService.readFile(fileUri).then(content => {
					if (revoked) return
					const blob = new Blob([content.value.buffer], { type: mimeType })
					setBlobUrl(URL.createObjectURL(blob))
				}).catch(() => { })
			}
		})
		return () => { revoked = true }
	}, [uri.path])

	return (
		<>
			<div
				className='relative group rounded-sm overflow-hidden border border-void-border-1 h-6 w-6 flex items-center justify-center cursor-pointer bg-void-bg-1 hover:brightness-95 transition-all duration-150 flex-shrink-0'
				onClick={(e) => { e.stopPropagation(); if (blobUrl) setExpanded(true) }}
				data-tooltip-id='void-tooltip'
				data-tooltip-content={`${fileName} (${mimeType})`}
				data-tooltip-place='top'
				data-tooltip-delay-show={3000}
			>
				{blobUrl
					? <img src={blobUrl} alt='' className='h-full w-full object-cover' />
					: <ImageIcon size={10} className='text-void-fg-3' />
				}
				{onRemove && (
					<div
						className='absolute top-0 right-0 cursor-pointer rounded-full bg-black/60 p-px opacity-0 group-hover:opacity-100 transition-opacity'
						onClick={(e) => { e.stopPropagation(); onRemove() }}
					>
						<X className='stroke-[2] text-white' size={8} />
					</div>
				)}
			</div>

			{expanded && blobUrl && (
				<div
					className='fixed inset-0 z-50 flex items-center justify-center bg-black/70'
					onClick={() => setExpanded(false)}
				>
					<img
						src={blobUrl}
						alt={fileName}
						className='max-w-[80vw] max-h-[80vh] object-contain rounded-md shadow-2xl'
						onClick={(e) => e.stopPropagation()}
					/>
				</div>
			)}
		</>
	)
}

export const SelectedFiles = (
	{ type, selections, setSelections, showProspectiveSelections, messageIdx, }:
		| { type: 'past', selections: StagingSelectionItem[]; setSelections?: undefined, showProspectiveSelections?: undefined, messageIdx: number, }
		| { type: 'staging', selections: StagingSelectionItem[]; setSelections: ((newSelections: StagingSelectionItem[]) => void), showProspectiveSelections?: boolean, messageIdx?: number }
) => {

	const accessor = useAccessor()
	const commandService = accessor.get('ICommandService')
	const modelReferenceService = accessor.get('IVoidModelService')




	// state for tracking prospective files
	const { uri: currentURI } = useActiveURI()
	const [recentUris, setRecentUris] = useState<URI[]>([])
	const maxRecentUris = 10
	const maxProspectiveFiles = 3
	useEffect(() => { // handle recent files
		if (!currentURI) return
		setRecentUris(prev => {
			const withoutCurrent = prev.filter(uri => uri.fsPath !== currentURI.fsPath) // remove duplicates
			const withCurrent = [currentURI, ...withoutCurrent]
			return withCurrent.slice(0, maxRecentUris)
		})
	}, [currentURI])
	const [prospectiveSelections, setProspectiveSelections] = useState<StagingSelectionItem[]>([])


	// handle prospective files
	useEffect(() => {
		const computeRecents = async () => {
			const prospectiveURIs = recentUris
				.filter(uri => !selections.find(s => s.type === 'File' && s.uri.fsPath === uri.fsPath))
				.slice(0, maxProspectiveFiles)

			const answer: StagingSelectionItem[] = []
			for (const uri of prospectiveURIs) {
				answer.push({
					type: 'File',
					uri: uri,
					language: await modelReferenceService.asyncWithModel(uri, async ({ model }) => model?.getLanguageId() || 'plaintext'),
					state: { wasAddedAsCurrentFile: false },
				})
			}
			return answer
		}

		// add a prospective file if type === 'staging' and if the user is in a file, and if the file is not selected yet
		if (type === 'staging' && showProspectiveSelections) {
			computeRecents().then((a) => setProspectiveSelections(a))
		}
		else {
			setProspectiveSelections([])
		}
	}, [recentUris, selections, type, showProspectiveSelections])


	const allSelections = [...selections, ...prospectiveSelections]

	if (allSelections.length === 0) {
		return null
	}

	return (
		<div className='flex items-center flex-wrap text-left relative gap-x-0.5 gap-y-1 pb-0.5'>

			{allSelections.map((selection, i) => {

				const isThisSelectionProspective = i > selections.length - 1

				const thisKey = selection.type === 'CodeSelection' ? selection.type + selection.language + selection.range + selection.state.wasAddedAsCurrentFile + selection.uri.fsPath
					: selection.type === 'File' ? selection.type + selection.language + selection.state.wasAddedAsCurrentFile + selection.uri.fsPath
						: selection.type === 'Folder' ? selection.type + selection.language + selection.state + selection.uri.fsPath
							// Terminal snapshots key off their unique synthetic URI so two
							// captures of the same command never collapse into one chip.
							: selection.type === 'Terminal' ? selection.type + selection.uri.path
								: selection.type === 'Image' ? selection.type + selection.uri.path
									: i

			const SelectionIcon = (
				selection.type === 'File' ? File
					: selection.type === 'Folder' ? Folder
						: selection.type === 'CodeSelection' ? Text
							: selection.type === 'Terminal' ? TerminalSquare
								: (undefined as never)
			)

				if (selection.type === 'Image') {
				return <ImageThumbnail
					key={thisKey}
					uri={selection.uri}
					mimeType={selection.mimeType}
					fileName={selection.fileName}
					onRemove={type === 'staging' ? () => {
						cleanupPendingImage(selection.uri.path)
						setSelections([...selections.slice(0, i), ...selections.slice(i + 1)])
					} : undefined}
				/>
			}

			return <div // container for summarybox and code
					key={thisKey}
					className={`flex flex-col space-y-[1px]`}
				>
					{/* tooltip for file path */}
					<span className="truncate overflow-hidden text-ellipsis"
						data-tooltip-id='void-tooltip'
						data-tooltip-content={
							// Terminal chips: hover shows command + cwd + a few preview
							// lines so the user can recall what's inside without
							// expanding. Cap the preview so a 10K-line capture doesn't
							// render an oversized tooltip portal (same trick as the
							// thread-tab tooltip cap).
							selection.type === 'Terminal'
								? (() => {
									const TERMINAL_TOOLTIP_PREVIEW_LINES = 12
									const TERMINAL_TOOLTIP_MAX_CHARS = 600
									const headerLines: string[] = []
									if (selection.command) headerLines.push(`$ ${selection.command}`)
									if (selection.cwd) headerLines.push(`cwd: ${selection.cwd}`)
									if (typeof selection.exitCode === 'number') headerLines.push(`exit ${selection.exitCode}`)
									const previewLines = selection.text.split('\n').slice(0, TERMINAL_TOOLTIP_PREVIEW_LINES)
									const preview = previewLines.join('\n')
									const body = preview.length > TERMINAL_TOOLTIP_MAX_CHARS
										? preview.slice(0, TERMINAL_TOOLTIP_MAX_CHARS) + '\n…'
										: preview
									return [...headerLines, body].filter(Boolean).join('\n')
								})()
								: getRelative(selection.uri, accessor)
						}
						data-tooltip-place='top'
						data-tooltip-delay-show={3000}
					>
						{/* summarybox */}
						<div
							className={`
								flex items-center gap-1 relative
								px-1
								w-fit h-fit
								select-none
								text-xs text-nowrap
								border rounded-sm
								${isThisSelectionProspective ? 'bg-void-bg-1 text-void-fg-3 opacity-80' : 'bg-void-bg-1 hover:brightness-95 text-void-fg-1'}
								${isThisSelectionProspective
									? 'border-void-border-2'
									: 'border-void-border-1'
								}
								hover:border-void-border-1
								transition-all duration-150
							`}
							onClick={() => {
								if (type !== 'staging') return; // (never)
								if (isThisSelectionProspective) { // add prospective selection to selections
									setSelections([...selections, selection])
								}
								else if (selection.type === 'File') { // open files
									voidOpenFileFn(selection.uri, accessor);

									const wasAddedAsCurrentFile = selection.state.wasAddedAsCurrentFile
									if (wasAddedAsCurrentFile) {
										// make it so the file is added permanently, not just as the current file
										const newSelection: StagingSelectionItem = { ...selection, state: { ...selection.state, wasAddedAsCurrentFile: false } }
										setSelections([
											...selections.slice(0, i),
											newSelection,
											...selections.slice(i + 1)
										])
									}
								}
								else if (selection.type === 'CodeSelection') {
									voidOpenFileFn(selection.uri, accessor, selection.range);
								}
								else if (selection.type === 'Folder') {
									// TODO!!! reveal in tree
								}
							else if (selection.type === 'Terminal') {
								// No-op for now. Terminal output is a snapshot — we
								// don't try to scroll the source terminal back to the
								// captured position because (a) the terminal may have
								// been closed, (b) the buffer may have scrolled past,
								// (c) xterm has no public "select range" API. The
								// tooltip carries enough preview context.
							}
							}}
						>
							{<SelectionIcon size={10} />}

						{ // file name and range, or terminal label
							selection.type === 'Terminal'
								? selection.label
								: getBasename(selection.uri.fsPath)
									+ (selection.type === 'CodeSelection' ? ` (${selection.range[0]}-${selection.range[1]})` : '')
						}

							{selection.type === 'File' && selection.state.wasAddedAsCurrentFile && messageIdx === undefined && currentURI?.fsPath === selection.uri.fsPath ?
								<span className={`text-[8px] 'void-opacity-60 text-void-fg-4`}>
									{`(Current File)`}
								</span>
								: null
							}

							{type === 'staging' && !isThisSelectionProspective ? // X button
								<div // box for making it easier to click
									className='cursor-pointer z-1 self-stretch flex items-center justify-center'
									onClick={(e) => {
										e.stopPropagation(); // don't open/close selection
										if (type !== 'staging') return;
										setSelections([...selections.slice(0, i), ...selections.slice(i + 1)])
									}}
								>
									<IconX
										className='stroke-[2]'
										size={10}
									/>
								</div>
								: <></>
							}
						</div>
					</span>
				</div>

			})}


		</div>

	)
}






const UserMessageComponent = ({ chatMessage, messageIdx, _scrollToBottom, isReadOnly }: { chatMessage: ChatMessage & { role: 'user' }, messageIdx: number, _scrollToBottom: (() => void) | null, isReadOnly: boolean }) => {

	const accessor = useAccessor()
	const chatThreadsService = accessor.get('IChatThreadService')

	// global state
	let isBeingEdited = false
	let stagingSelections: StagingSelectionItem[] = []
	let setIsBeingEdited = (_: boolean) => { }
	let setStagingSelections = (_: StagingSelectionItem[]) => { }

	if (messageIdx !== undefined) {
		const _state = chatThreadsService.getCurrentMessageState(messageIdx)
		isBeingEdited = _state.isBeingEdited
		stagingSelections = _state.stagingSelections
		setIsBeingEdited = (v) => chatThreadsService.setCurrentMessageState(messageIdx, { isBeingEdited: v })
		setStagingSelections = (s) => chatThreadsService.setCurrentMessageState(messageIdx, { stagingSelections: s })
	}

	const editImageAttach = useImageAttach(stagingSelections, setStagingSelections)
	const editImageUploadEnabled = useImageUploadEnabled()

	// local state
	const mode: ChatBubbleMode = isBeingEdited ? 'edit' : 'display'
	const [isFocused, setIsFocused] = useState(false)
	const [isHovered, setIsHovered] = useState(false)
	const [isDisabled, setIsDisabled] = useState(false)
	const bubbleRef = useRef<HTMLDivElement>(null)
	const [isTruncated, setIsTruncated] = useState(false)
	const [textAreaRefState, setTextAreaRef] = useState<HTMLTextAreaElement | null>(null)
	const textAreaFnsRef = useRef<TextAreaFns | null>(null)
	// initialize on first render, and when edit was just enabled
	const _mustInitialize = useRef(true)
	const _justEnabledEdit = useRef(false)
	useEffect(() => {
		const canInitialize = mode === 'edit' && textAreaRefState
		const shouldInitialize = _justEnabledEdit.current || _mustInitialize.current
		if (canInitialize && shouldInitialize) {
			setStagingSelections(
				(chatMessage.selections || []).map(s => { // quick hack so we dont have to do anything more
					if (s.type === 'File') return { ...s, state: { ...s.state, wasAddedAsCurrentFile: false, } }
					else return s
				})
			)

			if (textAreaFnsRef.current)
				textAreaFnsRef.current.setValue(chatMessage.displayContent || '')

			textAreaRefState.focus();

			_justEnabledEdit.current = false
			_mustInitialize.current = false
		}

	}, [chatMessage, mode, _justEnabledEdit, textAreaRefState, textAreaFnsRef.current, _justEnabledEdit.current, _mustInitialize.current])

	// useEffect (not useLayoutEffect) so scrollHeight/clientHeight reads reuse the
	// layout already computed for paint, instead of forcing a synchronous reflow.
	useEffect(() => {
		const el = bubbleRef.current
		if (el && mode === 'display') {
			setIsTruncated(el.scrollHeight > el.clientHeight + 1)
		}
	}, [mode, chatMessage.displayContent])

	// Suppress ResizeObserver scrollTop compensation during edit mode transitions.
	// Double-rAF: ResizeObserver fires between the 1st rAF and paint, so a single
	// rAF would clear the flag too early. The 2nd rAF runs after the observer has
	// processed the resize, making it safe to remove the suppression.
	const suppressScrollCompensation = useCallback(() => {
		const container = bubbleRef.current?.closest('[data-virtualized-content]')
		if (container) {
			container.setAttribute('data-suppress-scroll', '1')
			requestAnimationFrame(() => {
				requestAnimationFrame(() => {
					container.removeAttribute('data-suppress-scroll')
				})
			})
		}
	}, [])

	const onOpenEdit = () => {
		suppressScrollCompensation()
		setIsBeingEdited(true)
		chatThreadsService.setCurrentlyFocusedMessageIdx(messageIdx)
		_justEnabledEdit.current = true
	}
	const onCloseEdit = () => {
		suppressScrollCompensation()
		setIsFocused(false)
		setIsHovered(false)
		setIsBeingEdited(false)
		chatThreadsService.setCurrentlyFocusedMessageIdx(undefined)
	}

	const EditSymbol = mode === 'display' ? Pencil : X


	let chatbubbleContents: React.ReactNode
	if (mode === 'display') {
		chatbubbleContents = <>
			<SelectedFiles type='past' messageIdx={messageIdx} selections={chatMessage.selections || []} />
			<span className='px-0.5'>{chatMessage.displayContent}</span>
		</>
	}
	else if (mode === 'edit') {

		const onSubmit = async () => {

			if (isDisabled) return;
			if (!textAreaRefState) return;
			if (messageIdx === undefined) return;

			// cancel any streams on this thread
			const threadId = chatThreadsService.state.currentThreadId

			await chatThreadsService.abortRunning(threadId)

			// Flush any newly added images during edit to disk
			if (stagingSelections.some(s => s.type === 'Image' && pendingImageData.has(s.uri.path))) {
				const fileService = accessor.get('IFileService')
				await flushPendingImages(stagingSelections, fileService)
			}

			// update state
			setIsBeingEdited(false)
			chatThreadsService.setCurrentlyFocusedMessageIdx(undefined)

			// stream the edit
			const userMessage = textAreaRefState.value;
			try {
				await chatThreadsService.editUserMessageAndStreamResponse({ userMessage, messageIdx, threadId })
			} catch (e) {
				console.error('Error while editing message:', e)
			}
			await chatThreadsService.focusCurrentChat()
			requestAnimationFrame(() => _scrollToBottom?.())
		}

		const onAbort = async () => {
			const threadId = chatThreadsService.state.currentThreadId
			await chatThreadsService.abortRunning(threadId)
		}

		const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
			if (e.key === 'Escape') {
				onCloseEdit()
			}
			if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
				onSubmit()
			}
		}

		if (!chatMessage.content) { // don't show if empty and not loading (if loading, want to show).
			return null
		}

		chatbubbleContents = <VoidChatArea
			featureName='Chat'
			onSubmit={onSubmit}
			onAbort={onAbort}
			isStreaming={false}
			isDisabled={isDisabled}
			showSelections={true}
			showProspectiveSelections={false}
			selections={stagingSelections}
			setSelections={setStagingSelections}
			imageAttach={editImageAttach}
			threadIdForUsageRing={chatThreadsService.state.currentThreadId}
		>
			<VoidInputBox2
				enableAtToMention
				ref={setTextAreaRef}
				fixedHeight
				className='h-[81px] px-0.5'
				placeholder="Edit your message..."
				onChangeText={(text) => setIsDisabled(!text)}
				onPaste={editImageUploadEnabled ? editImageAttach.onPaste : undefined}
				onFocus={() => {
					setIsFocused(true)
					chatThreadsService.setCurrentlyFocusedMessageIdx(messageIdx);
				}}
				onBlur={() => {
					setIsFocused(false)
				}}
				onKeyDown={onKeyDown}
				fnsRef={textAreaFnsRef}
				multiline={true}
			/>
		</VoidChatArea>
	}

	// Rule-change chip. Rendered above the user bubble when `.voidrules` was
	// edited between this send and the previous one on the same thread. Set by
	// `chatThreadService._addUserMessageAndStreamResponse` at message creation
	// time; see `getCurrentVoidRulesContent` and `thread.lastAppliedRules` for
	// the detection logic.
	const rulesChangedBefore = !!chatMessage.rulesChangedBefore

	return <>
		{rulesChangedBefore &&
			<div
				className={`
					self-end flex items-center gap-1 text-xs text-void-fg-3 opacity-80 mb-1 mr-1
				`}
				data-tooltip-id='void-tooltip'
				data-tooltip-content='Your .voidrules changed before this message. The new rules apply from here onwards.'
				data-tooltip-place='left'
			>
				<RefreshCw size={11} />
				<span>.voidrules updated</span>
			</div>
		}
		<div
			data-user-msg-idx={messageIdx}
			className={`
        relative ml-auto
        ${mode === 'edit' ? 'w-full max-w-full'
					: mode === 'display' ? `self-end w-fit max-w-full whitespace-pre-wrap` : '' // user words should be pre
				}
    `}
			onMouseEnter={() => setIsHovered(true)}
			onMouseLeave={() => setIsHovered(false)}
		>
		<div
			ref={bubbleRef}
			className={`
            text-left rounded-lg max-w-full
            ${mode === 'edit' ? ''
					: mode === 'display' ? `relative p-2 flex flex-col bg-void-bg-1 text-void-fg-1 overflow-x-auto max-h-[4.5em] overflow-y-hidden` : ''
				}
        `}
		>
			{chatbubbleContents}
			{mode === 'display' && isTruncated && (
				<div
					className="absolute bottom-0 left-0 right-0 h-[1.5em] pointer-events-none rounded-b-lg"
					style={{ background: 'linear-gradient(to bottom, transparent, var(--void-bg-1))' }}
				/>
			)}
		</div>



		{!isReadOnly && <div
			className="absolute -top-1 -right-1 translate-x-0 -translate-y-0 z-1"
		// data-tooltip-id='void-tooltip'
		// data-tooltip-content='Edit message'
		// data-tooltip-place='left'
		>
			<EditSymbol
				size={18}
				className={`
                    cursor-pointer
                    p-[2px]
                    bg-void-bg-1 border border-void-border-1 rounded-md
                    transition-opacity duration-200 ease-in-out
                    ${isHovered || (isFocused && mode === 'edit') ? 'opacity-100' : 'opacity-0'}
                `}
				onClick={() => {
					if (mode === 'display') {
						onOpenEdit()
					} else if (mode === 'edit') {
						onCloseEdit()
					}
				}}
			/>
		</div>}


		</div>
	</>

}

export { SmallProseWrapper } from './sidebarChatHelpers.js';

// Main assistant-message wrapper. Mirrors SmallProseWrapper's tightening pass:
// explicit body size, capped heading sizes (only ~1px above body so `**bold**`
// + `### Heading` don't visually dominate the chat), tightened paragraph/list
// margins. Without these overrides, `prose prose-sm` defaults render h1 at
// ~21px and h2 at ~20px against ~14px body, which felt oversized in a narrow
// sidebar. Keep `text-void-fg-2` (vs. SmallProseWrapper's fg-4) so the main
// reply still reads as primary content.
const ProseWrapper = ({ children }: { children: React.ReactNode }) => {
	return <div className='
text-void-fg-2
prose
prose-sm
break-words
max-w-none
text-[13px]
leading-snug

[&>:first-child]:!mt-0
[&>:last-child]:!mb-0

prose-h1:text-[14px]
prose-h1:my-3
prose-h1:font-semibold

prose-h2:text-[13px]
prose-h2:my-3
prose-h2:font-semibold

prose-h3:text-[13px]
prose-h3:my-2
prose-h3:font-semibold

prose-h4:text-[13px]
prose-h4:my-2
prose-h4:font-semibold

prose-p:my-1.5
prose-p:leading-snug
prose-p:block

prose-ul:my-1.5
prose-ul:pl-4
prose-ul:list-outside
prose-ul:list-disc
prose-ul:leading-snug

prose-ol:my-1.5
prose-ol:pl-4
prose-ol:list-outside
prose-ol:list-decimal
prose-ol:leading-snug

prose-li:my-0
prose-li:leading-snug

prose-strong:font-semibold

prose-blockquote:pl-2
prose-blockquote:my-2

prose-hr:my-3
prose-pre:my-2

prose-code:text-[12px]
prose-code:before:content-none
prose-code:after:content-none

marker:text-inherit
'
	>
		{children}
	</div>
}
const AssistantMessageComponent = ({ chatMessage, isCommitted, messageIdx }: { chatMessage: ChatMessage & { role: 'assistant' }, messageIdx: number, isCommitted: boolean }) => {

	const accessor = useAccessor()
	const chatThreadsService = accessor.get('IChatThreadService')

	const reasoningStr = chatMessage.reasoning?.trim() || null
	const hasReasoning = !!reasoningStr
	const isDoneReasoning = !!chatMessage.displayContent
	const thread = chatThreadsService.getCurrentThread()


	const chatMessageLocation: ChatMessageLocation = useMemo(() => ({
		threadId: thread.id,
		messageIdx: messageIdx,
	}), [thread.id, messageIdx])

	const isEmpty = !chatMessage.displayContent && !chatMessage.reasoning
	if (isEmpty) return null

	// Show a truncation warning when the provider reported a non-clean stream end.
	// Only rendered on committed messages (so we don't flash a scary banner mid-stream —
	// the `finish_reason` is set on the final chunk, but until we've taken the round-
	// trip through `onFinalMessage` + `_addMessageToThread`, we don't trust it).
	// Empty/undefined reason → no warning (Anthropic/Gemini paths, or any OAI-compatible
	// server that doesn't report finish_reason).
	const finishReason = chatMessage.finishReason
	const showTruncationWarning = isCommitted
		&& !!finishReason
		&& finishReason !== 'stop'
		&& finishReason !== 'tool_calls'
		&& finishReason !== 'function_call'
	const truncationWarningText =
		finishReason === 'length' ? 'Response truncated — model hit its output-token limit (finish_reason: length).' :
			finishReason === 'content_filter' ? 'Response blocked — provider content filter (finish_reason: content_filter).' :
				`Response ended unexpectedly (finish_reason: ${finishReason}).`

	return <>
		{/* reasoning token — always mounted during streaming to avoid reflow on transition */}
		{hasReasoning &&
			<div className={``}>
				<ReasoningWrapper isDoneReasoning={isDoneReasoning} isStreaming={!isCommitted}>
					<SmallProseWrapper>
						<ChatMarkdownRender
							string={reasoningStr}
							chatMessageLocation={chatMessageLocation}
							isApplyEnabled={false}
							isLinkDetectionEnabled={true}
							isStreaming={!isCommitted}
						/>
					</SmallProseWrapper>
				</ReasoningWrapper>
			</div>
		}

		{(chatMessage.displayContent || !isCommitted) &&
			<div className={``} style={!chatMessage.displayContent ? { display: 'none' } : undefined}>
				<ProseWrapper>
					<ChatMarkdownRender
						string={chatMessage.displayContent || ''}
						chatMessageLocation={chatMessageLocation}
						isApplyEnabled={true}
						isLinkDetectionEnabled={true}
						isStreaming={!isCommitted}
					/>
				</ProseWrapper>
			</div>
		}

		{showTruncationWarning &&
			<div className={` mt-1`}>
				<WarningBox text={truncationWarningText} />
			</div>
		}
	</>

}

const ReasoningWrapper = ({ isDoneReasoning, isStreaming, children }: { isDoneReasoning: boolean, isStreaming: boolean, children: React.ReactNode }) => {
	const isDone = isDoneReasoning || !isStreaming
	const isWriting = !isDone
	const [isOpen, setIsOpen] = useState(isWriting)
	const scrollRef = useRef<HTMLDivElement>(null)
	useEffect(() => {
		if (!isWriting) setIsOpen(false) // if just finished reasoning, close
	}, [isWriting])
	// While streaming, keep the box pinned to the bottom so the user sees the
	// latest thoughts without having to scroll. Once done, respect user scroll.
	useEffect(() => {
		if (!isWriting || !isOpen) return
		const el = scrollRef.current
		if (el) el.scrollTop = 1e10
	}, [children, isWriting, isOpen])
	return <ToolHeaderWrapper title='Reasoning' desc1={isWriting ? <IconLoading /> : ''} isOpen={isOpen} onClick={() => setIsOpen(v => !v)}>
		<ToolChildrenWrapper>
			<div
				ref={scrollRef}
				className='!select-text cursor-auto max-h-60 overflow-y-auto'
			>
				{children}
			</div>
		</ToolChildrenWrapper>
	</ToolHeaderWrapper>
}






// Phase E commit 4 — banner that sits above the message list when the
// active thread is read-only here. Two cases produce read-only:
//   (a) thread is owned by another workspace (`isUnscoped === false`)
//   (b) thread is unscoped — legacy, pre-Phase-E, or created in an
//       empty window (`isUnscoped === true`)
// Both paths offer the same two actions:
//   - Copy: clone the thread into the current workspace (usage counters
//     reset, importedFrom* stamped, source untouched).
//   - Move: re-tag the thread to the current workspace in place. For
//     foreign threads, source loses access from its origin workspace's
//     default view. For unscoped threads, there's no "origin" to leave
//     behind — Move just claims it.
//
// Either action auto-pins the resulting thread to this workspace's
// strip and switches focus, so the user can immediately start editing.
// Until they choose, every mutation entry on the service is gated
// (commit 3) — the banner is the explicit user-facing path out of
// read-only mode.
/**
 * The banner above a subagent's conversation.
 *
 * A child thread is a real thread — it opens, reloads, and can be read later — and the
 * one thing it cannot say for itself is where it came from. Without this, a user who
 * followed "Open transcript" lands in a conversation with no visible parent and no way
 * back except the tab strip, and every later read repeats that.
 *
 * It deliberately does not offer to message the child: that is the parent agent's job,
 * and a user typing here is talking to the child directly, which the input already does.
 */
const ChildThreadBanner = ({ thread, parentLabel }: { thread: ThreadType, parentLabel: string }) => {
	const accessor = useAccessor()
	const chatThreadsService = accessor.get('IChatThreadService')
	const parentThreadId = thread.parentThreadId

	if (!parentThreadId) return null

	// The parent's own label can be a whole first message; a banner is one line, and the
	// button beside it must stay visible.
	const parentLabelText = parentLabel.length > 48 ? `${parentLabel.slice(0, 48)}…` : parentLabel

	return (
		<div className='mx-3 my-2 px-3 py-2 rounded border border-void-stroke-1 bg-void-bg-3 text-xs flex items-center gap-2 text-void-fg-3'>
			<Brain size={12} className='flex-shrink-0' />
			<span className='truncate'>
				Subagent <span className='opacity-90 font-medium'>{thread.alias ?? '(unnamed)'}</span> — started by {parentLabelText}
			</span>
			<button
				className='ml-auto flex-shrink-0 underline decoration-dotted hover:text-void-fg-1'
				onClick={() => chatThreadsService.switchToThread(parentThreadId)}
				title={`Back to ${parentLabel}`}
			>
				Back to parent
			</button>
		</div>
	)
}
const ReadOnlyForeignThreadBanner = ({ ownerLabel, isUnscoped, threadId }: { ownerLabel: string, isUnscoped: boolean, threadId: string }) => {
	const accessor = useAccessor()
	const chatThreadsService = accessor.get('IChatThreadService')

	// Async because the copy carries its own image files; the handler does not wait
	// on it, since the new thread is switched to once the copy settles.
	const onCopy = () => { void chatThreadsService.copyThreadToCurrentWorkspace(threadId) }
	const onMove = () => { chatThreadsService.moveThreadToCurrentWorkspace(threadId) }

	// Two banner variants. Foreign = "Read-only" (input is gated). Unscoped =
	// "Not tied to a workspace" (input still works; banner just exposes
	// explicit Copy/Claim so the user doesn't have to learn the implicit
	// claim-on-send pathway). Mirrors `isThreadReadOnly` vs
	// `shouldShowOwnershipBanner` in chatThreadService.
	const headerText = isUnscoped
		? <>Not tied to a workspace yet — <span className='opacity-90'>editable, claim to keep it here</span></>
		: <>Read-only — owned by <span className='opacity-90'>{ownerLabel}</span></>

	const moveTooltip = isUnscoped
		? 'Tag this thread to the current workspace. It disappears from "Other workspaces → Unscoped" and stays in this workspace going forward.'
		: 'Re-tag this thread to this workspace. It disappears from the source workspace.'

	return (
		<div className='mx-3 my-2 px-3 py-2 rounded border border-void-stroke-1 bg-void-bg-3 text-xs flex flex-col gap-2'>
			<div className='flex items-center gap-2 text-void-fg-3'>
				{isUnscoped ? <Info size={12} className='flex-shrink-0' /> : <Lock size={12} className='flex-shrink-0' />}
				<span className='truncate'>{headerText}</span>
			</div>
			<div className='flex items-center gap-2'>
				<button
					type='button'
					className='flex items-center gap-1 px-2 py-1 rounded text-void-fg-2 hover:bg-zinc-700/10 dark:hover:bg-zinc-300/10 cursor-pointer'
					onClick={onCopy}
					data-tooltip-id='void-tooltip'
					data-tooltip-place='top'
					data-tooltip-content='Clone into this workspace. Original stays where it is; usage counters reset on the copy.'
				>
					<CopyIcon size={12} />
					<span>Copy here</span>
				</button>
				<button
					type='button'
					className='flex items-center gap-1 px-2 py-1 rounded text-void-fg-2 hover:bg-zinc-700/10 dark:hover:bg-zinc-300/10 cursor-pointer'
					onClick={onMove}
					data-tooltip-id='void-tooltip'
					data-tooltip-place='top'
					data-tooltip-content={moveTooltip}
				>
					<MoveRight size={12} />
					<span>{isUnscoped ? 'Claim here' : 'Move here'}</span>
				</button>
			</div>
		</div>
	)
}


type ChatBubbleMode = 'display' | 'edit'
type ChatBubbleProps = {
	chatMessage: ChatMessage,
	messageIdx: number,
	isCommitted: boolean,
	chatIsRunning: IsRunningType,
	threadId: string,
	_scrollToBottom: (() => void) | null,
	// Phase E commit 4 — true when this thread is foreign to the current
	// workspace and `editUserMessageAndStreamResponse` would be blocked at
	// the service level. Threaded down to `UserMessageComponent` to hide
	// the in-bubble edit pencil + the bubble-as-button click-to-edit path
	// so the UI agrees with the service guard.
	threadIsReadOnly: boolean,
	// Index of the message that currently owns the approve/reject prompt (the earliest
	// tool_request in the consecutive trailing batch). When a multi-tool batch is
	// pre-added, all queued tool_requests share the same status but only the first one
	// should render the buttons; the others are "waiting their turn". undefined = no
	// pending approval anywhere in the thread.
	firstPendingToolRequestIdx?: number,
	// Manual compaction — messages before this index had their LLM content
	// replaced with a summary. Edit is disabled for those messages.
	compactionBoundaryIdx?: number,
}

const ChatBubble = React.memo((props: ChatBubbleProps) => {
	return <ErrorBoundary>
		<_ChatBubble {...props} />
	</ErrorBoundary>
})

const _ChatBubble = ({ threadId, chatMessage, isCommitted, messageIdx, chatIsRunning, _scrollToBottom, firstPendingToolRequestIdx, threadIsReadOnly, compactionBoundaryIdx }: ChatBubbleProps) => {

	const role = chatMessage.role

	const isCompactedMessage = compactionBoundaryIdx !== undefined && messageIdx < compactionBoundaryIdx
	const showCompactionDivider = compactionBoundaryIdx !== undefined && messageIdx === compactionBoundaryIdx

	const compactionDivider = showCompactionDivider ? (
		<div className='flex items-center gap-2 px-2 py-1 select-none'>
			<div className='flex-1 border-t border-void-border-2' />
			<span className='text-[10px] text-void-fg-3 flex items-center gap-1'>
				<Scissors size={10} className='stroke-[1.5]' />
				Compacted
			</span>
			<div className='flex-1 border-t border-void-border-2' />
		</div>
	) : null

	if (role === 'user') {
		return <>{compactionDivider}<UserMessageComponent
			chatMessage={chatMessage}
			messageIdx={messageIdx}
			_scrollToBottom={_scrollToBottom}
			isReadOnly={threadIsReadOnly || isCompactedMessage}
		/></>
	}
	else if (role === 'assistant') {
		return <>{compactionDivider}<AssistantMessageComponent
			chatMessage={chatMessage}
			messageIdx={messageIdx}
			isCommitted={isCommitted}
		/></>
	}
	else if (role === 'tool') {

		if (chatMessage.type === 'invalid_params') {
			return <div className={``}>
				<InvalidTool toolName={chatMessage.name} message={chatMessage.content} mcpServerName={chatMessage.mcpServerName} />
			</div>
		}

		const toolName = chatMessage.name
		const isBuiltInTool = isABuiltinToolName(toolName)
		const ToolResultWrapper = isBuiltInTool ? builtinToolNameToComponent[toolName]?.resultWrapper as ResultWrapper<ToolName>
			: MCPToolWrapper as ResultWrapper<ToolName>

		if (ToolResultWrapper)
			return <>
				<div className={``}>
					<ErrorBoundary fallback={
						<div className='w-full border border-void-border-3 rounded px-2 py-1 bg-void-bg-3'>
							<div className='flex items-center gap-x-2 min-h-[24px]'>
								<span className='text-void-fg-3 text-xs'>Tool: {chatMessage.name}</span>
								<AlertTriangle className='text-void-warning opacity-90 flex-shrink-0' size={14} />
								<span className='text-void-warning text-xs opacity-90'>Render error</span>
							</div>
						</div>
					}>
						<ToolResultWrapper
							toolMessage={chatMessage}
							messageIdx={messageIdx}
							threadId={threadId}
						/>
					</ErrorBoundary>
				</div>
			{chatMessage.type === 'tool_request' && messageIdx === firstPendingToolRequestIdx
				&& (isABuiltinToolName(chatMessage.name) ? !!approvalTypeOfBuiltinToolName[chatMessage.name] : true) ?
					<div className={``}>
						<ToolRequestAcceptRejectButtons toolName={chatMessage.name} threadId={threadId} toolId={chatMessage.id} params={chatMessage.params} />
					</div> : null}
			</>
		return null
	}

	else if (role === 'interrupted_streaming_tool') {
		return <div className={``}>
			<CanceledTool toolName={chatMessage.name} mcpServerName={chatMessage.mcpServerName} />
		</div>
	}

}

const CommandBarInChat = React.memo(() => {
	const commandBarState = useCommandBarState()
	const { stateOfURI: commandBarStateOfURI, sortedURIs: sortedCommandBarURIs } = commandBarState
	const numFilesChanged = sortedCommandBarURIs.length

	const accessor = useAccessor()
	const editCodeService = accessor.get('IEditCodeService')
	const commandService = accessor.get('ICommandService')
	const chatThreadsState = useChatThreadsState()
	const threadIsRunning = useStreamRunningState(chatThreadsState.currentThreadId)

	// (
	// 	<IconShell1
	// 		Icon={CopyIcon}
	// 		onClick={copyChatToClipboard}
	// 		data-tooltip-id='void-tooltip'
	// 		data-tooltip-place='top'
	// 		data-tooltip-content='Copy chat JSON'
	// 	/>
	// )

	const [fileDetailsOpenedState, setFileDetailsOpenedState] = useState<'auto-opened' | 'auto-closed' | 'user-opened' | 'user-closed'>('auto-closed');
	const isFileDetailsOpened = fileDetailsOpenedState === 'auto-opened' || fileDetailsOpenedState === 'user-opened';


	useEffect(() => {
		// close the file details if there are no files
		// this converts 'user-closed' to 'auto-closed'
		if (numFilesChanged === 0) {
			setFileDetailsOpenedState('auto-closed')
		}
		// open the file details if it hasnt been closed
		if (numFilesChanged > 0 && fileDetailsOpenedState !== 'user-closed') {
			setFileDetailsOpenedState('auto-opened')
		}
	}, [fileDetailsOpenedState, setFileDetailsOpenedState, numFilesChanged])


	const isFinishedMakingThreadChanges = (
		// there are changed files
		commandBarState.sortedURIs.length !== 0
		// none of the files are streaming
		&& commandBarState.sortedURIs.every(uri => !commandBarState.stateOfURI[uri.fsPath]?.isStreaming)
	)

	// ======== status of agent ========
	// This icon answers the question "is the LLM doing work on this thread?"
	// assume it is single threaded for now
	// green = Running
	// orange = Requires action
	// dark = Done

	const threadStatus = (
		threadIsRunning === 'awaiting_user' ? { title: 'Needs Approval', color: 'yellow', } as const
			: threadIsRunning ? { title: 'Running', color: 'orange', } as const
				: { title: 'Done', color: 'dark', } as const
	)


	const threadStatusHTML = <StatusIndicator className='mx-1' indicatorColor={threadStatus.color} title={threadStatus.title} />


	// ======== info about changes ========
	// num files changed
	// acceptall + rejectall
	// popup info about each change (each with num changes + acceptall + rejectall of their own)

	const numFilesChangedStr = numFilesChanged === 0 ? 'No files with changes'
		: `${sortedCommandBarURIs.length} file${numFilesChanged === 1 ? '' : 's'} with changes`




	const acceptRejectAllButtons = <div
		// do this with opacity so that the height remains the same at all times
		className={`flex items-center gap-0.5
			${isFinishedMakingThreadChanges ? '' : 'opacity-0 pointer-events-none'}`
		}
	>
		<IconShell1 // RejectAllButtonWrapper
			// text="Reject All"
			// className="text-xs"
			Icon={X}
			onClick={() => {
				sortedCommandBarURIs.forEach(uri => {
					editCodeService.acceptOrRejectAllDiffAreas({
						uri,
						removeCtrlKs: true,
						behavior: "reject",
						_addToHistory: true,
					});
				});
			}}
			data-tooltip-id='void-tooltip'
			data-tooltip-place='top'
			data-tooltip-content='Reject all'
		/>

		<IconShell1 // AcceptAllButtonWrapper
			// text="Accept All"
			// className="text-xs"
			Icon={Check}
			onClick={() => {
				sortedCommandBarURIs.forEach(uri => {
					editCodeService.acceptOrRejectAllDiffAreas({
						uri,
						removeCtrlKs: true,
						behavior: "accept",
						_addToHistory: true,
					});
				});
			}}
			data-tooltip-id='void-tooltip'
			data-tooltip-place='top'
			data-tooltip-content='Accept all'
		/>



	</div>


	// !select-text cursor-auto
	const fileDetailsContent = <div className="px-2 gap-1 w-full overflow-y-auto">
		{sortedCommandBarURIs.map((uri, i) => {
			const basename = getBasename(uri.fsPath)

			const { sortedDiffIds, isStreaming } = commandBarStateOfURI[uri.fsPath] ?? {}
			const isFinishedMakingFileChanges = !isStreaming

			const numDiffs = sortedDiffIds?.length || 0

			const fileStatus = (isFinishedMakingFileChanges
				? { title: 'Done', color: 'dark', } as const
				: { title: 'Running', color: 'orange', } as const
			)

			const fileNameHTML = <div
				className="flex items-center gap-1.5 text-void-fg-3 hover:brightness-125 transition-all duration-200 cursor-pointer"
				onClick={() => voidOpenFileFn(uri, accessor)}
			>
				{/* <FileIcon size={14} className="text-void-fg-3" /> */}
				<span className="text-void-fg-3">{basename}</span>
			</div>




			const detailsContent = <div className='flex px-4'>
				<span className="text-void-fg-3 opacity-80">{numDiffs} diff{numDiffs !== 1 ? 's' : ''}</span>
			</div>

			const acceptRejectButtons = <div
				// do this with opacity so that the height remains the same at all times
				className={`flex items-center gap-0.5
					${isFinishedMakingFileChanges ? '' : 'opacity-0 pointer-events-none'}
				`}
			>
				{/* <JumpToFileButton
					uri={uri}
					data-tooltip-id='void-tooltip'
					data-tooltip-place='top'
					data-tooltip-content='Go to file'
				/> */}
				<IconShell1 // RejectAllButtonWrapper
					Icon={X}
					onClick={() => { editCodeService.acceptOrRejectAllDiffAreas({ uri, removeCtrlKs: true, behavior: "reject", _addToHistory: true, }); }}
					data-tooltip-id='void-tooltip'
					data-tooltip-place='top'
					data-tooltip-content='Reject file'

				/>
				<IconShell1 // AcceptAllButtonWrapper
					Icon={Check}
					onClick={() => { editCodeService.acceptOrRejectAllDiffAreas({ uri, removeCtrlKs: true, behavior: "accept", _addToHistory: true, }); }}
					data-tooltip-id='void-tooltip'
					data-tooltip-place='top'
					data-tooltip-content='Accept file'
				/>

			</div>

			const fileStatusHTML = <StatusIndicator className='mx-1' indicatorColor={fileStatus.color} title={fileStatus.title} />

			return (
				// name, details
				<div key={i} className="flex justify-between items-center">
					<div className="flex items-center">
						{fileNameHTML}
						{detailsContent}
					</div>
					<div className="flex items-center gap-2">
						{acceptRejectButtons}
						{fileStatusHTML}
					</div>
				</div>
			)
		})}
	</div>

	const fileDetailsButton = (
		<button
			className={`flex items-center gap-1 rounded ${numFilesChanged === 0 ? 'cursor-pointer' : 'cursor-pointer hover:brightness-125 transition-all duration-200'}`}
			onClick={() => isFileDetailsOpened ? setFileDetailsOpenedState('user-closed') : setFileDetailsOpenedState('user-opened')}
			type='button'
			disabled={numFilesChanged === 0}
		>
			<svg
				className="transition-transform duration-200 size-3.5"
				style={{
					transform: isFileDetailsOpened ? 'rotate(0deg)' : 'rotate(180deg)',
					transition: 'transform 0.2s cubic-bezier(0.25, 0.1, 0.25, 1)'
				}}
				xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="18 15 12 9 6 15"></polyline>
			</svg>
			{numFilesChangedStr}
		</button>
	)

	return (
		<>
			{/* file details */}
			<div className='px-2'>
				<div
					className={`
						select-none
						flex w-full rounded-t-lg bg-void-bg-3
						text-void-fg-3 text-xs text-nowrap

						overflow-hidden transition-all duration-200 ease-in-out
						${isFileDetailsOpened ? 'max-h-24' : 'max-h-0'}
					`}
				>
					{fileDetailsContent}
				</div>
			</div>
			{/* main content */}
			<div
				className={`
					select-none
					flex w-full rounded-t-lg bg-void-bg-3
					text-void-fg-3 text-xs text-nowrap
					border-t border-l border-r border-zinc-300/10

					px-2 py-1
					justify-between
				`}
			>
				<div className="flex gap-2 items-center">
					{fileDetailsButton}
				</div>
				<div className="flex gap-2 items-center">
					{acceptRejectAllButtons}
					{threadStatusHTML}
				</div>
			</div>
		</>
	)
})



const EditToolSoFar = ({ toolCallSoFar, }: { toolCallSoFar: RawToolCallObj }) => {

	if (!isABuiltinToolName(toolCallSoFar.name)) return null

	const accessor = useAccessor()

	const uri = toolCallSoFar.rawParams.uri ? URI.file(toolCallSoFar.rawParams.uri) : undefined

	const title = toolDefinitionOfToolName[toolCallSoFar.name]!.title.proposed

	const uriDone = toolCallSoFar.doneParams.includes('uri')
	const desc1 = <span className='flex items-center'>
		{uriDone ?
			getBasename(toolCallSoFar.rawParams['uri'] ?? 'unknown')
			: `Generating`}
		<IconLoading />
	</span>

	const desc1OnClick = () => { uri && voidOpenFileFn(uri, accessor) }

	// If URI has not been specified
	return <ToolHeaderWrapper
		title={title}
		desc1={desc1}
		desc1OnClick={desc1OnClick}
	>
		<EditToolChildren
			uri={uri}
			code={toolCallSoFar.rawParams.edits ?? toolCallSoFar.rawParams.search_replace_blocks ?? toolCallSoFar.rawParams.new_content ?? ''}
			type={'rewrite'}
			isStreaming={true}
		/>
		<IconLoading />
	</ToolHeaderWrapper>

}


// Renders the message list + streaming state + error display for a single thread.
// Extracted so that SidebarChat can render multiple of these in parallel (hidden
// via the `hidden` attribute when not active), which preserves each thread's
// React state — ChatBubble collapse toggles, tool-row open state, scroll position,
// mounted Monaco editors — across tab switches. Returning to a recently-seen
// thread then costs ~0ms because no remounting happens; only the `hidden` flag flips.
//
// Each instance owns its own scroll container ref and subscribes to its own stream
// state, so a background thread can keep streaming while the user is looking at a
// different one.

const ThreadMessagesView = React.memo(({ threadId, isActive, scrollContainerRef }: {
	threadId: string
	isActive: boolean
	scrollContainerRef: React.MutableRefObject<HTMLDivElement | null>
}) => {
	const thread = useChatThread(threadId)
	const accessor = useAccessor()
	const commandService = accessor.get('ICommandService')
	const chatThreadsService = accessor.get('IChatThreadService')
	const currentWorkspaceUri = useCurrentWorkspaceUri()
	// The service publishes a bounded transcript window for long threads. Fall
	// back to `messages` for hand-built state/tests and for new empty threads
	// whose window has not been published yet.
	const messageWindow = thread?.messageWindow
	const previousMessages = messageWindow?.messages ?? thread?.messages ?? []
	const messageIndices = messageWindow?.indices ?? previousMessages.map((_, i) => i)
	const messageWindowHasOlder = messageWindow?.hasOlder ?? false
	const messageWindowLoadingOlder = messageWindow?.loadingOlder ?? false
	// Phase E commit 4 — propagated to each user-message bubble so the in-
	// bubble pencil and click-to-edit path agree with the input-area gating
	// in `SidebarChat`. Computed here (rather than in `_ChatBubble`) to
	// avoid one `useChatThreadsState` subscription per message.
	const threadIsReadOnly = isThreadReadOnly(thread, currentWorkspaceUri)
	const compactionBoundaryIdx = thread?.compactionBoundaryIdx

	// Only subscribe to isRunning transitions here — the full stream state
	// (displayContentSoFar, toolCallsSoFar, etc.) is subscribed inside
	// StreamingBubble, which is the only component that renders streaming
	// content. This prevents ThreadMessagesView from re-rendering on every
	// stream tick (~10Hz), which was the main source of UI freezes during
	// LLM streaming.
	const isRunning = useStreamRunningState(threadId)


	// Index of the "currently awaiting approval" tool request — the earliest of the
	// consecutive trailing tool_request messages. Matches _getPendingBatchTools() in
	// the service. For a solo tool call this is just the last message (same as the
	// pre-batch behavior). For a multi-tool batch, it's the first pending one; later
	// queued tool_requests render as stacked progress rows without approve/reject
	// buttons.
	const firstPendingToolRequestIdx = useMemo(() => {
		let earliest: number | undefined
		for (let i = previousMessages.length - 1; i >= 0; i--) {
			const m = previousMessages[i]
			if (m.role === 'tool' && m.type === 'tool_request') earliest = messageIndices[i] ?? i
			else break
		}
		return earliest
	}, [previousMessages, messageIndices])

	const scrollToBottomCb = useCallback(() => scrollToBottom(scrollContainerRef), [scrollContainerRef])

	// Older history is read by the thread's controller on demand. The DOM's own
	// virtualization still mounts only nearby messages; this ref is about the
	// service window, not the mounted slice.
	const loadingOlderRef = useRef(false)
	const hasOlderRef = useRef(messageWindowHasOlder)
	hasOlderRef.current = messageWindowHasOlder
	const loadOlderMessages = useCallback(async () => {
		if (loadingOlderRef.current || !hasOlderRef.current) return
		loadingOlderRef.current = true
		try {
			await chatThreadsService.loadOlderMessages(threadId)
		} catch (error) {
			console.error('[thread] older message page failed:', error)
		} finally {
			loadingOlderRef.current = false
		}
	}, [chatThreadsService, threadId])

	// --- E9: Wrapper-spacer virtualization ---
	// Messages render inside a wrapper div (spacerRef) whose height is
	// controlled via direct DOM manipulation. When mountStart changes,
	// useLayoutEffect measures the new content height and adjusts both
	// the wrapper height and scrollTop in the correct order to prevent
	// the browser from clamping scrollTop during the transition.
	const totalCount = previousMessages.length
	// Mount by durable global index, not array position. Prepending an older page
	// then keeps the same messages mounted and lets scroll anchoring hold the
	// reader's place while the new page is rendered above.
	const [mountStartState, setMountStartState] = useState<number | null>(null)
	const windowIndicesRef = useRef(messageIndices)
	windowIndicesRef.current = messageIndices
	const positionAtOrAfter = (indices: readonly number[], target: number): number => {
		let low = 0
		let high = indices.length
		while (low < high) {
			const mid = (low + high) >>> 1
			if (mid < indices.length && indices[mid] < target) low = mid + 1
			else high = mid
		}
		return indices.length === 0 ? 0 : Math.min(low, indices.length - 1)
	}
	const defaultMountStart = messageIndices.length > 0 ? messageIndices[messageIndices.length - 1] : 0
	const resolvedMountStart = mountStartState ?? defaultMountStart
	const mountStartPos = positionAtOrAfter(messageIndices, resolvedMountStart)
	const mountStart = messageIndices[mountStartPos] ?? resolvedMountStart
	const setMountStartByPositions = useCallback((updater: (position: number) => number) => {
		setMountStartState(previous => {
			const indices = windowIndicesRef.current
			if (indices.length === 0) return null
			const target = previous ?? indices[indices.length - 1]
			let low = 0
			let high = indices.length
			while (low < high) {
				const mid = (low + high) >>> 1
				if (mid < indices.length && indices[mid] < target) low = mid + 1
				else high = mid
			}
			const current = Math.min(low, indices.length - 1)
			const next = Math.max(0, Math.min(indices.length - 1, updater(current)))
			return indices[next]
		})
	}, [])
	const mountStartPosRef = useRef(mountStartPos)
	mountStartPosRef.current = mountStartPos
	const totalCountRef = useRef(totalCount)
	totalCountRef.current = totalCount

	const spacerRef = useRef<HTMLDivElement | null>(null)
	const contentRef = useRef<HTMLDivElement | null>(null)
	const spacerHeightRef = useRef(0)
	const lastScrollTopRef = useRef(0)
	// Last scrollTop the scroll handler itself saw. Separate from
	// `lastScrollTopRef`, which the rAF uses for expand/trim direction and which
	// the layout effect also writes.
	const lastObservedScrollTopRef = useRef(0)
	const isAtBottomRef = useRef(true)

	const getContentHeight = useCallback(() => {
		return contentRef.current?.offsetHeight ?? 0
	}, [])

	// The element under the reading position (a quarter into the viewport, clear
	// of the sticky-header overlay) and where it sat on the last scroll, for
	// scroll anchoring. The scroller sets `overflow-anchor: none`, so the browser
	// will not correct layout changes — and the content observer used to skip
	// compensation when not at the bottom because a total-height delta cannot say
	// whether content grew above or below. The anchor can: growth above the
	// reading position moves it, growth below leaves it still.
	// Diagnostic for a scroll loop. Chrome reports one as "ResizeObserver loop
	// completed with undelivered notifications": a layout change inside an
	// observation batch re-armed the observer, and the message names neither the
	// observer nor what moved. Counting deliveries per frame in the callbacks names
	// both, in one line, and costs a number comparison when nothing is wrong. Left
	// on deliberately: the next loop explains itself instead of needing DevTools.
	const roTraceRef = useRef<{ content: { frame: number, count: number }, scroll: { frame: number, count: number } }>({
		content: { frame: -1, count: 0 },
		scroll: { frame: -1, count: 0 },
	})
	const traceRo = useCallback((kind: 'content' | 'scroll', scrollEl: HTMLElement, contentEl: HTMLElement) => {
		const slot = roTraceRef.current[kind]
		// ~8 ms per bucket: several deliveries inside one bucket is the loop, one per
		// frame is ordinary.
		const frame = Math.floor(performance.now() / 8)
		if (slot.frame !== frame) {
			slot.frame = frame
			slot.count = 0
		}
		slot.count++
		if (slot.count !== 3) return
		const mounted = totalCountRef.current - mountStartPosRef.current
		console.log(`[void-scroll-trace] kind=${kind} n=${slot.count} contentH=${contentEl.offsetHeight} target=${scrollEl.clientHeight * VIEWPORT_FILL_FACTOR} mountStartPos=${mountStartPosRef.current} mounted=${mounted} total=${totalCountRef.current} children=${contentEl.children.length} scrollTop=${Math.round(scrollEl.scrollTop)} scrollH=${scrollEl.scrollHeight} clientH=${scrollEl.clientHeight} pinned=${isAtBottomRef.current}`)
	}, [])
	const anchorRef = useRef<{ el: Element, top: number, scrollTop: number } | null>(null)
	const captureAnchor = useCallback((scrollEl: HTMLElement) => {
		const contentEl = contentRef.current
		if (!contentEl || scrollEl.clientHeight === 0 || !contentEl.isConnected) {
			anchorRef.current = null
			return
		}
		// An element inside a nested scroller (a code block, the reasoning box) can
		// move without the transcript's layout changing at all — its own content
		// scrolled. Anchor the scroller itself instead: its place in the transcript
		// flow is stable, and it does move when content above it grows.
		const innerScrollerOf = (node: Element | null): Element | null => {
			let n = node
			while (n && n !== contentEl) {
				if (n instanceof HTMLElement) {
					const style = getComputedStyle(n)
					if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && n.scrollHeight > n.clientHeight + 1) return n
				}
				n = n.parentElement
			}
			return null
		}
		const rect = scrollEl.getBoundingClientRect()
		const x = rect.left + Math.min(rect.width / 2, 120)
		const y = Math.min(Math.max(rect.top + scrollEl.clientHeight * 0.25, rect.top + 96), rect.bottom - 10)
		let el: Element | null = document.elementFromPoint(x, y)
		if (!el || el === contentEl || !contentEl.contains(el)) el = null
		else el = innerScrollerOf(el) ?? el
		if (!el) {
			// The probe point fell in the gap between messages (the container
			// itself): anchor the first message instead.
			for (const child of Array.from(contentEl.children)) {
				if (child.getBoundingClientRect().bottom > y) { el = child; break }
			}
		}
		anchorRef.current = el ? { el, top: el.getBoundingClientRect().top, scrollTop: scrollEl.scrollTop } : null
	}, [])

	const getAvgHeight = useCallback(() => {
		const contentH = getContentHeight()
		const mounted = totalCountRef.current - mountStartPosRef.current
		return mounted > 0 && contentH > 0 ? contentH / mounted : 200
	}, [getContentHeight])

	const msgsForPx = useCallback((px: number) => {
		const avg = getAvgHeight()
		return Math.max(1, Math.ceil(px / avg))
	}, [getAvgHeight])

	const VIEWPORT_FILL_FACTOR = 3

	// Scroll compensation: runs synchronously before paint to adjust
	// scrollTop after mountStart/totalCount changes. This MUST be a
	// useLayoutEffect — if deferred to useEffect, the user sees a 1-frame
	// scroll jump (content shifts before scrollTop is corrected).
	const initialFillDoneRef = useRef(false)
	const prevMountStartRef = useRef(mountStart)
	const wasHiddenRef = useRef(true)
	useLayoutEffect(() => {
		if (!isActive) {
			wasHiddenRef.current = true
			return
		}

		const scrollEl = scrollContainerRef.current
		const spacerEl = spacerRef.current
		if (!scrollEl || !spacerEl) return
		if (scrollEl.clientHeight === 0) {
			wasHiddenRef.current = true
			return
		}

		const justActivated = wasHiddenRef.current
		wasHiddenRef.current = false
		if (justActivated) {
			initialFillDoneRef.current = false
		}

		const contentH = getContentHeight()

		// Track content height for scroll compensation
		const prevContentH = spacerHeightRef.current
		spacerHeightRef.current = contentH

		// Scroll compensation for mountStart changes (expand/trim)
		const mountStartChanged = mountStart !== prevMountStartRef.current
		prevMountStartRef.current = mountStart

		if (!initialFillDoneRef.current) {
			initialFillDoneRef.current = true
			scrollToBottom(scrollContainerRef)
		} else if (mountStartChanged) {
			if (isAtBottomRef.current) {
				scrollToBottom(scrollContainerRef)
			} else {
				// Use the position from before this commit, not the live scrollTop: removing
				// messages above the viewport can shrink scrollHeight below the current
				// scrollTop, so the browser clamps it before this effect runs. Adding the
				// negative height delta to the already-clamped value removes the same height
				// twice and pushes the reader backward — the jump to ~80% when a lazy trim
				// fires while scrolling down a long chat. lastObservedScrollTopRef is the last
				// position the scroll handler recorded, so the height change is applied once.
				const delta = contentH - prevContentH
				scrollEl.scrollTop = lastObservedScrollTopRef.current + delta
			}
		} else {
			// New message appended at the end — stay at bottom if we were there
			if (isAtBottomRef.current) {
				scrollToBottom(scrollContainerRef)
			}
		}
		// Both refs track the position this effect just produced, so the next
		// scroll event compares against it rather than a pre-compensation value.
		lastScrollTopRef.current = scrollEl.scrollTop
		lastObservedScrollTopRef.current = scrollEl.scrollTop
		// The anchor is only read while the reader is off the bottom; capturing it
		// while pinned is a forced layout per token for a value nothing reads.
		if (!isAtBottomRef.current) captureAnchor(scrollEl)
	}, [mountStart, totalCount, isActive, scrollContainerRef, getContentHeight, captureAnchor])

	// Fill check: runs AFTER paint as a useEffect so its setMountStart
	// doesn't force a synchronous re-render. If content is too short,
	// expand by enough to fill the gap. The 1-frame delay before new
	// content appears is invisible during fast scroll-up.
	useEffect(() => {
		if (!isActive) return
		const scrollEl = scrollContainerRef.current
		if (!scrollEl || scrollEl.clientHeight === 0) return

		const contentH = getContentHeight()
		const target = scrollEl.clientHeight * VIEWPORT_FILL_FACTOR

		if (contentH < target && mountStartPos > 0) {
			const deficit = target - contentH
			const batch = Math.max(1, msgsForPx(deficit))
			setMountStartByPositions(position => position - batch)
		} else if (contentH < target && messageWindowHasOlder && !messageWindowLoadingOlder) {
			void loadOlderMessages()
		}
	}, [mountStartPos, totalCount, isActive, scrollContainerRef, getContentHeight, msgsForPx, messageWindowHasOlder, messageWindowLoadingOlder, loadOlderMessages, setMountStartByPositions])

	// ResizeObserver: sync wrapper height + scrollTop when content resizes
	// (e.g., LaTeX rendering, LazyBlockCode placeholder → Monaco swap).
	// No mountChangeRef gate needed — spacerHeightRef already prevents
	// double-counting with the useLayoutEffect above.
	useEffect(() => {
		const contentEl = contentRef.current
		const spacerEl = spacerRef.current
		const scrollEl = scrollContainerRef.current
		if (!contentEl || !spacerEl || !scrollEl) return
		if (typeof ResizeObserver === 'undefined') return

		let prevWidth = scrollEl.clientWidth

		const contentRo = new ResizeObserver(() => {
			traceRo('content', scrollEl, contentEl)
			const contentH = contentEl.offsetHeight
			const target = scrollEl.clientHeight * VIEWPORT_FILL_FACTOR

			// Enforce 3-viewport invariant on resize (e.g. sidebar width change)
			if (contentH < target && mountStartPosRef.current > 0) {
				flushSync(() => setMountStartByPositions(position => position - 1))
				return
			}
			if (contentH < target && hasOlderRef.current) {
				void loadOlderMessages()
				return
			}

			if (!initialFillDoneRef.current) {
				spacerHeightRef.current = contentH
				return
			}

			const currWidth = scrollEl.clientWidth
			const widthChanged = currWidth !== prevWidth
			prevWidth = currWidth

			const delta = contentH - spacerHeightRef.current
			if (Math.abs(delta) < 1) return

			spacerHeightRef.current = contentH

			if (!widthChanged) {
				if (isAtBottomRef.current) {
					scrollToBottom(scrollContainerRef)
					lastScrollTopRef.current = scrollEl.scrollTop
					lastObservedScrollTopRef.current = scrollEl.scrollTop
				} else {
					// Anchor the reading position instead of the content height. The
					// layout effect above already compensates trim/expand (it runs
					// before this observer, so delta is ~0 for those); what reaches
					// here is content growing on its own — a LazyBlockCode placeholder
					// swapping to Monaco, an image loading, a tool row finalizing.
					// A total-height delta cannot say whether that growth was above or
					// below the viewport, which is why this branch used to do nothing
					// (and why compensating by delta pushed the viewport). The anchor
					// answers it: growth above moves it, growth below does not.
					const anchor = anchorRef.current
					if (anchor && anchor.el.isConnected && contentEl.contains(anchor.el)
						&& Math.abs(anchor.scrollTop - scrollEl.scrollTop) < 1) {
						const shift = anchor.el.getBoundingClientRect().top - anchor.top
						if (Math.abs(shift) >= 1) {
							scrollEl.scrollTop += shift
							lastScrollTopRef.current = scrollEl.scrollTop
							lastObservedScrollTopRef.current = scrollEl.scrollTop
						}
					}
				}
			}
			if (!isAtBottomRef.current) captureAnchor(scrollEl)
		})
		contentRo.observe(contentEl)

		const scrollRo = new ResizeObserver(() => {
			traceRo('scroll', scrollEl, contentEl)
			updateStickyQuestion(scrollEl)
			// When the scroll container resizes (e.g. CommandBarInChat
			// file-details panel opens/closes), the viewport height changes
			// but contentRef didn't.
			const contentH = contentEl.offsetHeight
			const target = scrollEl.clientHeight * VIEWPORT_FILL_FACTOR
			// Enforce 3-viewport invariant when viewport grows
			if (contentH < target && mountStartPosRef.current > 0) {
				flushSync(() => setMountStartByPositions(position => position - 1))
				return
			}
			if (contentH < target && hasOlderRef.current) {
				void loadOlderMessages()
				return
			}
			// If was at bottom, snap back to bottom
			if (isAtBottomRef.current) {
				scrollToBottom(scrollContainerRef)
				lastScrollTopRef.current = scrollEl.scrollTop
				lastObservedScrollTopRef.current = scrollEl.scrollTop
			}
			if (!isAtBottomRef.current) captureAnchor(scrollEl)
		})
		scrollRo.observe(scrollEl)

		return () => { contentRo.disconnect(); scrollRo.disconnect() }
	}, [scrollContainerRef, captureAnchor, traceRo, loadOlderMessages, setMountStartByPositions])

	const expandUp = useCallback(() => {
		const scrollEl = scrollContainerRef.current
		if (!scrollEl) return
		const batch = msgsForPx(scrollEl.clientHeight * 2)
		// startTransition makes the render phase interruptible — React can
		// yield between rendering individual messages so the scroll
		// compositor can paint frames during the expand. The commit +
		// layout effect (scrollTop compensation) still run synchronously
		// after commit. Safe because expand triggers 1 viewport from the
		// top, so the user won't reach the unmounted area before commit.
		startTransition(() => setMountStartByPositions(position => position - batch))
	}, [scrollContainerRef, msgsForPx, setMountStartByPositions])

	const trimFromTop = useCallback(() => {
		const el = scrollContainerRef.current
		const contentEl = contentRef.current
		if (!el || !contentEl) return
		const currScrollTop = el.scrollTop
		if (currScrollTop <= el.clientHeight * 3) return

		// Pixel-aware trim using actual DOM heights. The old per-message
		// average badly underestimated a single tall code block, so trim
		// removed it in one shot — `scrollTop += delta` clamped to 0 and the
		// fill loop (content < 3 viewports) immediately re-mounted it, yanking
		// the viewport back to the top on every scroll-down (infinite loop
		// with 2+ long code blocks). Two guards break the cycle:
		//   1. keep-buffer: only drop messages whose bottom is >5 viewports
		//      above the viewport, so removed height < scrollTop and the
		//      scrollTop compensation never clamps to 0.
		//   2. target: never drop total content below the fill target
		//      (3 viewports), or the fill loop re-mounts it and oscillates.
		const containerTop = el.getBoundingClientRect().top
		const keepBufferPx = el.clientHeight * 5
		const target = el.clientHeight * VIEWPORT_FILL_FACTOR
		const contentH = contentEl.offsetHeight

		const children = contentEl.children
		let removeCount = 0
		let removedHeight = 0
		for (let i = 0; i < children.length; i++) {
			const rect = children[i].getBoundingClientRect()
			// childBottom < 0 = above the viewport; < -keepBufferPx = past the buffer
			const childBottom = rect.bottom - containerTop
			if (childBottom >= -keepBufferPx) break
			if (contentH - (removedHeight + rect.height) < target) break
			removedHeight += rect.height
			removeCount++
		}

		if (removeCount > 0) {
			setMountStartByPositions(position => position + removeCount)
		}
	}, [scrollContainerRef, setMountStartByPositions])

	// Sticky question header: shows the last user message that scrolled
	// above the viewport top. Updated via direct DOM manipulation to avoid
	// React re-renders on every scroll frame.
	const stickyHeaderRef = useRef<HTMLDivElement>(null)
	const stickyTextRef = useRef<HTMLSpanElement>(null)
	const activeStickyIdxRef = useRef<number>(-1)

	const previousMessagesRef = useRef(previousMessages)
	previousMessagesRef.current = previousMessages

	const updateStickyQuestion = useCallback((scrollEl: HTMLElement) => {
		const containerTop = scrollEl.getBoundingClientRect().top
		let activeIdx = -1
		let activeContent = ''
		let nextUserMsgTop = Infinity

		// Check trimmed messages (not in DOM, definitely above viewport)
		const ms = mountStartPosRef.current
		const msgs = previousMessagesRef.current
		const indices = windowIndicesRef.current
		for (let i = ms - 1; i >= 0; i--) {
			const m = msgs[i]
			if (m?.role === 'user') {
				activeIdx = indices[i] ?? i
				activeContent = m.displayContent || ''
				break
			}
		}

		// Check mounted messages in DOM — trigger as soon as the message's
		// top edge crosses the viewport top so the sticky appears while the
		// message is still partially visible (smooth hand-off, no gap).
		const userMsgs = Array.from(scrollEl.querySelectorAll<HTMLElement>('[data-user-msg-idx]'))
		for (let i = 0; i < userMsgs.length; i++) {
			const el = userMsgs[i]
			const rect = el.getBoundingClientRect()
			if (rect.top < containerTop) {
				activeIdx = parseInt(el.getAttribute('data-user-msg-idx')!)
				activeContent = el.querySelector('span')?.textContent ?? ''
				nextUserMsgTop = Infinity
			} else if (activeIdx >= 0 && nextUserMsgTop === Infinity) {
				nextUserMsgTop = rect.top - containerTop
			}
		}

		if (activeStickyIdxRef.current !== activeIdx) {
			activeStickyIdxRef.current = activeIdx
			if (stickyTextRef.current) {
				stickyTextRef.current.textContent = activeContent
			}
		}

		const header = stickyHeaderRef.current
		if (!header) return
		if (activeIdx < 0) {
			header.style.display = 'none'
			return
		}
		header.style.display = ''

		// Push effect: when the next user message approaches the top,
		// shrink the sticky header's maxHeight so it clips from the bottom.
		// This looks like the new question pushing the old one up and out.
		const headerH = header.scrollHeight
		if (nextUserMsgTop < headerH) {
			header.style.maxHeight = Math.max(0, nextUserMsgTop) + 'px'
		} else {
			header.style.maxHeight = ''
		}
	}, [])

	// Scroll handler: expand on scroll-up near top, trim on scroll-down.
	useEffect(() => {
		const el = scrollContainerRef.current
		if (!el) return
		let rafId = 0
		lastScrollTopRef.current = el.scrollTop
		lastObservedScrollTopRef.current = el.scrollTop

		// A wheel up is the earliest evidence of intent to leave the bottom: it
		// arrives before the browser moves scrollTop and before a stream tick's
		// effect can run. Without it, a token arriving in the same frame as the
		// first pixel of an upward scroll could still call scrollToBottom.
		const isInsideInnerScroller = (target: EventTarget | null) => {
			let node = target instanceof Element ? target : null
			while (node && node !== el) {
				const style = getComputedStyle(node)
				if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1) return true
				node = node.parentElement
			}
			return false
		}
		const onWheel = (e: WheelEvent) => {
			if (e.deltaY < 0 && !isInsideInnerScroller(e.target)) {
				if (el.scrollTop > 0) isAtBottomRef.current = false
				// A wheel at the very top emits no further scroll event once the
				// scroller is at 0. Keep expanding the mounted slice and then page
				// older history from the controller instead of getting stuck there.
				if (el.scrollTop <= 1) {
					if (mountStartPosRef.current > 0) expandUp()
					else if (hasOlderRef.current) void loadOlderMessages()
				}
			}
		}
		el.addEventListener('wheel', onWheel, { passive: true })

		const onScroll = () => {
			const currScrollTopSync = el.scrollTop
			const prevScrollTopSync = lastScrollTopRef.current
			const prevObservedSync = lastObservedScrollTopRef.current
			lastObservedScrollTopRef.current = currScrollTopSync

			// Follow the bottom only while the reader is at it, and release the
			// moment they move up. This used to be `distance < 100`, which made the
			// first 100 px of an upward scroll a dead zone: a stream tick, a content
			// resize, or a message mount then called scrollToBottom and yanked the
			// reader back to the last message. The slack existed to absorb content
			// growing while pinned, but growth shows up as a larger distance, not as
			// a different position, so the pin does not need any.
			const distance = el.scrollHeight - el.clientHeight - currScrollTopSync
			if (distance < 4) isAtBottomRef.current = true
			else if (currScrollTopSync < prevObservedSync) isAtBottomRef.current = false
			// One probe per scroll, and only when the value is used. captureAnchor
			// reads elementFromPoint, every ancestor's computed style and the rects of
			// the content's children — a forced layout, which the console reports as
			// '[Violation] Forced reflow while executing JavaScript took 43-117ms'
			// while a long answer streams.
			if (!isAtBottomRef.current) captureAnchor(el)

			cancelAnimationFrame(rafId)
			rafId = requestAnimationFrame(() => {
				const currScrollTop = el.scrollTop
				const prevScrollTop = lastScrollTopRef.current
				lastScrollTopRef.current = currScrollTop
				const scrollingUp = currScrollTop < prevScrollTop
				const scrollingDown = currScrollTop > prevScrollTop

				updateStickyQuestion(el)

				if (scrollingUp && currScrollTop < el.clientHeight) {
					if (mountStartPosRef.current > 0) {
						expandUp()
						return
					}
					if (hasOlderRef.current) {
						void loadOlderMessages()
						return
					}
				}
				if (scrollingDown && currScrollTop > el.clientHeight * 3) {
					// Skip trim when we were at the bottom — auto-scroll
					// triggers scroll-down events, trimming here would
					// desync scroll position and break auto-scroll.
					// Post-stream trim is handled by the isRunning effect.
					if (isAtBottomRef.current) return
					trimFromTop()
				}
			})
		}

		el.addEventListener('scroll', onScroll, { passive: true })
		return () => {
			cancelAnimationFrame(rafId)
			el.removeEventListener('scroll', onScroll)
			el.removeEventListener('wheel', onWheel)
		}
	}, [scrollContainerRef, expandUp, updateStickyQuestion, trimFromTop, captureAnchor, loadOlderMessages])

	// Trim old messages from the top when streaming completes. The scroll
	// handler skips trim when at the bottom (to avoid desyncing auto-scroll
	// during streaming), so without this old messages stay mounted after
	// new ones are appended without scrolling.
	const prevIsRunningRef = useRef<typeof isRunning>(undefined)
	useEffect(() => {
		if (prevIsRunningRef.current && !isRunning) {
			trimFromTop()
		}
		prevIsRunningRef.current = isRunning
	}, [isRunning, trimFromTop])

	// Initialize sticky question on activation — double-rAF to ensure
	// scroll-to-bottom and initial fill have settled first.
	useEffect(() => {
		if (!isActive) return
		const el = scrollContainerRef.current
		if (!el) return
		requestAnimationFrame(() => {
			requestAnimationFrame(() => {
				updateStickyQuestion(el)
			})
		})
	}, [isActive, scrollContainerRef, updateStickyQuestion])

	// Keep the global mount start valid when a destructive edit or truncation
	// removes messages. Prepending an older page keeps the same global indices,
	// so this is a no-op for paging and scroll stays anchored.
	useEffect(() => {
		setMountStartState(previous => {
			if (previous === null || messageIndices.length === 0) return null
			const position = positionAtOrAfter(messageIndices, previous)
			return messageIndices[position]
		})
	}, [messageIndices])

	// JSX cache for the mounted slice. The controller publishes a fresh array on
	// every commit (including a page prepend), so cache identity is the slice and
	// its global mount start rather than the local array position.
	const prevMsgCacheRef = useRef<{ html: React.ReactNode[], msgs: typeof previousMessages, indices: typeof messageIndices, mountStartPos: number, threadId: string, scrollCb: typeof scrollToBottomCb, pendingIdx: typeof firstPendingToolRequestIdx, readOnly: boolean, compactBoundary: typeof compactionBoundaryIdx } | null>(null)

	const previousMessagesHTML = (() => {
		const cache = prevMsgCacheRef.current
		const depsMatch = cache
			&& cache.threadId === threadId
			&& cache.msgs === previousMessages
			&& cache.indices === messageIndices
			&& cache.mountStartPos === mountStartPos
			&& cache.scrollCb === scrollToBottomCb
			&& cache.pendingIdx === firstPendingToolRequestIdx
			&& cache.readOnly === threadIsReadOnly
			&& cache.compactBoundary === compactionBoundaryIdx

		if (depsMatch) {
			return cache.html
		}

		const result: React.ReactNode[] = []
		for (let i = mountStartPos; i < previousMessages.length; i++) {
			const globalIndex = messageIndices[i] ?? i
			result.push(<ChatBubble
				key={globalIndex}
				chatMessage={previousMessages[i]}
				messageIdx={globalIndex}
				isCommitted={true}
				chatIsRunning={undefined}
				threadId={threadId}
				_scrollToBottom={scrollToBottomCb}
				firstPendingToolRequestIdx={firstPendingToolRequestIdx}
				threadIsReadOnly={threadIsReadOnly}
				compactionBoundaryIdx={compactionBoundaryIdx}
			/>)
		}

		prevMsgCacheRef.current = { html: result, msgs: previousMessages, indices: messageIndices, mountStartPos, threadId, scrollCb: scrollToBottomCb, pendingIdx: firstPendingToolRequestIdx, readOnly: threadIsReadOnly, compactBoundary: compactionBoundaryIdx }
		return result
	})()

	const streamingChatIdx = messageWindow?.nextIndex
		?? (messageIndices.length > 0 ? messageIndices[messageIndices.length - 1] + 1 : 0)

	return (
		<div
			hidden={!isActive}
			className='relative flex flex-col w-full h-full min-h-0'
		>
			{/* Sticky question — absolute overlay, no layout shift */}
			<div
				ref={stickyHeaderRef}
				className='absolute top-0 left-0 right-0 z-10 bg-void-bg-2 overflow-hidden'
				style={{ display: 'none' }}
			>
				<div className='px-4 pt-2 pb-2'>
					<div className='ml-auto w-fit max-w-full p-2 rounded-lg bg-void-bg-1 text-void-fg-1 whitespace-pre-wrap max-h-[4.5em] overflow-hidden relative'>
						<span ref={stickyTextRef} className='px-0.5' />
						<div
							className='absolute bottom-0 left-0 right-0 h-[1.5em] pointer-events-none rounded-b-lg'
							style={{ background: 'linear-gradient(to bottom, transparent, var(--void-bg-1))' }}
						/>
					</div>
				</div>
				<div className='h-px w-full' style={{ background: 'linear-gradient(to right, transparent, var(--void-border-1), transparent)' }} />
			</div>
			<div
				ref={scrollContainerRef}
				className={`
					flex flex-col
					px-4 pt-4 pb-0
					w-full h-full
					overflow-x-hidden
					overflow-y-auto
					${previousMessagesHTML.length === 0 && !isRunning ? 'hidden' : ''}
				`}
				style={{ overflowAnchor: 'none' } as React.CSSProperties}
			>
				{(messageWindowHasOlder || messageWindowLoadingOlder) && (
					<div className='flex justify-center pb-2 shrink-0'>
						<button
							type='button'
							data-void-load-older='true'
							disabled={messageWindowLoadingOlder}
							onClick={() => void loadOlderMessages()}
							className='text-xs text-void-fg-3 hover:text-void-fg-1 disabled:opacity-60 cursor-pointer disabled:cursor-default'
						>
							{messageWindowLoadingOlder ? 'Loading older messages…' : 'Load older messages'}
						</button>
					</div>
				)}
				<div ref={spacerRef} style={{ flexShrink: 0 }}>
					<div ref={contentRef} data-virtualized-content className='flex flex-col space-y-4'>
						{previousMessagesHTML}
					</div>
				</div>
				<StreamingBubble
					threadId={threadId}
					streamingChatIdx={streamingChatIdx}
					threadIsReadOnly={threadIsReadOnly}
					isRunning={isRunning}
					scrollContainerRef={scrollContainerRef}
					isAtBottomRef={isAtBottomRef}
				/>
			</div>
		</div>
	)
})


// Isolated streaming bubble that subscribes to the full stream state
// independently. This prevents ThreadMessagesView from re-rendering on
// every stream tick (~10Hz). Only this component re-renders when the LLM
// emits a new token; the message list above stays stable.
const StreamingBubble = React.memo(({ threadId, streamingChatIdx, threadIsReadOnly, isRunning, scrollContainerRef, isAtBottomRef }: {
	threadId: string
	streamingChatIdx: number
	threadIsReadOnly: boolean
	isRunning: ReturnType<typeof useStreamRunningState>
	scrollContainerRef: React.MutableRefObject<HTMLDivElement | null>
	isAtBottomRef: React.MutableRefObject<boolean>
}) => {
	const streamState = useChatThreadsStreamState(threadId)
	const accessor = useAccessor()
	const chatThreadsService = accessor.get('IChatThreadService')
	const commandService = accessor.get('ICommandService')

	// Auto-scroll to bottom on every stream tick while the reader is pinned to
	// the bottom. The pin is released by the first upward movement (see
	// onScroll), not by a distance threshold, so one wheel notch is enough to
	// stop following — before this, the first 100 px of an upward scroll was
	// reclaimed by the next token.
	// useEffect (not useLayoutEffect) so the browser can paint new content before
	// we force a layout reflow via scrollTop. The 1-frame delay is imperceptible at
	// ~10Hz streaming and avoids blocking the main thread on every token.
	useEffect(() => {
		if (isAtBottomRef.current) {
			scrollToBottom(scrollContainerRef)
			isAtBottomRef.current = true
		}
	})

	const latestError = streamState?.error
	const { displayContentSoFar, toolCallsSoFar, reasoningSoFar } = streamState?.llmInfo ?? {}
	const currentInFlightTool = toolCallsSoFar && toolCallsSoFar.length > 0 ? toolCallsSoFar[toolCallsSoFar.length - 1] : undefined
	const toolIsGenerating = !!currentInFlightTool && !currentInFlightTool.isDone

	// A compaction reuses the streaming state to hold the input, but nothing is
	// being written into the conversation: showing the writing bubble for it is
	// what made "is it compacting or has it finished?" unanswerable.
	const compactingInfo = streamState?.isRunning === 'LLM' ? streamState.compacting : undefined
	const compactingHTML = compactingInfo ? <ProseWrapper>
		<span className='flex items-center gap-1.5 text-xs text-void-fg-3'>
			<IconLoading className='w-3 h-3' />
			Compacting conversation
			{typeof compactingInfo.summarisingMessages === 'number' ? ` — summarising ${compactingInfo.summarisingMessages} messages` : ''}
			… Stop (or Escape) cancels
		</span>
	</ProseWrapper> : null

	// A request that failed transiently is re-sent after `RETRY_DELAY`, twice at
	// most. Nothing else changes during those seconds — no bubble, no error — so
	// without a line here a retry is indistinguishable from a hang, and the user
	// only learns one happened when the last attempt fails.
	const retryingInfo = streamState?.isRunning === 'idle' ? streamState.retrying : undefined
	const retryingHTML = retryingInfo ? <ProseWrapper>
		<span className='flex items-center gap-1.5 text-xs text-void-fg-3'>
			<IconLoading className='w-3 h-3' />
			Request failed — retrying (attempt {retryingInfo.attempt} of {retryingInfo.of})
			{retryingInfo.reason ? <span className='truncate text-void-fg-4'>{retryingInfo.reason}</span> : null}
		</span>
	</ProseWrapper> : null

	const streamingMessageHTML = !compactingInfo && (reasoningSoFar || displayContentSoFar || isRunning) ?
		<ChatBubble
			key={streamingChatIdx}
			chatMessage={{
				role: 'assistant',
				displayContent: displayContentSoFar ?? '',
				reasoning: reasoningSoFar ?? '',
				anthropicReasoning: null,
			}}
			messageIdx={streamingChatIdx}
			isCommitted={false}
			chatIsRunning={isRunning}
			threadId={threadId}
			_scrollToBottom={null}
			threadIsReadOnly={threadIsReadOnly}
		/> : null

	const generatingTool = toolIsGenerating && currentInFlightTool ?
		currentInFlightTool.name === 'edit_file' || currentInFlightTool.name === 'rewrite_file' ? <EditToolSoFar
			key={'curr-streaming-tool'}
			toolCallSoFar={currentInFlightTool}
		/>
			: null
		: null

	return <>
		{compactingHTML}
		{retryingHTML}
		{streamingMessageHTML}
		{generatingTool}

		{!compactingInfo && !retryingInfo && (isRunning === 'LLM' || isRunning === 'idle' && !toolIsGenerating) ? <ProseWrapper>
			{<IconLoading className='opacity-50 text-sm' />}
		</ProseWrapper> : null}

		{latestError === undefined ? null :
			<div className='px-2 my-1'>
				<ErrorDisplay
					message={latestError.message}
					fullError={latestError.fullError}
					onDismiss={() => { chatThreadsService.dismissStreamError(threadId) }}
					showDismiss={true}
				/>

				<WarningBox className='text-sm my-2 mx-4' onClick={() => { commandService.executeCommand(VOID_OPEN_SETTINGS_ACTION_ID) }} text='Open settings' />
			</div>
		}
	</>
})


const useRulesOutdated = (threadId: string, lastAppliedRules: string | undefined) => {
	const accessor = useAccessor()
	const convertToLLMMessageService = accessor.get('IConvertToLLMMessageService')

	const [outdatedInfo, setOutdatedInfo] = useState<{ isOutdated: boolean; detectedAt: Date | null }>({ isOutdated: false, detectedAt: null })
	const isFirstCheckRef = useRef(true)

	useEffect(() => {
		isFirstCheckRef.current = true
		if (lastAppliedRules === undefined) {
			setOutdatedInfo({ isOutdated: false, detectedAt: null })
			return
		}

		let cancelled = false
		const check = async () => {
			if (cancelled) return
			try {
				const current = await convertToLLMMessageService.getCurrentVoidRulesContent()
				if (cancelled) return
				const isOutdated = current !== lastAppliedRules
				const firstCheck = isFirstCheckRef.current
				isFirstCheckRef.current = false
				setOutdatedInfo(prev => {
					if (isOutdated && !prev.isOutdated) return { isOutdated: true, detectedAt: firstCheck ? null : new Date() }
					if (!isOutdated && prev.isOutdated) return { isOutdated: false, detectedAt: null }
					return prev
				})
			} catch { /* ignore read errors */ }
		}

		check()
		const interval = setInterval(check, 5000)
		return () => { cancelled = true; clearInterval(interval) }
	}, [threadId, lastAppliedRules, convertToLLMMessageService])

	return outdatedInfo
}

const SemanticIndexProgressLabel = () => {
	const { status, progress } = useSemanticIndexState()
	const settingsState = useSettingsState()

	if (!settingsState.globalSettings.semanticSearchEnabled) return null
	if (status !== 'indexing') return null

	const label = progress.indexed < 0
		? 'Scanning files...'
		: `Indexing ${progress.indexed}/${progress.total}`

	return (
		<div className='flex items-center gap-1 text-xs text-void-fg-3 select-none'>
			<IconLoading className='w-3 h-3' />
			<span>{label}</span>
		</div>
	)
}

const RulesOutdatedBanner = ({ detectedAt }: { detectedAt: Date | null }) => {
	const timeStr = detectedAt ? detectedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null
	return (
		<div
			className='flex items-center gap-1.5 text-xs text-yellow-600 dark:text-yellow-400 bg-yellow-500/10 px-3 py-1.5 mx-2 mb-1 rounded select-none'
			data-tooltip-id='void-tooltip'
			data-tooltip-content='Rules are frozen for this thread. To apply the new rules, ask the agent to read_file .voidrules'
			data-tooltip-place='bottom'
		>
			<FileWarning size={13} className='shrink-0' />
			<span>.voidrules changed on disk{timeStr ? ` (at ${timeStr})` : ''}</span>
		</div>
	)
}

export const SidebarChat = () => {
	const textAreaRef = useRef<HTMLTextAreaElement | null>(null)
	const textAreaFnsRef = useRef<TextAreaFns | null>(null)

	const accessor = useAccessor()
	const commandService = accessor.get('ICommandService')
	const chatThreadsService = accessor.get('IChatThreadService')

	const settingsState = useSettingsState()
	// ----- HIGHER STATE -----

	// threads state
	const chatThreadsState = useChatThreadsState()

	const currentThread = chatThreadsService.getCurrentThread()
	const previousMessages = currentThread?.messageWindow?.messages ?? currentThread?.messages ?? []

	const selections = currentThread.state.stagingSelections
	const setSelections = (s: StagingSelectionItem[]) => { chatThreadsService.setCurrentThreadState({ stagingSelections: s }) }

	const rulesOutdated = useRulesOutdated(currentThread.id, currentThread.lastAppliedRules)

	// Only subscribe to isRunning transitions (not every content tick).
	// The full stream state (displayContentSoFar, toolCallsSoFar, etc.)
	// is subscribed inside ThreadMessagesView where it's actually rendered.
	const isRunning = useStreamRunningState(chatThreadsState.currentThreadId)

	// ----- SIDEBAR CHAT state (local) -----

	// Per-thread draft text. Survives tab switches so the user doesn't lose
	// what they were typing. Stored as a ref so writes don't trigger re-renders.
	const draftsRef = useRef(new Map<string, string>())
	const draftForCurrentThread = draftsRef.current.get(currentThread.id) ?? ''
	const [instructionsAreEmpty, setInstructionsAreEmpty] = useState(!draftForCurrentThread)

	// Per-thread reasoning options so toggling thinking in one tab doesn't affect others.
	const [reasoningByThread, setReasoningByThread] = useState<Record<string, ModelSelectionOptions>>({})
	const threadReasoningOptions = reasoningByThread[currentThread.id]
	const onChangeThreadReasoningOptions = useCallback((opts: Partial<ModelSelectionOptions>) => {
		setReasoningByThread(prev => ({
			...prev,
			[currentThread.id]: { ...prev[currentThread.id], ...opts },
		}))
	}, [currentThread.id])

	// Phase E commit 4 — read-only fires for foreign threads only.
	// Unscoped threads stay editable (claim-on-engagement still works);
	// they get the same banner via `shouldShowOwnershipBanner` but the
	// input remains active. Hoisted up here (instead of computed inside
	// `threadPageContent`) so the `isDisabled` derivation below picks it
	// up. The `pointer-events-none` wrapper on `inputChatArea` covers
	// mouse + touch interaction with the textarea / dropdowns; this also
	// short-circuits the `isDisabled` path so keyboard-Enter submission
	// can't sneak past either.
	const isCurrentThreadReadOnly = !!currentThread && isThreadReadOnly(currentThread, chatThreadsState.currentWorkspaceUri)
	const showCurrentThreadBanner = !!currentThread && shouldShowOwnershipBanner(currentThread, chatThreadsState.currentWorkspaceUri)

	const isDisabled = instructionsAreEmpty || !!isFeatureNameDisabled('Chat', settingsState) || isCurrentThreadReadOnly

	// Manual compaction state
	const [showCompactDialog, setShowCompactDialog] = useState(false)
	// Which thread is compacting, not "is compaction running": the pane is reused across
	// tab switches, so a boolean carried the "Compacting..." label into whatever
	// conversation the user opened next, complete with a disabled Compact button.
	const [compactingThreadId, setCompactingThreadId] = useState<string | null>(null)
	const isCompacting = compactingThreadId === currentThread.id
	const [compactError, setCompactError] = useState<string | null>(null)
	// What it kept once it finished — the numbers the dialog previewed, now real.
	const [compactResult, setCompactResult] = useState<null | {
		keptMessages: number, droppedMessages: number, keptTurns: number, savedTokens: number,
	}>(null)
	const [compactNotice, setCompactNotice] = useState<string | null>(null)
	const canCompact = previousMessages.length >= 10 && !isRunning && !isCurrentThreadReadOnly
	const onCompact = useCallback(async (percent: number, protectTurns: number) => {
		setShowCompactDialog(false)
		setCompactError(null)
		setCompactResult(null)
		setCompactNotice(null)
		setCompactingThreadId(currentThread.id)
		try {
			const outcome = await chatThreadsService.compactCurrentThread({ compactPercent: percent, protectTurns })
			if (outcome.status === 'failed') {
				setCompactError(outcome.message)
			}
			else if (outcome.status === 'cancelled') {
				// Stopping is not a failure: nothing was written, so say that
				// rather than showing the user an error they did not cause.
				setCompactNotice('Compaction cancelled — the conversation was left as it was.')
			}
			else {
				const thread = chatThreadsService.getCurrentThread()
				const boundaryIdx = thread?.compactionBoundaryIdx
				if (thread && boundaryIdx !== undefined) {
					setCompactResult({
						keptMessages: thread.messages.length - boundaryIdx,
						droppedMessages: boundaryIdx,
						keptTurns: thread.messages.slice(boundaryIdx).filter(m => m.role === 'user').length,
						savedTokens: thread.compactionSavedTokens ?? 0,
					})
				}
			}
		} finally {
			// Only clear if this thread is still the one compacting: a later compaction in
			// another tab must not be cancelled out by an earlier one finishing.
			setCompactingThreadId(prev => prev === currentThread.id ? null : prev)
		}
	}, [chatThreadsService, currentThread.id])

	// The completion line is information, not a log: clear it on its own so the
	// composer row returns to normal without the user dismissing anything.
	useEffect(() => {
		if (!compactResult && !compactNotice) return
		const timer = setTimeout(() => { setCompactResult(null); setCompactNotice(null) }, 12000)
		return () => clearTimeout(timer)
	}, [compactResult, compactNotice])

	// Everything above belongs to the thread the user asked in. This pane is reused across
	// tab switches, so local state would otherwise carry a half-open dialog, a failure
	// message, or "kept N messages" into a conversation it has nothing to do with.
	useEffect(() => {
		setShowCompactDialog(false)
		setCompactError(null)
		setCompactResult(null)
		setCompactNotice(null)
	}, [currentThread.id])

	const sidebarRef = useRef<HTMLDivElement>(null)

	// LRU cache of thread ids that stay mounted in the DOM. Switching between
	// cached threads is just a `hidden` flip (near-zero cost); only the first
	// visit to a thread pays the full render. Active thread always sits at
	// index 0 so it's obvious which one is current. Size cap keeps memory
	// bounded — each cached thread holds its DOM tree but no Monaco editors
	// (LazyBlockCode doesn't mount while `hidden`).
	const CACHED_THREADS_MAX = 5
	const [cachedThreadIds, setCachedThreadIds] = useState<string[]>(() => [currentThread.id])
	useEffect(() => {
		const newId = currentThread.id
		setCachedThreadIds(prev => {
			const withoutCurrent = prev.filter(id => id !== newId)
			const next = [newId, ...withoutCurrent].slice(0, CACHED_THREADS_MAX)
			// Skip the state update if order+contents are unchanged, otherwise
			// every re-render (stream chunks fire many) would create a new array
			// and cascade down to the parallel-thread render list.
			if (next.length === prev.length && next.every((id, i) => id === prev[i])) return prev
			return next
		})
	}, [currentThread.id])

	// Drop any cached ids for threads that have since been deleted so we don't
	// render stale empty placeholders (allThreads[id] would be undefined).
	const visibleCachedIds = useMemo(() =>
		cachedThreadIds.filter(id => !!chatThreadsState.allThreads[id]),
		[cachedThreadIds, chatThreadsState.allThreads]
	)

	// One scroll container ref per cached thread. Refs are stable objects
	// (MutableRefObject) so React's ref assignment picks up the actual DOM
	// element after mount. We keep the map in a ref so it survives re-renders
	// without causing cascades; entries for evicted threads become harmless
	// `{ current: null }` that the next thread with the same id (rare) would
	// re-use cleanly.
	const scrollContainerRefsMapRef = useRef(new Map<string, React.MutableRefObject<HTMLDivElement | null>>())
	const getScrollContainerRef = useCallback((id: string) => {
		const map = scrollContainerRefsMapRef.current
		let ref = map.get(id)
		if (!ref) {
			ref = { current: null }
			map.set(id, ref)
		}
		return ref
	}, [])

	// Points at the currently active thread's scroll container — used by
	// `onSubmit` / `onAbort` / mountInfo resolver that need to scroll the
	// active view without knowing about the LRU cache.
	const scrollContainerRef = getScrollContainerRef(currentThread.id)


	// Synchronous reentrancy guard. The React-state-derived `isRunning`
	// check below is necessary but NOT sufficient to prevent duplicate
	// submissions when the user spams Enter while the renderer is busy:
	// queued keydowns flush in a single tick after the main thread frees
	// up, and they all see the same stale `isRunning === false` from the
	// closure. A ref written *before* the await closes that window
	// deterministically.
	const isSubmittingRef = useRef(false)

	// Snapshot text + selections + image bytes, clearing the input
	// synchronously (queued Enter keydowns flushed while the main thread is
	// busy must see an empty textarea — see note in onSubmit). Shared by the
	// send path and the queue path. Returns null when disabled.
	const captureInputPayload = useCallback((_forceSubmit?: string) => {
		if (isDisabled && !_forceSubmit) return null
		// Snapshot the user's text + clear the textarea SYNCHRONOUSLY
		// before any await. The earlier ordering cleared after the await,
		// which meant queued Enter keypresses (delivered while the prior
		// stream was hogging the main thread) all read the same non-empty
		// `textAreaRef.current?.value` and resubmitted it. Snapshot+clear
		// before yielding makes any flushed-later keydowns see an empty
		// textarea and bail via `isDisabled`.
		const userMessage = _forceSubmit || textAreaRef.current?.value || ''
		if (!userMessage && !_forceSubmit) return null
		const _chatSelections = [...selections] // snapshot before clearing
		setSelections([]) // clear staging
		textAreaFnsRef.current?.setValue('')
		setInstructionsAreEmpty(true)
		draftsRef.current.delete(chatThreadsService.state.currentThreadId)

		// Extract in-memory bytes for the service layer (reads from memory,
		// flushes to disk after persist). Release the raw bytes to free memory
		// but keep the blob URLs alive for ImageThumbnail previews.
		const _pendingImageBytes = new Map<string, Uint8Array>()
		for (const s of _chatSelections) {
			if (s.type !== 'Image') continue
			const entry = pendingImageData.get(s.uri.path)
			if (entry?.bytes) {
				_pendingImageBytes.set(s.uri.path, entry.bytes)
				releasePendingImageBytes(s.uri.path)
			}
		}

		const threadId = chatThreadsService.state.currentThreadId
		const modelSelectionOptionsOverride = reasoningByThread[threadId]
		return { userMessage, _chatSelections, _pendingImageBytes, modelSelectionOptionsOverride, threadId }
	}, [chatThreadsService, isDisabled, textAreaRef, textAreaFnsRef, setSelections, settingsState, reasoningByThread])

	// Queue the input as the next turn instead of sending now. Single slot —
	// queuing again replaces. Auto-sent by the service when the run ends.
	const onQueue = useCallback(() => {
		if (isCurrentThreadReadOnly) return
		const payload = captureInputPayload()
		if (!payload) return
		chatThreadsService.queueUserMessage(payload.threadId, {
			userMessage: payload.userMessage,
			chatSelections: payload._chatSelections,
			pendingImageBytes: payload._pendingImageBytes,
			modelSelectionOptionsOverride: payload.modelSelectionOptionsOverride,
		})
		textAreaRef.current?.focus() // focus input after queueing
	}, [captureInputPayload, chatThreadsService, isCurrentThreadReadOnly, textAreaRef])

	const onSubmit = useCallback(async (_forceSubmit?: string) => {

		if (isSubmittingRef.current) return
		// Phase E commit 4 — read-only foreign thread short-circuit. Belt
		// to commit 3's service guard's suspenders: `isDisabled` already
		// covers the keyboard-Enter path via the textarea, but
		// `_forceSubmit` (landing-page suggested prompts) bypasses
		// `isDisabled`. Foreign threads can't land on the landing page in
		// practice (they always have messages, and the partition filter
		// drops empty ones), so this is purely defensive — but it costs
		// one branch and removes any "what if" worry.
		if (isCurrentThreadReadOnly) return
		if (isDisabled && !_forceSubmit) return
		// While streaming (including parked for approval) the single input
		// button queues — it never stops the run. Force-send lives on each
		// queued row; Stop stays the only implicit destructive action.
		if (isRunning && !_forceSubmit) { onQueue(); return }

		const payload = captureInputPayload(_forceSubmit)
		if (!payload) return
		const { userMessage, _chatSelections, _pendingImageBytes, modelSelectionOptionsOverride, threadId } = payload

		isSubmittingRef.current = true

		try {
			await chatThreadsService.addUserMessageAndStreamResponse({ userMessage, _chatSelections, threadId, _pendingImageBytes, modelSelectionOptionsOverride })
		} catch (e) {
			console.error('Error while sending message in chat:', e)
		} finally {
			isSubmittingRef.current = false
		}

		// Sending is a request to see the new message: follow the bottom even if the
		// reader had scrolled up (the pin is otherwise only re-established by
		// scrolling back down). The scroll event sets the pin; the message list's
		// layout effect follows once the new row renders.
		scrollToBottom(scrollContainerRef)

		textAreaRef.current?.focus() // focus input after submit

	}, [captureInputPayload, chatThreadsService, onQueue, isCurrentThreadReadOnly, textAreaRef])

	const onAbort = async () => {
		const threadId = currentThread.id
		await chatThreadsService.abortRunning(threadId)
	}

	const keybindingString = accessor.get('IKeybindingService').lookupKeybinding(VOID_CTRL_L_ACTION_ID)?.getLabel()

	const threadId = currentThread.id
	const queuedMessages = useQueuedMessages(currentThread.id)



	// resolve mount info
	const isResolved = chatThreadsState.allThreads[threadId]?.state.mountedInfo?.mountedIsResolvedRef.current
	useEffect(() => {
		if (isResolved) return
		chatThreadsState.allThreads[threadId]?.state.mountedInfo?._whenMountedResolver?.({
			textAreaRef: textAreaRef,
			scrollToBottom: () => scrollToBottom(scrollContainerRef),
		})

	}, [chatThreadsState, threadId, textAreaRef, scrollContainerRef, isResolved])

	// Sync the "input is empty" flag with the draft for the new thread.
	useEffect(() => {
		const draft = draftsRef.current.get(currentThread.id) ?? ''
		setInstructionsAreEmpty(!draft)
	}, [currentThread.id])

	// Render one ThreadMessagesView per cached thread id, with only the active
	// one visible. The hidden views preserve their full React state (bubble
	// collapse toggles, scroll position, streaming progress) and their DOM —
	// returning to a recently-seen thread is near-instant because no mount/
	// unmount cycle happens; only the `hidden` attribute flips.
	const messagesHTML = (
		<div className='relative flex-1 min-h-0 w-full'>
			{visibleCachedIds.map(id => (
				<div
					key={id}
					// Stack all cached thread views in the same box; only the
					// active one's `hidden=false` makes it visible. Absolute
					// positioning lets hidden views take zero layout space
					// while still being part of the DOM / React tree.
					className='absolute inset-0'
					hidden={id !== currentThread.id}
				>
					<ErrorBoundary>
						<ThreadMessagesView
							threadId={id}
							isActive={id === currentThread.id}
							scrollContainerRef={getScrollContainerRef(id)}
						/>
					</ErrorBoundary>
				</div>
			))}
		</div>
	)


	const onChangeText = useCallback((newStr: string) => {
		setInstructionsAreEmpty(!newStr)
		draftsRef.current.set(currentThread.id, newStr)
	}, [setInstructionsAreEmpty, currentThread.id])
	const onKeyDown = useCallback((e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
			onSubmit()
		} else if (e.key === 'Escape' && isRunning) {
			onAbort()
		}
	}, [onSubmit, onAbort, isRunning])

	const mainImageAttach = useImageAttach(selections, setSelections)
	const mainImageUploadEnabled = useImageUploadEnabled()

	// Phase E commit 4 — when the current thread is read-only (foreign
	// workspace), wrap the input in a `pointer-events-none opacity-60`
	// shell so mouse / touch can't focus the textarea, click the model
	// dropdown, etc. Keyboard `Enter` is independently blocked via
	// `isDisabled` above. The banner above the messages explains why
	// it's grayed out and offers Copy/Move.

	// Load a queued item back into the input for editing. Attachments whose
	// image bytes are gone are dropped rather than sent broken.
	const onEditQueued = useCallback((id: string) => {
		const item = chatThreadsService.getQueuedMessages(currentThread.id).find(m => m.id === id)
		if (!item) return
		const restoredSelections: StagingSelectionItem[] = []
		for (const s of item.chatSelections) {
			if (s.type !== 'Image') { restoredSelections.push(s); continue }
			const bytes = item.pendingImageBytes.get(s.uri.path)
			const entry = pendingImageData.get(s.uri.path)
			if (bytes && entry) { entry.bytes = bytes; restoredSelections.push(s) }
		}
		setSelections(restoredSelections)
		textAreaFnsRef.current?.setValue(item.userMessage)
		onChangeText(item.userMessage)
		chatThreadsService.removeQueuedMessage(currentThread.id, id)
		textAreaRef.current?.focus()
	}, [chatThreadsService, currentThread.id, onChangeText, setSelections, textAreaFnsRef, textAreaRef])

	// Send a queued item immediately (aborts any running turn first —
	// explicit click, so stopping the run here is intended).
	const onSendQueuedNow = useCallback(async (id: string) => {
		if (isSubmittingRef.current) return
		const threadId = currentThread.id
		const item = chatThreadsService.getQueuedMessages(threadId).find(m => m.id === id)
		if (!item) return
		isSubmittingRef.current = true
		try {
			chatThreadsService.removeQueuedMessage(threadId, id)
			await chatThreadsService.addUserMessageAndStreamResponse({
				userMessage: item.userMessage,
				_chatSelections: item.chatSelections,
				threadId,
				_pendingImageBytes: item.pendingImageBytes,
				modelSelectionOptionsOverride: item.modelSelectionOptionsOverride,
			})
		} catch (e) {
			console.error('Error while sending queued message:', e)
		} finally {
			isSubmittingRef.current = false
		}
		textAreaRef.current?.focus()
	}, [chatThreadsService, currentThread.id, textAreaRef])

	const queueActionBtn = 'shrink-0 p-0.5 rounded cursor-pointer text-void-fg-3 hover:text-void-fg-1 hover:bg-void-bg-3'
	const queueListHTML = queuedMessages.length > 0 ? (
		<div className='flex flex-col gap-1 mb-1'>
			<div className='text-[11px] text-void-fg-3 opacity-70 px-1 select-none'>
				Queued ({queuedMessages.length}) — sends in order when the run finishes
			</div>
			{queuedMessages.map((item, i) => (
				<div key={item.id} className='group flex items-center gap-1.5 px-2 py-1 rounded border border-void-border-2 bg-void-bg-1 text-xs text-void-fg-3'>
					<span className='shrink-0 opacity-60'>{i + 1}</span>
					<span className='flex-1 truncate'
						data-tooltip-id='void-tooltip'
						data-tooltip-content={item.userMessage || '(attachments)'}
						data-tooltip-place='top'
					>
						{item.userMessage || '(attachments)'}
					</span>
					<div className='flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100'>
						<button type='button' className={queueActionBtn}
							data-tooltip-id='void-tooltip' data-tooltip-content='Edit (load back into input)' data-tooltip-place='top'
							onClick={() => onEditQueued(item.id)}
						>
							<Pencil size={12} />
						</button>
						<button type='button' className={queueActionBtn}
							data-tooltip-id='void-tooltip' data-tooltip-content='Send immediately (stops current run)' data-tooltip-place='top'
							onClick={() => onSendQueuedNow(item.id)}
						>
							<ArrowUp size={12} />
						</button>
						<button type='button' className={queueActionBtn}
							data-tooltip-id='void-tooltip' data-tooltip-content='Delete queued message' data-tooltip-place='top'
							onClick={() => chatThreadsService.removeQueuedMessage(currentThread.id, item.id)}
						>
							<X size={12} />
						</button>
					</div>
				</div>
			))}
		</div>
	) : null
	const inputChatArea = <div className={isCurrentThreadReadOnly ? 'pointer-events-none opacity-60' : ''}>
		{queueListHTML}
		<VoidChatArea
			featureName='Chat'
			onSubmit={() => onSubmit()}
			onAbort={onAbort}
			isStreaming={!!isRunning}
			isDisabled={isDisabled}
			showSelections={true}
			// showProspectiveSelections={previousMessagesHTML.length === 0}
			selections={selections}
			setSelections={setSelections}
			imageAttach={mainImageAttach}
			onClickAnywhere={() => { textAreaRef.current?.focus() }}
			threadIdForUsageRing={chatThreadsState.currentThreadId}
			threadReasoningOptions={threadReasoningOptions}
			onChangeThreadReasoningOptions={onChangeThreadReasoningOptions}
		>
			<VoidInputBox2
				enableAtToMention
				chatInput
				initValue={draftForCurrentThread || null}
				fixedHeight
				className={`h-[81px] px-0.5 py-0.5`}
				placeholder={`@ to mention, ${keybindingString ? `${keybindingString} to add a selection. ` : ''}Enter instructions...`}
				onChangeText={onChangeText}
				onKeyDown={onKeyDown}
				onPaste={mainImageUploadEnabled ? mainImageAttach.onPaste : undefined}
				onFocus={() => { chatThreadsService.setCurrentlyFocusedMessageIdx(undefined) }}
				ref={textAreaRef}
				fnsRef={textAreaFnsRef}
				multiline={true}
			/>

		</VoidChatArea>
	</div>


	const isLandingPage = previousMessages.length === 0


	const initiallySuggestedPromptsHTML = <div className='flex flex-col gap-2 w-full text-nowrap text-void-fg-3 select-none'>
		{[
			'Summarize my codebase',
			'How do types work in Rust?',
			'Create a .voidrules file for me'
		].map((text, index) => (
			<div
				key={index}
				className='py-1 px-2 rounded text-sm bg-zinc-700/5 hover:bg-zinc-700/10 dark:bg-zinc-300/5 dark:hover:bg-zinc-300/10 cursor-pointer opacity-80 hover:opacity-100'
				onClick={() => onSubmit(text)}
			>
				{text}
			</div>
		))}
	</div>



	const threadPageInput = <div key={'input' + chatThreadsState.currentThreadId}>
		<div className='px-4'>
			<CommandBarInChat />
		</div>
		{showCompactDialog && (
			<div className='px-2 pb-2'>
				<CompactDialog
					onConfirm={onCompact}
					onCancel={() => setShowCompactDialog(false)}
					getPlan={turns => chatThreadsService.getCompactionPlan({ turns })}
				/>
			</div>
		)}
		{(compactResult || compactNotice) && (
			<div className='px-2 pb-2'>
				<div className='flex items-center gap-1.5 text-xs min-h-[18px]'>
					{compactResult && (
						<>
							<Check size={12} className='shrink-0' />
							<span className='text-void-fg-3'>
								Compacted · kept the last {compactResult.keptTurns} turn{compactResult.keptTurns === 1 ? '' : 's'}
								{' '}({compactResult.keptMessages} message{compactResult.keptMessages === 1 ? '' : 's'})
								{' '}· summarised {compactResult.droppedMessages}
								{compactResult.savedTokens > 0 ? ` · saved ~${Math.round(compactResult.savedTokens / 1000).toLocaleString()}k tokens` : ''}
							</span>
							<button
								type='button'
								onClick={() => setCompactResult(null)}
								className='text-void-fg-3 hover:text-void-fg-1 cursor-pointer'
							>
								<X size={12} />
							</button>
						</>
					)}
					{compactNotice && (
						<>
							<span className='text-void-fg-3'>{compactNotice}</span>
							<button
								type='button'
								onClick={() => setCompactNotice(null)}
								className='text-void-fg-3 hover:text-void-fg-1 cursor-pointer'
							>
								<X size={12} />
							</button>
						</>
					)}
				</div>
			</div>
		)}
		{compactError && (
			<div className='px-2 pb-2'>
				<ErrorDisplay
					message={compactError}
					fullError={null}
					onDismiss={() => setCompactError(null)}
					showDismiss={true}
				/>
			</div>
		)}
		<div className='px-2 pb-2'>
			<div className='flex items-center justify-between mb-1'>
				{canCompact && !showCompactDialog && (
					<button
						type='button'
						onClick={() => {
							// The preview is computed from the complete history, like the
							// compaction itself. Materialize it before opening the dialog.
							void chatThreadsService.ensureMessagesLoaded(currentThread.id).then(() => {
								if (chatThreadsService.state.currentThreadId === currentThread.id) {
									setShowCompactDialog(true)
								}
							})
						}}
						disabled={isCompacting}
						className='flex items-center gap-1 text-xs text-void-fg-3 hover:text-void-fg-1 cursor-pointer disabled:opacity-50 disabled:cursor-default transition-colors'
						data-tooltip-id='void-tooltip'
						data-tooltip-content={isCompacting ? 'Compacting...' : 'Compact conversation'}
						data-tooltip-place='top'
					>
						{isCompacting
							? <IconLoading className='w-3 h-3' />
							: <Scissors size={12} className='stroke-[1.5]' />
						}
						<span>{isCompacting ? 'Compacting...' : 'Compact'}</span>
					</button>
				)}
				{!canCompact && !showCompactDialog && <div />}
				<SemanticIndexProgressLabel />
			</div>
			{inputChatArea}
		</div>
	</div>

	const landingPageInput = <div>
		<div className='pt-8'>
			<div className='flex items-center justify-between mb-1 px-2'>
				<div />
				<SemanticIndexProgressLabel />
			</div>
			{inputChatArea}
		</div>
	</div>

	const landingPageContent = <div
		ref={sidebarRef}
		className='w-full h-full max-h-full flex flex-col overflow-auto px-4'
	>
		{/* Tab strip also rendered on the landing page so users can jump between
			existing pinned threads without needing to scroll down to the
			PastThreadsList below. Hidden implicitly when there are no pinned tabs. */}
		<ErrorBoundary>
			<SidebarThreadTabs />
		</ErrorBoundary>
		<ErrorBoundary>
			{landingPageInput}
		</ErrorBoundary>

		{/* Children are not listed here, so they must not encourage the list either: one
		    of the user's own threads plus a subagent is still the first-run case. */}
		{Object.values(chatThreadsState.allThreads).filter(t => !!t && t.parentThreadId === undefined).length > 1 ? // show if there are threads
			<ErrorBoundary>
				<div className='pt-8 mb-2 text-void-fg-3 text-root select-none pointer-events-none'>Previous Threads</div>
				<PastThreadsList />
			</ErrorBoundary>
			:
			<ErrorBoundary>
				<div className='pt-8 mb-2 text-void-fg-3 text-root select-none pointer-events-none'>Suggestions</div>
				{initiallySuggestedPromptsHTML}
			</ErrorBoundary>
		}
	</div>


	// const threadPageContent = <div>
	// 	{/* Thread content */}
	// 	<div className='flex flex-col overflow-hidden'>
	// 		<div className={`overflow-hidden ${previousMessages.length === 0 ? 'h-0 max-h-0 pb-2' : ''}`}>
	// 			<ErrorBoundary>
	// 				{messagesHTML}
	// 			</ErrorBoundary>
	// 		</div>
	// 		<ErrorBoundary>
	// 			{inputForm}
	// 		</ErrorBoundary>
	// 	</div>
	// </div>
	// Phase E commit 4 — banner shown above the message list when the active
	// thread is "not yours" (foreign workspace OR unscoped), giving the user
	// an explicit Copy/Move/Claim affordance. Trigger predicate is
	// `shouldShowOwnershipBanner`, broader than `isThreadReadOnly`:
	//   - foreign workspace → banner: yes, input gated (read-only)
	//   - unscoped (in workspaced window) → banner: yes, input editable
	//     (claim-on-engagement still re-tags it on send; explicit Claim
	//     button is the discoverable counterpart)
	// Service guards (commit 3) only catch foreign mutations; unscoped
	// edits flow through normally. Owner label cascade: real workspace
	// label → workspace URI string → "Unscoped" sentinel for legacy /
	// pre-Phase-E threads. Matches the label used by
	// `partitionThreadsByWorkspaceScope` so the banner agrees with the
	// history group heading the user clicked through.
	const readOnlyOwnerLabel = currentThread?.workspaceUri
		? (currentThread.workspaceLabel ?? currentThread.workspaceUri)
		: 'Unscoped'
	const readOnlyBanner = (showCurrentThreadBanner && currentThread) ? (
		<ReadOnlyForeignThreadBanner
			ownerLabel={readOnlyOwnerLabel}
			isUnscoped={!currentThread.workspaceUri}
			threadId={currentThread.id}
		/>
	) : null

	// A child thread says where it came from, because nothing else in the UI does. The
	// parent's label is the tab/history label, so the two agree.
	const childThreadBanner = (currentThread?.parentThreadId && currentThread) ? (
		<ChildThreadBanner
			thread={currentThread}
			parentLabel={threadLabelOf(chatThreadsState.allThreads[currentThread.parentThreadId])}
		/>
	) : null

	const threadPageContent = <div
		ref={sidebarRef}
		className='w-full h-full flex flex-col overflow-hidden'
	>
		<ErrorBoundary>
			<SidebarThreadTabs />
		</ErrorBoundary>
		{readOnlyBanner && (
			<ErrorBoundary>
				{readOnlyBanner}
			</ErrorBoundary>
		)}
		{childThreadBanner && (
			<ErrorBoundary>
				{childThreadBanner}
			</ErrorBoundary>
		)}
		<ErrorBoundary>
			{messagesHTML}
		</ErrorBoundary>
		{rulesOutdated.isOutdated && rulesOutdated.detectedAt && (
			<RulesOutdatedBanner detectedAt={rulesOutdated.detectedAt} />
		)}
		<ErrorBoundary>
			{threadPageInput}
		</ErrorBoundary>
	</div>


	// No `key={threadId}` here. Per-thread state that used to be reset by the
	// full-subtree-remount this key caused (ChatBubble collapse toggles, tool-
	// row expand state, scroll position) is now isolated by construction:
	// every cached thread has its own `ThreadMessagesView` subtree with its
	// own `useState` instances. SidebarChat-level state (input emptiness, the
	// textarea DOM) is either reset explicitly (see `instructionsAreEmpty`
	// effect above) or re-mounted via the narrower `threadPageInput` key.
	return (
		<Fragment>
			{isLandingPage ?
				landingPageContent
				: threadPageContent}
		</Fragment>
	)
}
