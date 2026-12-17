/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useAccessor, useChatThread, useChildThreadByAlias, useSettingsState, useStreamRunningState } from '../util/services.js';

import { ChatMarkdownRender, getApplyBoxId } from '../markdown/ChatMarkdownRender.js';
import { URI } from '../../../../../../../base/common/uri.js';
import { VoidDiffEditor } from '../util/inputs.js';
import { extractSearchReplaceBlocks } from '../../../../common/helpers/extractCodeFromResult.js';
import { AlertTriangle, Ban, ChevronRight, CircleEllipsis } from 'lucide-react';
import { ChatMessage, ToolMessage } from '../../../../common/chatThreadServiceTypes.js';
import type { CollectedSubagent } from '../../../../common/toolsServiceTypes.js'
import { approvalIsWorkspaceScoped, approvalTypeOfBuiltinToolName, BuiltinToolCallParams, BuiltinToolName, effectiveAutoApproveMode, LintErrorItem, ToolCallParams, ToolName } from '../../../../common/toolsServiceTypes.js';
import { Edit } from '../../../../common/editCodeServiceTypes.js';
import { formatRunElapsedOf } from '../../../../common/childThreadLinkage.js';

import type { WakeRuleView } from '../../../../common/wakeRules.js';
import { builtinToolNames, isABuiltinToolName, MAX_FILE_CHARS_PAGE, DEFAULT_TERMINAL_TIMEOUT_SECONDS, MAX_TERMINAL_TIMEOUT_SECONDS } from '../../../../common/prompt/prompts.js';
import { CopyButton, EditToolAcceptRejectButtonsHTML, useEditToolStreamState } from '../markdown/ApplyBlockHoverButtons.js';
import { ToolApprovalTypeSwitch } from '../void-settings-tsx/Settings.js';
import { persistentTerminalNameOfId } from '../../../terminalToolService.js';
import { splitCommandsWithApproval } from '../../../../common/terminalAutoApprove.js';
import { removeMCPToolNamePrefix } from '../../../../common/mcpServiceTypes.js';
import { toolDefinitionOfToolName } from '../../../tools/toolRegistry.js';

import {
	getBasename,
	getFolderName,
	getRelative,
	voidOpenFileFn,
	IconLoading,
	SmallProseWrapper,
} from './sidebarChatHelpers.js';



export type ToolHeaderParams = {
	icon?: React.ReactNode;
	title: React.ReactNode;
	desc1: React.ReactNode;
	desc1OnClick?: () => void;
	desc2?: React.ReactNode;
	/** A one-word state shown before `desc2` (running / done / failed), as a dot and a word. */
	status?: { label: string, tone: 'running' | 'done' | 'warn' };
	isError?: boolean;
	info?: string;
	desc1Info?: string;
	isRejected?: boolean;
	numResults?: number;
	hasNextPage?: boolean;
	children?: React.ReactNode;
	bottomChildren?: React.ReactNode;
	onClick?: () => void;
	desc2OnClick?: () => void;
	isOpen?: boolean;
	className?: string;
}

export const ToolHeaderWrapper = ({
	icon,
	title,
	desc1,
	desc1OnClick,
	desc1Info,
	desc2,
	status,
	numResults,
	hasNextPage,
	children,
	info,
	bottomChildren,
	isError,
	onClick,
	desc2OnClick,
	isOpen,
	isRejected,
	className, // applies to the main content
}: ToolHeaderParams) => {

	const [isOpen_, setIsOpen] = useState(false);
	const isExpanded = isOpen !== undefined ? isOpen : isOpen_
	// Track whether children have ever been expanded. Children are only
	// mounted after first expansion — collapsed tool results (search/read
	// blocks) skip the full render cost (marked.lexer, string formatting,
	// etc.) during scroll. Once expanded, children stay mounted so
	// collapse/re-expand is instant.
	const [hasBeenExpanded, setHasBeenExpanded] = useState(false)
	if (isExpanded && !hasBeenExpanded) setHasBeenExpanded(true)

	const isDropdown = children !== undefined // null ALLOWS dropdown
	const isClickable = !!(isDropdown || onClick)

	const isDesc1Clickable = !!desc1OnClick

	const desc1HTML = <span
		className={`text-void-fg-4 text-xs italic truncate ml-2
			${isDesc1Clickable ? 'cursor-pointer hover:brightness-125 transition-all duration-150' : ''}
		`}
		onClick={desc1OnClick}
		{...desc1Info ? {
			'data-tooltip-id': 'void-tooltip',
			'data-tooltip-content': desc1Info,
			'data-tooltip-place': 'top',
			'data-tooltip-delay-show': 1000,
		} : {}}
	>{desc1}</span>

	return (<div className=''>
		<div className={`w-full border border-void-border-3 rounded px-2 py-1 bg-void-bg-3 overflow-hidden ${className}`}>
			{/* header */}
			<div className={`select-none flex items-center min-h-[24px]`}>
				<div className={`flex items-center w-full gap-x-2 overflow-hidden justify-between ${isRejected ? 'line-through' : ''}`}>
					{/* left */}
					<div // container for if desc1 is clickable
						className='ml-1 flex items-center overflow-hidden'
					>
						{/* title eg "> Edited File" */}
						<div className={`
							flex items-center min-w-0 overflow-hidden grow
							${isClickable ? 'cursor-pointer hover:brightness-125 transition-all duration-150' : ''}
						`}
							onClick={() => {
								if (isDropdown) { setIsOpen(v => !v); }
								if (onClick) { onClick(); }
							}}
						>
							{isDropdown && (<ChevronRight
								className={`
								text-void-fg-3 mr-0.5 h-4 w-4 flex-shrink-0 transition-transform duration-100 ease-[cubic-bezier(0.4,0,0.2,1)]
								${isExpanded ? 'rotate-90' : ''}
							`}
							/>)}
							<span className="text-void-fg-3 flex-shrink-0">{title}</span>

							{!isDesc1Clickable && desc1HTML}
						</div>
						{isDesc1Clickable && desc1HTML}
					</div>

					{/* right */}
					<div className="flex items-center gap-x-2 flex-shrink-0">

						{info && <CircleEllipsis
							className='ml-2 text-void-fg-4 opacity-60 flex-shrink-0'
							size={14}
							data-tooltip-id='void-tooltip'
							data-tooltip-content={info}
							data-tooltip-place='top-end'
						/>}

						{isError && <AlertTriangle
							className='text-void-warning opacity-90 flex-shrink-0'
							size={14}
							data-tooltip-id='void-tooltip'
							data-tooltip-content={'Error running tool'}
							data-tooltip-place='top'
						/>}
						{isRejected && <Ban
							className='text-void-fg-4 opacity-90 flex-shrink-0'
							size={14}
							data-tooltip-id='void-tooltip'
							data-tooltip-content={'Canceled'}
							data-tooltip-place='top'
						/>}
						{status && (
	<span
		data-void-subagent-status={status.label}
		className={`flex items-center gap-1 text-xs ${status.tone === 'running' ? 'text-void-fg-4' : status.tone === 'done' ? 'text-green-500' : status.tone === 'error' ? 'text-red-500' : 'text-void-warning'}`}
	>
		<span className={`size-1.5 rounded-full ${status.tone === 'running' ? 'bg-blue-500 animate-pulse' : status.tone === 'done' ? 'bg-green-500' : status.tone === 'error' ? 'bg-red-500' : 'bg-yellow-500'}`} />
		{status.label}
	</span>
)}
{desc2 && <span
	className={`text-void-fg-4 text-xs ${desc2OnClick ? 'cursor-pointer hover:brightness-125 hover:underline transition-all duration-150' : ''}`}
	onClick={desc2OnClick}
>
	{desc2}
</span>}
						{numResults !== undefined && (
							<span className="text-void-fg-4 text-xs ml-auto mr-1">
								{`${numResults}${hasNextPage ? '+' : ''} result${numResults !== 1 ? 's' : ''}`}
							</span>
						)}
					</div>
				</div>
			</div>
			{/* children */}
			{<div
				className={`overflow-hidden transition-all duration-200 ease-in-out ${isExpanded ? 'opacity-100 py-1' : 'max-h-0 opacity-0'}
					text-void-fg-4 rounded-sm overflow-x-auto
				  `}
			//    bg-black bg-opacity-10 border border-void-border-4 border-opacity-50
			>
				{hasBeenExpanded && children}
			</div>}
		</div>
		{bottomChildren}
	</div>);
};



