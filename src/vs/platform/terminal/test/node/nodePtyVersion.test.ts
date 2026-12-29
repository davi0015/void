/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { strictEqual } from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';

const repoRoot = process.cwd();

function readJson(path: string): any {
	return JSON.parse(readFileSync(join(repoRoot, path), 'utf8'));
}

suite('platform - terminal node-pty dependency', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	// The desktop app and the remote workspace server each install their own node-pty.
	// They must be the same release: the 1.2.0 line is what retries the remainder of a
	// partial PTY write, and a remote server still on 1.1.0 loses the tail of commands
	// longer than the kernel's ~1 KB input buffer on macOS.
	test('remote server pins the same node-pty range as the desktop app', () => {
		const root = readJson('package.json');
		const remote = readJson('remote/package.json');
		strictEqual(
			remote.dependencies['node-pty'],
			root.dependencies['node-pty'],
			'remote/package.json must pin the same node-pty version as package.json, or remote terminals run old write-path code',
		);
	});

	test('remote server lockfile resolves the same node-pty version as the desktop lockfile', () => {
		const rootLock = readJson('package-lock.json');
		const remoteLock = readJson('remote/package-lock.json');
		strictEqual(
			remoteLock.packages['node_modules/node-pty']?.version,
			rootLock.packages['node_modules/node-pty']?.version,
			'remote/package-lock.json must resolve the same node-pty version as package-lock.json',
		);
	});

	// The 1.2.0 line cannot start the desktop pty host on Windows: terminals open
	// and take focus, but no keystroke reaches the shell. The desktop and remote
	// server both load `node-pty-win32` on Windows, so both must install the same
	// 1.1.0 line and neither lockfile may drift back onto 1.2.0 for that alias.
	test('desktop and remote pin the Windows node-pty alias to the 1.1.0 line', () => {
		const root = readJson('package.json');
		const remote = readJson('remote/package.json');
		const rootLock = readJson('package-lock.json');
		const remoteLock = readJson('remote/package-lock.json');
		const expected = 'npm:node-pty@1.1.0-beta33';

		strictEqual(root.dependencies['node-pty-win32'], expected, 'package.json must keep Windows on node-pty 1.1.0-beta33');
		strictEqual(remote.dependencies['node-pty-win32'], expected, 'remote/package.json must keep Windows on node-pty 1.1.0-beta33');
		strictEqual(rootLock.packages['node_modules/node-pty-win32']?.version, '1.1.0-beta33', 'package-lock.json must resolve the Windows alias to 1.1.0-beta33');
		strictEqual(remoteLock.packages['node_modules/node-pty-win32']?.version, '1.1.0-beta33', 'remote/package-lock.json must resolve the Windows alias to 1.1.0-beta33');
	});
});
