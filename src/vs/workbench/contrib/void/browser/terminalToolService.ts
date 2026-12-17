/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { Disposable, IDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { removeAnsiEscapeCodes } from '../../../../base/common/strings.js';
import { ITerminalCapabilityImplMap, TerminalCapability } from '../../../../platform/terminal/common/capabilities/capabilities.js';
import { URI } from '../../../../base/common/uri.js';
import { registerSingleton, InstantiationType } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { TerminalLocation } from '../../../../platform/terminal/common/terminal.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { ITerminalService, ITerminalInstance, ICreateTerminalOptions } from '../../../../workbench/contrib/terminal/browser/terminal.js';
import { MAX_TERMINAL_CHARS } from '../common/prompt/prompts.js';
import { TerminalCommandOutputTracker } from '../common/terminalOutput.js';
import { CommandLedgerEntry, MAX_COMMAND_LEDGER, TerminalResolveReason } from '../common/toolsServiceTypes.js';
import { TERMINAL_AUTO_APPROVE_KEY } from '../common/storageKeys.js';
import { timeout } from '../../../../base/common/async.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { isWindows } from '../../../../base/common/platform.js';

// --- command sentinels -------------------------------------------------------
//
// VS Code injects shell integration only for a fixed set of shells (see
// getShellIntegrationInjection in platform/terminal/node/terminalEnvironment.ts:
// pwsh, powershell and Git Bash on Windows). A terminal running anything else —
// cmd, wsl, a custom profile — never gets the CommandDetection capability, so
// onCommandFinished never fires and a command can only be resolved by the
// inactivity timeout: a one-second `echo` costs the whole `timeout_seconds` and
// comes back unanswered.
//
// For those shells we append an `echo` of a unique marker to the command line
// and resolve on it. The marker carries the shell's exit code, so the result is
// structured exactly like the capability path's.

/** Shells VS Code can inject shell integration into, per platform. */
const injectableShells = isWindows
	? ['powershell', 'pwsh', 'bash']
	: ['bash', 'zsh', 'fish', 'pwsh']

/** Basename of a shell executable, lowercased and without `.exe`. */
function shellNameOf(executable: string | undefined): string {
	return (executable ?? '').replace(/^.*[\\/]/, '').toLowerCase().replace(/\.exe$/, '')
}

function hasInjectableShellIntegration(executable: string | undefined): boolean {
	return injectableShells.includes(shellNameOf(executable))
}

/**
 * Shells that implement bracketed paste (DECSET 2004).
 *
 * On these a newline inside the paste is inserted literally instead of being an Enter, so a
 * multi-line paste cannot leave the shell at a continuation prompt with the rest of the text
 * running there. cmd has no bracketed paste and would print the escape sequences, so it is
 * not on the list and keeps the keystroke send.
 */
const bracketedPasteShells = ['bash', 'zsh', 'fish', 'pwsh', 'powershell']
function supportsBracketedPaste(executable: string | undefined): boolean {
	return bracketedPasteShells.includes(shellNameOf(executable))
}

let commandSentinelSequence = 0

/**
 * The command line plus an `echo` of a unique marker, for a shell whose
 * completion cannot be observed any other way. Returns undefined for a shell we
 * cannot mark, and for command text where the append would change what runs: a
 * multi-line command (heredocs, `if` blocks) or a continued line.
 */
function withCommandSentinel(command: string, executable: string | undefined): { marker: string, command: string } | undefined {
	if (/[\r\n]/.test(command) || command.trimEnd().endsWith('\\')) return undefined
	const shell = shellNameOf(executable)
	const marker = `__VOID_DONE_${++commandSentinelSequence}__`
	// cmd expands %ERRORLEVEL% when the line is parsed, so `& echo M:%ERRORLEVEL%`
	// reports the *previous* command's code; `call` re-parses the line and makes
	// the expansion happen after the command has run.
	if (shell === 'cmd') return { marker, command: `${command} & call echo ${marker}:%^ERRORLEVEL%` }
	// fish and nu do not expand `$?`; the marker then never arrives and the call
	// falls back to the inactivity timeout, which is what it did before.
	if (shell === 'powershell' || shell === 'pwsh') return { marker, command: `${command} ; echo "${marker}:$LASTEXITCODE"` }
	if (['bash', 'zsh', 'sh', 'dash', 'wsl'].includes(shell)) return { marker, command: `${command} ; echo "${marker}:$?"` }
	return undefined
}

/** Drops the marker's own echo lines; the rest of the command's output is kept. */
function withoutSentinelLines(text: string, marker: string): string {
	if (!text.includes(marker)) return text
	return text.split('\n').filter(line => !line.includes(marker)).join('\n')
}

function shrinkText(text: string, max: number): string {
	return text.length > max ? text.slice(0, max - 3) + '...' : text
}

/**
 * What we know about a terminal we drove ourselves, when it has no command
 * detection to ask. `pendingCommand` is set while waiting for its marker and
 * cleared when the wait times out — a command we never saw finish leaves the
 * terminal unknown rather than claiming either state.
 */
interface ISentinelState {
	pendingCommand: string | null
	lastCommand: string | null
	hasCompleted: boolean
}



export interface ITerminalToolService {
	readonly _serviceBrand: undefined;

	listAllTerminals(): { name: string; status: string; lastCommand: string; isVoidTerminal: boolean }[];
	runCommand(command: string, opts:
		| { type: 'persistent', persistentTerminalId: string, timeoutSeconds: number, interruptFirst?: boolean }
		| { type: 'temporary', cwd: string | null, terminalId: string, timeoutSeconds: number }
		// | { type: 'apply', terminalId: string }
	): Promise<{ interrupt: () => void; resPromise: Promise<{ result: string, resolveReason: TerminalResolveReason, elapsedMs: number, silenceMs: number }> }>;

	focusPersistentTerminal(terminalId: string): Promise<void>
	persistentTerminalExists(terminalId: string): boolean

	readTerminal(terminalId: string): Promise<string>

	/**
	 * Read a terminal's scrollback by the handle the caller actually has.
	 *
	 * An id comes from `open_persistent_terminal` and cannot be ambiguous. A name is
	 * whatever a terminal is displaying, and two terminals can display the same one — so a
	 * name that matches more than once is refused rather than resolved to the first match.
	 */
	readTerminalByHandle(handle: { terminalId?: string, terminalName?: string }, lastNCommands?: number | null): Promise<{ output: string, status: string, commands: { command: string, exitCode: number | null, duration: number }[] }>

	createPersistentTerminal(opts: { cwd: string | null }): Promise<string>
	killPersistentTerminal(terminalId: string): Promise<void>

	getPersistentTerminal(terminalId: string): ITerminalInstance | undefined
	getTemporaryTerminal(terminalId: string): ITerminalInstance | undefined

	getAutoApproveAllowlist(): string[]
	addToAutoApproveAllowlist(command: string): void
	removeFromAutoApproveAllowlist(command: string): void
}
export const ITerminalToolService = createDecorator<ITerminalToolService>('TerminalToolService');



// function isCommandComplete(output: string) {
// 	// https://code.visualstudio.com/docs/terminal/shell-integration#_vs-code-custom-sequences-osc-633-st
// 	const completionMatch = output.match(/\]633;D(?:;(\d+))?/)
// 	if (!completionMatch) { return false }
// 	if (completionMatch[1] !== undefined) return { exitCode: parseInt(completionMatch[1]) }
// 	return { exitCode: 0 }
// }


export const persistentTerminalNameOfId = (id: string) => {
	if (id === '1') return 'Void Agent'
	return `Void Agent (${id})`
}
export const idOfPersistentTerminalName = (name: string) => {
	if (name === 'Void Agent') return '1'

	const match = name.match(/Void Agent \((\d+)\)/)
	if (!match) return null
	if (Number.isInteger(match[1]) && Number(match[1]) >= 1) return match[1]
	return null
}

export class TerminalToolService extends Disposable implements ITerminalToolService {
	readonly _serviceBrand: undefined;

	private persistentTerminalInstanceOfId: Record<string, ITerminalInstance> = {}
	private temporaryTerminalInstanceOfId: Record<string, ITerminalInstance> = {}

	/**
	 * IDs picked by createPersistentTerminal calls that have not yet inserted their
	 * instance. A terminal is created asynchronously, so without reserving the id a
	 * second concurrent open picks the same free id and overwrites the first one.
	 */
	private readonly _reservedPersistentTerminalIds = new Set<string>()

	/**
	 * Marker state per terminal instance, for shells that have no command
	 * detection. Keyed by instance id so a new terminal does not inherit an
	 * earlier one's history.
	 */
	private readonly _sentinelOfInstanceId = new Map<number, ISentinelState>()

	// The commands this tool ran in each terminal, with the marker line each started at and
	// how it ended. `last_n_commands` reads this on a shell with no command detection, where
	// there is no capability history to slice and the tool used to refuse instead.
	private readonly _commandLedgerOfInstanceId = new Map<number, CommandLedgerEntry[]>()

	/**
	 * Terminals we are inside `sendText` for. Our own write raises the same input
	 * event a keystroke does, and must not be read as the user taking over.
	 */
	private readonly _writingOfInstanceId = new Set<number>()

	constructor(
		@ITerminalService private readonly terminalService: ITerminalService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@IStorageService private readonly storageService: IStorageService,
	) {
		super();

		// runs on ALL terminals for simplicity
		const initializeTerminal = (terminal: ITerminalInstance) => {
			// when exit, remove
			const d = terminal.onExit(() => {
				const terminalId = idOfPersistentTerminalName(terminal.title)
				if (terminalId !== null && (terminalId in this.persistentTerminalInstanceOfId)) delete this.persistentTerminalInstanceOfId[terminalId]
				this._sentinelOfInstanceId.delete(terminal.instanceId)
				dInput.dispose()
				d.dispose()
			})

			// Anything typed into this shell is outside our observation: a command we
			// watched finish says nothing about what the shell is doing now, and a
			// command of ours that was still running may have been interrupted. Drop
			// what the marker established. Our own writes raise this event too, so
			// they are flagged in _writingOfInstanceId and ignored.
			const dInput = terminal.onDidInputData(() => {
				if (this._writingOfInstanceId.has(terminal.instanceId)) return
				this._sentinelOfInstanceId.delete(terminal.instanceId)
			})
		}


		// initialize any terminals that are already open
		for (const terminal of terminalService.instances) {
			const proposedTerminalId = idOfPersistentTerminalName(terminal.title)
			if (proposedTerminalId) this.persistentTerminalInstanceOfId[proposedTerminalId] = terminal

			initializeTerminal(terminal)
		}

		this._register(
			terminalService.onDidCreateInstance(terminal => { initializeTerminal(terminal) })
		)

	}

	// Per-workspace allowlist of terminal command prefixes that skip manual
	// approval. Stored at WORKSPACE scope so it's project-specific.
	getAutoApproveAllowlist(): string[] {
		const raw = this.storageService.get(TERMINAL_AUTO_APPROVE_KEY, StorageScope.WORKSPACE)
		if (!raw) return []
		try {
			const parsed = JSON.parse(raw)
			if (!Array.isArray(parsed)) return []
			return parsed.filter((v): v is string => typeof v === 'string')
		} catch {
			return []
		}
	}

	addToAutoApproveAllowlist(command: string): void {
		const allowlist = this.getAutoApproveAllowlist()
		if (!allowlist.includes(command)) {
			allowlist.push(command)
			this.storageService.store(TERMINAL_AUTO_APPROVE_KEY, JSON.stringify(allowlist), StorageScope.WORKSPACE, StorageTarget.USER)
		}
	}

	removeFromAutoApproveAllowlist(command: string): void {
		const allowlist = this.getAutoApproveAllowlist()
		const idx = allowlist.indexOf(command)
		if (idx !== -1) {
			allowlist.splice(idx, 1)
			this.storageService.store(TERMINAL_AUTO_APPROVE_KEY, JSON.stringify(allowlist), StorageScope.WORKSPACE, StorageTarget.USER)
		}
	}

	private _getLastCommand(terminal: ITerminalInstance): string {
		const cmdCap = terminal.capabilities.get(TerminalCapability.CommandDetection)
		// No command detection: report the last command we sent and saw finish.
		if (!cmdCap) return this._sentinelOfInstanceId.get(terminal.instanceId)?.lastCommand ?? ''
		const lastCmd = cmdCap.commands.at(-1)
		if (!lastCmd?.command) return ''
		const cmd = lastCmd.command
		return cmd.length > 80 ? cmd.slice(0, 77) + '...' : cmd
	}

	private _getTerminalStatus(terminal: ITerminalInstance): string {
		const exitCode = terminal.exitCode
		if (exitCode !== undefined) return `exited (code ${exitCode})`
		// Use CommandDetection to distinguish idle (shell at prompt) from
		// running (command executing). Without shell integration there is no
		// capability and no way to know, so say so: a cmd terminal used to report
		// 'running' forever, which the model reads as "wait" rather than "free".
		const cmdCap = terminal.capabilities.get(TerminalCapability.CommandDetection)
		if (!cmdCap) {
			// Without shell integration the only completion we can observe is our
			// own marker. A command that timed out leaves nothing to report: the
			// terminal reads unknown again rather than claiming it is free.
			const sentinel = this._sentinelOfInstanceId.get(terminal.instanceId)
			if (sentinel?.pendingCommand) return `running: ${shrinkText(sentinel.pendingCommand, 60)}`
			if (sentinel?.hasCompleted) return 'idle'
			return 'unknown'
		}
		if (cmdCap.executingCommand) {
			const cmd = cmdCap.executingCommand
			return `running: ${cmd.length > 60 ? cmd.slice(0, 57) + '...' : cmd}`
		}
		return 'idle'
	}

	listAllTerminals(): { name: string; status: string; lastCommand: string; isVoidTerminal: boolean }[] {
		return [...this.terminalService.instances].map(terminal => {
			const voidId = idOfPersistentTerminalName(terminal.title)
			const isVoidTerminal = voidId !== null
			return {
				name: isVoidTerminal ? `Void Agent ${voidId === '1' ? '' : `(${voidId})`}`.trim() : terminal.title,
				status: this._getTerminalStatus(terminal),
				lastCommand: this._getLastCommand(terminal),
				isVoidTerminal,
			}
		})
	}

	getValidNewTerminalId(): string {
		// The lowest id that is neither already open nor reserved by an in-flight open.
		// The old count-based bound saw the same "free" id in two concurrent calls
		// while the first terminal was still being created.
		for (let i = 1; ; i++) {
			const potentialId = i + '';
			if (!(potentialId in this.persistentTerminalInstanceOfId) && !this._reservedPersistentTerminalIds.has(potentialId)) return potentialId;
		}
	}


	private async _createTerminal(props: { cwd: string | null, config: ICreateTerminalOptions['config'], hidden?: boolean }) {
		const { cwd: override_cwd, config, hidden } = props;

		const cwd: URI | string | undefined = (override_cwd ?? undefined) ?? this.workspaceContextService.getWorkspace().folders[0]?.uri;

		const options: ICreateTerminalOptions = {
			cwd,
			location: hidden ? undefined : TerminalLocation.Panel,
			config: {
				name: config && 'name' in config ? config.name : undefined,
				forceShellIntegration: true,
				hideFromUser: hidden ? true : undefined,
				// Copy any other properties from the provided config
				...config,
			},
			// Skip profile check to ensure the terminal is created quickly
			skipContributedProfileCheck: true,
		};

		// Creating a panel terminal opens the panel, and the workbench takes the
		// caret out of whatever had it — in practice the chat input the user is
		// typing in. The element survives (it is blurred, not replaced), so
		// remembering it and giving it back after the panel settles is enough.
		// `hidden` terminals never open the panel, so they cannot cause this.
		// Creating a panel terminal opens the panel, and the workbench takes the
		// caret out of whatever had it — in practice the chat input the user is
		// typing in. The element does not survive either: the layout change
		// re-creates it, so the replacement is found by attribute rather than by
		// remembering the node. hidden terminals never open the panel.
		const hadChatFocus = !hidden && !!mainWindow.document.activeElement?.closest?.('[data-void-chat-input]')
		const terminal = await this.terminalService.createTerminal(options)
		if (hadChatFocus) {
			// The panel opens after this call resolves, so a single check would see
			// nothing wrong and stop. Re-assert for a short window, and yield to the
			// user the moment they focus something of their own.
			for (let attempt = 0; attempt < 12; attempt++) {
				await timeout(25)
				const active = mainWindow.document.activeElement as HTMLElement | null
				const activeIsTerminal = !!active && !!active.closest?.('.xterm')
				const activeIsSomeoneElses = !!active && active !== mainWindow.document.body && !activeIsTerminal && !active.closest?.('[data-void-chat-input]')
				if (activeIsSomeoneElses) break
				;(mainWindow.document.querySelector('[data-void-chat-input]') as HTMLElement | null)?.focus()
			}
		}

		// A fresh rich shell can report an initial empty command as it draws its first
		// prompt. Its completion can arrive after the first real command is sent;
		// runCommand ignores that completion, so terminal creation doesn't wait for it.

		return terminal

	}

	createPersistentTerminal: ITerminalToolService['createPersistentTerminal'] = async ({ cwd }) => {
		const terminalId = this.getValidNewTerminalId();
		this._reservedPersistentTerminalIds.add(terminalId)
		try {
			const config = { name: persistentTerminalNameOfId(terminalId), title: persistentTerminalNameOfId(terminalId) }
			const terminal = await this._createTerminal({ cwd, config, })
			this.persistentTerminalInstanceOfId[terminalId] = terminal
			return terminalId
		} finally {
			this._reservedPersistentTerminalIds.delete(terminalId)
		}
	}

	async killPersistentTerminal(terminalId: string) {
		const terminal = this.persistentTerminalInstanceOfId[terminalId]
		if (!terminal) throw new Error(`Kill Terminal: Terminal with ID ${terminalId} did not exist.`);
		terminal.dispose()
		delete this.persistentTerminalInstanceOfId[terminalId]
		return
	}

	persistentTerminalExists(terminalId: string): boolean {
		return terminalId in this.persistentTerminalInstanceOfId
	}


	getTemporaryTerminal(terminalId: string): ITerminalInstance | undefined {
		if (!terminalId) return
		const terminal = this.temporaryTerminalInstanceOfId[terminalId]
		if (!terminal) return // should never happen
		return terminal
	}

	getPersistentTerminal(terminalId: string): ITerminalInstance | undefined {
		if (!terminalId) return
		const terminal = this.persistentTerminalInstanceOfId[terminalId]
		if (!terminal) return // should never happen
		return terminal
	}


	focusPersistentTerminal: ITerminalToolService['focusPersistentTerminal'] = async (terminalId) => {
		if (!terminalId) return
		const terminal = this.persistentTerminalInstanceOfId[terminalId]
		if (!terminal) return // should never happen
		this.terminalService.setActiveInstance(terminal)
		await this.terminalService.focusActiveInstance()
	}




	// Reads terminal output starting from a specific line number. Used by
	// runCommand's timeout path to capture only the current command's output
	// instead of the entire scrollback buffer (which includes all previous
	// commands on persistent terminals).
	readTerminalFromLine = async (terminalId: string, fromLine: number): Promise<string> => {
		const terminal = this.getPersistentTerminal(terminalId) ?? this.getTemporaryTerminal(terminalId);
		if (!terminal) {
			throw new Error(`Read Terminal: Terminal with ID ${terminalId} does not exist.`);
		}
		if (!terminal.xterm) {
			throw new Error('Read Terminal: The requested terminal has not yet been rendered and therefore has no scrollback buffer available.');
		}

		const buffer = terminal.xterm.raw.buffer.active;
		const endLine = buffer.length;
		const lines: string[] = [];
		for (let i = endLine; i >= fromLine; i--) {
			let line = buffer.getLine(i);
			if (!line) continue;
			let lineData = line.translateToString(true);
			let lineIndex = i;
			while (lineIndex > fromLine && line.isWrapped) {
				line = buffer.getLine(--lineIndex);
				if (!line) break;
				lineData = line.translateToString(false) + lineData;
			}
			lines.unshift(lineData);
			i = lineIndex;
		}

		let result = removeAnsiEscapeCodes(lines.join('\n'));
		// Trim trailing empty lines — the xterm buffer includes blank lines below
		// the cursor, which create large gaps between the output and the
		// timeout message in the stringifier.
		result = result.replace(/\n+$/, '');
		if (result.length > MAX_TERMINAL_CHARS) {
			const half = MAX_TERMINAL_CHARS / 2;
			result = result.slice(0, half) + '\n...\n' + result.slice(result.length - half);
		}
		return result;
	};

	readTerminal: ITerminalToolService['readTerminal'] = async (terminalId) => {
		// Try persistent first, then temporary
		const terminal = this.getPersistentTerminal(terminalId) ?? this.getTemporaryTerminal(terminalId);
		if (!terminal) {
			throw new Error(`Read Terminal: Terminal with ID ${terminalId} does not exist.`);
		}

		// Ensure the xterm.js instance has been created – otherwise we cannot access the buffer.
		if (!terminal.xterm) {
			throw new Error('Read Terminal: The requested terminal has not yet been rendered and therefore has no scrollback buffer available.');
		}

		// Collect lines from the buffer iterator (oldest to newest)
		const lines: string[] = [];
		for (const line of terminal.xterm.getBufferReverseIterator()) {
			lines.unshift(line);
		}

		let result = removeAnsiEscapeCodes(lines.join('\n'));

		if (result.length > MAX_TERMINAL_CHARS) {
			const half = MAX_TERMINAL_CHARS / 2;
			result = result.slice(0, half) + '\n...\n' + result.slice(result.length - half);
		}

		return result
	};

	readTerminalByHandle: ITerminalToolService['readTerminalByHandle'] = async ({ terminalId, terminalName }, lastNCommands?) => {
		// Resolved by id when there is one: `open_persistent_terminal` returns that id, and a
		// name — whatever the terminal happens to display — is shared the moment a user opens
		// one with the same title. Resolving a shared name to its first match read a
		// *different* terminal's scrollback and said nothing, so ambiguity is refused now.
		const matches = terminalId !== undefined
			? (() => { const t = this.persistentTerminalInstanceOfId[terminalId]; return t ? [t] : [] })()
			: [...this.terminalService.instances].filter(t => t.title === terminalName)
		if (matches.length > 1) {
			throw new Error(`Read Terminal: ${matches.length} terminals are named "${terminalName}", so reading one of them by name would be a guess. Pass terminal_id instead — it is returned by open_persistent_terminal and cannot be ambiguous.`)
		}
		const terminal = matches[0]
		if (!terminal) {
			const openIds = Object.keys(this.persistentTerminalInstanceOfId)
			throw new Error(terminalId !== undefined
				? `Read Terminal: no persistent terminal with id "${terminalId}". ${openIds.length ? `Open persistent terminals: ${openIds.join(', ')}.` : 'No persistent terminals are open.'}`
				: `Read Terminal: No terminal found with name "${terminalName}". The terminal may have been closed.` + (openIds.length ? ` Persistent terminals are addressable by id: ${openIds.join(', ')}.` : ''))
		}
		if (!terminal.xterm) {
			throw new Error('Read Terminal: The requested terminal has not yet been rendered and therefore has no scrollback buffer available.')
		}

		// Get status and command history from CommandDetection
		const cmdCap = terminal.capabilities.get(TerminalCapability.CommandDetection)
		const status = this._getTerminalStatus(terminal)
		const allCommands = cmdCap ? cmdCap.commands : []

		// Filter to the last N commands — return their combined output via
		// CommandDetection markers (more reliable than the raw scrollback, which
		// may be truncated for long-running terminals).
		if (lastNCommands !== null && lastNCommands !== undefined && lastNCommands > 0) {
			// A shell with no command detection has no capability history to slice. The tool's own
			// ledger still knows the commands it ran and the marker line each started at, so the
			// argument works there instead of refusing — the alternative was "no commands have been
			// detected" on cmd, wsl and every custom profile, which is the set of shells the marker
			// path exists for.
			if (allCommands.length === 0) {
				const ledger = this._commandLedgerOfInstanceId.get(terminal.instanceId) ?? []
				if (ledger.length > 0 && terminalId !== undefined) {
					const selected = ledger.slice(Math.max(0, ledger.length - lastNCommands))
					const raw = await this.readTerminalFromLine(terminalId, selected[0].startLine)
					let output = removeAnsiEscapeCodes(raw).replace(/\n+$/, '')
					if (output.length > MAX_TERMINAL_CHARS) {
						const half = MAX_TERMINAL_CHARS / 2
						output = output.slice(0, half) + '\n...\n' + output.slice(output.length - half)
					}
					const commands = selected.map(entry => ({
						command: entry.command,
						exitCode: entry.exitCode,
						duration: entry.endedAt !== null ? entry.endedAt - entry.startedAt : 0,
					}))
					return { output, status, commands }
				}
				throw new Error(`Read Terminal: last_n_commands was ${lastNCommands}, and this terminal has no detected or recorded commands. Commands this tool did not run cannot be seen on a shell without shell integration; omit last_n_commands to read the whole scrollback.`)
			}
			const start = Math.max(0, allCommands.length - lastNCommands)
			const selectedCommands = allCommands.slice(start)
			const outputParts: string[] = []
			for (const cmd of selectedCommands) {
				const rawOutput = cmd.getOutput()
				const cleanOutput = rawOutput ? removeAnsiEscapeCodes(rawOutput).replace(/\n+$/, '') : '(no output captured for this command)'
				const exitStr = cmd.exitCode === undefined ? '(running)' : `(exit ${cmd.exitCode})`
				outputParts.push(`$ ${cmd.command} ${exitStr}\n${cleanOutput}`)
			}
			let output = outputParts.join('\n\n')
			if (output.length > MAX_TERMINAL_CHARS) {
				const half = MAX_TERMINAL_CHARS / 2
				output = output.slice(0, half) + '\n...\n' + output.slice(output.length - half)
			}
			const commands = selectedCommands.map(cmd => ({
				command: cmd.command,
				exitCode: cmd.exitCode ?? null,
				duration: cmd.duration,
			}))
			return { output, status, commands }
		}

		// No filter — return full scrollback buffer
		const lines: string[] = []
		for (const line of terminal.xterm.getBufferReverseIterator()) {
			lines.unshift(line)
		}
		let output = removeAnsiEscapeCodes(lines.join('\n'))
		output = output.replace(/\n+$/, '')
		if (output.length > MAX_TERMINAL_CHARS) {
			const half = MAX_TERMINAL_CHARS / 2
			output = output.slice(0, half) + '\n...\n' + output.slice(output.length - half)
		}

		const commands = allCommands.map(cmd => ({
			command: cmd.command,
			exitCode: cmd.exitCode ?? null,
			duration: cmd.duration,
		}))

		return { output, status, commands }
	}

	private _recordCommandSent(instanceId: number, command: string, startedAt: number, startLine: number): void {
		const ledger = this._commandLedgerOfInstanceId.get(instanceId) ?? []
		ledger.push({ command, startedAt, endedAt: null, exitCode: null, startLine })
		if (ledger.length > MAX_COMMAND_LEDGER) ledger.splice(0, ledger.length - MAX_COMMAND_LEDGER)
		this._commandLedgerOfInstanceId.set(instanceId, ledger)
	}

	private _recordCommandOutcome(instanceId: number, startedAt: number, reason: TerminalResolveReason): void {
		const entry = this._commandLedgerOfInstanceId.get(instanceId)?.find(e => e.startedAt === startedAt)
		if (!entry) return
		entry.endedAt = Date.now()
		entry.exitCode = reason.type === 'done' ? reason.exitCode : null
	}

	private _sentinelState(terminal: ITerminalInstance): ISentinelState {
		let state = this._sentinelOfInstanceId.get(terminal.instanceId)
		if (!state) {
			state = { pendingCommand: null, lastCommand: null, hasCompleted: false }
			this._sentinelOfInstanceId.set(terminal.instanceId, state)
		}
		return state
	}

	private async _waitForCommandDetectionCapability(terminal: ITerminalInstance, budgetMs: number) {
		const cmdCap = terminal.capabilities.get(TerminalCapability.CommandDetection);
		if (cmdCap) return cmdCap

		const disposables: IDisposable[] = []

		const waitTimeout = timeout(Math.max(0, budgetMs))
		const waitForCapability = new Promise<ITerminalCapabilityImplMap[TerminalCapability.CommandDetection]>((res) => {
			disposables.push(
				terminal.capabilities.onDidAddCapability((e) => {
					if (e.id === TerminalCapability.CommandDetection) res(e.capability)
				})
			)
		})

		const capability = await Promise.any([waitTimeout, waitForCapability])
			.finally(() => { disposables.forEach((d) => d.dispose()) })

		return capability ?? undefined
	}

	runCommand: ITerminalToolService['runCommand'] = async (command, params) => {
		await this.terminalService.whenConnected;

		const { type } = params
		const isPersistent = type === 'persistent'

		let terminal: ITerminalInstance
		const disposables: IDisposable[] = []

		// Settles when the user stops the run while this command is pending
		// (Stop button). Temporary terminals are disposed (as before);
		// persistent ones stay alive — see interrupt below.
		let userInterrupted = false
		let resultSettled = false
		let userInterruptResolve: (() => void) | null = null
		const waitUntilUserInterrupt = new Promise<void>(res => { userInterruptResolve = res })
		disposables.push(toDisposable(() => { userInterruptResolve = null }))

		// Inactivity timeout (seconds of no output before the command resolves
		// as timed-out). Temporary terminals kill the process; persistent ones
		// keep running in the background. The LLM provides it per call via
		// `timeout_seconds` on both terminal tools.
		const timeoutSeconds = params.timeoutSeconds

		if (isPersistent) { // BG process
			const { persistentTerminalId } = params
			terminal = this.persistentTerminalInstanceOfId[persistentTerminalId];
			if (!terminal) throw new Error(`Unexpected internal error: Terminal with ID ${persistentTerminalId} did not exist.`);
		}
		else {
			const { cwd } = params
			terminal = await this._createTerminal({ cwd: cwd, config: undefined, hidden: true })
			this.temporaryTerminalInstanceOfId[params.terminalId] = terminal
		}

		const interrupt = () => {
			if (!isPersistent) {
				this._sentinelOfInstanceId.delete(terminal.instanceId)
				terminal.dispose()
				delete this.temporaryTerminalInstanceOfId[params.terminalId]
				return
			}
			// Persistent terminals are untouched by Stop: the command keeps
			// running in the background (check it with read_terminal) and
			// the terminal stays alive and tracked. We only stop waiting
			// for its result. No-op once the command already settled.
			if (resultSettled || userInterrupted) return
			userInterrupted = true
			userInterruptResolve?.()
		}

		// A temporary terminal is disposed the instant this call settles, and a
		// multi-line input is not one command to the shell: every newline becomes
		// an Enter press, so the shell runs the lines one after another. Settling
		// on the first `onCommandFinished` therefore closes the pty while the
		// remaining input is still queued — a slow line (a sleep, a test run) is
		// killed where it stands, and the lines after it never run at all.
		// Temporary calls append one more line, `echo <token>`, and settle when
		// *that* line finishes, which can only happen after every line ahead of it
		// has. The token is a UUID, so it cannot collide with the model's text, and
		// its own output is dropped from the result. Persistent terminals are not
		// disposed and keep the first-completion hand-back.
		const doneToken = isPersistent ? null : `__void_done_${generateUuid().replace(/-/g, '')}__`
		const doneCommand = doneToken === null ? null : `echo ${doneToken}`
		const payload = doneCommand === null ? command : `${command}\n${doneCommand}`
		// The buffer is a display surface: it can open with the prompt and the
		// echoed command, wraps at the terminal width, and drops its head once the
		// scrollback is full. The raw pty stream between the shell's C and D
		// markers is the command's output itself, so temporary calls read that.
		const outputTracker = isPersistent ? null : new TerminalCommandOutputTracker()
		/** Drop the echoed marker line from a buffer read; the token never belongs in the result. */
		const stripDoneTokenLines = (text: string) => doneToken === null
			? text
			: text.split('\n').filter(line => !line.includes(doneToken)).join('\n')

		const waitForResult = async () => {
			try {
				if (isPersistent) {
					// Reveal the terminal so its xterm and command detection exist before we
					// write to it — but never focus it. `sendText` does not need focus, and
					// the user is usually typing in the chat box when a command starts.
					//
					// Focus must not be taken and then handed back, either: the focus call
					// inside the reveal is deferred (`showPanel` waits a macrotask and then
					// `focusWhenReady`), so a restore races it, and the chat input is
					// re-rendered by the layout change in the meantime, which is why
					// restoring it afterwards had no effect.
					// (reveal removed for the experiment)
				}
				let result: string = ''
				let resolveReason: TerminalResolveReason | undefined


				// Waiting the full ten seconds for a capability that injection can
				// never attach is most of what a command in cmd or wsl used to cost,
				// so a shell we can name is not waited on. A shell we cannot name is
				// a different case: `shellLaunchConfig` is filled from the default
				// profile, and a fresh window creates the terminal before that
				// resolves, so the first call after launch sees `executable`
				// undefined. Reading that as "no integration" skipped the wait, left
				// `cmdCap` undefined for a terminal whose integration attached a
				// moment later, and produced neither the structured completion nor a
				// marker to fall back on — the call then sat until the inactivity
				// timeout with its output already on screen.
				let executable = terminal.shellLaunchConfig?.executable
				let cmdCap = terminal.capabilities.get(TerminalCapability.CommandDetection)
				if (!cmdCap && (hasInjectableShellIntegration(executable) || executable === undefined)) {
					// Setup may not eat the budget. A shell whose integration attaches late used to
					// cost ten seconds before the command was even sent, so a two-second call could
					// take twelve. When the budget is spent the call proceeds without detection and
					// falls back to the exit-code marker.
					cmdCap = await this._waitForCommandDetectionCapability(terminal, Math.min(10_000, timeoutSeconds * 1000))
					// The wait is also what lets the profile resolve, so this is the
					// first point the real shell name can be known.
					executable = terminal.shellLaunchConfig?.executable
				}
				const sentinel = cmdCap ? undefined : withCommandSentinel(command, executable)
				// if (!cmdCap) throw new Error(`There was an error using the terminal: CommandDetection capability did not mount yet. Please try again in a few seconds or report this to the Void team.`)

				// Register a marker before sending the command. It tracks its line
				// through buffer scrolls so we can read only this command's output on
				// timeout (not the entire scrollback).
				const startMarker = terminal.xterm?.raw.registerMarker(0)
				if (startMarker) disposables.push(startMarker)

				// Feed the tracker from the raw pty stream. The shell integration's
				// C/D markers arrive as data, so this runs before the first command
				// can start and does not depend on the buffer being rendered.
				if (outputTracker) {
					// `onWillData` fires *before* xterm parses a chunk; `onData` fires
					// in the write callback, after. Command detection runs during that
					// parse, so a tracker fed from `onData` has not yet seen the chunk
					// carrying the output and the `D` marker when `onCommandFinished`
					// fires for it: the window it hands back is the empty, still
					// collecting one, and an empty window is indistinguishable from a
					// command that printed nothing. A process with startup cost (node)
					// makes that the normal case, which is why its output disappeared
					// while `echo` usually survived.
					disposables.push(terminal.onWillData(chunk => outputTracker.feed(chunk)))
				}

				// Track whether we've sent our command yet. The listener is attached
				// before sendText, so any onCommandFinished that fires before we set
				// this flag is from a previous command and should be ignored.
				let commandSent = false

				// Prefer the structured command-detection capability when available

				const waitUntilDone = new Promise<void>(resolve => {
					if (!cmdCap) return
					// Output is captured per finished command rather than read once
					// from the buffer at the end: a later command can scroll an
					// earlier command's output out of the scrollback, and the buffer
					// read would lose its head.
					const outputs: string[] = []
					let lastExitCode: number | undefined
					let firstFailureExitCode: number | undefined
					const l = cmdCap.onCommandFinished(cmd => {
						if (resolveReason?.type === 'done') return // already resolved with structured output
						if (!commandSent) return // stale command from before we sent ours
						const output = cmd.getOutput() ?? ''
						// The command's bytes between the shell's C and D markers;
						// null when the shell exposes no integration and the buffer
						// is the only source.
						const captured = outputTracker?.take() ?? null
						if (doneToken === null) {
							// Persistent terminal: not disposed, so the first completion
							// is the intended hand-back point. A freshly started shell can
							// finish an initial empty command at the same moment the first
							// real command is sent; accepting that would resolve this call
							// as an empty exit-0 success while the real command still runs
							// (and a retry would submit it twice). This call sent a non-empty
							// command, so an empty finished command cannot be ours. Gate this on
							// rich detection: shells using FinalTerm-style integration report
							// an empty command line for every command, not just the startup one.
							const emptyStartupCompletion = cmdCap.hasRichCommandDetection
								&& command.trim().length > 0
								&& !(cmd.command ?? '').trim().length
							if (emptyStartupCompletion) return
							resolveReason = { type: 'done', exitCode: cmd.exitCode ?? 0 };
							result = output
							l.dispose()
							resolve()
							return
						}
						// Finished commands before the marker are the model's own
						// lines; collect them in order. The marker itself is the
						// signal that every line ahead of it has finished, and its
						// output is the token line rather than an answer.
						if (cmd.command?.includes(doneToken) || output.includes(doneToken)) {
							// A multi-command input is a batch: any failing line makes the
							// batch fail, even when a later line succeeds. The last line's
							// status alone would report success for `cd <missing>` followed
							// by a command that ran in the wrong directory.
							resolveReason = { type: 'done', exitCode: firstFailureExitCode ?? lastExitCode ?? 0 };
							result = outputs.join('')
							l.dispose()
							resolve()
							return
						}
						outputs.push(captured ?? output)
						if (typeof cmd.exitCode === 'number' && cmd.exitCode !== 0 && firstFailureExitCode === undefined) {
							firstFailureExitCode = cmd.exitCode
						}
						lastExitCode = cmd.exitCode ?? lastExitCode
					})
					disposables.push(l)
				})

				// Marker completion, for a shell that has no command detection: the
				// marker's echo is the only completion signal there is. The listener
				// is attached before sendText, so a marker printed in the same chunk
				// as the output cannot be missed.
				const waitUntilMarker = new Promise<void>(resolve => {
					if (!sentinel) return
					const markerPattern = new RegExp(`${sentinel.marker}:(\\d+)`)
					// Match each chunk together with the tail of the previous one, so a
					// marker split across a chunk boundary is still found. The tail is
					// sized by the marker, not by a fixed window: wsl prints the echoed
					// command, its output and the next prompt in one chunk of several
					// hundred characters, and a fixed tail drops the marker before it is
					// ever compared.
					let overlap = ''
					let streamed = ''
					const d = terminal.onData(data => {
						if (resolveReason) return
						streamed = (streamed + data).slice(-200_000)
						const candidate = overlap + data
						overlap = candidate.slice(-(sentinel.marker.length + 16))
						const match = markerPattern.exec(candidate)
						if (!match) return
						const exitCode = Number(match[1])
						const state = this._sentinelState(terminal)
						state.pendingCommand = null
						state.lastCommand = shrinkText(command, 80)
						state.hasCompleted = true
						// The result is what the pty sent for this command. The scrollback
						// buffer is deliberately not read here: when the prompt wraps, the
						// buffer line the read starts on can begin inside the marker, and
						// the fragment left behind matches no filter.
						result = withoutSentinelLines(streamed, sentinel.marker).replace(/\r\n/g, '\n').replace(/\r/g, '')
						resolveReason = { type: 'done', exitCode }
						resolve()
					})
					disposables.push(d)
				})

				// [VOID] Fail fast when the shell dies or fails to launch (e.g. pty
				// exhaustion — "posix_openpt failed: Device not configured").
				// createTerminal never throws on launch failure: VS Code reports it
				// asynchronously via the terminal's exit event and renders the
				// error into the buffer. Without this listener, a dead-on-arrival
				// terminal is indistinguishable from a running command (no output,
				// no command-finished), so the tool blocks for the full inactivity
				// timeout while the UI shows only the restart loop.
				const waitUntilShellExit = new Promise<void>(resolve => {
					const l = terminal.onExit(async (exitCodeOrError) => {
						if (resolveReason) return // command already completed normally
						// Launch failures arrive as an ITerminalLaunchError on this event —
						// e.g. "A native exception occurred during launch (posix_openpt
						// failed: Device not configured)". VS Code only renders it as a
						// desktop notification, so pull it from the event directly.
						const launchErrorMessage = typeof exitCodeOrError === 'object' && exitCodeOrError !== null ? exitCodeOrError.message : undefined
						let output = ''
						const captured = outputTracker?.take() ?? null
						if (captured !== null) {
							output = captured
						} else {
							try {
								const terminalId = isPersistent ? params.persistentTerminalId : params.terminalId
								output = await this.readTerminalFromLine(terminalId, startMarker?.line ?? 0)
							} catch {
								// buffer unavailable
							}
						}
						const parts: string[] = []
						if (launchErrorMessage) parts.push(`Terminal error: ${launchErrorMessage}`)
						if (output) parts.push(output)
						if (parts.length === 0) parts.push(`The terminal's shell exited before the command completed (exit code: ${terminal.exitCode ?? 'unknown'}).`)
						result = parts.join('\n')
						resolveReason = { type: 'done', exitCode: terminal.exitCode ?? 0 }
						resolve()
					})
					disposables.push(l)
				})


				// A wedged terminal first: a pager or REPL holding the prompt, or a line left
				// open at a continuation prompt (`>` / `quote>`) by a paste that wrapped. Without
				// this the command is typed *into* whatever is waiting, which is how a bad paste
				// turns into a terminal that answers nothing until it is killed. The sentinel
				// state is cleared by the input listener, which is correct here: anything we were
				// waiting on has just been interrupted.
				if (params.type === 'persistent' && params.interruptFirst) {
					await terminal.sendText('\u0003', false)
					// Wait for the interrupted command to actually die before typing: text sent
					// while the shell is still tearing the last process down is swallowed, and the
					// call then reports success with the prompt redraw as its output.
					const capsAfterInterrupt = terminal.capabilities.get(TerminalCapability.CommandDetection)
					for (let i = 0; i < 20; i++) {
						if (!capsAfterInterrupt?.executingCommand) break
						await timeout(50)
					}
					await timeout(100)
				}

				// send the command now that listeners are attached
				if (sentinel) this._sentinelState(terminal).pendingCommand = command
				this._writingOfInstanceId.add(terminal.instanceId)
				try {
					// Two completions can apply, and they are not
					// interchangeable. The exit-code marker (`sentinel`) only
					// exists for a single-line command on a shell with no command
					// detection, and it is the whole payload then: its echo *is*
					// the completion signal. The done marker (`payload`) is for
					// command detection, where each line finishes separately and
					// the marker line can only run after the last one.
					// A multi-line command sent as keystrokes is several Enters, and an unbalanced quote
					// leaves the shell at a continuation prompt with the rest of the paste running
					// there. Bracketed paste makes the shell insert the text literally and submit it as
					// one buffer, which is what a terminal emulator does for a paste. Persistent
					// terminals only: a temporary one is disposable and a wedge there costs nothing.
					const pasted = isPersistent && supportsBracketedPaste(executable) && /[\r\n]/.test(command)
					const textToSend = pasted ? `\u001b[200~${command}\u001b[201~` : (sentinel?.command ?? payload)
					await terminal.sendText(textToSend, true)
				} finally {
					this._writingOfInstanceId.delete(terminal.instanceId)
				}
				commandSent = true
				// The clock starts when the command does, not when the call did: terminal
				// creation and the shell-integration wait are setup, and the model reading a
				// "still running" line needs the time its command has actually had.
				const commandStartedAt = Date.now()
				this._recordCommandSent(terminal.instanceId, command, commandStartedAt, startMarker?.line ?? 0)
				let lastOutputAt = Date.now()

				// One bound, measured from the send. `timeout_seconds` is the longest this call waits
				// for its command - not a silence window: a chatty command used to run past a small
				// timeout while a quiet one returned early, so the wait was not predictable from the
				// number the model passed. Silence is a diagnosis now (`silenceMs`), not a clock.
				const waitUntilDeadline = new Promise<void>(res => {
					const silenceWatch = terminal.onData(() => { lastOutputAt = Date.now() })
					const deadline = setTimeout(() => {
						if (resolveReason) return
						resolveReason = { type: 'timeout', reason: 'deadline' }
						res()
					}, Math.max(0, timeoutSeconds * 1000))
					disposables.push(silenceWatch, toDisposable(() => clearTimeout(deadline)))
				})

				// wait for result
				await Promise.any([waitUntilDone, waitUntilMarker, waitUntilDeadline, waitUntilUserInterrupt, waitUntilShellExit])

				// The user stopped the run while a persistent command is still
				// going: leave it running and settle with the output so far.
				// (Interrupted tool calls discard the result — the command
				// itself is unaffected and keeps running in the terminal.)
				if (userInterrupted && !resolveReason) {
					if (!result) {
						try {
							const terminalId = isPersistent ? params.persistentTerminalId : params.terminalId
							const fromLine = startMarker?.line ?? 0
							result = await this.readTerminalFromLine(terminalId, fromLine)
						} catch {
							// buffer unavailable — report interruption without output
						}
					}
					resolveReason = { type: 'timeout', reason: 'interrupted' }
				}



				// read result if timed out, since we didn't get it (could clean this code up but it's ok)
				if (resolveReason?.type === 'timeout') {
					// No grace period: the deadline is the contract. This used to wait up to a
					// second for an onCommandFinished arriving just after the inactivity timer,
					// which made a 2 s bound take 3 - and the bound is the number the model chose.
					if (!result) {
						// The in-flight command's bytes so far; the buffer read is
						// the fallback for a shell with no integration.
						const captured = outputTracker?.take() ?? null
						if (captured !== null) {
							result = captured
						} else {
							const terminalId = isPersistent ? params.persistentTerminalId : params.terminalId
							const fromLine = startMarker?.line ?? 0
							result = await this.readTerminalFromLine(terminalId, fromLine)
						}
					}
				}

				// A command that timed out keeps its pending marker: we never saw it
				// finish, and for a dev server or a long sleep it is in fact still
				// running. It stops being pending when the user types into that
				// terminal (the input handler above drops the state) or when the next
				// command of ours replaces it.

				// Dispose all listeners now that we have the result
				disposables.forEach(d => d.dispose())

				if (!resolveReason) throw new Error('Unexpected internal error: Promise.any should have resolved with a reason.')

				result = stripDoneTokenLines(result)
				if (!isPersistent) result = `$ ${command}\n${result}`
				result = removeAnsiEscapeCodes(result)
				// trim
				if (result.length > MAX_TERMINAL_CHARS) {
					const half = MAX_TERMINAL_CHARS / 2
					result = result.slice(0, half)
						+ '\n...\n'
						+ result.slice(result.length - half, Infinity)
				}

				resultSettled = true
				const elapsedMs = Date.now() - commandStartedAt
				this._recordCommandOutcome(terminal.instanceId, commandStartedAt, resolveReason)
				return { result, resolveReason, elapsedMs, silenceMs: Date.now() - lastOutputAt }
			} finally {
				// Always dispose temporary terminals, even if an error was thrown
				if (!isPersistent) {
					interrupt()
				}
			}
		}
		const resPromise = waitForResult()

		return {
			interrupt,
			resPromise,
		}
	}


}

registerSingleton(ITerminalToolService, TerminalToolService, InstantiationType.Delayed);
