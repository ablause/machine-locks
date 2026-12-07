import type { Weight } from './commands'
import { MEMORY_FLOOR } from './table'
import type { Budget } from './table'

/** The `$.store` key of the heavy commands running and waiting, apart from the locks so that neither line can block the other. */
export const HEAVY_KEY = 'heavy'

/** The name the tool shows and sets the heavy commands' line under. */
export const HEAVY_RESOURCE = 'heavy-commands'

/** A command that runs or waits, for as long as `pid` lives: the Claude process, then the command's own shell once in the background. */
export type Running = { id: string; pid: number; session: string; name: string; command: string; weight: Weight; since: number; isShell?: true; usage?: Usage }
/** The CPU seconds each process of a background command had used at `at`, and since when the command has used next to none. */
export type Usage = { at: number; quietSince: number; seconds: Record<string, number> }
/** A command in line. Its hook refreshes `seenAt`; `key` is the same for the same command of the same loop. */
export type Waiting = Running & { key: string; seenAt: number; gate?: Gate }
/** The file a background task waits on, and the task's shell once known. */
export type Gate = { file: string; shell?: number }
export type HeavyState = { capacity?: number; running: Running[]; waiting: Waiting[] }

/** The wide commands that run at once, each counted as that share of the machine. */
export const DEFAULT_CAPACITY = 2
const NARROW_SHARE = 1 / 6
/** The load aimed for, per core: above it every command slows the others down. */
const LOAD_PER_CORE = 1.5
const MEMORY_MB: Record<Weight, number> = { wide: 3072, narrow: 1536 }
/** A command started this recently is not in the load average yet: its whole share is counted on top. */
export const WARMING_MS = 90_000
/** With no heavy command running, the first in line waits at most this long for a busy machine. */
export const ALONE_WAIT_MS = 60_000
/** A command older than this no longer takes a place, since the load shows it: one that hangs never blocks the line. */
export const COUNTED_MS = 15 * 60_000
/** How often the first in line looks at what the background commands use. */
export const USAGE_EVERY_MS = 15_000
/** A background command this long without work has done its heavy part: what is left is a server or a watcher. */
export const QUIET_MS = 60_000
/** Under this many cores a command does no work: an idle dev server uses a few hundredths of one. */
const QUIET_CORES = 0.2

/** A waiter of a live session not seen for this long has lost its hook, and is passed. */
export const UNSEEN_MS = 30_000
/** How long a waiter that left may come back to its place. */
export const PLACE_KEPT_MS = 10 * 60_000
/** How often a waiter that only waits writes that it still does. */
export const SEEN_EVERY_MS = 10_000

export const heavyStateOf = (stored: unknown): HeavyState => {
  const { capacity, running = [], waiting = [] } = (stored ?? {}) as Partial<HeavyState>
  return { ...(capacity === undefined ? {} : { capacity }), running, waiting }
}

export const capacityOf = (state: HeavyState) => state.capacity ?? DEFAULT_CAPACITY

const sum = (values: readonly number[]) => values.reduce((total, v) => total + v, 0)

/** The waiters whose hook still runs, in the order they asked. */
export const lineOf = (state: HeavyState, now: number): Waiting[] =>
  state.waiting.filter(w => now - w.seenAt < UNSEEN_MS).sort((x, y) => x.since - y.since || (x.id < y.id ? -1 : 1))

/** The state with `me` in line, seen now; the same command asked again takes back the place it left. */
function joined(state: HeavyState, me: Waiting, now: number): HeavyState {
  const kept = state.waiting.filter(w => now - w.seenAt < PLACE_KEPT_MS)
  const own = kept.find(w => w.id === me.id) ?? kept.find(w => w.key === me.key && now - w.seenAt >= UNSEEN_MS)
  return { ...state, waiting: [...kept.filter(w => w !== own && w.id !== me.id), { ...me, since: own ? Math.min(own.since, me.since) : me.since, seenAt: now }] }
}

/** True when nobody whose process still runs is ahead of `me`, in line or about to join it. */
export const isFirst = (state: HeavyState, me: Waiting, alive: ReadonlySet<number>, now: number) =>
  lineOf(joined({ ...state, waiting: state.waiting.filter(w => alive.has(w.pid)) }, me, now), now)[0]?.id === me.id

/** Whether a command of `weight` that has waited `waitedMs` fits beside the ones running. Without a measure, only the shares count. */
function hasRoom(running: readonly Running[], capacity: number, weight: Weight, budget: Budget | null, waitedMs: number, now: number): boolean {
  const shareOf = (w: Weight) => (w === 'wide' ? 1 / capacity : Math.min(NARROW_SHARE, 1 / capacity))
  const counted = running.filter(r => now - r.since < COUNTED_MS)
  if (counted.length === 0 && waitedMs >= ALONE_WAIT_MS) return true
  if (sum(counted.map(r => shareOf(r.weight))) + shareOf(weight) > 1.001) return false
  if (!budget) return true
  const warming = counted.filter(r => now - r.since < WARMING_MS)
  const limit = budget.cores * LOAD_PER_CORE
  // Alone, a command wider than what is left of a busy machine still runs: only an overloaded one makes it wait.
  if (counted.length === 0) return budget.load <= limit && budget.freeMb >= budget.totalMb * MEMORY_FLOOR
  const load = budget.load + budget.cores * (sum(warming.map(r => shareOf(r.weight))) + shareOf(weight))
  const memory = budget.freeMb - sum(warming.map(r => MEMORY_MB[r.weight])) - MEMORY_MB[weight]
  return load <= limit && memory >= budget.totalMb * MEMORY_FLOOR
}

