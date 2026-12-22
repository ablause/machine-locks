import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import type { MachineLocks, MachineLocksGuard as Guard, MachineLocksHold as Hold, MachineLocksHolder as Holder, MachineLocksRelease as Release, MachineLocksTable as Locks } from '../types'
import { acquireIn, admitIn, budgetOf, builtInLockOf, resourceNameOf, withBuiltIns, linuxBudgetOf, budgetQueueOf, deadHoldersOf, defineIn, guardVerdictOf, historyStatsOf, historyWith, liveSessionsOf, LOCKS_KEY, longHeldOf, nameOf, releaseIn, removeIn, roomOf } from './table'
import type { AgentRow, Budget } from './table'
import { HEAVY_RESOURCE } from './heavy'
import { gatedOf, gateProblemOf, heavyLockOf, heavyWorkOf, openLostGate, resumeGates, runGated, runInPlace, setHeavyCapacity, takeTurn, withWaitNote } from './turn'
import type { TurnOps } from './turn'
import { bandModelOf } from './band'
import { stackBands } from './bands'
import type { BandModel, BandView, Slot } from './band'

const bandView = atom({ plugin: 'machine-locks', key: 'band' } as const, null as BandView | null)

type Run = { exitCode: number; stdout: string }
type RenderEvent = Parameters<EngineInterface['ui']['resolve']>[0]

/**
 * What the lock code needs of `$`, built from a hook's or from the one `engine.create` returns: the engine
 * takes `$` only as `$.noun.event(...)` at the call site, so that one is never handed to a function.
 */
type Ops = {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: unknown) => Promise<void>
  now: () => Promise<number>
  sleep: (ms: number) => Promise<void>
  id: () => Promise<string>
  cwd: () => Promise<string>
  run: (argv: string[], timeoutMs: number) => Promise<Run>
  send: (sessionId: string, text: string) => Promise<boolean>
  /** Reaches one subagent of this session, which a message to the session itself would not. */
  sendAgent: (agentId: string, text: string) => Promise<boolean>
  submit: (text: string) => Promise<unknown>
  log: (text: string) => void
  /** Set inside a tool.call hook, where a prompt.submit would wait on the very turn the hook holds: grants to this session land here and go out in the tool's answer. */
  ownGrants?: string[]
  /** The subagent loop the tool call runs in, absent on the main loop: workers of one session are told apart by it. */
  agent?: string
}

const opsOf = ($: EngineInterface): Ops => ({
  get: key => $.store.get(key),
  set: (key, value) => $.store.set(key, value),
  now: () => $.clock.now(),
  sleep: ms => $.clock.sleep(ms),
  id: () => $.session.id(),
  cwd: () => $.session.cwd(),
  run: (argv, timeoutMs) => $.process.run(argv, { timeoutMs }),
  send: async (sessionId, text) => (await $.session.send({ to: { sessionId }, text })).isDelivered,
  sendAgent: async (agentId, text) => (await $.session.send({ to: { agentId }, text })).isDelivered,
  submit: text => $.prompt.submit({ text }),
  log: text => $.ui.log(text, { to: 'debug' }),
})

const turnOpsOf = ($: EngineInterface): TurnOps => {
  const o = opsOf($)
  return {
    ...o,
    getVersioned: key => $.store.get(key, { isVersioned: true }),
    setIfVersion: async (key, value, version) => (await $.store.set(key, value, { ifVersion: version })).isSet,
    pid: async () => Number((await $.process.hookEnv()).CLAUDE_PID),
    budget: () => machineBudget(o),
    status: text => $.ui.status(text),
  }
}

const TOOL = 'locks'
const TOOL_ID = 'mcp__machine-locks__locks'
const SWEEP_MS = 3 * 60_000
const SWEEP_KEY = 'sweepAt'
/** How often a waiter on the machine's budget is checked again: memory frees as a device shuts down, not at its release. */
const ADMIT_MS = 30_000
const ADMIT_KEY = 'admitAt'
const ALERTED_KEY = 'alerted'
const HISTORY_KEY = 'history'