const EditTool = ({ toolMessage, threadId, messageIdx, content }: Parameters<ResultWrapper<'edit_file' | 'rewrite_file'>>[0] & { content: string }) => {
	const accessor = useAccessor()
	const isError = false
	const isRejected = toolMessage.type === 'rejected'

	const title = getTitle(toolMessage)

	const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
	const icon = null

	const { rawParams, params, name } = toolMessage
	const desc1OnClick = params ? () => {
		const editCodeService = accessor.get('IEditCodeService')
		// Find the first DiffZone for this URI and scroll to it
		const diffAreaIds = editCodeService.diffAreasOfURI[params.uri.fsPath]
		if (diffAreaIds) {
			for (const id of diffAreaIds) {
				const diffArea = editCodeService.diffAreaOfId[id]
				if (diffArea?.type === 'DiffZone') {
					voidOpenFileFn(params.uri, accessor, [diffArea.startLine, diffArea.endLine])
					return
				}
			}
		}
		voidOpenFileFn(params.uri, accessor)
	} : undefined
	const componentParams: ToolHeaderParams = { title, desc1, desc1OnClick, desc1Info, isError, icon, isRejected, }


	const uri = params?.uri
	const editToolType = toolMessage.name === 'edit_file' ? 'diff' : 'rewrite'
	// Read edits from the new `edits` param, with a fallback to the legacy
	// `searchReplaceBlocks` string for old messages persisted before the format change.
	const edits: Edit[] | undefined = (() => {
		if (editToolType !== 'diff') return undefined
		const newEdits = (params as BuiltinToolCallParams['edit_file'] | undefined)?.edits
		if (newEdits) return newEdits
		// Legacy: params.searchReplaceBlocks or rawParams.search_replace_blocks
		const legacyStr = (params as { searchReplaceBlocks?: string } | undefined)?.searchReplaceBlocks
			?? (rawParams as { search_replace_blocks?: string } | undefined)?.search_replace_blocks
		if (typeof legacyStr === 'string' && legacyStr.length > 0) {
			return extractSearchReplaceBlocks(legacyStr).map(b => ({
				original: b.orig,
				updated: b.final,
				delete: b.final === '' ? true : undefined,
			}))
		}
		return undefined
	})()
	if (toolMessage.type === 'running_now' || toolMessage.type === 'tool_request') {
		componentParams.children = <ToolChildrenWrapper className='bg-void-bg-3'>
			<EditToolChildren
				uri={uri}
				code={content}
				edits={edits}
				type={editToolType}
			/>
		</ToolChildrenWrapper>
		// JumpToFileButton removed in favor of FileLinkText
	}
	else if (toolMessage.type === 'success' || toolMessage.type === 'rejected' || toolMessage.type === 'tool_error') {
		// add apply box
		const applyBoxId = getApplyBoxId({
			threadId: threadId,
			messageIdx: messageIdx,
			tokenIdx: 'N/A',
		})
		componentParams.desc2 = <EditToolHeaderButtons
			applyBoxId={applyBoxId}
			uri={uri}
			codeStr={content}
			toolName={name}
			threadId={threadId}
		/>

		// add children
		componentParams.children = <ToolChildrenWrapper className='bg-void-bg-3'>
			<EditToolChildren
				uri={uri}
				code={content}
				edits={edits}
				type={editToolType}
			/>
		</ToolChildrenWrapper>

		if (toolMessage.type === 'success' || toolMessage.type === 'rejected') {
			const { result } = toolMessage
			componentParams.bottomChildren = <BottomChildren title='Lint errors'>
				{result?.lintErrors?.map((error, i) => (
					<div key={i} className='whitespace-nowrap'>Lines {error.startLineNumber}-{error.endLineNumber}: {error.message}</div>
				))}
			</BottomChildren>
		}
		else if (toolMessage.type === 'tool_error') {
			// error
			const { result } = toolMessage
			componentParams.bottomChildren = <BottomChildren title='Error'>
				<CodeChildren>
					{result}
				</CodeChildren>
			</BottomChildren>
		}
	}

	return <ToolHeaderWrapper {...componentParams} />
}

const SimplifiedToolHeader = ({
	title,
	children,
}: {
	title: string;
	children?: React.ReactNode;
}) => {
	const [isOpen, setIsOpen] = useState(false);
	const isDropdown = children !== undefined;
	return (
		<div>
			<div className="w-full">
				{/* header */}
				<div
					className={`select-none flex items-center min-h-[24px] ${isDropdown ? 'cursor-pointer' : ''}`}
					onClick={() => {
						if (isDropdown) { setIsOpen(v => !v); }
					}}
				>
					{isDropdown && (
						<ChevronRight
							className={`text-void-fg-3 mr-0.5 h-4 w-4 flex-shrink-0 transition-transform duration-100 ease-[cubic-bezier(0.4,0,0.2,1)] ${isOpen ? 'rotate-90' : ''}`}
						/>
					)}
					<div className="flex items-center w-full overflow-hidden">
						<span className="text-void-fg-3">{title}</span>
					</div>
				</div>
				{/* children */}
				{<div
					className={`overflow-hidden transition-all duration-200 ease-in-out ${isOpen ? 'opacity-100' : 'max-h-0 opacity-0'} text-void-fg-4`}
				>
					{children}
				</div>}
			</div>
		</div>
	);
};


// should either be past or "-ing" tense, not present tense. Eg. when the LLM searches for something, the user expects it to say "I searched for X" or "I am searching for X". Not "I search X".

const loadingTitleWrapper = (item: React.ReactNode): React.ReactNode => {
	return <span className='flex items-center flex-nowrap'>
		{item}
		<IconLoading className='w-3 text-sm' />
	</span>
}


// Prefix like "(1/2) " when this tool is part of a multi-tool batch emitted in one
// assistant turn. The prefix is purely decorative (helps the user see that one reply
// contains multiple tools and track how many are done) and is omitted for solo tools
// or when the message predates parallel tool support (batchIndex/batchSize undefined).
const batchPrefix = (m: Pick<ChatMessage & { role: 'tool' }, 'batchIndex' | 'batchSize'>): string => {
	if (m.batchIndex === undefined || m.batchSize === undefined) return ''
	if (m.batchSize <= 1) return ''
	// batchIndex is 0-based internally but we render as 1-based for humans.
	return `(${m.batchIndex + 1}/${m.batchSize}) `
}

export const getTitle = (toolMessage: Pick<ChatMessage & { role: 'tool' }, 'name' | 'type' | 'mcpServerName' | 'batchIndex' | 'batchSize'>): React.ReactNode => {
	const t = toolMessage
	const prefix = batchPrefix(t)

	// non-built-in title
	if (!builtinToolNames.includes(t.name as BuiltinToolName)) {
		// descriptor of Running or Ran etc
		const descriptor =
			t.type === 'success' ? 'Called'
				: t.type === 'running_now' ? 'Calling'
					: t.type === 'tool_request' ? 'Call'
						: t.type === 'rejected' ? 'Call'
							: t.type === 'invalid_params' ? 'Call'
								: t.type === 'tool_error' ? 'Call'
									: 'Call'


		// Suffix priority: real MCP server name > tool name > generic "MCP" fallback.
		// Pre-fix this rendered "MCP" any time mcpServerName was missing, including
		// for hallucinated/unknown tool names that were misclassified as MCP — the
		// user just saw an opaque "Call MCP" with no clue which name the model
		// emitted. Showing the toolName makes the dispatcher's tool_error message
		// (see chatThreadService._runToolCall) self-explanatory in context.
		const suffix = toolMessage.mcpServerName || toolMessage.name || 'MCP'
		const title = `${prefix}${descriptor} ${suffix}`
		if (t.type === 'running_now' || t.type === 'tool_request')
			return loadingTitleWrapper(title)
		return title
	}

	// built-in title
	else {
		const toolName = t.name as BuiltinToolName
		const title = toolDefinitionOfToolName[toolName]!.title
		// Put the prefix INSIDE loadingTitleWrapper so the prefix text and the
		// (block-level) flex span stay on one line. Putting prefix outside the
		// flex span made the inline prefix wrap onto its own line while running.
		if (t.type === 'running_now')
			return loadingTitleWrapper(prefix ? <>{prefix}{title.running}</> : title.running)
		const base = t.type === 'success' ? title.done : title.proposed
		return prefix ? `${prefix}${base}` : base
	}
}


