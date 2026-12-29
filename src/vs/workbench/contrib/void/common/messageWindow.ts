/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// A resident message array is a window into the thread's global message indices. Loading
// an earlier window must not replace the newer resident suffix: a live run may append or
// the user may truncate while the read is in flight, and the main-process snapshot has
// neither change. The resident suffix is the live copy of every index it covers.

/**
 * Merge an earlier snapshot window with a newer resident window.
 *
 * `residentStart` must be greater than `snapshotStart`; callers use this only when a read
 * is filling in a prefix that ends before the resident window. The returned array starts
 * at `snapshotStart`. Snapshot entries at or after `residentStart` are dropped: the
 * resident array is authoritative there, and keeping an older snapshot tail would
 * resurrect messages the user edited or truncated while the read was in flight.
 */
export function mergeMessageWindows<M>(
	snapshot: readonly M[],
	snapshotStart: number,
	resident: readonly M[],
	residentStart: number,
): M[] {
	if (resident.length === 0) return snapshot.slice()
	if (!(residentStart > snapshotStart)) return snapshot.slice()

	const prefixCount = residentStart - snapshotStart
	return [
		...snapshot.slice(0, prefixCount),
		...resident,
	]
}
