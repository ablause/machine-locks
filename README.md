# machine-locks

Running several Claude Code agents on one machine? Two of them boot the iOS simulator and install over each
other's app. Two Metro servers fight over port 8081 and one dies on "address already in use". Worktrees
isolate the code, not the simulator, the emulator or the ports.

And when several of them start their test suites, typechecks or builds in the same minute, the machine freezes.

machine-locks makes parallel agents take turns: the second one waits in line, and starts by itself as soon as
the first one is done. [Codex](#codex) sessions can share the same line.

![Two Claude Code sessions ask for the iOS simulator: the second is queued, then granted when the first is done](docs/demo.gif)

```sh
claude plugin install machine-locks --marketplace ablause/machine-locks
```

## Quickstart: the iOS simulator

1. Install with the line above, then open two new Claude Code sessions, in two worktrees or two terminals.
2. Ask each one for work on the iOS simulator, for example "run the app on the simulator and check the login screen".
3. The first gets the simulator. The second shows that it is queued above its prompt, ends its turn, and goes on by itself when the first one releases it.

Nothing to write in `CLAUDE.md` and nothing to configure: the iOS simulator, the Android emulator and any fixed
port (`port:8081`) work out of the box.

## Requirements

- Claude Code 2.1.333 or later.
- macOS or Linux.
- For Codex: Codex CLI with hooks (0.124 or later) and Node.js 22.18 or later, which runs the TypeScript
  sources as they are.
- An interactive session, in a terminal or in the Code tab of Claude Desktop, for a queued session to be woken
  by its `GRANTED`. Heavy commands also take turns under `claude -p`.

## What it does

When two worktrees, two background agents or two sessions started by hand want the same resource of the
machine (an iOS simulator, an Android emulator, a fixed port, a local database, build capacity), one of them
waits in line instead of colliding with the other. Every session that loads the mod gets:

- one tool, `mcp__machine-locks__locks`, to acquire and release a resource, and to define new ones;
- a skill, `shared-resources`, that tells Claude to take its turn before it touches the simulator, the
  emulator or a fixed port, and to release it when done;
- a wake-up: a queued session ends its turn, and the session that frees the slot sends it `GRANTED <resource>`
  directly, so nobody polls;
- Bash guards: booting or creating a device (`simctl boot`, `simctl create`, `emulator -avd`) runs only in a
  session that holds a slot, and a command that acts on every session's device at once (`simctl shutdown all`,
  `adb kill-server`) is refused while another session uses that device;