const toolNameToDesc = (toolName: BuiltinToolName, _toolParams: BuiltinToolCallParams[BuiltinToolName] | undefined, accessor: ReturnType<typeof useAccessor>): {
	desc1: React.ReactNode,
	desc1Info?: string,
} => {

	if (!_toolParams) {
		return { desc1: '', };
	}

	const x = {
		'read_file': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['read_file']
			return {
				desc1: getBasename(toolParams.uri.fsPath),
				desc1Info: getRelative(toolParams.uri, accessor),
			};
		},
		'read_image': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['read_image']
			return {
				desc1: getBasename(toolParams.uri.fsPath),
				desc1Info: getRelative(toolParams.uri, accessor),
			};
		},
		'ls_dir': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['ls_dir']
			return {
				desc1: getFolderName(toolParams.uri.fsPath),
				desc1Info: getRelative(toolParams.uri, accessor),
			};
		},
		'search_pathnames_only': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['search_pathnames_only']
			return {
				desc1: `"${toolParams.query}"`,
			}
		},
		'search_for_files': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['search_for_files']
			return {
				desc1: `"${toolParams.query}"`,
			}
		},
		'search_in_file': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['search_in_file'];
			return {
				desc1: `"${toolParams.query}"`,
				desc1Info: getRelative(toolParams.uri, accessor),
			};
		},
		'create_file_or_folder': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['create_file_or_folder']
			return {
				desc1: toolParams.isFolder ? getFolderName(toolParams.uri.fsPath) ?? '/' : getBasename(toolParams.uri.fsPath),
				desc1Info: getRelative(toolParams.uri, accessor),
			}
		},
		'delete_file_or_folder': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['delete_file_or_folder']
			return {
				desc1: toolParams.isFolder ? getFolderName(toolParams.uri.fsPath) ?? '/' : getBasename(toolParams.uri.fsPath),
				desc1Info: getRelative(toolParams.uri, accessor),
			}
		},
		'rename_file_or_folder': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['rename_file_or_folder']
			return {
				desc1: getBasename(toolParams.sourceUri.fsPath),
				desc1Info: `→ ${getRelative(toolParams.targetUri, accessor)}`,
			}
		},
		'rewrite_file': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['rewrite_file']
			return {
				desc1: getBasename(toolParams.uri.fsPath),
				desc1Info: getRelative(toolParams.uri, accessor),
			}
		},
		'edit_file': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['edit_file']
			return {
				desc1: getBasename(toolParams.uri.fsPath),
				desc1Info: getRelative(toolParams.uri, accessor),
			}
		},
		// The scratchpad tools take a scratch-relative name rather than a URI, so
		// the row shows the file name and the folder it lives in. Without an entry
		// here (and in `builtinToolNameToComponent`) the row renders nothing at all
		// and the write silently disappears from the transcript.
		'write_scratch': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['write_scratch']
			return {
				desc1: getBasename(toolParams.path),
				desc1Info: 'scratchpad',
			}
		},
		'delete_scratch': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['delete_scratch']
			return {
				desc1: getBasename(toolParams.path),
				desc1Info: 'scratchpad',
			}
		},
		'run_command': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['run_command']
			return {
				desc1: `"${toolParams.command}"`,
				// Surface LLM-customized timeouts so the user can see when a
				// command was given more (or less) time than the default.
				desc1Info: toolParams.timeoutSeconds !== DEFAULT_TERMINAL_TIMEOUT_SECONDS ? `${toolParams.timeoutSeconds}s timeout` : undefined,
			}
		},
		'run_persistent_command': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['run_persistent_command']
			return {
				desc1: `"${toolParams.command}"`,
				desc1Info: toolParams.timeoutSeconds !== MAX_TERMINAL_TIMEOUT_SECONDS ? `${toolParams.timeoutSeconds}s timeout` : undefined,
			}
		},
		'open_persistent_terminal': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['open_persistent_terminal']
			return { desc1: '' }
		},
		'kill_persistent_terminal': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['kill_persistent_terminal']
			return { desc1: toolParams.persistentTerminalId }
		},
		'read_terminal': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['read_terminal']
			return { desc1: toolParams.lastNCommands !== null ? `${toolParams.terminalName} (last ${toolParams.lastNCommands})` : toolParams.terminalName }
		},
		'get_dir_tree': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['get_dir_tree']
			return {
				desc1: getFolderName(toolParams.uri.fsPath) ?? '/',
				desc1Info: getRelative(toolParams.uri, accessor),
			}
		},
		'read_lint_errors': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['read_lint_errors']
			return {
				desc1: getBasename(toolParams.uri.fsPath),
				desc1Info: getRelative(toolParams.uri, accessor),
			}
		},
		'go_to_definition': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['go_to_definition']
			const filePart = getRelative(toolParams.uri, accessor) ?? getBasename(toolParams.uri.fsPath)
			return {
				desc1: `"${toolParams.symbolName}"`,
				desc1Info: toolParams.line !== null ? `${filePart}:${toolParams.line}` : filePart,
			}
		},
		'fetch_url': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['fetch_url']
			let display: string
			try {
				const u = new URL(toolParams.url)
				display = u.hostname + (u.pathname !== '/' ? u.pathname : '')
			} catch {
				display = toolParams.url
			}
			return { desc1: display }
		},
		'semantic_search': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['semantic_search']
			return {
				desc1: `"${toolParams.query}"`,
			}
		},
		'search_history': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['search_history']
			return {
				desc1: toolParams.query ? `"${toolParams.query}"` : toolParams.toolName ? `tool: ${toolParams.toolName}` : '(search)',
			}
		},
		'load_skill': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['load_skill']
			return {
				desc1: `"${toolParams.skillName}"`,
			}
		},
		'go_to_usages': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['go_to_usages']
			const filePart = getRelative(toolParams.uri, accessor) ?? getBasename(toolParams.uri.fsPath)
			return {
				desc1: `"${toolParams.symbolName}"`,
				desc1Info: toolParams.line !== null ? `${filePart}:${toolParams.line}` : filePart,
			}
		},
		'send_message': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['send_message']
			// Same shape as `run_subagent`: the name the parent coined, with the
			// instruction as secondary text. A parent that addresses by id has no alias to
			// show, so fall back to something short enough to read rather than a uuid.
			const who = toolParams.alias ?? (toolParams.childThreadId ? `${toolParams.childThreadId.slice(0, 8)}…` : '')
			const message = toolParams.message ?? ''
			return {
				desc1: `"${who}"`,
				desc1Info: message.length > 120 ? `${message.slice(0, 120)}…` : message,
			}
		},
		'collect_subagent': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['collect_subagent']
			const children = (toolParams.children ?? []) as string[]
			return {
				desc1: children.join(', '),
				desc1Info: `wait up to ${toolParams.timeoutSeconds}s`,
			}
		},
		'archive_subagent': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['archive_subagent']
			const who = toolParams.alias ? '"' + toolParams.alias + '"' : (toolParams.childThreadId ?? '')
			return { desc1: who }
		},
		'unarchive_subagent': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['unarchive_subagent']
			const who = toolParams.alias ? '"' + toolParams.alias + '"' : (toolParams.childThreadId ?? '')
			return { desc1: who }
		},
		'delete_subagent': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['delete_subagent']
			const who = toolParams.alias ? '"' + toolParams.alias + '"' : (toolParams.childThreadId ?? '')
			return { desc1: who }
		},
		'cancel_subagent': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['cancel_subagent']
			const who = toolParams.alias ? `"${toolParams.alias}"` : (toolParams.childThreadId ?? '')
			return { desc1: who }
		},
		'run_subagent': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['run_subagent']
			// The alias is what the parent called the child, so it is the useful thing on
			// the row. The task follows as secondary text, cut because it is a paragraph
			// and this line is not.
			const task = toolParams.task ?? ''
			return {
				desc1: `"${toolParams.alias}"`,
				desc1Info: task.length > 120 ? `${task.slice(0, 120)}…` : task,
			}
		},
		'wake': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['wake']
			const after = (toolParams.after ?? []) as string[]
			const deadline = toolParams.bySeconds ? `deadline ${toolParams.bySeconds}s` : ''
			return {
				desc1: after.join(', '),
				desc1Info: [toolParams.mode, deadline].filter(Boolean).join(', '),
			}
		},
		'list_wakes': () => ({ desc1: '' }),
		'cancel_wake': () => {
			const toolParams = _toolParams as BuiltinToolCallParams['cancel_wake']
			return { desc1: toolParams.wakeId ?? '' }
		},
	}

	try {
		return x[toolName]?.() || { desc1: '' }
	}
	catch {
		return { desc1: '' }
	}
}

