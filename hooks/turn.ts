import { workOf } from './commands'
import type { Heavy } from './commands'
import { capacityOf, fingerprintOf, HEAVY_KEY, heavyStateOf, isFirst, isUsageDue, lineOf, movedTo, processesOf, SEEN_EVERY_MS, steppedOut, tryStart, withUsage, without } from './heavy'
import type { Gate, HeavyState, Waiting } from './heavy'
import type { Budget } from './table'

/** What the heavy commands' line needs of the session that asks. */
export type TurnOps = {
  get: (key: string) => Promise<unknown>
  getVersioned: (key: string) => Promise<{ value: unknown; version: number }>
  setIfVersion: (key: string, value: unknown, version: number) => Promise<boolean>
  now: () => Promise<number>
  id: () => Promise<string>
  cwd: () => Promise<string>
  pid: () => Promise<number>
  run: (argv: string[], timeoutMs: number) => Promise<{ exitCode: number; stdout: string }>
  budget: () => Promise<Budget | null>
  status: (text: string | undefined) => void
  log: (text: string) => void
}

/** A wait in a process: a hook's own time is bounded to seconds, and the time of a process it runs is not its own. */
const pause = (o: TurnOps, seconds: number) => o.run(['sleep', String(seconds)], 30_000)
const POLL_SECONDS = 2
/** The engine drops a hook held for twenty minutes and runs its command: a longer wait is handed back to Claude before that. */
export const HANDBACK_MS = 15 * 60_000
/** A line that cannot be read for this long no longer holds a command back. */
const BROKEN_MS = 60_000
const TRIES = 12

/** Writes `change` over the state it was made from, again when another session wrote in between. Null once every try lost. */
async function changeHeavy<T extends { next: HeavyState }>(o: TurnOps, change: (state: HeavyState) => Promise<T> | T): Promise<T | null> {
  for (let i = 0; i < TRIES; i++) {
    const { value, version } = await o.getVersioned(HEAVY_KEY)
    const result = await change(heavyStateOf(value))
    if (await o.setIfVersion(HEAVY_KEY, result.next, version)) return result
    await pause(o, 0.02 + Math.random() * 0.1)
  }
  return null
}

/** Those of `pids` that still run; all of them when that cannot be told. */
async function aliveOf(o: TurnOps, pids: readonly number[]): Promise<Set<number>> {
  if (pids.length === 0) return new Set()
  const checked = await o.run(['sh', '-c', 'for p in "$@"; do kill -0 "$p" 2>/dev/null && echo "$p"; done; echo end', 'sh', ...pids.map(String)], 5000).catch(() => null)
  if (!checked || !checked.stdout.includes('end')) return new Set(pids)
  return new Set(checked.stdout.split('\n').map(Number).filter(Boolean))
}

/** A look at what the background commands use, when one is due. */
async function lookedAt(o: TurnOps, state: HeavyState, now: number): Promise<HeavyState> {
  if (!isUsageDue(state, now)) return state
  const ps = await o.run(['ps', '-axo', 'pid=,ppid=,time=,command='], 10_000).catch(() => null)
  return ps?.exitCode === 0 ? withUsage(state, processesOf(ps.stdout), now) : state
}

// Husky points Git at a folder of stubs, one per hook, that call the project's own hook when there is one. A hook
// that only uploads Git LFS files runs no suite. A folder named by a variable cannot be read here: its push waits.
const PUSH_HOOK = `for d in "$@"; do
  case "$d" in *'$'*) exit 0;; esac
  case "$d" in "~"*) d="$HOME\${d#?}";; esac
  cd "$d" 2>/dev/null || exit 1
done
hooks=$(git rev-parse --git-path hooks 2>/dev/null) || exit 1
case "$hooks" in */.husky/_|.husky/_) hooks="$hooks/..";; esac
[ -f "$hooks/pre-push" ] || exit 1
grep -vE '^[[:space:]]*(#|$)|git[- ]lfs' "$hooks/pre-push" | grep -q .`

