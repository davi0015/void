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
//
// Channel mutations also carry a per-thread revision. The channel is the single
// arbiter for a thread's revision, so two renderer windows cannot both write from the
// same stale in-memory view without one of them being told to reconcile. Revisions are
// process-local: when the process restarts, every client's memory restarted with it.

import { ChatMessage } from './chatThreadServiceTypes.js';
import { LogRecord } from './threadLog.js';

/** The IPC channel name, registered in `app.ts`. */
export const THREAD_STORE_CHANNEL_NAME = 'void-channel-threadStore'

export type ThreadStoreRecord = LogRecord<ChatMessage>
export type ThreadStoreRevision = number

export type ThreadStoreConflict = {
	/** No bytes changed; the caller's revision was stale. */
	conflict: true
	revision: ThreadStoreRevision
}

export type ThreadStoreAppendParams = {
	threadId: string
	/** Appended in order. An index may repeat an earlier record; the later one wins. */
	records: ThreadStoreRecord[]
	/** Omit only for unconditional writes (migration and direct tooling). */
	expectedRevision?: ThreadStoreRevision
}

export type ThreadStoreAppendResult = {
	records: number
	revision: ThreadStoreRevision
	conflict?: true
}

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
	revision: ThreadStoreRevision
}

export type ThreadStoreReadChunkParams = {
	threadId: string
	/**
	 * Return only records at or after this index. The main process scans and discards
	 * the prefix; the prefix never crosses IPC.
	 */
	fromIndex?: number
	/**
	 * Opaque token returned by the previous chunk. Never interpreted by the renderer;
	 * the channel encodes its snapshot, revision and byte position in it.
	 */
	cursor?: string
}

export type ThreadStoreReadChunkResult = {
	/** False when the thread has no log. A new thread has none until its first append. */
	exists: boolean
	/** Raw record text for this chunk, always ending on a line boundary except at EOF. */
	text: string
	/** True once the snapshot taken at the first call has been consumed. */
	done: boolean
	/** Present while more of the snapshot remains. */
	cursor?: string
	/** The log changed or was removed after the snapshot; discard and start from no cursor. */
	restart?: true
	revision: ThreadStoreRevision
}

export type ThreadStoreReadTailParams = {
	threadId: string
	/**
	 * Opaque token returned by the previous tail page. Pages walk toward the start of
	 * the file; the snapshot end stays pinned.
	 */
	cursor?: string
	/** Upper bound on record bytes returned by one call. Defaults to the chunk size. */
	maxBytes?: number
}

export type ThreadStoreReadTailResult = {
	exists: boolean
	/** Complete-line text from the snapshot, in forward file order. */
	text: string
	done: boolean
	cursor?: string
	restart?: true
	revision: ThreadStoreRevision
}

export type ThreadStoreWriteParams = {
	threadId: string
	/** The thread's messages, in order; replaces whatever the file held. */
	messages: ChatMessage[]
	expectedRevision?: ThreadStoreRevision
}

export type ThreadStoreWriteResult = {
	records: number
	revision: ThreadStoreRevision
	conflict?: true
}

export type ThreadStoreTruncateParams = {
	threadId: string
	/** Every index from here up is dropped. */
	boundary: number
	expectedRevision?: ThreadStoreRevision
}

export type ThreadStoreTruncateResult = {
	records: number
	revision: ThreadStoreRevision
	conflict?: true
}

export type ThreadStoreReplaceFromParams = {
	threadId: string
	/** Keep the winning record for each index below this boundary, drop the rest. */
	boundary: number
	/** New messages written at consecutive indices starting at `boundary`. */
	messages: ChatMessage[]
	expectedRevision?: ThreadStoreRevision
}

export type ThreadStoreReplaceFromResult = {
	records: number
	revision: ThreadStoreRevision
	conflict?: true
}

export type ThreadStoreDeleteParams = {
	threadId: string
	expectedRevision?: ThreadStoreRevision
}

export type ThreadStoreDeleteResult = {
	revision: ThreadStoreRevision
	conflict?: true
}