export const ToolRequestAcceptRejectButtons = ({ toolName, threadId, toolId, params }: { toolName: ToolName, threadId: string, toolId: string, params?: ToolCallParams<ToolName> }) => {
	const accessor = useAccessor()
	const chatThreadsService = accessor.get('IChatThreadService')
	const metricsService = accessor.get('IMetricsService')
	const voidSettingsService = accessor.get('IVoidSettingsService')
	const voidSettingsState = useSettingsState()
	const workspaceContextService = accessor.get('IWorkspaceContextService')
	const terminalToolService = accessor.get('ITerminalToolService')
	const quickInputService = accessor.get('IQuickInputService')

	// Terminal tools use per-tool approve/reject (concurrent execution).
	// Non-terminal tools use the serial approve-latest/reject-latest path.
	const approvalType = isABuiltinToolName(toolName) ? approvalTypeOfBuiltinToolName[toolName] : 'MCP tools'
	const isTerminal = approvalType === 'terminal'

	// The thread this tool request belongs to — needed for the per-chat
	// permission mode (Read Only / Workspace Write / Full Access), which
	// combines with the global config in `effectiveAutoApproveMode` below.
	const thread = useChatThread(threadId)

	// Don't render the button if this tool will be auto-approved anyway.
	// This prevents a race condition where the button flashes for tools that
	// will run immediately when the batch processor reaches them. The
	// effective mode is the more permissive of the global config and this
	// thread's permission-mode grant (whichever allows access).
	//
	// Computed here but only *returned* after all hooks below have run —
	// returning early would change the hook count between renders when the
	// user flips a permission/auto-approve setting while buttons are mounted.
	const effectiveMode = approvalType
		? effectiveAutoApproveMode(approvalType, voidSettingsState.globalSettings.autoApprove[approvalType], thread?.permissionMode)
		: undefined
	const hideBecauseAutoApproved = !!approvalType && (
		effectiveMode === 'all'
		|| (
			effectiveMode === 'workspace'
			&& approvalIsWorkspaceScoped(approvalType)
			&& (() => {
				const p = params as { uri?: URI, sourceUri?: URI, targetUri?: URI } | undefined
				const uris = [p?.uri, p?.sourceUri, p?.targetUri].filter((u): u is URI => !!u)
				return uris.length > 0 && uris.every(u => workspaceContextService.isInsideWorkspace(u))
			})()
		)
		// 'workspace' for non-workspace-scoped tiers (terminal, MCP) === 'all'
		|| (effectiveMode === 'workspace' && !approvalIsWorkspaceScoped(approvalType))
	)

	const onAccept = useCallback(() => {
		try {
			const tid = chatThreadsService.state.currentThreadId
			if (isTerminal) {
				chatThreadsService.approveToolRequest(tid, toolId)
			} else {
				chatThreadsService.approveLatestToolRequest(tid)
			}
			metricsService.capture('Tool Request Accepted', {})
		} catch (e) { console.error('Error while approving message in chat:', e) }
	}, [chatThreadsService, metricsService, isTerminal, toolId])

	const onReject = useCallback(() => {
		try {
			const tid = chatThreadsService.state.currentThreadId
			if (isTerminal) {
				chatThreadsService.rejectToolRequest(tid, toolId)
			} else {
				chatThreadsService.rejectLatestToolRequest(tid)
			}
		} catch (e) { console.error('Error while approving message in chat:', e) }
		metricsService.capture('Tool Request Rejected', {})
	}, [chatThreadsService, isTerminal, toolId])

	// "Allow" — adds the command prefix to the per-workspace allowlist,
	// then approves the current request. Only shown for terminal tools with a
	// command string, and only if at least one chain unit can be auto-approved
	// (no dangerous patterns like while/for/eval) AND isn't already approved.
	const terminalParams = isTerminal ? params as BuiltinToolCallParams['run_command'] | BuiltinToolCallParams['run_persistent_command'] | undefined : undefined
	const commandStatuses = useMemo(() => {
		if (!terminalParams || !('command' in terminalParams) || !terminalParams.command) return []
		const allowlist = terminalToolService.getAutoApproveAllowlist()
		return splitCommandsWithApproval(terminalParams.command, allowlist)
	}, [terminalParams, terminalToolService])
	// Show the button if there's at least one NEW safe command. Dangerous
	// units (while/for/eval) are excluded from the allowlist — they'll always
	// require manual approval. But safe units in the same chain CAN be
	// approved, and shouldAutoApprove will still block the full chain if any
	// unit is dangerous.
	const hasNewCommands = commandStatuses.length > 0 && commandStatuses.some(s => s.canApprove && !s.isApproved)
	const hasApprovedCommands = commandStatuses.some(s => s.isApproved) || terminalToolService.getAutoApproveAllowlist().length > 0
	const onManageAllowlist = useCallback(() => {
		const allowlist = terminalToolService.getAutoApproveAllowlist()
		if (allowlist.length === 0) return
		const pick = quickInputService.createQuickPick<{ label: string, command: string }>()
		pick.items = allowlist.map(cmd => ({ label: cmd, command: cmd }))
		pick.canSelectMany = true
		pick.title = 'Terminal Allowlist'
		pick.placeholder = 'Select commands to remove, then confirm'
		pick.buttons = [{ iconClass: 'codicon-check', tooltip: 'Remove selected' }]
		pick.onDidAccept(() => {
			for (const item of pick.selectedItems) {
				terminalToolService.removeFromAutoApproveAllowlist(item.command)
			}
			pick.hide()
		})
		pick.show()
	}, [quickInputService, terminalToolService])
	const tooltipContent = commandStatuses.length > 0
		? 'Auto-approve next time:\n' + commandStatuses.filter(s => s.canApprove).map(s =>
			(s.isApproved ? '✓ ' : '+ ') + s.text
		).join('\n')
		: ''
	const onAllow = useCallback(() => {
		for (const s of commandStatuses) {
			if (s.canApprove && !s.isApproved) {
				terminalToolService.addToAutoApproveAllowlist(s.text)
			}
		}
		try {
			const tid = chatThreadsService.state.currentThreadId
			chatThreadsService.approveToolRequest(tid, toolId)
			metricsService.capture('Tool Request Added To Allowlist', {})
		} catch (e) { console.error('Error while allowing message in chat:', e) }
	}, [commandStatuses, terminalToolService, chatThreadsService, metricsService, toolId])

	// Return AFTER all hooks have run (see comment on hideBecauseAutoApproved)
	if (hideBecauseAutoApproved) return null

	const approveButton = (
		<button
			onClick={onAccept}
			className={`
                px-2 py-1
                bg-[var(--vscode-button-background)]
                text-[var(--vscode-button-foreground)]
                hover:bg-[var(--vscode-button-hoverBackground)]
                rounded
                text-sm font-medium
            `}
		>
			Approve
		</button>
	)

	const allowButton = hasNewCommands ? (
		<button
			onClick={onAllow}
			data-tooltip-id='void-tooltip'
			data-tooltip-content={tooltipContent}
			data-tooltip-place='top'
			data-tooltip-delay-show={300}
			className={`
                px-2 py-1
                bg-[var(--vscode-button-background)]
                text-[var(--vscode-button-foreground)]
                hover:bg-[var(--vscode-button-hoverBackground)]
                rounded
                text-sm font-medium
                opacity-80
            `}
		>
			Allow
		</button>
	) : null

	const cancelButton = (
		<button
			onClick={onReject}
			className={`
                px-2 py-1
                bg-[var(--vscode-button-secondaryBackground)]
                text-[var(--vscode-button-secondaryForeground)]
                hover:bg-[var(--vscode-button-secondaryHoverBackground)]
                rounded
                text-sm font-medium
            `}
		>
			Cancel
		</button>
	)

	const approvalToggle = approvalType ? <div key={approvalType} className="flex items-center ml-2 gap-x-1">
		<ToolApprovalTypeSwitch size='xs' approvalType={approvalType} desc={`Auto-approve ${approvalType}`} />
	</div> : null

	// The buttons are always visible for the first pending tool_request. The
	// service-layer guard in approveLatestToolRequest/approveToolRequest
	// (isRunning !== 'awaiting_user') prevents premature execution — if the
	// user clicks while a tool is still running, the guard silently blocks it.
	// This avoids the button disappearing for 2s during lint checks after edits.
	return <div className="flex gap-2 mx-0.5 items-center">
		{approveButton}
		{allowButton}
		{hasApprovedCommands ? (
			<button
				onClick={onManageAllowlist}
				className={`
                    px-2 py-1
                    text-[var(--vscode-button-secondaryForeground)]
                    hover:bg-[var(--vscode-button-secondaryHoverBackground)]
                    rounded
                    text-sm font-medium
                    opacity-80
                `}
			>
				Manage
			</button>
		) : null}
		{cancelButton}
		{approvalToggle}
	</div>
}

export const ToolChildrenWrapper = ({ children, className }: { children: React.ReactNode, className?: string }) => {
	return <div className={`${className ? className : ''} cursor-default select-none`}>
		<div className='px-2 min-w-full overflow-hidden'>
			{children}
		</div>
	</div>
}
export const CodeChildren = ({ children, className }: { children: React.ReactNode, className?: string }) => {
	return <div className={`${className ?? ''} p-1 rounded-sm overflow-auto text-sm`}>
		<div className='!select-text cursor-auto'>
			{children}
		</div>
	</div>
}

export const ListableToolItem = ({ name, onClick, isSmall, className, showDot }: { name: React.ReactNode, onClick?: () => void, isSmall?: boolean, className?: string, showDot?: boolean }) => {
	return <div
		className={`
			${onClick ? 'hover:brightness-125 hover:cursor-pointer transition-all duration-200 ' : ''}
			flex items-center flex-nowrap whitespace-nowrap
			${className ? className : ''}
			`}
		onClick={onClick}
	>
		{showDot === false ? null : <div className="flex-shrink-0"><svg className="w-1 h-1 opacity-60 mr-1.5 fill-current" viewBox="0 0 100 40"><rect x="0" y="15" width="100" height="10" /></svg></div>}
		<div className={`${isSmall ? 'italic text-void-fg-4 flex items-center' : ''}`}>{name}</div>
	</div>
}



export const EditToolChildren = ({ uri, code, edits, type, isStreaming }: { uri: URI | undefined, code: string, edits?: Edit[], type: 'diff' | 'rewrite', isStreaming?: boolean }) => {

	const content = type === 'diff' ?
		<VoidDiffEditor uri={uri} edits={edits ?? []} />
		: <ChatMarkdownRender string={`\`\`\`\n${code}\n\`\`\``} codeURI={uri} chatMessageLocation={undefined} isStreaming={isStreaming} />

	return <div className='!select-text cursor-auto'>
		<SmallProseWrapper>
			{content}
		</SmallProseWrapper>
	</div>

}


const LintErrorChildren = ({ lintErrors }: { lintErrors: LintErrorItem[] }) => {
	return <div className="text-xs text-void-fg-4 opacity-80 border-l-2 border-void-warning px-2 py-0.5 flex flex-col gap-0.5 overflow-x-auto whitespace-nowrap">
		{lintErrors.map((error, i) => (
			<div key={i}>Lines {error.startLineNumber}-{error.endLineNumber}: {error.message}</div>
		))}
	</div>
}

const BottomChildren = ({ children, title, defaultOpen = false }: { children: React.ReactNode, title: string, defaultOpen?: boolean }) => {
	// Collapsed is the right default for most tools — the body is supplementary detail, and a
	// file's contents or a command's output would push the conversation off the screen. A
	// delegation is the exception: its body is the report the user asked for, and the only
	// route to the child's transcript, so hiding it hides the result.
	const [isOpen, setIsOpen] = useState(defaultOpen);
	if (!children) return null;
	return (
		<div className="w-full px-2 mt-0.5">
			<div
				className={`flex items-center cursor-pointer select-none transition-colors duration-150 pl-0 py-0.5 rounded group`}
				onClick={() => setIsOpen(o => !o)}
				style={{ background: 'none' }}
			>
				<ChevronRight
					className={`mr-1 h-3 w-3 flex-shrink-0 transition-transform duration-100 text-void-fg-4 group-hover:text-void-fg-3 ${isOpen ? 'rotate-90' : ''}`}
				/>
				<span className="font-medium text-void-fg-4 group-hover:text-void-fg-3 text-xs">{title}</span>
			</div>
			<div
				className={`overflow-hidden transition-all duration-200 ease-in-out ${isOpen ? 'opacity-100' : 'max-h-0 opacity-0'} text-xs pl-4`}
			>
				<div className="overflow-x-auto text-void-fg-4 opacity-90 border-l-2 border-void-warning px-2 py-0.5">
					{children}
				</div>
			</div>
		</div>
	);
}


const EditToolHeaderButtons = ({ applyBoxId, uri, codeStr, toolName, threadId }: { threadId: string, applyBoxId: string, uri: URI, codeStr: string, toolName: 'edit_file' | 'rewrite_file' }) => {
	const { streamState } = useEditToolStreamState({ applyBoxId, uri })
	return <div className='flex items-center gap-1'>
		{/* <StatusIndicatorForApplyButton applyBoxId={applyBoxId} uri={uri} /> */}
		{/* <JumpToFileButton uri={uri} /> */}
		{streamState === 'idle-no-changes' && <CopyButton codeStr={codeStr} toolTipName='Copy' />}
		<EditToolAcceptRejectButtonsHTML type={toolName} codeStr={codeStr} applyBoxId={applyBoxId} uri={uri} threadId={threadId} />
	</div>
}