const DESCRIPTION = `Exclusive resources shared by every Claude session on this machine (a simulator or device, a local database, fixed ports, build capacity), so two sessions never use one at once.
Ready without a define: "ios-simulator" and "android-emulator" (one session at a time, Bash refuses their boot commands without a slot) and "port:<number>" for any fixed port, such as "port:8081" for Metro (one session at a time). Acquire one before booting or driving the device, or before starting a server on that port, and release it when done.
Actions: "list" (every resource with its capacity, holders and queue); "history" (per resource, how often a slot was queued for and how long slots waited and were held: what to size a capacity or memoryGb on); "define" (resource, capacity; add memoryGb and/or cores, what one slot uses, and the resource draws on the machine's memory and cores, shared with every other resource defined so, capacity becoming its own max; add guard to have Bash refuse the commands that need a slot of it, or that act on every session's instance at once); "acquire" (resource, label: answers granted, or queued with how many are ahead; when queued, do not touch the resource and end your turn on "Waiting on <resource> for <label>": a GRANTED <resource> message wakes you once a slot frees); "release" (resource, label: frees your slot as soon as you are done, and the next session in line is told); "remove" (resource, refused while another session holds or waits on it).
"label" says what the slot is for, such as a task id; a second slot of the same resource takes another label (T2#2). Every slot of this session is freed when it exits.
Test suites, typechecks, builds and a git push that runs them need no acquire: Bash holds each one back until the machine has room, then runs it. Only when the user asks, change that for the whole machine with "define" on "heavy-commands": capacity is how many suites or builds run at once (2 by default), 0 turns it off, and "remove" goes back to the default.`

async function loadLocks(o: Ops): Promise<Locks> {
  return ((await o.get(LOCKS_KEY)) as Locks | undefined) ?? {}
}

/** A `mkdir` either creates the folder or fails, atomically: the claim every session of the machine takes before changing the table. */
const MUTEX_DIR = '/tmp/claude-machine-locks.mutex'
/** A change holds the mutex for milliseconds: one older than this was left by a session killed mid-change. */
const MUTEX_STALE_MS = 10_000
const MUTEX_WAIT_MS = 5_000

const runOrNull = (o: Ops, argv: string[]) => o.run(argv, 2000).catch(() => null)

async function isMutexStale(o: Ops): Promise<boolean> {
  // BSD stat first, GNU stat when it fails.
  let stat = await runOrNull(o, ['stat', '-f', '%m', MUTEX_DIR])
  if (!stat || stat.exitCode !== 0 || !/^\d+$/.test(stat.stdout.trim())) stat = await runOrNull(o, ['stat', '-c', '%Y', MUTEX_DIR])
  if (!stat || stat.exitCode !== 0) return false
  return (await o.now()) - Number(stat.stdout.trim()) * 1000 > MUTEX_STALE_MS
}

/** Runs `body` holding the machine's mutex; a mutex that cannot be taken never blocks the lock, it is only logged. */
async function withMutex<T>(o: Ops, body: () => Promise<T>): Promise<T> {
  const start = await o.now()
  let isHeld = false
  for (;;) {
    const made = await runOrNull(o, ['mkdir', MUTEX_DIR])
    if (!made) break
    if (made.exitCode === 0) {
      isHeld = true
      break
    }
    if ((await o.now()) - start > MUTEX_WAIT_MS) break
    if (await isMutexStale(o)) await runOrNull(o, ['rmdir', MUTEX_DIR])
    else await o.sleep(20)
  }
  if (!isHeld) o.log(`machine-locks: ${MUTEX_DIR} not taken, the table changes without it`)
  try {
    return await body()
  } finally {
    if (isHeld) await runOrNull(o, ['rmdir', MUTEX_DIR])
  }
}

// `$.store` has no compare-and-set across processes: without the mutex, two sessions that acquire at once both
// read the same table and the last write drops the other's slot, which then believes it holds one.
async function changeLocks<T extends { next: Locks }>(o: Ops, change: (all: Locks) => T): Promise<T> {
  return withMutex(o, async () => {
    const result = change(await loadLocks(o))
    await o.set(LOCKS_KEY, result.next)
    return result
  })
}