/** True when a push from the folder these `cd` steps lead to runs a hook of the project. */
const isHookedPush = async (o: TurnOps, steps: readonly string[]) =>
  (await o.run(['sh', '-c', PUSH_HOOK, 'sh', await o.cwd(), ...steps], 5000).catch(() => null))?.exitCode === 0

/** The heavy command in a Bash command, if any. One that is not a push is told from its text alone. */
export async function heavyWorkOf(o: TurnOps, command: string): Promise<Heavy | null> {
  const { heavy, pushes } = workOf(command)
  if (heavy?.weight === 'wide') return heavy
  for (const steps of pushes) if (await isHookedPush(o, steps)) return { name: 'git push', weight: 'wide' }
  return heavy
}

export type Turn = { kind: 'run'; id?: string; waitedMs?: number } | { kind: 'handback'; text: string } | { kind: 'aborted' }

/**
 * A command that starts with this loop is a background task that waits by itself while its gate, a file, exists. Claude
 * writes the loop, told to by `takeTurn`: a hook that changed the command would change what its permissions were asked for.
 */
const GATE_PREFIX = '/tmp/claude-machine-locks-room-'
const gateLoopOf = (id: string) => `while [ -e ${GATE_PREFIX}${id} ]; do sleep 1; done;`
const GATED = new RegExp(`^\\s*while \\[ -e (${GATE_PREFIX}[\\w-]+) \\]; do sleep 1; done(?:;|\\s*&&|\\s*\\n)\\s*`)

/** The gate a command waits on and the command behind it. */
export const gatedOf = (command: string): { gate: string; command: string } | null => {
  const found = GATED.exec(command)
  return found ? { gate: found[1] as string, command: command.slice(found[0].length) } : null
}

/** The longest a background task may run: its time limit also counts its wait. */
const LONGEST_MS = 7_200_000
const gatedCallOf = (id: string) => `run the same command again with run_in_background true, timeout ${LONGEST_MS} (the wait counts against it) and this in front of it: ${gateLoopOf(id)}`

/** The gates this session waits for a turn to open. A reload of the mod empties it, and `resumeGates` fills it again. */
const held = new Set<string>()
/** The gates whose call was sent back once for its time limit: where the longest is not to be had, it runs as it is. */
const sentBack = new Set<string>()

/** Why a command may not wait behind the loop it starts with, or null. */
export async function gateProblemOf(o: TurnOps, gate: string, call: { run_in_background?: unknown; timeout?: unknown }): Promise<string | null> {
  const pid = await o.pid()
  if (held.has(gate) || !gate.startsWith(`${GATE_PREFIX}${pid}-`))
    return `machine-locks: not started, this waiting loop belongs to another command. To go on working while this one waits its turn, ${gatedCallOf(`${pid}-${await o.now()}-${++asked}`)}`
  if ((call.run_in_background === true && Number(call.timeout) >= LONGEST_MS) || sentBack.has(gate)) return null
  sentBack.add(gate)
  return `machine-locks: not started, its time limit could end it before its turn: ${gatedCallOf(gate.slice(GATE_PREFIX.length))}`
}

const gatesOf = async (o: TurnOps, start = '') => (await o.run(['sh', '-c', `ls -d ${GATE_PREFIX}${start}* 2>/dev/null; true`], 5000)).stdout.split('\n').filter(f => f.startsWith(GATE_PREFIX))

/**
 * Opens a gate whose Claude process is gone, since its command would wait forever. One at a time: nobody counts these
 * commands. The process says it, not the age of the file, which a Mac that slept makes old for every session at once.
 */
export async function openLostGate(o: TurnOps): Promise<void> {
  const pidOf = (gate: string) => Number.parseInt(gate.slice(GATE_PREFIX.length), 10)
  const gates = (await gatesOf(o)).filter(g => pidOf(g) > 0)
  const alive = await aliveOf(o, [...new Set(gates.map(pidOf))])
  const lost = gates.find(g => !alive.has(pidOf(g)))
  if (lost) await o.run(['rm', '-f', lost], 5000)
}