export const InvalidTool = ({ toolName, message, mcpServerName }: { toolName: ToolName, message: string, mcpServerName: string | undefined }) => {
	const accessor = useAccessor()
	const title = getTitle({ name: toolName, type: 'invalid_params', mcpServerName })
	const desc1 = 'Invalid parameters'
	const icon = null
	const isError = true
	const componentParams: ToolHeaderParams = { title, desc1, isError, icon }

	componentParams.children = <ToolChildrenWrapper>
		<CodeChildren className='bg-void-bg-3'>
			{message}
		</CodeChildren>
	</ToolChildrenWrapper>
	return <ToolHeaderWrapper {...componentParams} />
}

export const CanceledTool = ({ toolName, mcpServerName }: { toolName: ToolName, mcpServerName: string | undefined }) => {
	const accessor = useAccessor()
	const title = getTitle({ name: toolName, type: 'rejected', mcpServerName })
	const desc1 = ''
	const icon = null
	const isRejected = true
	const componentParams: ToolHeaderParams = { title, desc1, icon, isRejected }
	return <ToolHeaderWrapper {...componentParams} />
}


const CommandTool = ({ toolMessage, type, threadId }: { threadId: string } & ({
	toolMessage: Exclude<ToolMessage<'run_command'>, { type: 'invalid_params' }>
	type: 'run_command'
} | {
	toolMessage: Exclude<ToolMessage<'run_persistent_command'>, { type: 'invalid_params' }>
	type: | 'run_persistent_command'
})) => {
	const accessor = useAccessor()

	const commandService = accessor.get('ICommandService')
	const terminalToolsService = accessor.get('ITerminalToolService')
	const toolsService = accessor.get('IToolsService')
	const isError = false
	const title = getTitle(toolMessage)
	const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
	const icon = null
	// NOTE: this component must NOT subscribe to stream state. An earlier version called
	// useChatThreadsStreamState here without reading it, which re-rendered every mounted
	// run_command card on every stream tick of the thread — one of the causes of the
	// multi-second synchronous renders in large orchestration threads.

	const divRef = useRef<HTMLDivElement | null>(null)

	const isRejected = toolMessage.type === 'rejected'
	const { rawParams, params } = toolMessage
	const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected, }


	if (toolMessage.type === 'success') {
		const { result } = toolMessage

		// it's unclear that this is a button and not an icon.
		// componentParams.desc2 = <JumpToTerminalButton
		// 	onClick={() => { terminalToolsService.openTerminal(terminalId) }}
		// />

		let msg: string
		if (type === 'run_command') msg = toolsService.stringOfResult['run_command'](toolMessage.params, result)
		else msg = toolsService.stringOfResult['run_persistent_command'](toolMessage.params, result)

		if (type === 'run_persistent_command') {
			componentParams.info = persistentTerminalNameOfId(toolMessage.params.persistentTerminalId)
		}

		componentParams.children = <ToolChildrenWrapper className='whitespace-pre text-nowrap overflow-auto text-sm max-h-[300px] overflow-y-auto'>
			<div className='!select-text cursor-auto'>
				<pre className='m-0 font-mono text-[13px] leading-[19px] whitespace-pre overflow-x-auto text-void-fg-2'>{msg.trim()}</pre>
			</div>
		</ToolChildrenWrapper>
	}
	else if (toolMessage.type === 'tool_error') {
		const { result } = toolMessage
		componentParams.bottomChildren = <BottomChildren title='Error'>
			<CodeChildren>
				{result}
			</CodeChildren>
		</BottomChildren>
	}
	else if (toolMessage.type === 'running_now') {
		if (type === 'run_command')
			componentParams.children = <div className='relative h-[300px] text-sm bg-void-bg-3 p-2 overflow-auto'><pre className='m-0 font-mono text-[13px] whitespace-pre text-void-fg-2'>Running command...</pre></div>
	}
	else if (toolMessage.type === 'tool_request') {
		componentParams.children = <ToolChildrenWrapper className='bg-void-bg-3'><pre className='m-0 font-mono text-[13px] whitespace-pre text-void-fg-2'>Pending...</pre></ToolChildrenWrapper>
	}
	else if (toolMessage.type === 'rejected') {
	}

	return <>
		<ToolHeaderWrapper {...componentParams} />
	</>
}

export type WrapperProps<T extends ToolName> = { toolMessage: Exclude<ToolMessage<T>, { type: 'invalid_params' }>, messageIdx: number, threadId: string }
export const MCPToolWrapper = ({ toolMessage }: WrapperProps<string>) => {
	const accessor = useAccessor()
	const mcpService = accessor.get('IMCPService')

	const title = getTitle(toolMessage)
	const desc1 = removeMCPToolNamePrefix(toolMessage.name)
	const icon = null


	if (toolMessage.type === 'running_now') return null // do not show running

	const isError = false
	const isRejected = toolMessage.type === 'rejected'
	const { rawParams, params } = toolMessage
	const componentParams: ToolHeaderParams = { title, desc1, isError, icon, isRejected, }

	const paramsStr = JSON.stringify(params, null, 2)
	componentParams.desc2 = <CopyButton codeStr={paramsStr} toolTipName={`Copy inputs: ${paramsStr}`} />

	componentParams.info = !toolMessage.mcpServerName ? 'MCP tool not found' : undefined

	// Add copy inputs button in desc2


	if (toolMessage.type === 'success' || toolMessage.type === 'tool_request') {
		const { result } = toolMessage
		const resultStr = result ? mcpService.stringifyResult(result) : 'null'
		componentParams.children = <ToolChildrenWrapper>
			<SmallProseWrapper>
				<ChatMarkdownRender
					string={`\`\`\`json\n${resultStr}\n\`\`\``}
					chatMessageLocation={undefined}
					isApplyEnabled={false}
					isLinkDetectionEnabled={true}
				/>
			</SmallProseWrapper>
		</ToolChildrenWrapper>
	}
	else if (toolMessage.type === 'tool_error') {
		const { result } = toolMessage
		componentParams.bottomChildren = <BottomChildren title='Error'>
			<CodeChildren>
				{result}
			</CodeChildren>
		</BottomChildren>
	}

	return <ToolHeaderWrapper {...componentParams} />

}

export type ResultWrapper<T extends ToolName> = (props: WrapperProps<T>) => React.ReactNode


/**
 * What the child is doing right now, in the words the transcript already uses for a tool
 * row: its last tool message, cut like every other description on a row.
 *
 * Deliberately not the child's text. A child's prose is its report, and previewing it on
 * the parent's row would spend the parent's context on the transcript delegation exists
 * to keep out of it. One line, then a click.
 */
/**
 * The child's state as one word, for the row's badge, from the same `listChildThreads`
 * read the composer chip and `list_children` use. A continued child still stores the
 * previous turn's `resultStatus` until the new run ends, so that field alone would
 * report `done` (or an older error) for the whole of the follow-up.
 */
const subagentStatusOf = (child: { running: boolean, resultStatus?: string } | undefined): { label: string, tone: 'running' | 'done' | 'error' | 'warn' } | undefined => {
	if (!child) return undefined
	if (child.running) return { label: 'running', tone: 'running' }
	if (!child.resultStatus) return undefined
	return { label: child.resultStatus, tone: child.resultStatus === 'done' ? 'done' : child.resultStatus === 'error' ? 'error' : 'warn' }
}

/**
 * Live status for one delegation row. The row's child hook re-renders on that child's
 * own writes; this also follows the child's stream phase, because a continued run starts
 * beside the previous turn's stored result and settles when the run clears the live bit.
 */
const useSubagentStatusOf = (parentThreadId: string, childId: string | undefined) => {
	const accessor = useAccessor()
	const chatThreadService = accessor.get('IChatThreadService')
	useStreamRunningState(childId ?? '')
	const summary = childId
		? chatThreadService.listChildThreads(parentThreadId).find(child => child.childThreadId === childId)
		: undefined
	return subagentStatusOf(summary)
}

const childActivityOf = (child: { messages?: readonly any[] } | undefined, accessor: any): string | undefined => {
	// Runs on every render of every delegation row while a child streams — scan
	// backwards in place rather than copying the child's whole message array
	// (slice().reverse() allocated an O(n) copy per render).
	const messages = child?.messages
	if (!messages) return undefined
	let lastTool: any = undefined
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === 'tool') { lastTool = messages[i]; break }
	}
	if (!lastTool) return undefined
	// A tool name with no entry would call `undefined(...)` and take the renderer down with
	// it — the map is exhaustive over `BuiltinToolName` in the type system, but this runs on
	// whatever is in the thread, and `.tsx` is not type-checked by the build.
	const describe = (toolNameToDesc as Record<string, unknown>)[String(lastTool.name)]
	if (typeof describe !== 'function') return undefined
	try {
		const { desc1, desc1Info } = (describe as any)(lastTool.params, accessor) as { desc1?: string, desc1Info?: string }
		const text = [desc1, desc1Info].filter(Boolean).join(' ')
		if (!text) return undefined
		return text.length > 120 ? `${text.slice(0, 120)}…` : text
	} catch {
		// A description helper that cannot read these params is not a reason to drop the row.
		return undefined
	}
}