/**
 * One try of `me` to start: it runs when it is first in line and the machine has room, else it is in line. `alive`
 * holds the processes that still run; a command whose process ended loses its place here, running or in line.
 */
export function tryStart(state: HeavyState, me: Waiting, alive: ReadonlySet<number>, budget: Budget | null, now: number): { next: HeavyState; isStarted: boolean; ahead: number } {
  // Waited for twice, across a reload of the mod: it has its place.
  if (state.running.some(r => r.id === me.id)) return { next: state, isStarted: true, ahead: 0 }
  const swept = joined({ ...state, running: state.running.filter(r => alive.has(r.pid)), waiting: state.waiting.filter(w => alive.has(w.pid)) }, me, now)
  const line = lineOf(swept, now)
  const ahead = line.findIndex(w => w.id === me.id)
  const own = line[ahead] as Waiting
  if (ahead > 0 || !hasRoom(swept.running, capacityOf(state), me.weight, budget, now - own.since, now)) return { next: swept, isStarted: false, ahead }
  const { key: _key, seenAt: _seenAt, gate: _gate, ...entry } = own
  return { next: { ...swept, running: [...swept.running, { ...entry, since: now }], waiting: swept.waiting.filter(w => w.id !== me.id) }, isStarted: true, ahead: 0 }
}

export const without = (state: HeavyState, id: string): HeavyState => ({ ...state, running: state.running.filter(r => r.id !== id), waiting: state.waiting.filter(w => w.id !== id) })

/** A waiter handed back to Claude: passed from now on, its place kept for the same command. */
export const steppedOut = (state: HeavyState, id: string, now: number): HeavyState => ({ ...state, waiting: state.waiting.map(w => (w.id === id ? { ...w, seenAt: now - UNSEEN_MS } : w)) })

export const movedTo = (state: HeavyState, id: string, pid: number): HeavyState => ({ ...state, running: state.running.map(r => (r.id === id ? { ...r, pid, isShell: true } : r)) })

export type Process = { pid: number; parent: number; seconds: number; program: string; isRelay: boolean }

/** Programs that wait while a process elsewhere builds for them: quiet, they are still at work. They exit with their build. */
const RELAYS = new Set(['xcodebuild', 'docker', 'podman', 'nerdctl', 'bazel', 'mvnd'])

/** Java's own path may hold a space, so the whole line is read. */
const GRADLE_CLIENT = /(?:^|\/)java\s.*(?:GradleWrapperMain|gradle-wrapper\.jar|launcher\.GradleMain)/

/** `ps -axo pid=,ppid=,time=,command=`, its times as `[[days-]hours:]minutes:seconds`. */
export const processesOf = (ps: string): Process[] =>
  ps.split('\n').flatMap(line => {
    const row = /^\s*(\d+)\s+(\d+)\s+(?:(\d+)-)?([\d:.]+)\s+(\S+)(.*)$/.exec(line)
    if (!row) return []
    const [, pid, parent, days = '0', time = '', head = '', args = ''] = row
    const program = head.slice(head.lastIndexOf('/') + 1)
    const seconds = time.split(':').reduce((total, part) => total * 60 + Number(part), 0) + Number(days) * 86_400
    return [{ pid: Number(pid), parent: Number(parent), seconds, program, isRelay: RELAYS.has(program) || GRADLE_CLIENT.test(`${head}${args}`) }]
  })

function treeOf(root: number, processes: readonly Process[]): Process[] {
  const children = new Map<number, Process[]>()
  for (const p of processes) children.set(p.parent, [...(children.get(p.parent) ?? []), p])
  const tree = processes.filter(p => p.pid === root)
  for (let i = 0; i < tree.length; i++) tree.push(...(children.get((tree[i] as Process).pid) ?? []))
  return tree
}

/** True when a background command has not been looked at for USAGE_EVERY_MS. */
export const isUsageDue = (state: HeavyState, now: number) => state.running.some(r => r.isShell && now - (r.usage?.at ?? 0) >= USAGE_EVERY_MS)

/**
 * The state after a look at what each background command uses, the ones quiet for QUIET_MS taken out: a build that
 * left its dev server open gives its place back. A command in the foreground shares its process with its session, so
 * it cannot be told apart, and keeps its place.
 */
export function withUsage(state: HeavyState, processes: readonly Process[], now: number): HeavyState {
  const running = state.running.flatMap(r => {
    if (!r.isShell || now - (r.usage?.at ?? 0) < USAGE_EVERY_MS) return [r]
    const tree = treeOf(r.pid, processes)
    const before = r.usage
    const used = tree.reduce((total, p) => total + p.seconds - (before?.seconds[p.pid] ?? 0), 0)
    // A process that was not there at the last look is work too: short-lived compilers, or a loop that waits before its suite.
    const isSettled = before !== undefined && tree.every(p => p.pid in before.seconds)
    // After a gap nobody looked in, short-lived processes went unseen: the count starts again.
    const isQuiet = isSettled && now - before.at < QUIET_MS && tree.length > 0 && !tree.some(p => p.isRelay) && used < (QUIET_CORES * (now - before.at)) / 1000
    const quietSince = isQuiet ? before.quietSince : now
    if (now - quietSince >= QUIET_MS) return []
    return [{ ...r, usage: { at: now, quietSince, seconds: Object.fromEntries(tree.map(p => [p.pid, p.seconds])) } }]
  })
  return { ...state, running }
}

/** A short fingerprint: the store keeps no command text, which can carry a secret. */
export const fingerprintOf = (text: string): string => {
  let hash = 5381
  for (let i = 0; i < text.length; i++) hash = (hash * 33 + text.charCodeAt(i)) % 4_294_967_291
  return hash.toString(36)
}
