# The terminal command contract

**Shipped** (#202). `timeout_seconds` is one deadline measured from the send, setup is capped
inside the budget with a marker fallback, the result carries `elapsedMs`/`silenceMs`, a per-terminal
ledger answers `last_n_commands` without shell integration, and multi-line persistent commands are
sent with bracketed paste on the shells that implement it.

`run_persistent_command` and `run_command` expose a bound the caller cannot predict. Three numbers
govern one call and the tool description names none of them accurately:

- **the inactivity window** — `timeout_seconds`, re-armed on every chunk of terminal output
  (`terminalToolService.ts:935-942`);
- **a 600 s backstop**, for persistent terminals only (`:926`);
- **up to 10 s of shell-integration setup** before the command is even sent (`:583-602`, called at
  `:710-715`).

So a silent command returns after `timeout_seconds`, a chatty one runs to completion regardless of
it, a quiet one pays up to ten seconds before its clock starts, and the tool reports the configured
value as though it were the wait that happened. A probe against the shipped build measured the
result: sleeps of 8 s and 10 s with `timeout_seconds: 2` blocked to completion, 15 s and 30 s
returned early, and the message said "2s". Whatever the exact cause of that floor, it is a
symptom of having three bounds and documenting none.

This design reduces the contract to one rule and makes the rest diagnostics.

## 1. `timeout_seconds` is a total bound, measured from the send

The call waits at most `timeout_seconds` from the moment the command is written to the terminal.
When it expires the call returns, and the result says the command is **still running**. Never
"blocked to completion past the bound", which is what the requirement asks for and what the
current silence window violates for any command that prints.

The clock is the one added for the elapsed-time fix: it starts after `sendText`
(`:906-910`), not at the call, so a slow setup is not mistaken for a slow command. Setup is
bounded by §2 so it cannot blow the deadline from the other side.

**Why not the silence window.** "No output for N seconds" sounds like a timeout and behaves like a
heuristic: `npm test` with a progress line every 30 s resolves at three minutes with
`timeout_seconds: 2`, while `sleep 3` resolves at 2. A caller that passes a number must be able to
predict the wait. Silence is still useful — as a diagnosis (§3), not as a timer.

**The default stays 600 s.** The tool text's promise ("waits for the command to finish") is kept
for anything under ten minutes, which is what the default is for. A model that wants an early
return passes a small number, and now gets exactly that.

## 2. Setup may not eat the bound

The capability wait may consume at most `min(10 s, timeout_seconds)` and never more than half the
remaining budget once the command is sent. When it runs out, the call proceeds without command
detection and falls back to the exit-code marker the code already has (`:61-72`).

That is also the answer to the probe's ten-second floor, whichever of the two mechanisms produced
it: a fresh terminal on a shell whose integration attaches late can no longer make a 2 s call take
12, because the setup wait is inside the budget and the fallback is a marker rather than a longer
wait.

One consequence to state: a multi-line command on a shell without integration has no marker
(`withCommandSentinel` refuses text containing newlines, `:62`), so it can only be observed by the
capability path. With the fallback taken early, such a command's completion is not observed at all
and the call returns `running` at the deadline. That is honest — the alternative today is a call
that waits for the inactivity window and reports "timed out" for a command that finished.

## 3. Silence is a diagnosis

A command that has produced nothing for `SILENCE_WARN_SECONDS` (10) while the call is still within
its bound is usually waiting for input. The result says so once, when it eventually returns:

```
(no output for 14s — it may be waiting for input: a pager, a y/n prompt, or a REPL)
```

It does not settle the call. A persistent terminal keeps running and `read_terminal` remains the
way to look at it; a temporary terminal is killed at the deadline, as today.

## 4. The result

`resolveReason` keeps its name and loses two of its three reasons, so call sites and tests change
in one pass:

| reason | when | carries |
|---|---|---|
| `done` | the shell reported the command finished | `exitCode` |
| `timeout` / `deadline` | `timeout_seconds` expired first | the output so far, and a line saying it is still running |
| `timeout` / `interrupted` | the user stopped the run | the output so far |

Every result also carries `elapsedMs` and `silenceMs`, both measured rather than assumed.
`inactivity` and `backstop` are gone: they were two names for the same outcome with different
causes, and the cause belongs in the message, not the status.

`run_command`'s temporary terminals are still killed at the deadline — the pty is disposed when the
call settles — but that is a consequence of the terminal being ephemeral, not a third status.

## 5. Command history without shell integration

`last_n_commands` currently throws when the terminal has no CommandDetection capability ("no
commands have been detected", `:529`). On cmd, wsl and custom profiles that is every terminal, so
the argument is unusable on the shells the marker path exists for.

The service already knows the commands it sent: it writes them, and on the marker path it reads
back their exit codes. It keeps a bounded ledger per terminal — `{ command, startedAt, endedAt,
exitCode, startLine }`, at most 20 entries, in memory — and answers `last_n_commands` from the
ledger plus the scrollback slice between recorded markers. The start marker already existed per
call; the change was to record its line in the ledger instead of disposing it with the call.

Commands the **user** typed are not in the ledger, and the result says so: "the last 2 commands the
tool ran", not "the last 2 commands in this terminal". Pretending to detect what we cannot see is
how the current error became misleading.

## 6. Pastes that wrap

A command containing newlines is sent as keystrokes, and each newline is an Enter to the shell. A
paste whose text contains an unbalanced quote leaves the shell at a continuation prompt (`>`), and
everything after it runs in the wrong context — the wedge [bug 2](./thread-storage.md#16-bugs-fixed-in-part-1)
records.

The fix is the one terminal emulators use: **bracketed paste**. Wrap the payload in
`\x1b[200~ … \x1b[201~` so the shell inserts the text literally and does not execute intermediate
lines; the newlines become part of one submitted buffer, which shells execute line by line without
entering a continuation prompt mid-paste. The done-token line for temporary terminals is sent
separately, after the payload.

Two constraints:

- **Only where the shell understands it.** cmd has no bracketed paste and would print the escape
  sequences. Gate on the shell family (`bracketedPasteShells`: bash, zsh, fish, pwsh, powershell),
  the same shape as `injectableShells` (`:40-42`). Elsewhere the current keystroke send stays.
- **`interrupt_first` stays.** It is the manual escape for a wedge that already exists — a user
  paste, a crashed REPL — and it is not replaced by the guard. Wedge *detection* with auto-escape
  is not built: recognising a secondary prompt reliably per shell is a parser, and the requirement
  is satisfiable by removing the cause.

## What changes

- `terminalToolService.ts`: the timer set becomes one deadline; the capability wait takes a budget
  and falls back to the marker; the ledger; bracketed-paste send.
- `runPersistentCommand.tool.ts`, `runCommand.tool.ts`: the status names and the message text.
- `test/void/terminal-tools.test.mjs`: the sentinel scenario already asserts a timed-out command
  reads `running`; it gains the wall-clock bound and the deadline-on-a-chatty-command case.

## Acceptance

1. `sleep 8` at `timeout_seconds: 2` returns in about two seconds, status `deadline`, and the
   message prints the elapsed time.
2. A command printing once a second for eight seconds at `timeout_seconds: 2` returns in about two
   seconds — the case the silence window gets wrong today.
3. A first call on a fresh terminal on a shell whose integration is slow still returns within
   `timeout_seconds + one tick`, not `timeout_seconds + 10`.
4. A completed command reports `done` with its real exit code, and `elapsedMs` within 250 ms of the
   observed duration.
5. `last_n_commands: 2` on a cmd terminal returns the last two commands the tool ran, with exit
   codes; a terminal the tool never drove says so instead of "no commands detected".
6. A command containing a newline inside a quote runs as one submitted buffer on bash/zsh and does
   not leave a `>` prompt; `interrupt_first` still recovers a terminal wedged by hand.

## Non-goals

- **A shell parser.** No prompt detection, no per-shell PS1/PS2 models.
- **Killing long commands on a persistent terminal.** The deadline returns the call; the command
  keeps running, which is what "background" means here.
- **Auto-approval of commands.** Unchanged; the contract is about waiting, not permission.