export type Ask = {
  heavy: Heavy
  command: string
  agent: string | undefined
  isAborted: () => boolean
  /** A background call is answered at once when there is no room, so that its agent goes on working. */
  isBackground?: boolean
  /** Set for a command that already waits behind its gate: it waits as long as it takes. */
  gate?: Gate
}

const textOf = (heavy: Heavy, ahead: number) => `${heavy.name} waits for room on this machine${ahead > 0 ? `, ${ahead} ahead` : ''}`

let asked = 0

/** What each waiting command of this session shows: the status line is one, and keeps the last that still waits. */
const statuses = new Map<string, string>()
function show(o: TurnOps, id: string, text: string | undefined): void {
  if (statuses.get(id) === text) return
  if (text === undefined) statuses.delete(id)
  else statuses.set(id, text)
  o.status([...statuses.values()].pop())
}

/** Waits until the machine has room for a heavy command; `isAborted` turns true when the person interrupts. */
export async function takeTurn(o: TurnOps, { heavy, command, agent, isAborted, isBackground, gate }: Ask): Promise<Turn> {
  if (capacityOf(heavyStateOf(await o.get(HEAVY_KEY))) === 0) return { kind: 'run' }
  const start = await o.now()
  const session = await o.id()
  const pid = await o.pid()
  const me: Waiting = {
    id: `${pid}-${start}-${++asked}`,
    pid,
    key: fingerprintOf([session, agent ?? '', command].join('\n')),
    session,
    name: (await o.cwd()).split('/').filter(Boolean).pop() ?? session.slice(0, 8),
    command: heavy.name,
    weight: heavy.weight,
    since: start,
    seenAt: start,
    ...(gate ? { gate } : {}),
  }
  return waitInLine(o, me, isAborted, isBackground)
}

async function waitInLine(o: TurnOps, me: Waiting, isAborted: () => boolean, isBackground = false): Promise<Turn> {
  const start = await o.now()
  const heavy: Heavy = { name: me.command, weight: me.weight }
  const { pid, gate } = me
  let workedAt = start
  let writtenAt = 0
  try {
    for (;;) {
      const isStopped = gate?.shell !== undefined && !(await aliveOf(o, [gate.shell])).has(gate.shell)
      if (isAborted() || isStopped) {
        await leave(o, me.id)
        return { kind: 'aborted' }
      }
      const now = await o.now()
      try {
        const state = heavyStateOf(await o.get(HEAVY_KEY))
        if (capacityOf(state) === 0) {
          await leave(o, me.id)
          return { kind: 'run', waitedMs: now - start }
        }
        let ahead = lineOf(state, now).findIndex(w => w.id === me.id)
        if (now - writtenAt >= SEEN_EVERY_MS || ahead <= 0) {
          const tried = await changeHeavy(o, async current => {
            const alive = (await aliveOf(o, [...current.running, ...current.waiting].map(e => e.pid))).add(pid)
            // Only the first in line measures the machine: the others would not start whatever it says.
            if (!isFirst(current, me, alive, now)) return tryStart(current, me, alive, null, now)
            return tryStart(await lookedAt(o, current, now), me, alive, await o.budget(), now)
          })
          if (tried?.isStarted) return { kind: 'run', id: me.id, waitedMs: now - start }
          if (tried) {
            writtenAt = now
            ahead = tried.ahead
            me.since = tried.next.waiting.find(w => w.id === me.id)?.since ?? me.since
          }
        }
        workedAt = now
        if (isBackground) {
          await stepOut(o, me.id, now)
          return { kind: 'handback', text: `machine-locks: not started, there is no room on this machine for "${heavy.name}" yet. To go on working while it waits its turn, ${gatedCallOf(me.id)}` }
        }
        show(o, me.id, textOf(heavy, Math.max(0, ahead)))
      } catch (error) {
        o.log(`machine-locks heavy: ${String(error)}`)
        if (now - workedAt > BROKEN_MS) return { kind: 'run', waitedMs: now - start }
      }
      if (now - start > HANDBACK_MS && !gate) {
        await stepOut(o, me.id, now)
        return { kind: 'handback', text: `machine-locks: this command has not run yet. The machine has been too busy for "${heavy.name}" for ${Math.round((now - start) / 60_000)} minutes. Run the same command again to go on waiting: it keeps its place in line. Do not split it or run it another way.` }
      }
      // An interruption rejects the wait under way. Any other failure leaves no way to wait, so the command runs.
      const isPaused = await pause(o, POLL_SECONDS).then(() => true, () => false)
      if (!isPaused && !isAborted()) {
        await leave(o, me.id)
        return { kind: 'run', waitedMs: now - start }
      }
    }
  } finally {
    show(o, me.id, undefined)
  }
}