async function agentRows(o: Ops): Promise<AgentRow[] | null> {
  const listed = await o.run(['claude', 'agents', '--json', '--all'], 15_000).catch(() => null)
  if (!listed || listed.exitCode !== 0) return null
  try {
    return JSON.parse(listed.stdout) as AgentRow[]
  } catch {
    return null
  }
}

let ownName: { id: string; name: string } | null = null

/** This session's name as `claude agents` lists it, else its folder's: what another session's board shows for its slots. */
async function selfName(o: Ops): Promise<string> {
  const id = await o.id()
  if (ownName?.id === id) return ownName.name
  const listed = (await agentRows(o))?.find(r => r.sessionId === id)?.name
  ownName = { id, name: listed || (await o.cwd()).split('/').filter(Boolean).pop() || id.slice(0, 8) }
  return ownName.name
}

const grantText = (resource: string, h: Holder) =>
  `GRANTED ${resource}${h.label ? ` ${h.label}` : ''}: the slot you queued for is yours now. Release it through ${TOOL_ID} as soon as you are done with it.`

/**
 * Tells the holder it now has the slot; false when it cannot be reached. A slot taken from a subagent
 * loop belongs to that loop: only its own session can message it, and another session's grant reaches
 * the session, whose main loop passes it on by its label.
 */
async function notify(o: Ops, resource: string, h: Holder): Promise<boolean> {
  const text = grantText(resource, h)
  try {
    if (h.session !== (await o.id())) return await o.send(h.session, text)
    if ((h.agent ?? '') === (o.agent ?? '')) {
      if (o.ownGrants) o.ownGrants.push(text)
      else await o.submit(`[machine-locks] ${text}`)
      return true
    }
    if (h.agent) return await o.sendAgent(h.agent, text)
    await o.submit(`[machine-locks] ${text}`)
    return true
  } catch {
    return false
  }
}

/** Tells each promoted session; one that cannot be reached is gone, so its slot goes on to the next in line. */
async function grant(o: Ops, resource: string, promoted: Holder[]): Promise<Holder[]> {
  const granted: Holder[] = []
  const pending = [...promoted]
  while (pending.length > 0) {
    const h = pending.shift() as Holder
    if (await notify(o, resource, h)) {
      granted.push(h)
      continue
    }
    o.log(`machine-locks: GRANTED ${resource} did not reach ${nameOf(h)}, its slot goes to the next in line`)
    const now = await o.now()
    pending.push(...(await changeLocks(o, all => releaseIn(all, resource, { session: h.session, label: h.label ?? '' }, now))).promoted)
  }
  return granted
}

const loadHistory = async (o: Ops) => ((await o.get(HISTORY_KEY)) as Hold[] | undefined) ?? []

async function record(o: Ops, holds: Hold[]): Promise<void> {
  if (holds.length === 0) return
  await withMutex(o, async () => o.set(HISTORY_KEY, historyWith(await loadHistory(o), holds))).catch(error => o.log(`machine-locks history: ${String(error)}`))
}

async function release(o: Ops, resource: string, slot: { session: string; label?: string }): Promise<Release[]> {
  const now = await o.now()
  const { released, promoted, holds } = await changeLocks(o, all => releaseIn(all, resource, slot, now))
  await record(o, holds)
  if (released.length === 0) return []
  return [{ resource, released, granted: [...(await grant(o, resource, promoted)), ...(await admit(o))] }]
}

/** Grants every budgeted waiter the machine has room for now, across resources, and tells each. */
async function admit(o: Ops, self?: Holder): Promise<Holder[]> {
  if (budgetQueueOf(await loadLocks(o)).length === 0) return []
  const budget = await machineBudget(o)
  const now = await o.now()
  const { promoted } = await changeLocks(o, all => admitIn(all, budget ? roomOf(all, budget, now) : null, now))
  const granted: Holder[] = []
  let isLost = false
  for (const { resource, holder } of promoted) {
    if (self && holder.session === self.session && (holder.label ?? '') === (self.label ?? '')) continue
    const told = await grant(o, resource, [holder])
    granted.push(...told)
    if (told.length === 0) isLost = true
  }
  // A grant that reached nobody freed its slot without promoting anyone: the machine's room goes to the next in line.
  return isLost ? [...granted, ...(await admit(o, self))] : granted
}

