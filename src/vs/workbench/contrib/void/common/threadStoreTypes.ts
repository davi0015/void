/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// The contract between the renderer and the main-process thread store.
//
// A thread's messages live in a file, and file I/O belongs to the main process, so the
// renderer talks to a channel instead of to the filesystem. Two things are deliberately
// not in this contract: a file path and a byte offset. A caller addresses a thread and
// gets messages back; where the log lives, how a torn final line is repaired, and how a
// rewrite is made atomic stay in the channel. See `common/threadLog.ts` for the format
// itself, and `docs/designs/thread-storage.md` for why the bodies move at all.
//
// Every operation on one thread is serialised inside the channel, so an append cannot
// interleave with a conversion or a truncation of the same file.

import { ChatMessage } from './chatThreadServiceTypes.js';
import { LogRecord } from './threadLog.js';

/** The IPC channel name, registered in `app.ts`. */
export const THREAD_STORE_CHANNEL_NAME = 'void-channel-threadStore'

export type ThreadStoreRecord = LogRecord<ChatMessage>

export type ThreadStoreAppendParams = {
	threadId: string
	/** Appended in order. An index may repeat an earlier record; the later one wins. */
	records: ThreadStoreRecord[]
}

export type ThreadStoreAppendResult = { records: number }

export type ThreadStoreReadParams = { threadId: string }

export type ThreadStoreReadResult = {
	/** False when the thread has no log. A new thread has none until its first append. */
	exists: boolean
	/**
	 * The file's text, unparsed. Parsing belongs to the renderer: messages carry URIs,
	 * which revive to `URI` instances only where they are consumed, and IPC strips the
	 * prototype on the way back. Decoding the text is `decodeLog` + `foldRecords` in
	 * `common/threadLog.ts`.
	 */
	text: string
}

export type ThreadStoreReadChunkParams = {
	threadId: string
	/**
	 * Return only records whose message index is at least this. Defaults to 0.
	 * Must stay the same for every chunk of one read.
	 */
	fromIndex?: number
	/**
	 * Opaque token returned by the previous chunk. Never interpreted by the renderer;
	 * the channel encodes its snapshot and byte position in it.
	 */
	cursor?: string
}

export type ThreadStoreReadChunkResult = {
	/** False when the thread has no log. A new thread has none until its first append. */
	exists: boolean
	/**
	 * Raw record text for this chunk, always ending on a line boundary except when the
	 * file itself ends without one. Parse it in the renderer, like `readAll` text.
	 */
	text: string
	/** True once the snapshot taken at the first call has been consumed. */
	done: boolean
	/** Present while more of the snapshot remains. */
	cursor?: string
	/**
	 * The file was replaced, truncated, or removed after the snapshot was taken. The
	 * caller must discard what it collected and start again from no cursor.
	 */
	restart?: boolean
}

export type ThreadStoreWriteParams = {
	threadId: string
	/** The thread's messages, in order; replaces whatever the file held. */
	messages: ChatMessage[]
}

export type ThreadStoreWriteResult = { records: number }

export type ThreadStoreTruncateParams = {
	threadId: string
	/** Every index from here up is dropped. */
	boundary: number
}

export type ThreadStoreTruncateResult = { records: number }

export type ThreadStoreDeleteParams = { threadId: string }