export const builtinToolNameToComponent: { [T in BuiltinToolName]: { resultWrapper: ResultWrapper<T>, } } = {
	'read_file': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const commandService = accessor.get('ICommandService')

			const title = getTitle(toolMessage)

			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor);
			const icon = null

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}

			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const { rawParams, params } = toolMessage
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected, }

			let range: [number, number] | undefined = undefined
			if (toolMessage.params.startLine !== null || toolMessage.params.endLine !== null) {
				const start = toolMessage.params.startLine === null ? `1` : `${toolMessage.params.startLine}`
				const end = toolMessage.params.endLine === null ? `` : `${toolMessage.params.endLine}`
				const addStr = `(${start}-${end})`
				componentParams.desc1 += ` ${addStr}`
				range = [params.startLine || 1, params.endLine || 1]
			}

			if (toolMessage.type === 'success') {
				const { result } = toolMessage
				componentParams.onClick = () => { voidOpenFileFn(params.uri, accessor, range) }
				if (result.outlined) {
					componentParams.desc2 = '(outline)'
				} else if (result.hasNextPage && params.pageNumber === 1)  // first page
					componentParams.desc2 = `(truncated after ${Math.round(MAX_FILE_CHARS_PAGE) / 1000}k)`
				else if (params.pageNumber > 1) // subsequent pages
					componentParams.desc2 = `(part ${params.pageNumber})`
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				// JumpToFileButton removed in favor of FileLinkText
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		},
	},
	'read_image': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const title = getTitle(toolMessage)
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const icon = null

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}

			const isError = toolMessage.type === 'tool_error'
			const isRejected = toolMessage.type === 'rejected'
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected }

			if (toolMessage.type === 'success') {
				const { result } = toolMessage
				componentParams.children = <ToolChildrenWrapper>
					<SmallProseWrapper>
						<ChatMarkdownRender
							string={result.description}
							chatMessageLocation={undefined}
							isApplyEnabled={false}
							isLinkDetectionEnabled={false}
						/>
					</SmallProseWrapper>
				</ToolChildrenWrapper>
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		},
	},
	'get_dir_tree': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const commandService = accessor.get('ICommandService')

			const title = getTitle(toolMessage)
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const icon = null

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}

			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const { rawParams, params } = toolMessage
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected, }

			if (params.uri) {
				const rel = getRelative(params.uri, accessor)
				if (rel) componentParams.info = `Only search in ${rel}`
			}

			if (toolMessage.type === 'success') {
				const { result } = toolMessage
				componentParams.children = <ToolChildrenWrapper>
					<SmallProseWrapper>
						<ChatMarkdownRender
							string={`\`\`\`\n${result.str}\n\`\`\``}
							chatMessageLocation={undefined}
							isApplyEnabled={false}
							isLinkDetectionEnabled={true}
						/>
					</SmallProseWrapper>
				</ToolChildrenWrapper>
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />

		}
	},
	'ls_dir': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const commandService = accessor.get('ICommandService')
			const explorerService = accessor.get('IExplorerService')
			const title = getTitle(toolMessage)
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const icon = null

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}

			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const { rawParams, params } = toolMessage
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected, }

			if (params.uri) {
				const rel = getRelative(params.uri, accessor)
				if (rel) componentParams.info = `Only search in ${rel}`
			}

			if (toolMessage.type === 'success') {
				const { result } = toolMessage
				componentParams.numResults = result.children?.length
				componentParams.hasNextPage = result.hasNextPage
				componentParams.children = !result.children || (result.children.length ?? 0) === 0 ? undefined
					: <ToolChildrenWrapper>
						{result.children.map((child, i) => (<ListableToolItem key={i}
							name={`${child.name}${child.isDirectory ? '/' : ''}`}
							className='w-full overflow-auto'
							onClick={() => {
								voidOpenFileFn(child.uri, accessor)
								// commandService.executeCommand('workbench.view.explorer'); // open in explorer folders view instead
								// explorerService.select(child.uri, true);
							}}
						/>))}
						{result.hasNextPage &&
							<ListableToolItem name={`Results truncated (${result.itemsRemaining} remaining).`} isSmall={true} className='w-full overflow-auto' />
						}
					</ToolChildrenWrapper>
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		}
	},
	'search_pathnames_only': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const commandService = accessor.get('ICommandService')
			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const title = getTitle(toolMessage)
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const icon = null

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}

			const { rawParams, params } = toolMessage
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected, }

			if (params.includePattern) {
				componentParams.info = `Only search in ${params.includePattern}`
			}

			if (toolMessage.type === 'success') {
				const { result, rawParams } = toolMessage
				componentParams.numResults = result.uris.length
				componentParams.hasNextPage = result.hasNextPage
				componentParams.children = result.uris.length === 0 ? undefined
					: <ToolChildrenWrapper>
						{result.uris.map((uri, i) => (<ListableToolItem key={i}
							name={getBasename(uri.fsPath)}
							className='w-full overflow-auto'
							onClick={() => { voidOpenFileFn(uri, accessor) }}
						/>))}
						{result.hasNextPage &&
							<ListableToolItem name={'Results truncated.'} isSmall={true} className='w-full overflow-auto' />
						}

					</ToolChildrenWrapper>
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		}
	},
	'search_for_files': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const commandService = accessor.get('ICommandService')
			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const title = getTitle(toolMessage)
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const icon = null

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}

			const { rawParams, params } = toolMessage
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected, }

			if (params.searchInFolder || params.isRegex) {
				let info: string[] = []
				if (params.searchInFolder) {
					const rel = getRelative(params.searchInFolder, accessor)
					if (rel) info.push(`Only search in ${rel}`)
				}
				if (params.isRegex) { info.push(`Uses regex search`) }
				componentParams.info = info.join('; ')
			}

			if (toolMessage.type === 'success') {
				const { result, rawParams } = toolMessage
				componentParams.numResults = result.uris.length
				componentParams.hasNextPage = result.hasNextPage
				componentParams.children = result.uris.length === 0 ? undefined
					: <ToolChildrenWrapper>
						{result.uris.map((uri, i) => (<ListableToolItem key={i}
							name={getBasename(uri.fsPath)}
							className='w-full overflow-auto'
							onClick={() => { voidOpenFileFn(uri, accessor) }}
						/>))}
						{result.hasNextPage &&
							<ListableToolItem name={`Results truncated.`} isSmall={true} className='w-full overflow-auto' />
						}

					</ToolChildrenWrapper>
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}
			return <ToolHeaderWrapper {...componentParams} />
		}
	},

	'search_in_file': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor();
			const toolsService = accessor.get('IToolsService');
			const title = getTitle(toolMessage);
			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor);
			const icon = null;

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}

			const { rawParams, params } = toolMessage;
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected };

			const infoarr: string[] = []
			const uriStr = getRelative(params.uri, accessor)
			if (uriStr) infoarr.push(uriStr)
			if (params.isRegex) infoarr.push('Uses regex search')
			componentParams.info = infoarr.join('; ')

			if (toolMessage.type === 'success') {
				const { result } = toolMessage; // result is array of snippets
				componentParams.numResults = result.lines.length;
				componentParams.children = result.lines.length === 0 ? undefined :
					<ToolChildrenWrapper>
						<CodeChildren className='bg-void-bg-3'>
							<pre className='font-mono whitespace-pre'>
								{toolsService.stringOfResult['search_in_file'](params, result)}
							</pre>
						</CodeChildren>
					</ToolChildrenWrapper>
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage;
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />;
		}
	},

	'go_to_definition': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const title = getTitle(toolMessage)
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const icon = null

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}

			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected }

			if (toolMessage.type === 'success') {
				const { result } = toolMessage
				componentParams.numResults = result.locations.length
				componentParams.children = result.locations.length === 0 ? undefined
					: <ToolChildrenWrapper>
						{result.locations.map((loc, i) => (<ListableToolItem key={i}
							name={`${getBasename(loc.uri.fsPath)}:${loc.line}:${loc.column}`}
							className='w-full overflow-auto'
							onClick={() => { voidOpenFileFn(loc.uri, accessor, [loc.line, loc.line]) }}
						/>))}
					</ToolChildrenWrapper>
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}
			return <ToolHeaderWrapper {...componentParams} />
		}
	},

	'go_to_usages': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const title = getTitle(toolMessage)
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const icon = null

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}

			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected }

			if (toolMessage.type === 'success') {
				const { result } = toolMessage
				componentParams.numResults = result.locations.length
				componentParams.hasNextPage = result.hasNextPage
				componentParams.children = result.locations.length === 0 ? undefined
					: <ToolChildrenWrapper>
						{result.locations.map((loc, i) => (<ListableToolItem key={i}
							name={`${getBasename(loc.uri.fsPath)}:${loc.line}:${loc.column}`}
							className='w-full overflow-auto'
							onClick={() => { voidOpenFileFn(loc.uri, accessor, [loc.line, loc.line]) }}
						/>))}
						{result.hasNextPage &&
							<ListableToolItem name={`Results truncated. Call again with page_number+1 to see more.`} isSmall={true} className='w-full overflow-auto' />
						}
					</ToolChildrenWrapper>
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}
			return <ToolHeaderWrapper {...componentParams} />
		}
	},

	'read_lint_errors': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const commandService = accessor.get('ICommandService')

			const title = getTitle(toolMessage)

			const { uri } = toolMessage.params ?? {}
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const icon = null

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}

			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const { rawParams, params } = toolMessage
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected, }

			componentParams.info = getRelative(uri, accessor) // full path

			if (toolMessage.type === 'success') {
				const { result } = toolMessage
				componentParams.onClick = () => { voidOpenFileFn(params.uri, accessor) }
				if (result.lintErrors)
					componentParams.children = <LintErrorChildren lintErrors={result.lintErrors} />
				else
					componentParams.children = `No lint errors found.`

			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				// JumpToFileButton removed in favor of FileLinkText
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		},
	},

	// ---

	'write_scratch': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const title = getTitle(toolMessage)
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const icon = null
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected }

			if (toolMessage.type === 'success') {
				// The absolute path is what makes a scratch write findable: the file is
				// outside the project, so there is nothing to open from `params`.
				componentParams.info = toolMessage.result.fsPath
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		}
	},
	'delete_scratch': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const title = getTitle(toolMessage)
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const icon = null
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected }

			if (toolMessage.type === 'success') {
				componentParams.info = toolMessage.result.fsPath
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		}
	},
	'create_file_or_folder': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const commandService = accessor.get('ICommandService')
			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const title = getTitle(toolMessage)
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const icon = null


			const { rawParams, params } = toolMessage
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected, }

			componentParams.info = getRelative(params.uri, accessor) // full path

			if (toolMessage.type === 'success') {
				const { result } = toolMessage
				componentParams.onClick = () => { voidOpenFileFn(params.uri, accessor) }
			}
			else if (toolMessage.type === 'rejected') {
				componentParams.onClick = () => { voidOpenFileFn(params.uri, accessor) }
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				if (params) { componentParams.onClick = () => { voidOpenFileFn(params.uri, accessor) } }
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}
			else if (toolMessage.type === 'running_now') {
				// nothing more is needed
			}
			else if (toolMessage.type === 'tool_request') {
				// nothing more is needed
			}

			return <ToolHeaderWrapper {...componentParams} />
		}
	},
	'delete_file_or_folder': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const commandService = accessor.get('ICommandService')
			const isFolder = toolMessage.params?.isFolder ?? false
			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const title = getTitle(toolMessage)
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const icon = null

			const { rawParams, params } = toolMessage
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected, }

			componentParams.info = getRelative(params.uri, accessor) // full path

			if (toolMessage.type === 'success') {
				const { result } = toolMessage
				componentParams.onClick = () => { voidOpenFileFn(params.uri, accessor) }
			}
			else if (toolMessage.type === 'rejected') {
				componentParams.onClick = () => { voidOpenFileFn(params.uri, accessor) }
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				if (params) { componentParams.onClick = () => { voidOpenFileFn(params.uri, accessor) } }
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}
			else if (toolMessage.type === 'running_now') {
				const { result } = toolMessage
				componentParams.onClick = () => { voidOpenFileFn(params.uri, accessor) }
			}
			else if (toolMessage.type === 'tool_request') {
				const { result } = toolMessage
				componentParams.onClick = () => { voidOpenFileFn(params.uri, accessor) }
			}

			return <ToolHeaderWrapper {...componentParams} />
		}
	},
	'rename_file_or_folder': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const title = getTitle(toolMessage)
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const icon = null

			const { params } = toolMessage
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected, }

			if (params) {
				componentParams.info = `${getRelative(params.sourceUri, accessor)} → ${getRelative(params.targetUri, accessor)}`
			}

			if (toolMessage.type === 'success') {
				componentParams.onClick = () => { voidOpenFileFn(params.targetUri, accessor) }
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		}
	},
	'rewrite_file': {
		resultWrapper: (params) => {
			return <EditTool {...params} content={params.toolMessage.params.newContent} />
		}
	},
	'edit_file': {
		resultWrapper: (params) => {
			return <EditTool {...params} content='' />
		}
	},

	// ---

	'run_command': {
		resultWrapper: (params) => {
			return <CommandTool {...params} type='run_command' />
		}
	},

	'run_persistent_command': {
		resultWrapper: (params) => {
			return <CommandTool {...params} type='run_persistent_command' />
		}
	},
	'open_persistent_terminal': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const terminalToolsService = accessor.get('ITerminalToolService')

			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const icon = null

			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const { rawParams, params } = toolMessage
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected, }

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				const relativePath = params.cwd ? getRelative(URI.file(params.cwd), accessor) : ''
				componentParams.info = relativePath ? `Running in ${relativePath}` : undefined
				return <ToolHeaderWrapper {...componentParams} />
			}

			if (toolMessage.type === 'success') {
				const { result } = toolMessage
				const { persistentTerminalId } = result
				componentParams.desc1 = persistentTerminalNameOfId(persistentTerminalId)
				componentParams.onClick = () => terminalToolsService.focusPersistentTerminal(persistentTerminalId)
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		},
	},
	'kill_persistent_terminal': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const commandService = accessor.get('ICommandService')
			const terminalToolsService = accessor.get('ITerminalToolService')

			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const icon = null

			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const { rawParams, params } = toolMessage
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected, }

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper {...componentParams} />
			}

			if (toolMessage.type === 'success') {
				const { persistentTerminalId } = params
				componentParams.desc1 = persistentTerminalNameOfId(persistentTerminalId)
				componentParams.onClick = () => terminalToolsService.focusPersistentTerminal(persistentTerminalId)
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		},
	},
	'read_terminal': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const icon = null

			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected }

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper {...componentParams} />
			}

			if (toolMessage.type === 'success') {
				const { result } = toolMessage
				componentParams.desc1Info = result.status
				componentParams.bottomChildren = <BottomChildren title='Terminal output'>
					<CodeChildren>
						{result.output}
					</CodeChildren>
				</BottomChildren>
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		},
	},
	'fetch_url': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const icon = null

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}

			const isError = false
			const isRejected = toolMessage.type === 'rejected'
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected }

			if (toolMessage.type === 'success') {
				const { result } = toolMessage
				const pageTitle = result.title || result.url
				componentParams.desc1 = pageTitle
				componentParams.desc1Info = result.url
				componentParams.desc1OnClick = () => {
					window.open(result.url, '_blank')
				}
				const previewLen = 500
				const preview = result.content.length > previewLen
					? result.content.substring(0, previewLen) + '...'
					: result.content
				componentParams.bottomChildren = <BottomChildren title='Content preview'>
					<SmallProseWrapper>
						<ChatMarkdownRender string={preview} chatMessageLocation={undefined} isApplyEnabled={false} />
					</SmallProseWrapper>
				</BottomChildren>
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		},
	},
	'semantic_search': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const icon = null

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}

			const isError = toolMessage.type === 'tool_error'
			const isRejected = toolMessage.type === 'rejected'
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected }

			if (toolMessage.type === 'success') {
				const { result } = toolMessage
				componentParams.numResults = result.results.length
				const isPartial = result.results.length > 0 && result.results[0].indexStatus === 'indexing'
				const partialNote = isPartial ? ` (indexing ${result.results[0].indexProgress.indexed}/${result.results[0].indexProgress.total})` : ''
				if (result.results.length === 0) {
					componentParams.bottomChildren = <BottomChildren title='No results'><span /></BottomChildren>
				} else {
					componentParams.bottomChildren = <BottomChildren title={`Results${partialNote}`}>
						<ToolChildrenWrapper>
							{result.results.map((r: { uri: URI, startLine: number, endLine: number, snippet: string, score: number, indexStatus: string, indexProgress: { indexed: number, total: number } }, i: number) => (
								<ListableToolItem key={i}
									name={`${getBasename(r.uri.fsPath)}:${r.startLine}-${r.endLine} (score: ${r.score.toFixed(2)})`}
									className='w-full overflow-auto'
									onClick={() => { voidOpenFileFn(r.uri, accessor) }}
								/>
							))}
						</ToolChildrenWrapper>
					</BottomChildren>
				}
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		},
	},
	'search_history': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const icon = null

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}

			const isError = toolMessage.type === 'tool_error'
			const isRejected = toolMessage.type === 'rejected'
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected }

			if (toolMessage.type === 'success') {
				const { result } = toolMessage
				componentParams.desc1 = `${result.totalMatches} match${result.totalMatches !== 1 ? 'es' : ''}`
				const previewLen = 2000
				const preview = result.matches.length > previewLen
					? result.matches.substring(0, previewLen) + '...'
					: result.matches
				componentParams.bottomChildren = <BottomChildren title='Results'>
					<SmallProseWrapper>
						<ChatMarkdownRender string={'```\n' + preview + '\n```'} chatMessageLocation={undefined} isApplyEnabled={false} />
					</SmallProseWrapper>
				</BottomChildren>
			}
			else if (toolMessage.type === 'tool_error') {
				const { result } = toolMessage
				componentParams.bottomChildren = <BottomChildren title='Error'>
					<CodeChildren>
						{result}
					</CodeChildren>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		},
	},
	'load_skill': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const icon = null

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}

			const isError = toolMessage.type === 'tool_error'
			const isRejected = toolMessage.type === 'rejected'
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected }

			if (toolMessage.type === 'success') {
				const { result } = toolMessage
				const previewLen = 2000
				const preview = result.content.length > previewLen
					? result.content.substring(0, previewLen) + '...'
					: result.content
				componentParams.bottomChildren = <BottomChildren title='Skill content'>
					<SmallProseWrapper>
						<ChatMarkdownRender string={preview} chatMessageLocation={undefined} isApplyEnabled={false} />
					</SmallProseWrapper>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		},
	},
	'collect_subagent': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const icon = null

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}

			const isError = toolMessage.type === 'tool_error'
			const isRejected = toolMessage.type === 'rejected'
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected }

			if (toolMessage.type === 'success') {
				const results = (toolMessage.result?.results ?? []) as CollectedSubagent[]
				const running = results.filter(r => r.status === 'running').length
				componentParams.desc2 = running > 0 ? `${running} still running` : `${results.length} settled`
				// The reports live here now: a spawn returns a handle, so this row is the only
				// place the parent's transcript carries what the children said. Closed like every
				// other body; the count above says whether opening it is worth the scroll.
				componentParams.bottomChildren = <BottomChildren title='Subagent reports'>
					{results.map(r => (
						<div key={r.childThreadId} className='flex flex-col gap-1 mb-2'>
							<div className='text-xs text-void-fg-4'>{`${r.alias || r.childThreadId}: ${r.status}`}</div>
							{r.summary && <SmallProseWrapper>
								<ChatMarkdownRender string={r.summary} chatMessageLocation={undefined} isApplyEnabled={false} />
							</SmallProseWrapper>}
							{r.filesTouched.length > 0 && (
								<div className='text-xs text-void-fg-4'>Changed: {r.filesTouched.join(', ')}</div>
							)}
						</div>
					))}
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		},
	},
	'archive_subagent': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const isError = toolMessage.type === 'tool_error'
			const isRejected = toolMessage.type === 'rejected'
			return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} isError={isError} icon={null} isRejected={isRejected} />
		},
	},
	'unarchive_subagent': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const isError = toolMessage.type === 'tool_error'
			const isRejected = toolMessage.type === 'rejected'
			return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} isError={isError} icon={null} isRejected={isRejected} />
		},
	},
	'delete_subagent': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const isError = toolMessage.type === 'tool_error'
			const isRejected = toolMessage.type === 'rejected'
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon: null, isRejected }
			if (toolMessage.type === 'tool_request') {
				// The approval buttons are rendered underneath this row by SidebarChat, so
				// the warning has to be part of the row the user reads before clicking Allow.
				componentParams.bottomChildren = <div data-void-delete-subagent-warning className='mt-1 px-2 py-1 text-xs text-void-warning border-l-2 border-void-warning bg-void-bg-3'>
					Permanently deletes this subagent's thread, transcript and report. Files it changed stay on disk.
				</div>
			}
			return <ToolHeaderWrapper {...componentParams} />
		},
	},
	'cancel_subagent': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const icon = null
			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}
			const isError = toolMessage.type === 'tool_error'
			const isRejected = toolMessage.type === 'rejected'
			return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} isError={isError} icon={icon} isRejected={isRejected} />
		},
	},
	'run_subagent': {
		resultWrapper: ({ toolMessage, threadId }) => {
			const accessor = useAccessor()
			const chatThreadService = accessor.get('IChatThreadService')
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const icon = null

			// Resolved on every render, including while the call is still running: the child's
			// id only arrives in the result, so the row finds it the way `send_message` does —
			// the name the parent coined, under the parent thread. Both are stored fields, so
			// the row still finds its child after a reload.
			const alias = (toolMessage.params as { alias?: string } | undefined)?.alias
			const child = useChildThreadByAlias(threadId, alias)
			const openChild = child ? () => { void chatThreadService.switchToThread(child.id) } : undefined
			const status = useSubagentStatusOf(threadId, child?.id)

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				// While it runs, the row answers "is it alive, and on what". The task text is
				// already above it in the transcript, so it moves to the tooltip and the line
				// carries the child's current step instead of repeating what was asked.
				return <ToolHeaderWrapper
					title={title}
					desc1={desc1}
					desc1Info={childActivityOf(child, accessor) ?? desc1Info}
					info={(toolMessage.params as { task?: string } | undefined)?.task}
					desc2={openChild ? 'View' : undefined}
					desc2OnClick={openChild}
					status={status}
					icon={icon}
				/>
			}

			// Since M3 the spawn's result is a handle, not a report, so this row has no body:
			// the reports render on `collect_subagent`. Treating `status: 'running'` as an
			// unfinished delegation — which is what this row did while the result was an
			// outcome — rendered a report body from a result with no summary and threw.
			const isError = toolMessage.type === 'tool_error'
			const isRejected = toolMessage.type === 'rejected'
			const componentParams: ToolHeaderParams = {
				title, desc1, desc1Info, isError, icon, isRejected,
				desc2: openChild ? 'View' : undefined, desc2OnClick: openChild, status,
			}

			return <ToolHeaderWrapper {...componentParams} />
		},
	},
	'send_message': {
		resultWrapper: ({ toolMessage, threadId }) => {
			const accessor = useAccessor()
			const chatThreadService = accessor.get('IChatThreadService')
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const icon = null

			// A follow-up can address the child by id instead of by name, so the row resolves
			// both ways and takes whichever exists.
			const params = toolMessage.params as { alias?: string, childThreadId?: string } | undefined
			const byAlias = useChildThreadByAlias(threadId, params?.alias)
			const byId = useChatThread(params?.childThreadId ?? '')
			const child = byAlias ?? byId
			const openChild = child ? () => { void chatThreadService.switchToThread(child.id) } : undefined
			const status = useSubagentStatusOf(threadId, child?.id)

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper
					title={title}
					desc1={desc1}
					desc1Info={childActivityOf(child, accessor) ?? desc1Info}
					desc2={openChild ? 'View' : undefined}
					desc2OnClick={openChild}
					icon={icon}
					status={status}
				/>
			}

			// Like a spawn, the result is a handle, not a report: the report arrives on
			// collect_subagent or the automatic wake, so this row has no body.
			const isError = toolMessage.type === 'tool_error'
			const isRejected = toolMessage.type === 'rejected'
			const componentParams: ToolHeaderParams = {
				title, desc1, desc1Info, isError, icon, isRejected,
				desc2: openChild ? 'View' : undefined, desc2OnClick: openChild, status,
			}

			return <ToolHeaderWrapper {...componentParams} />
		},
	},
	'list_children': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const icon = null

			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}

			const isError = toolMessage.type === 'tool_error'
			const isRejected = toolMessage.type === 'rejected'
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected }

			if (toolMessage.type === 'success') {
				const { children } = toolMessage.result
				componentParams.bottomChildren = <BottomChildren title={`Subagents (${children.length})`} defaultOpen>
					<div className='flex flex-col gap-0.5 text-xs'>
						{children.length === 0 && (
							<div className='text-void-fg-4'>This thread has not started any.</div>
						)}
						{children.map(child => (
							<div key={child.childThreadId} className='flex items-baseline gap-2'>
								<span className='font-medium'>{child.alias ?? '(unnamed)'}</span>
								{/* The state a reader cares about is whether it is still working and
								    how it ended, in that order — not the raw id, which is for
								    `send_message`. */}
								<span className='text-void-fg-4'>
									{child.running && child.runElapsedMs !== null
										? `running · ${formatRunElapsedOf(child.runElapsedMs)}`
										: child.running ? 'running' : (child.resultStatus ?? 'not run')}
								</span>
								{/* What it is doing right now is the row's point while it runs: "running"
								    alone cannot be acted on. */}
								{child.current && (
									<span className='text-void-fg-4 truncate'>
										{child.current.phase === 'tool'
											? `${child.current.tool ?? 'a tool'}${child.current.detail ? `: ${child.current.detail}` : ''}`
											: child.current.phase === 'model' ? 'waiting on the model'
												: child.current.phase === 'approval' ? 'waiting for permission'
													: 'parked on a background tool'}
									</span>
								)}
								<span className='text-void-fg-4 truncate'>{child.task.replace(/\s+/g, ' ').slice(0, 90)}</span>
							</div>
						))}
					</div>
				</BottomChildren>
			}

			return <ToolHeaderWrapper {...componentParams} />
		},
	},
	'wake': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const icon = null
			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}
			const isError = toolMessage.type === 'tool_error'
			const isRejected = toolMessage.type === 'rejected'
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected }
			if (toolMessage.type === 'success') {
				const rule = toolMessage.result as WakeRuleView
				// A wake is a promise about the future, so the row states the condition it
				// waits on and whether it can still fire, not what it has already done.
				const watching = rule.watching.map(c => `${c.alias || c.childThreadId} (${c.status})`).join(', ')
				componentParams.desc2 = rule.mode === 'all' ? `when all of ${watching} settle` : rule.mode === 'any' ? `when any of ${watching} settle` : `when the first of ${watching} settles`
			}
			return <ToolHeaderWrapper {...componentParams} />
		},
	},
	'list_wakes': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const icon = null
			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}
			const isError = toolMessage.type === 'tool_error'
			const isRejected = toolMessage.type === 'rejected'
			const componentParams: ToolHeaderParams = { title, desc1, desc1Info, isError, icon, isRejected }
			if (toolMessage.type === 'success') {
				const { wakes } = toolMessage.result as { wakes: WakeRuleView[] }
				componentParams.desc2 = wakes.length === 0 ? 'none armed' : `${wakes.length} armed`
				if (wakes.length > 0) {
					componentParams.bottomChildren = <BottomChildren title='Wake rules'>
						<div className='flex flex-col gap-0.5 text-xs'>
							{wakes.map(rule => (
								<div key={rule.wakeId} className='flex items-baseline gap-2'>
									<span className='font-medium'>{rule.wakeId}</span>
									<span className='text-void-fg-4'>{rule.mode}</span>
									<span className='text-void-fg-4 truncate'>
										{rule.watching.map(c => `${c.alias || c.childThreadId} (${c.status})`).join(', ')}
									</span>
								</div>
							))}
						</div>
					</BottomChildren>
				}
			}
			return <ToolHeaderWrapper {...componentParams} />
		},
	},
	'cancel_wake': {
		resultWrapper: ({ toolMessage }) => {
			const accessor = useAccessor()
			const { desc1, desc1Info } = toolNameToDesc(toolMessage.name, toolMessage.params, accessor)
			const title = getTitle(toolMessage)
			const icon = null
			if (toolMessage.type === 'tool_request' || toolMessage.type === 'running_now') {
				return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} icon={icon} />
			}
			const isError = toolMessage.type === 'tool_error'
			const isRejected = toolMessage.type === 'rejected'
			return <ToolHeaderWrapper title={title} desc1={desc1} desc1Info={desc1Info} isError={isError} icon={icon} isRejected={isRejected} />
		},
	},
};