async function releaseSession(o: Ops, session: string): Promise<Release[]> {
  const all = await loadLocks(o)
  const held = Object.entries(all).filter(([, l]) => [...l.holders, ...l.queue].some(h => h.session === session))
  // One after the other: each release rewrites the whole table.
  const done: Release[] = []
  for (const [resource] of held) done.push(...(await release(o, resource, { session })))
  return done
}

const apiOf = (o: Ops): MachineLocks => ({
  list: async () => withBuiltIns(await loadLocks(o)),
  release: (resource, session, label) => release(o, resourceNameOf(resource), label === undefined ? { session } : { session, label }),
  releaseSession: session => releaseSession(o, session),
})

async function machineBudget(o: Ops): Promise<Budget | null> {
  const sys = await runOrNull(o, ['sysctl', '-n', 'vm.loadavg', 'hw.ncpu', 'hw.memsize'])
  const pressure = await runOrNull(o, ['memory_pressure', '-Q'])
  if (sys?.exitCode === 0 && pressure?.exitCode === 0) return budgetOf(sys.stdout, pressure.stdout)
  const [loadavg, nproc, meminfo] = await Promise.all([runOrNull(o, ['cat', '/proc/loadavg']), runOrNull(o, ['nproc']), runOrNull(o, ['cat', '/proc/meminfo'])])
  if (loadavg?.exitCode !== 0 || nproc?.exitCode !== 0 || meminfo?.exitCode !== 0) return null
  return linuxBudgetOf(loadavg.stdout, nproc.stdout, meminfo.stdout)
}

/** A holder whose session is gone never releases: its slot is freed here, and goes to the next in line. */
async function freeDead(o: Ops): Promise<void> {
  const all = await loadLocks(o)
  if (!Object.values(all).some(l => l.holders.length > 0)) return
  const rows = await agentRows(o)
  if (!rows) return
  for (const { resource, holder } of deadHoldersOf(all, rows)) {
    o.log(`machine-locks: ${nameOf(holder)} is gone, its ${resource} slot is released`)
    await release(o, resource, { session: holder.session, label: holder.label ?? '' })
  }
}

async function alertLongHolds(o: Ops, now: number): Promise<void> {
  const session = await o.id()
  const all = await loadLocks(o)
  const alerted = ((await o.get(ALERTED_KEY)) as Record<string, number> | undefined) ?? {}
  const found = longHeldOf(all, session, now, alerted)
  if (found.length === 0) return
  // Keys of holds that ended are dropped, so the record never outgrows the table.
  const current = new Set(Object.entries(all).flatMap(([r, l]) => l.holders.map(h => `${r}:${h.session}:${h.label ?? ''}:${h.since}`)))
  const kept = Object.fromEntries(Object.entries(alerted).filter(([k]) => current.has(k)))
  await o.set(ALERTED_KEY, { ...kept, ...Object.fromEntries(found.map(f => [f.key, now])) })
  void o.submit(
    `[machine-locks] This session has held a shared machine slot for long:\n${found.map(f => f.line).join('\n')}\nRelease each one you no longer use through ${TOOL_ID}; when a job still runs under it, keep the slot while the job makes progress, and stop the job only if it is stuck.`,
  )
}

/** True for the one session that gets there first in this period: each machine-wide check runs once, not once per session. */
async function isDue(o: Ops, key: string, periodMs: number, now: number): Promise<boolean> {
  if (now - Number((await o.get(key)) ?? 0) < periodMs - periodMs / 10) return false
  await o.set(key, now)
  return true
}