const stepOut = (o: TurnOps, id: string, now: number) => changeHeavy(o, state => ({ next: steppedOut(state, id, now) })).catch(error => void o.log(`machine-locks heavy: ${String(error)}`))

/** Frees the place of a command that ended, or of a waiter that gave up. */
export async function leave(o: TurnOps, id: string): Promise<void> {
  for (let i = 0; i < 5; i++) {
    const done = await changeHeavy(o, state => ({ next: without(state, id) })).catch(error => void o.log(`machine-locks heavy: ${String(error)}`))
    if (done) return
    await pause(o, 1).catch(() => undefined)
  }
}

/** The shell of a background task: the process of this session that writes its output. Null once it ended, undefined where that cannot be told. */
async function shellOf(o: TurnOps, outputPath: string | undefined): Promise<number | null | undefined> {
  if (!outputPath) return undefined
  const script = 'command -v lsof >/dev/null || { echo none; exit; }; for p in $(lsof -t -- "$1" 2>/dev/null); do [ "$(ps -o ppid= -p "$p" | tr -d " ")" = "$2" ] && echo "$p"; done; echo end'
  const found = await o.run(['sh', '-c', script, 'sh', outputPath, String(await o.pid())], 20_000).catch(() => null)
  if (!found || !found.stdout.includes('end')) return undefined
  return Number(found.stdout.split('\n')[0]) || null
}

/** A command gone to the background keeps its place until its own shell ends; where that cannot be told, for COUNTED_MS. */
async function followBackground(o: TurnOps, id: string, outputPath: string | undefined): Promise<void> {
  const shell = await shellOf(o, outputPath)
  if (shell) await changeHeavy(o, state => ({ next: movedTo(state, id, shell) }))
  else if (shell === null) await leave(o, id)
}

type Background = { backgroundTaskId?: string; backgroundOutputPath?: string }
const backgroundOf = (ran: { result?: unknown } | undefined): Background | null => {
  const result = ran?.result as Background | null | undefined
  return typeof result === 'object' && result?.backgroundTaskId !== undefined ? result : null
}

/** A wait shorter than this goes unsaid. */
const TOLD_WAIT_MS = 15_000

/** The answer of a command that waited for its turn, with a line that tells Claude the wait from the command's own time. */
export function withWaitNote<R extends { deny?: string; context?: readonly string[] }>(ran: R, waitedMs = 0): R {
  if (waitedMs < TOLD_WAIT_MS || ran.deny !== undefined) return ran
  const note = `machine-locks: this command waited ${Math.round(waitedMs / 1000)} seconds for room on this machine before it started. That wait is not the command's own time, and splitting the command would not shorten it.`
  return { ...ran, context: [...(ran.context ?? []), note] }
}

