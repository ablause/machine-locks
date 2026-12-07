import { workOf } from './commands'
import type { Heavy } from './commands'
import { capacityOf, fingerprintOf, HEAVY_KEY, heavyStateOf, isFirst, lineOf, movedTo, SEEN_EVERY_MS, steppedOut, tryStart, without } from './heavy'
import type { HeavyState, Waiting } from './heavy'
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

// Husky points Git at a folder of stubs, one per hook, that call the project's own hook when there is one. A hook
// that only uploads Git LFS files runs no suite.
const PUSH_HOOK = `for d in "$@"; do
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

export type Turn = { kind: 'run'; id?: string } | { kind: 'handback'; text: string } | { kind: 'aborted' }

const textOf = (heavy: Heavy, ahead: number) => `${heavy.name} waits for room on this machine${ahead > 0 ? `, ${ahead} ahead` : ''}`

let asked = 0

/** Waits until the machine has room for `heavy`; `isAborted` turns true when the person interrupts. */
export async function takeTurn(o: TurnOps, heavy: Heavy, command: string, agent: string | undefined, isAborted: () => boolean): Promise<Turn> {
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
  }
  let workedAt = start
  let writtenAt = 0
  let shown: string | undefined
  try {
    for (;;) {
      if (isAborted()) {
        await leave(o, me.id)
        return { kind: 'aborted' }
      }
      const now = await o.now()
      try {
        const state = heavyStateOf(await o.get(HEAVY_KEY))
        if (capacityOf(state) === 0) {
          await leave(o, me.id)
          return { kind: 'run' }
        }
        let ahead = lineOf(state, now).findIndex(w => w.id === me.id)
        if (now - writtenAt >= SEEN_EVERY_MS || ahead <= 0) {
          const tried = await changeHeavy(o, async current => {
            const alive = (await aliveOf(o, [...current.running, ...current.waiting].map(e => e.pid))).add(pid)
            // Only the first in line measures the machine: the others would not start whatever it says.
            const budget = isFirst(current, me, alive, now) ? await o.budget() : null
            return tryStart(current, me, alive, budget, now)
          })
          if (tried?.isStarted) return { kind: 'run', id: me.id }
          if (tried) {
            writtenAt = now
            ahead = tried.ahead
            me.since = tried.next.waiting.find(w => w.id === me.id)?.since ?? me.since
          }
        }
        workedAt = now
        const text = textOf(heavy, Math.max(0, ahead))
        if (text !== shown) o.status((shown = text))
      } catch (error) {
        o.log(`machine-locks heavy: ${String(error)}`)
        if (now - workedAt > BROKEN_MS) return { kind: 'run' }
      }
      if (now - start > HANDBACK_MS) {
        await changeHeavy(o, state => ({ next: steppedOut(state, me.id, now) })).catch(error => o.log(`machine-locks heavy: ${String(error)}`))
        return { kind: 'handback', text: `machine-locks: this command has not run yet. The machine has been too busy for "${heavy.name}" for ${Math.round((now - start) / 60_000)} minutes. Run the same command again to go on waiting: it keeps its place in line. Do not split it or run it another way.` }
      }
      // An interruption rejects the wait under way. Any other failure leaves no way to wait, so the command runs.
      const isPaused = await pause(o, POLL_SECONDS).then(() => true, () => false)
      if (!isPaused && !isAborted()) {
        await leave(o, me.id)
        return { kind: 'run' }
      }
    }
  } finally {
    if (shown !== undefined) o.status(undefined)
  }
}

/** Frees the place of a command that ended, or of a waiter that gave up. */
export async function leave(o: TurnOps, id: string): Promise<void> {
  for (let i = 0; i < 5; i++) {
    const done = await changeHeavy(o, state => ({ next: without(state, id) })).catch(error => void o.log(`machine-locks heavy: ${String(error)}`))
    if (done) return
    await pause(o, 1).catch(() => undefined)
  }
}

/**
 * A command gone to the background keeps its place until its own shell ends: the process of this session that writes
 * the task's output. With none, the command is over; where `lsof` is missing, its place is freed after COUNTED_MS.
 */
export async function followBackground(o: TurnOps, id: string, outputPath: string | undefined): Promise<void> {
  if (!outputPath) return
  const pid = await o.pid()
  const script = 'command -v lsof >/dev/null || { echo none; exit; }; for p in $(lsof -t -- "$1" 2>/dev/null); do [ "$(ps -o ppid= -p "$p" | tr -d " ")" = "$2" ] && echo "$p"; done; echo end'
  const found = await o.run(['sh', '-c', script, 'sh', outputPath, String(pid)], 20_000).catch(() => null)
  if (!found || !found.stdout.includes('end')) return
  const shell = Number(found.stdout.split('\n')[0])
  if (shell) await changeHeavy(o, state => ({ next: movedTo(state, id, shell) }))
  else await leave(o, id)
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
