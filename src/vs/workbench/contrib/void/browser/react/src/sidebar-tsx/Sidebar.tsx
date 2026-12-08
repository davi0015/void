/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { useChatThreadsState, useIsDark } from '../util/services.js';
// import { SidebarThreadSelector } from './SidebarThreadSelector.js';
// import { SidebarChat } from './SidebarChat.js';

import '../styles.css'
import { SidebarChat } from './SidebarChat.js';
import ErrorBoundary from './ErrorBoundary.js';
import { SidebarCrashFallback } from './SidebarCrashFallback.js';

export const Sidebar = ({ className }: { className: string }) => {

	const isDark = useIsDark()
	// The boundary watches this: a render that threw while the current thread was
	// still arriving must be retried when it arrives, not left on screen.
	const { currentThreadId } = useChatThreadsState()
	return <div
		className={`@@void-scope ${isDark ? 'dark' : ''}`}
		style={{ width: '100%', height: '100%' }}
	>
		<div
			// default background + text styles for sidebar
			className={`
				w-full h-full
				bg-void-bg-2
				text-void-fg-1
			`}
		>

			<div className={`w-full h-full`}>
				{/* The fallback has to be able to change the reset key, or this boundary is
				 * terminal: the only control that changes `currentThreadId` lives inside it. */}
				<ErrorBoundary
					resetKey={currentThreadId}
					fallback={(error, reset) => <SidebarCrashFallback error={error} onRetry={reset} />}
				>
					<SidebarChat />
				</ErrorBoundary>

			</div>
		</div>
	</div>


}