/** Measures the machine only when the band will draw it: a session with nothing held, queued or waited on spawns nothing. */
async function refreshBand($: EngineInterface, o: Ops): Promise<void> {
  const locks = await loadLocks(o)
  const session = await o.id()
  const isInvolved = Object.values(locks).some(l => [...l.holders, ...l.queue].some(h => h.session === session)) || budgetQueueOf(locks).length > 0
  const budget = isInvolved && Object.values(locks).some(l => l.scale) ? await machineBudget(o) : null
  const now = await o.now()
  await update($, bandView, () => ({ session, at: now, locks, room: budget ? roomOf(locks, budget, now) : null, totalMb: budget?.totalMb ?? null }))
}

async function sweep(o: Ops, turns: TurnOps): Promise<void> {
  const now = await o.now()
  await alertLongHolds(o, now)
  if (await isDue(o, ADMIT_KEY, ADMIT_MS, now)) {
    await openLostGate(turns).catch(error => o.log(`machine-locks heavy: ${String(error)}`))
    await admit(o)
  }
  if (await isDue(o, SWEEP_KEY, SWEEP_MS, now)) await freeDead(o)
}

const answer = (text: string) => ({ result: text }) as never

/** A subagent loop and every loop above it: a worker holds the slot its own verification subagent uses. */
async function lineageOf($: EngineInterface, agentId: string): Promise<string[]> {
  const parents = new Map((await $.agent.list().catch(() => [])).map(a => [a.id, a.parentId] as const))
  const lineage = [agentId]
  for (let id = parents.get(agentId); id !== undefined && lineage.length < 8; id = parents.get(id)) lineage.push(id)
  return lineage
}

type Input = { action?: string; resource?: string; capacity?: number; memoryGb?: number; cores?: number; label?: string; holder?: string; guard?: Guard }

async function define(o: Ops, resource: string, input: Input): Promise<string> {
  const capacity = Math.max(1, Math.floor(input.capacity ?? 1))
  const now = await o.now()
  const isBudgeted = (input.memoryGb ?? 0) > 0 || (input.cores ?? 0) > 0
  const scale = isBudgeted ? { max: capacity, ...(input.memoryGb ? { memoryMb: Math.round(input.memoryGb * 1024) } : {}), ...(input.cores ? { cores: input.cores } : {}) } : null
  const { promoted } = await changeLocks(o, all => defineIn(all, resource, capacity, now, scale, input.guard))
  const granted = [...(await grant(o, resource, promoted)), ...(await admit(o))]
  const cost = [input.memoryGb ? `${input.memoryGb} GB` : '', input.cores ? `${input.cores} cores` : ''].filter(Boolean).join(' and ')
  const sizing = isBudgeted ? `, up to ${capacity} slots of ${cost} each, granted from the machine's memory and cores shared with every budgeted resource` : `, capacity ${capacity}`
  return `${resource} defined${sizing}${granted.length ? `, granted to ${granted.map(nameOf).join(', ')}` : ''}`
}

async function acquire(o: Ops, resource: string, label: string): Promise<string> {
  const holder: Holder = { session: await o.id(), name: await selfName(o), ...(label ? { label } : {}), ...(o.agent ? { agent: o.agent } : {}), since: await o.now() }
  const queued = await changeLocks(o, all => acquireIn(all, resource, holder))
  let { outcome, ahead } = queued
  if (outcome === 'queued' && queued.next[resource]?.scale) {
    await admit(o, holder)
    const lock = (await loadLocks(o))[resource]
    if (lock?.holders.some(h => h.session === holder.session && (h.label ?? '') === label)) outcome = 'granted'
    else ahead = budgetQueueOf(await loadLocks(o)).findIndex(w => w.holder.session === holder.session && (w.holder.label ?? '') === label)
  }
  if (outcome === 'unknown') return `${resource} is not defined: "list" shows the resources, "define" adds one`
  if (outcome === 'granted') return `${resource} granted: it is yours until you release it`
  return `${resource} queued, ${ahead} ahead: do not use it yet, end your turn on "Waiting on ${resource}${label ? ` for ${label}` : ''}"; a GRANTED ${resource} message wakes you`
}