- heavy commands that wait for room: a test suite, a typecheck, a build or a `git push` that runs them starts
  only when the machine can take it, with nothing to acquire ([Heavy commands](#heavy-commands));
- a band above the prompt with what this session holds or waits on, and buttons to release a slot or leave
  the line;
- slots sized by the machine: a resource can say what one slot uses in memory and cores, and slots are then
  granted from what the machine has free, shared across every resource defined that way;
- cleanup: a session that exits frees its slots, a background session that failed loses its slots within
  minutes, and any other holder whose session is gone is freed once someone waits on its lock.

Memory and load come from `sysctl` and `memory_pressure` on macOS, and from `/proc` and `nproc` on Linux.
Without either, plain capacity counts still work and budgeted resources are not granted from the machine's
free memory.

## Install

```sh
claude plugin install machine-locks --marketplace ablause/machine-locks
```

This adds the `ablause/machine-locks` marketplace and installs the mod from it. Every session started
afterwards loads the mod. To work on it from a checkout instead, add the checkout's folder to
`CLAUDE_CODE_PLUGIN_DIRS` in `~/.claude/settings.json`.

## Use

Three kinds of resource work with nothing to set up, one session at a time:

| Resource           | For                                                         |
| ------------------ | ----------------------------------------------------------- |
| `ios-simulator`    | booting, installing on or driving an iOS simulator          |
| `android-emulator` | starting, installing on or driving an Android emulator      |
| `port:<number>`    | a server that must listen on that port, `port:8081` for Metro |

The mod ships a skill, `shared-resources`, that tells Claude to acquire one of these before the device or the
server, wait for `GRANTED` when queued, and release it when done; Bash also refuses a device boot without a
slot, with the reason. Anything else (a local database, build capacity, more than one simulator at once) is
added with `define`, and a skill, a `CLAUDE.md` line or a prompt tells Claude when a task needs it.

The actions:

- `define` a resource with its `capacity`. Add `memoryGb` and/or `cores`, what one slot uses, and the
  resource is budgeted: its capacity becomes its own maximum, and its slots come from the machine's free
  memory and idle cores. Six simulators, or two simulators and two emulators: the machine decides, not a
  count per kind. A fifth of the memory always stays free, and a slot granted less than three minutes ago
  counts as used until its device has booted. Add `guard` to list the commands that need a slot (`needs`) or
  must never run (`forbid`), as regular expressions.
- `acquire` answers granted, or queued with how many sessions are ahead. Budgeted resources share one line,
  served in the order sessions asked, so an emulator is never passed forever by cheaper simulators. The line
  is checked again every thirty seconds while someone waits, since memory frees as a device shuts down
  rather than at its release.
- `release` frees the slot and tells the next session in line. `list` and `remove` do what they say.
- `history` gives, per resource, how many holds, how many queued first, and the median and 90th percentile
  wait and hold in minutes over the last 500 released slots: what to size a capacity or `memoryGb` on.

A slot is held by a session (its id, its name as `claude agents` lists it, and an optional label such as a
task id). Subagents of a session share its id: a slot one of them takes is labelled by its own loop, the
`GRANTED` for it goes to that loop, and a guarded command passes only for that loop and the subagents it
spawned. A background session paused by its supervisor keeps its slots, since a message brings it back. A
session that has held a slot for 45 minutes is asked, once per hold, whether it still needs it.

### Default guards

`ios-simulator` and `android-emulator`, unless defined with a guard of their own, watch the usual CLIs:

| Resource           | Needs a slot                                           | Never runs                                                     |
| ------------------ | ------------------------------------------------------ | -------------------------------------------------------------- |
| `ios-simulator`    | `simctl boot`, `simctl create`, `simctl clone`, `device up ios` | `simctl … all`, `simctl … booted`, `killall Simulator` |
| `android-emulator` | `emulator -avd`, `emulator @`, `device up android`     | `adb kill-server`, killing every emulator                      |

`device up` is the boot command of [agent-device](https://github.com/callstack/agent-device). The
"Needs a slot" column applies from install. The "Never runs" column applies while another session holds or
waits on that device, or always once the device is defined with more than one slot, a budget or a guard, so a
session working alone keeps its `booted` shortcuts. Define the resource with `guard: {}` to turn both off.
The guard reads the command text, leaving out quoted strings and heredoc bodies, so a search or a commit
message that names a boot command runs. It stops a slip, not a script that boots a device on its own, and a
guard that fails lets the command run.

## Heavy commands

Across every session of the machine, whatever the project, Bash holds a heavy command back until the machine has
room, then runs it. Claude sees a command that takes longer to answer, with a line saying how long it waited when
that was 15 seconds or more; the status line says what it waits for.

| Counts as   | Commands                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------- |
| a suite     | `vitest`, `jest`, `playwright test`, `pytest`, `rspec`, `phpunit`, `go test ./...`, `cargo test`, `bun test` and others |
| a build     | `next build`, `vite build`, `turbo`, `nx`, `xcodebuild`, `expo run:ios`, `gradlew`, `cargo build`, `make`, `docker build` and others |
| a typecheck | `tsc`, `vue-tsc`, `pyright`, `mypy` and others                                                    |
| by its name | a package script, make target or shell script such as `test:unit`, `type-check`, `build`          |
| a push      | `git push` in a repository with a `pre-push` hook, unless the hook only serves Git LFS            |

- At most two suites, builds or pushes run at once. A typecheck takes a sixth of the machine: six at once, or
  three beside a suite.
- A command starts beside another only if the load stays under 1.5 per core and a fifth of the memory stays free.
  One started less than 90 seconds ago counts in full, so sessions that start together do not all get in before
  the load moves.
- Commands start in the order they asked. With no heavy command running, the first in line waits at most a minute
  for a machine kept busy by something else, so the line always moves.
- A command keeps its place until it ends, in the background too. A background command that leaves a dev server or
  a watcher open gives its place back once its processes have used next to no CPU, and no new one has started, for about a minute. A session
  that dies loses its place, running or waiting, and after 15 minutes a command no longer takes a place, so one
  that hangs does not block the others.
- A command run in the background never holds its agent. With no room, Bash answers at once with a short waiting
  loop to put in front of the command; Claude runs it again as a background task, which starts its work at its
  turn, and goes on working. The wait counts against the time limit of that task, so it is given the longest there
  is, two hours for both.
- A foreground command that has waited 15 minutes is handed back to Claude, which runs it again and keeps its
  place.

Not held back: a run on one to three named test files, `--watch`, `--help` and `--list`, dev servers, linters,
installs, and text that only names a command (a search, a commit message). The command text decides, so a script
with another name that runs a suite, a command run by another tool than Bash, and what you type in your own
terminal start at once; their load still counts. If the line cannot be read, commands run.

To turn it off on the whole machine, ask Claude to "define heavy-commands with capacity 0". Another capacity
changes how many suites or builds run at once, "remove heavy-commands" goes back to the default, and `list` shows
what runs and what waits.

## Codex

Codex loads the same lock engine as an MCP server, and the same Bash guards as a `PreToolUse` hook. Both read
and write the table the mod uses, so a Codex session and a Claude Code session queue for one simulator
together. From a clone of this repository, add to `~/.codex/config.toml`:

```toml
[mcp_servers.machine-locks]
command = "node"
args = ["/path/to/machine-locks/codex/server.mjs"]
# An acquire waits for its slot inside the call: give it longer than MACHINE_LOCKS_WAIT_SEC (1500 by default).
tool_timeout_sec = 1800
default_tools_approval_mode = "approve"

[[hooks.PreToolUse]]
matcher = "^Bash$"

[[hooks.PreToolUse.hooks]]
type = "command"
command = "node /path/to/machine-locks/codex/guard.mjs"
```

Codex runs a hook only once you have trusted it: review and trust this one in Codex after adding it.

Codex cannot be woken by a message, so it works differently from the mod in four ways:

- `acquire` holds the call until the slot is granted, sending progress notifications meanwhile. Past
  `MACHINE_LOCKS_WAIT_SEC` it answers still queued, the place in line kept, and the same call goes on waiting.
- Codex hands its MCP servers no session id, so a Codex session is known by its `codex` process, which the
  server and the hook both find among their parents. A holder is alive while that process runs. One Codex
  process that hosts several conversations at once (the desktop app) counts as one session.
- There is no band, and no reminder after a long hold.
- Its [heavy commands](#heavy-commands) start at once; their load still counts for the Claude Code sessions that wait.

A Claude Code session granted a slot by a Codex release is not messaged at once: its own sweep, every thirty
seconds, sends it the `GRANTED`.

## How it works

The table and the history of released slots live in `~/.local/state/machine-locks` (`MACHINE_LOCKS_DIR`
overrides it), written whole through a rename, so every Claude Code and Codex session on the machine reads the
same one. Every change holds `/tmp/claude-machine-locks.mutex`, created by `mkdir`; one left by a session killed
mid-change is taken over after ten seconds. The pure logic (queue, budget, guards, history) is in
`hooks/table.ts`, the lock engine that runs it against a host in `hooks/engine.ts`; `hooks/register.tsx` wires
it to Claude Code's tool, hooks and band, and `codex/` to Codex.

Heavy commands have a line of their own, so that a session holding a device never waits on one that waits for
that device. It is one key of Claude Code's store, changed by compare-and-set. `hooks/commands.ts` reads what a command
runs, `hooks/heavy.ts` decides who starts, and `hooks/turn.ts` waits.

Other mods can read and change the table through `$.machineLocks` (`list`, `release`, `releaseSession`),
typed by `types/index.d.ts`, for instance to draw the locks on a board or to free a task's slots when its
worker is gone. Such a mod should not list `machine-locks` under `dependencies`: a plugin whose dependency
is missing does not load at all, so it would disappear from sessions started without this mod.

## Development

```sh
claude plugin test .
```

The tests import `claude-code/testing`, which only exists under that runner: `bun test` alone cannot
resolve it.

## License

MIT
