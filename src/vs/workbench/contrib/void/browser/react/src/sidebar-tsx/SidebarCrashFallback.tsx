/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache Source Code License. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import React from 'react'
import { useAccessor } from '../util/services.js'
import { threadLabelOf } from './sidebarChatHelpers.js'

// What the sidebar shows when a render threw past every inner boundary.
//
// The boundary used to render a one-line WarningBox with no way out. Its reset key
// is the current thread id, and the control that changes the current thread lives
// *inside* the boundary — so the pane that could have recovered was replaced by a
// control that could not change the key. The only recovery was restarting the app,
// which is what "some threads are not accessible and this one will not take a
// message until I restart" described.
//
// So the fallback carries the two affordances that end the state: switch thread
// (changes the reset key) and retry in place. It also prints the error, because the
// boundary's console line is the only other copy and it lives in DevTools.
//
// Deliberately hook-light: it subscribes to nothing and reads the service once, so
// the recovery UI cannot itself fail the way the tree it replaced did.
export const SidebarCrashFallback = ({ error, onRetry }: { error: Error, onRetry: () => void }) => {
	const accessor = useAccessor()
	const chatThreadsService = accessor.get('IChatThreadService')

	const [rows, setRows] = React.useState<{ id: string, label: string }[]>([])
	React.useEffect(() => {
		// Read once, on mount. A subscription would re-render this on every stream
		// tick, and the list only has to be good enough to click.
		try {
			const state = chatThreadsService.state
			const threads = Object.values(state.allThreads)
				.filter(t => !!t && t.parentThreadId === undefined)
				.sort((a, b) => ((a.lastModified ?? '') > (b.lastModified ?? '') ? -1 : 1))
				.slice(0, 8)
			setRows(threads.map(t => ({ id: t.id, label: threadLabelOf(t) })))
		} catch {
			setRows([])
		}
	}, [chatThreadsService])

	const message = error?.message ? `${error.message}` : String(error)
	const stack = (error?.stack ?? '').split('\n').slice(1, 4).join('\n')

	return <div className='w-full h-full flex flex-col gap-3 p-4 overflow-auto text-root'>
		<div className='text-void-fg-1 font-medium'>This pane failed to render</div>
		<div className='text-void-fg-3'>
			The conversation is not lost — it is stored, and the rest of the window is fine.
			Switch to another thread, or retry this one.
		</div>

		<pre className='select-text whitespace-pre-wrap text-void-fg-4 text-xs m-0 p-2 rounded bg-void-bg-1 overflow-x-auto'>{message}{stack ? '\n' + stack : ''}</pre>

		<div className='flex items-center gap-2'>
			<button
				type='button'
				onClick={onRetry}
				className='px-2 py-1 rounded bg-void-bg-1 border border-void-border-1 text-void-fg-1 cursor-pointer hover:brightness-110'
			>Retry</button>
			<button
				type='button'
				onClick={() => void chatThreadsService.openNewThread()}
				className='px-2 py-1 rounded bg-void-bg-1 border border-void-border-1 text-void-fg-1 cursor-pointer hover:brightness-110'
			>New chat</button>
		</div>

		{rows.length > 0 && <>
			<div className='text-void-fg-3 pt-1'>Switch to a thread</div>
			<div className='flex flex-col gap-1'>
				{rows.map(row =>
					<button
						key={row.id}
						type='button'
						onClick={() => void chatThreadsService.switchToThread(row.id)}
						className='text-left truncate px-2 py-1 rounded bg-void-bg-1 border border-void-border-1 text-void-fg-2 cursor-pointer hover:brightness-110'
						data-crash-fallback-thread={row.id}
					>
						{row.label || 'New Chat'}
					</button>
				)}
			</div>
		</>}
	</div>
}