/** Another session's slot is freed only once that session is gone: a live one is asked to release it itself. */
async function releaseFor(o: Ops, resource: string, input: Input): Promise<string> {
  const lock = (await loadLocks(o))[resource] ?? builtInLockOf(resource)
  if (!lock) return `${resource} is not defined`
  const own = await o.id()
  const target = input.holder
    ? [...lock.holders, ...lock.queue].find(h => h.session === input.holder || h.name === input.holder)?.session
    : own
  if (!target) return `${input.holder} holds no slot of ${resource}`
  if (target !== own) {
    const rows = await agentRows(o)
    if (rows === null || liveSessionsOf(rows).has(target)) return `${input.holder} is still running: ask it to release ${resource}; nothing released`
  }
  const done = await release(o, resource, input.label ? { session: target, label: input.label } : { session: target })
  if (done.length === 0) return `${resource}: no slot of this session to release`
  const handed = done.flatMap(d => d.granted.map(nameOf))
  return `${resource} released${handed.length ? `, granted to ${handed.join(', ')}` : ''}`
}

/** The heavy commands' line is taken by Bash itself: the tool only sizes it. */
async function respondHeavy(t: TurnOps, input: Input): Promise<string> {
  if (input.action !== 'define' && input.action !== 'remove') return `${HEAVY_RESOURCE} needs no ${input.action}: Bash holds a heavy command back until the machine has room, then runs it`
  if (input.action === 'define' && !Number.isFinite(input.capacity)) return 'capacity is required: how many suites or builds run at once, 0 to turn it off'
  const capacity = input.action === 'define' ? Math.max(0, Math.floor(input.capacity as number)) : undefined
  if (!(await setHeavyCapacity(t, capacity))) return `${HEAVY_RESOURCE} not changed: other sessions kept writing to it, ask again`
  if (capacity === undefined) return `${HEAVY_RESOURCE} back to its default`
  return capacity === 0 ? `${HEAVY_RESOURCE} off: heavy commands no longer wait, in every session of this machine` : `${HEAVY_RESOURCE} defined, ${capacity} suites or builds at once`
}

async function respond(o: Ops, t: TurnOps, input: Input): Promise<string> {
  const { action = '', label = '' } = input
  const resource = resourceNameOf(input.resource ?? '')
  if (action === 'list') return JSON.stringify({ ...withBuiltIns(await loadLocks(o)), [HEAVY_RESOURCE]: await heavyLockOf(t) }, null, 1)
  if (action === 'history') return JSON.stringify(historyStatsOf(await loadHistory(o)), null, 1)
  if (resource === '') return 'resource is required'
  if (resource === HEAVY_RESOURCE) return respondHeavy(t, input)
  if (action === 'define') return define(o, resource, input)
  if (action === 'acquire') return acquire(o, resource, label)
  if (action === 'release') return releaseFor(o, resource, input)
  if (action === 'remove') {
    const session = await o.id()
    const { heldBy } = await changeLocks(o, all => removeIn(all, resource, session))
    if (heldBy.length) return `${resource} kept: another session still holds or waits on it (${heldBy.join(', ')})`
    return builtInLockOf(resource) ? `${resource} is built in: back to its default, one session at a time` : `${resource} removed`
  }
  return `unknown action ${action}`
}

const ACCENT = '#d97757'
const WARN = '#f5a524'
const RULE = '#3e4451'
const GAUGE_CELLS = 10

const slotName = (s: Slot) => s.label || s.resource

async function releaseFromBand($: EngineInterface, slot: Slot): Promise<void> {
  const o = opsOf($)
  await release(o, slot.resource, { session: await o.id(), label: slot.label })
  await refreshBand($, o)
}