/** Runs a command whose turn came, and frees its place once it ends. */
export async function runInPlace<R extends { result?: unknown }>(o: TurnOps, id: string, run: () => Promise<R>): Promise<R> {
  let background: Background | null = null
  try {
    const ran = await run()
    background = backgroundOf(ran)
    return ran
  } finally {
    await (background ? followBackground(o, id, background.backgroundOutputPath) : leave(o, id)).catch(error => o.log(`machine-locks heavy: ${String(error)}`))
  }
}

/** Opens a gate once `turn` came; answers the id of the place its command then holds. */
async function openAt(o: TurnOps, file: string, turn: Promise<Turn>): Promise<string | undefined> {
  const taken = await turn.catch((): Turn => ({ kind: 'run' }))
  await o.run(['rm', '-f', file], 5000).catch(() => null)
  held.delete(file)
  return taken.kind === 'run' ? taken.id : undefined
}

/** Starts a command that waits behind its gate, and opens the gate at its turn, after the call has answered if need be. */
export async function runGated<R extends { result?: unknown }>(o: TurnOps, file: string, ask: Omit<Ask, 'isAborted' | 'gate'>, run: () => Promise<R>): Promise<R> {
  const gate: Gate = { file }
  let isOver = false
  held.add(file)
  await o.run(['touch', file], 5000).catch(() => null)
  const turn = openAt(o, file, takeTurn(o, { ...ask, gate, isAborted: () => isOver }))
  let background: Background | null = null
  try {
    const ran = await run()
    background = backgroundOf(ran)
    return ran
  } finally {
    isOver = background === null
    const follow = async () => {
      const shell = background ? await shellOf(o, background.backgroundOutputPath) : null
      if (shell === null) isOver = true
      else if (shell !== undefined) gate.shell = shell
      const id = await turn
      if (id === undefined) return
      if (isOver) await leave(o, id)
      else if (shell) await changeHeavy(o, state => ({ next: movedTo(state, id, shell) }))
    }
    void follow().catch(error => o.log(`machine-locks heavy: ${String(error)}`))
  }
}

/**
 * Takes up the gates of this process that nobody waits for any more: a reload of the mod ends the waits it had under
 * way. One still in line goes on waiting; one that lost its place in line opens.
 */
export async function resumeGates(o: TurnOps): Promise<void> {
  const pid = await o.pid()
  const files = (await gatesOf(o, `${pid}-`)).filter(f => !held.has(f))
  if (files.length === 0) return
  const { waiting } = heavyStateOf(await o.get(HEAVY_KEY))
  for (const file of files) {
    if (held.has(file)) continue
    held.add(file)
    const me = waiting.find(w => w.gate?.file === file)
    const gate = { ...me?.gate, file }
    const turn = me ? waitInLine(o, { ...me, gate }, () => false) : Promise.resolve<Turn>({ kind: 'run' })
    void openAt(o, file, turn)
      .then(id => (id !== undefined && gate.shell ? changeHeavy(o, state => ({ next: movedTo(state, id, gate.shell as number) })) : null))
      .catch(error => o.log(`machine-locks heavy: ${String(error)}`))
  }
}

/** Sets how many wide commands run at once: 0 turns the line off, undefined is the default. */
export const setHeavyCapacity = (o: TurnOps, capacity: number | undefined) =>
  changeHeavy(o, ({ running, waiting }) => ({ next: { ...(capacity === undefined ? {} : { capacity }), running, waiting } }))

/** The line as `list` shows it, in a lock's shape. */
export async function heavyLockOf(o: TurnOps) {
  const state = heavyStateOf(await o.get(HEAVY_KEY))
  const alive = await aliveOf(o, state.running.map(r => r.pid))
  const shown = (e: { session: string; name: string; command: string; since: number }) => ({ session: e.session, name: e.name, label: e.command, since: e.since })
  return { capacity: capacityOf(state), holders: state.running.filter(r => alive.has(r.pid)).map(shown), queue: lineOf(state, await o.now()).map(shown) }
}
