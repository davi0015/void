/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import React, { useEffect, useState } from 'react';
import { URI } from '../../../../../../../base/common/uri.js';
import { ScrollType } from '../../../../../../../editor/common/editorCommon.js';
import { useAccessor } from '../util/services.js';/**
 * What to call a thread in a tab, a history row, or a notification.
 *
 * A child thread's name is the alias its parent coined: "tester" says *which*
 * delegate this is, where the task text repeats a paragraph the user has already
 * read in the parent's transcript. A `customTitle` still wins, because a rename is
 * deliberate.
 *
 * Structural rather than `ThreadType`, and in this file rather than in either list,
 * because the tab strip, the history list and the notification title each had their
 * own copy of the cascade and had already drifted once.
 */
export const threadLabelOf = (thread: {
	customTitle?: string,
	alias?: string,
	title?: string,
	messages?: readonly { role: string, displayContent?: string }[],
} | undefined, windowStart = 0): string => {
	if (!thread) return 'New Chat'

	const customTitle = thread.customTitle?.trim()
	if (customTitle) return customTitle

	// Children are named by their parent, not by their first message. Before the
	// fallbacks: a child's task is usually a paragraph, and a tab is ~110px wide.
	if (thread.alias) return thread.alias

	// A suffix window starts after the opening turn, so its first visible user
	// message is not the thread's label. Keep the stored title in that case.
	if (windowStart === 0) {
		const firstUser = thread.messages?.find(m => m.role === 'user')
		if (firstUser?.displayContent) return firstUser.displayContent
	}

	// Messages not loaded (lazy loading) — the ephemeral title is all there is.
	return thread.title || 'New Chat'
}




export const IconLoading = ({ className = '' }: { className?: string }) => {

	const [loadingText, setLoadingText] = useState('.');

	useEffect(() => {
		let intervalId;

		// Function to handle the animation
		const toggleLoadingText = () => {
			if (loadingText === '...') {
				setLoadingText('.');
			} else {
				setLoadingText(loadingText + '.');
			}
		};

		// Start the animation loop
		intervalId = setInterval(toggleLoadingText, 300);

		// Cleanup function to clear the interval when component unmounts
		return () => clearInterval(intervalId);
	}, [loadingText, setLoadingText]);

	return <div className={`${className}`}>{loadingText}</div>;

}


export const getRelative = (uri: URI, accessor: ReturnType<typeof useAccessor>) => {
	const workspaceContextService = accessor.get('IWorkspaceContextService')
	let path: string
	const isInside = workspaceContextService.isInsideWorkspace(uri)
	if (isInside) {
		const f = workspaceContextService.getWorkspace().folders.find(f => uri.fsPath?.startsWith(f.uri.fsPath))
		if (f) { path = uri.fsPath.replace(f.uri.fsPath, '') }
		else { path = uri.fsPath }
	}
	else {
		path = uri.fsPath
	}
	return path || undefined
}

export const getFolderName = (pathStr: string) => {
	// 'unixify' path
	pathStr = pathStr.replace(/[/\\]+/g, '/') // replace any / or \ or \\ with /
	const parts = pathStr.split('/') // split on /
	// Filter out empty parts (the last element will be empty if path ends with /)
	const nonEmptyParts = parts.filter(part => part.length > 0)
	if (nonEmptyParts.length === 0) return '/' // Root directory
	if (nonEmptyParts.length === 1) return nonEmptyParts[0] + '/' // Only one folder
	// Get the last two parts
	const lastTwo = nonEmptyParts.slice(-2)
	return lastTwo.join('/') + '/'
}

export const getBasename = (pathStr: string, parts: number = 1) => {
	// 'unixify' path
	pathStr = pathStr.replace(/[/\\]+/g, '/') // replace any / or \ or \\ with /
	const allParts = pathStr.split('/') // split on /
	if (allParts.length === 0) return pathStr
	return allParts.slice(-parts).join('/')
}


export const voidOpenFileFn = (
	uri: URI,
	accessor: ReturnType<typeof useAccessor>,
	range?: [number, number]
) => {
	const editorService = accessor.get('IEditorService')
	const codeEditorService = accessor.get('ICodeEditorService')

	// Get editor selection from CodeSelection range
	let editorSelection = undefined;

	// If we have a selection, create an editor selection from the range
	if (range) {
		editorSelection = {
			startLineNumber: range[0],
			startColumn: 1,
			endLineNumber: range[1],
			endColumn: Number.MAX_SAFE_INTEGER,
		};
	}

	// open the file
	// Direct openEditor (rather than `vscode.open`): the command delegates to the
	// opener service, which passes getFocusedCodeEditor() as the code-navigation
	// source. Clicking a link element blurs focus, but the editor focus tracker
	// updates on a later task, so the command can still see the editor as focused
	// and pin it before opening the link in a new preview tab. Asking the editor
	// service directly reuses the one preview tab instead of leaving a pinned tab
	// (and FileEditorInput) per clicked file.
	editorService.openEditor({ resource: uri }).then(() => {

		// select the text
		setTimeout(() => {
			if (!editorSelection) return;

			const editor = codeEditorService.getActiveCodeEditor()
			if (!editor) return;

			editor.setSelection(editorSelection)
			editor.revealRange(editorSelection, ScrollType.Immediate)

		}, 50) // needed when document was just opened and needs to initialize

	})

};

export const SmallProseWrapper = ({ children }: { children: React.ReactNode }) => {
	return <div className='
text-void-fg-4
prose
prose-sm
break-words
max-w-none
leading-snug
text-[13px]

[&>:first-child]:!mt-0
[&>:last-child]:!mb-0

prose-h1:text-[14px]
prose-h1:my-4

prose-h2:text-[13px]
prose-h2:my-4

prose-h3:text-[13px]
prose-h3:my-3

prose-h4:text-[13px]
prose-h4:my-2

prose-p:my-2
prose-p:leading-snug
prose-hr:my-2

prose-ul:my-2
prose-ul:pl-4
prose-ul:list-outside
prose-ul:list-disc
prose-ul:leading-snug


prose-ol:my-2
prose-ol:pl-4
prose-ol:list-outside
prose-ol:list-decimal
prose-ol:leading-snug

marker:text-inherit

prose-blockquote:pl-2
prose-blockquote:my-2

prose-code:text-void-fg-3
prose-code:text-[12px]
prose-code:before:content-none
prose-code:after:content-none

prose-pre:text-[12px]
prose-pre:p-2
prose-pre:my-2

prose-table:text-[13px]
'>
		{children}
	</div>
}
