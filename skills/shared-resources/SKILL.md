---
name: shared-resources
description: Take turns with the other Claude Code sessions of this machine on the iOS simulator, the Android emulator and fixed ports. Use before booting, installing on or driving an iOS simulator or Android emulator, before running an app on one (expo run, react-native run-ios, flutter run, xcodebuild test), and before starting a server that must listen on a fixed port (Metro or Expo on 8081, a dev server, a local database), so two sessions never boot over each other or fight over a port. Also use when a command fails with "address already in use" or a GRANTED message arrives.
---

# Taking turns on the machine's shared resources

Other Claude Code sessions (worktrees, background agents, sessions started by hand) may run on this machine at
the same time. A simulator, an emulator or a fixed port can only serve one of them at once. The
`mcp__machine-locks__locks` tool queues them; when it is listed as a deferred tool, load it through ToolSearch
first.

## The resources

No setup is needed for these:

| Resource           | Take it before                                                                 |
| ------------------ | ------------------------------------------------------------------------------ |
| `ios-simulator`    | booting, installing on, capturing or driving an iOS simulator                  |
| `android-emulator` | starting, installing on, capturing or driving an Android emulator              |
| `port:<number>`    | starting anything that must listen on that port, such as `port:8081` for Metro |

A resource someone defined with `define` (a database, build capacity, more than one simulator at once) works the
same way; `list` shows every resource.

## The turn

1. Acquire before the first command that touches the resource: action `acquire`, the resource, and your task as
   `label` (a ticket id or a few words).
2. Granted: go on. Queued: do not touch the resource and end your turn on `Waiting on <resource>` with the label.
   Do not poll and do not sleep: a message starting with `GRANTED <resource>` wakes you when your turn comes.
3. Release as soon as you are done with it (action `release`, same resource and label): the next session in
   line is told at once. Shut down the device or stop the server you started before releasing.

Every slot of a session is freed when it exits, but a session that keeps a slot it no longer uses makes every
other session wait.

## While holding a slot

- Target your own device by its id or name, never `booted` or `all`: `xcrun simctl io <udid> screenshot`, not
  `xcrun simctl io booted screenshot`. Bash refuses the commands that act on every session's device at once.
- A device boot command run without a slot is refused with the reason; acquire, then run it again.
- A port: acquire `port:<number>` before starting the server, and pin the server to that port. When a port is
  already in use by a process outside any session, report it instead of killing the process.

## Test suites, typechecks and builds

These need no acquire. Bash holds each one back until the machine has room, then runs it, so a suite or a push
can take minutes to start while other sessions work: let it wait, and do not retry it another way. Do not split
a suite or a build into parts run at the same time to save time: one already uses every core, so the parts only
load the machine the other sessions share. When Bash answers that a command has not run yet, run the same
command again: it keeps its place. A command run in the background is answered at once when there is no room,
with a loop to put in front of it: run it again that way, in the background, with the timeout it names, and go
on with other work. To check one change, run its test file alone, which never waits.