/** One line for the machine and the locks in use, then this session's buttons. */
function drawBand($: EngineInterface, e: RenderEvent, model: BandModel) {
  const { Box, Button, Text } = $.ui.resolve(e)
  const filled = Math.round(model.gauge ? model.gauge.share * GAUGE_CELLS : 0)
  return (
    <Box flexDirection="column">
      <Box flexWrap="wrap" columnGap={3}>
        <Text dimColor>locks</Text>
        {model.gauge && (
          <Text key="gauge">
            <Text dimColor>machine </Text>
            <Text color={model.gauge.isFull ? WARN : ACCENT}>{'█'.repeat(filled)}</Text>
            <Text color={RULE}>{'░'.repeat(GAUGE_CELLS - filled)}</Text>
            <Text dimColor>{` ${model.gauge.freeGb} GB free of ${model.gauge.usableGb}`}</Text>
          </Text>
        )}
        {model.rows.map(r => (
          <Text key={`lock-${r.resource}`}>
            <Text dimColor={!r.isOwn}>{`${r.resource} `}</Text>
            <Text color={r.held > 0 ? ACCENT : RULE}>{'●'.repeat(Math.min(r.held, r.max))}</Text>
            <Text color={RULE}>{'○'.repeat(Math.max(0, r.max - r.held))}</Text>
            {r.holders.length > 0 && <Text dimColor>{` ${r.holders.join(', ')}`}</Text>}
            {r.queued > 0 && <Text color={WARN}>{` +${r.queued} queued`}</Text>}
          </Text>
        ))}
      </Box>
      {(model.held.length > 0 || model.queued.length > 0) && (
        <Box flexWrap="wrap" columnGap={2}>
          {model.held.map(s => (
            <Button key={`release-${s.resource}-${s.label}`} label={`Release ${slotName(s)}`} variant="secondary" onPress={() => releaseFromBand($, s)} />
          ))}
          {model.queued.map(s => (
            <Box key={`queued-${s.resource}-${s.label}`} columnGap={1}>
              <Text color={WARN}>{`queued #${s.position} ${slotName(s)}`}</Text>
              <Button key={`leave-${s.resource}-${s.label}`} label="Leave the line" variant="secondary" onPress={() => releaseFromBand($, s)} />
            </Box>
          ))}
        </Box>
      )}
    </Box>
  )
}

/** The tool's answer to one call, from whichever loop made it. */
async function answerCall($: EngineInterface, e: { agentId?: string }): Promise<string> {
  const ownGrants: string[] = []
  const input = e as unknown as Input
  // Every subagent of a session shares its id: a slot taken with no label is labelled by its loop, never the session's.
  const o = { ...opsOf($), ownGrants, ...(e.agentId ? { agent: e.agentId } : {}) }
  const reply = await respond(o, turnOpsOf($), e.agentId && !input.label ? { ...input, label: e.agentId } : input)
  await refreshBand($, o).catch(error => o.log(`machine-locks band: ${String(error)}`))
  return [reply, ...ownGrants].join('\n')
}

export const register: Register = on => {
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const below = await next(e)
    if (e.props.hasSurvey) return below
    const view = await read($, bandView)
    const model = view && bandModelOf(view)
    return model ? stackBands(below, 'machine-locks', drawBand($, e, model)) : below
  })

  on('engine.create', async (_$, e, next) => {
    const built = await next(e)
    const ops: Ops = {
      get: key => built.store.get(key),
      set: (key, value) => built.store.set(key, value),
      now: () => built.clock.now(),
      sleep: ms => built.clock.sleep(ms),
      id: () => built.session.id(),
      cwd: () => built.session.cwd(),
      run: (argv, timeoutMs) => built.process.run(argv, { timeoutMs }),
      send: async (sessionId, text) => (await built.session.send({ to: { sessionId }, text })).isDelivered,
      sendAgent: async (agentId, text) => (await built.session.send({ to: { agentId }, text })).isDelivered,
      submit: text => built.prompt.submit({ text }),
      log: text => built.ui.log(text, { to: 'debug' }),
    }
    return { ...built, machineLocks: apiOf(ops) }
  })

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const o = opsOf($)
    await $.tool.register({
      name: TOOL,
      description: DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          action: { enum: ['list', 'history', 'define', 'acquire', 'release', 'remove'] },
          resource: { type: 'string' },
          capacity: { type: 'number' },
          memoryGb: { type: 'number', description: 'define: the memory one slot uses, device and dev server included' },
          cores: { type: 'number', description: 'define: the cores one slot uses' },
          label: { type: 'string', description: 'acquire, release: what the slot is for, such as a task id' },
          holder: { type: 'string', description: 'release: the session id or name of a session that is gone, to free its slot' },
          guard: {
            type: 'object',
            description: 'define: regular expressions matched against Bash commands. ios-simulator and android-emulator watch their device commands without one; an empty object turns that off',
            properties: {
              needs: { type: 'array', items: { type: 'string' }, description: 'commands that run only while this session holds a slot' },
              forbid: { type: 'array', items: { type: 'string' }, description: 'commands that never run: they act on every session at once' },
            },
          },
        },
        required: ['action'],
      },
    })
    const turns = turnOpsOf($)
    const resume = () => void resumeGates(turns).catch(error => o.log(`machine-locks heavy: ${String(error)}`))
    resume()
    $.clock.every(ADMIT_MS, () => {
      resume()
      void sweep(o, turns)
        .then(() => refreshBand($, o))
        .catch(error => o.log(`machine-locks sweep: ${String(error)}`))
    })
    await refreshBand($, o).catch(error => o.log(`machine-locks band: ${String(error)}`))
    return started
  })

  // A failed hook is absent, and the call then reads as a tool nobody answers. Every action is safe to
  // ask twice, so the call is tried again, and what failed is said in the answer either way.
  on('tool.call', { tool: TOOL_ID }, async ($, e) => answer(await answerCall($, e))).catch(async ($, e, next) => {
    const failed = `${next.error.kind}${next.error.message ? `: ${next.error.message}` : ''}`
    try {
      return answer(`${await answerCall($, e)}\n(machine-locks answered on its second try; the first failed, ${failed})`)
    } catch (error) {
      return answer(`machine-locks could not answer, twice (${failed}; then ${String(error)}). The table may not have changed: call "list" to read it, then ask again.`)
    }
  })

  // Matching the command text, not what it runs: a script that boots a device passes, this only stops the slip.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const command = (e as unknown as { command?: unknown }).command
    if (typeof command !== 'string') return next(e)
    const reason = guardVerdictOf(await loadLocks(opsOf($)), command, await $.session.id(), TOOL_ID, e.agentId ? await lineageOf($, e.agentId) : undefined)
    return reason ? { deny: reason } : next(e)
  })

  // After the permission check, so a command waits for the machine only once it may run. A failure here never
  // keeps a command from running.
  on('tool.run', { tool: 'Bash' }, async ($, e, next) => {
    const command = (e as unknown as { command?: unknown }).command
    if (typeof command !== 'string') return next(e)
    const o = turnOpsOf($)
    const gated = gatedOf(command)
    const heavy = await heavyWorkOf(o, gated?.command ?? command)
    if (!heavy) return next(e)
    const ask = { heavy, command: gated?.command ?? command, agent: e.agentId }
    const call = e as unknown as { run_in_background?: unknown; timeout?: unknown }
    if (gated) {
      const problem = await gateProblemOf(o, gated.gate, call)
      return problem ? { deny: problem } : runGated(o, gated.gate, ask, () => next(e))
    }
    const turn = await takeTurn(o, { ...ask, isAborted: () => next.signal.aborted, isBackground: call.run_in_background === true })
    if (turn.kind === 'handback') return { deny: turn.text }
    if (turn.kind === 'aborted') return { deny: `machine-locks: interrupted while "${heavy.name}" waited for room; it did not run` }
    return withWaitNote(await (turn.id === undefined ? next(e) : runInPlace(o, turn.id, () => next(e))), turn.waitedMs)
  }).catch(($, e, next) => next(e))

  // A session that ends for good frees its slots. A background session paused by its supervisor ends with
  // `other` and comes back on a message, so it keeps them; a gone one is freed by the sweep once someone waits.
  on('session.end', async ($, e, next) => {
    const o = opsOf($)
    if (e.reason === 'prompt_input_exit' || e.reason === 'clear' || e.reason === 'logout') {
      await releaseSession(o, e.sessionId).catch(error => o.log(`machine-locks end: ${String(error)}`))
    }
    return next(e)
  })
}
