import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import type { Weight } from '../hooks/commands'
import { ALONE_WAIT_MS, COUNTED_MS, heavyStateOf, movedTo, processesOf, tryStart, UNSEEN_MS, WARMING_MS, withUsage } from '../hooks/heavy'
import type { HeavyState, Waiting } from '../hooks/heavy'
import type { Budget } from '../hooks/table'

const calm: Budget = { cores: 18, load: 3, totalMb: 48_000, freeMb: 30_000 }
const EVERY_PID = new Set(Array.from({ length: 50 }, (_, i) => i))
const asks = (pid: number, weight: Weight = 'wide', since = 0): Waiting => ({ id: `w${pid}`, pid, key: `k${pid}`, session: `s${pid}`, name: `n${pid}`, command: 'pnpm test', weight, since, seenAt: since })

/** Each of `who` tries once at `now`, in order; answers the state and the pids that run. */
function round(state: HeavyState, who: Waiting[], now: number, budget: Budget | null = calm, alive: ReadonlySet<number> = EVERY_PID) {
  for (const me of who) if (!state.running.some(r => r.id === me.id)) state = tryStart(state, me, alive, budget, now).next
  return { state, pids: state.running.map(r => r.pid) }
}
const empty = heavyStateOf(undefined)

test('of seven commands asked at once on a calm machine, two start before the load has moved', () => {
  const seven = [1, 2, 3, 4, 5, 6, 7].map(p => asks(p))
  expect(round(empty, seven, 0).pids).toEqual([1, 2])
  expect(round(empty, seven, 0, null).pids).toEqual([1, 2])
})

test('a busy machine takes one, and typechecks fit where a second suite does not', () => {
  expect(round(empty, [asks(1), asks(2)], 0, { ...calm, load: 12 }).pids).toEqual([1])
  expect(round(empty, [1, 2, 3, 4, 5, 6, 7].map(p => asks(p, 'narrow')), 0).pids).toEqual([1, 2, 3, 4, 5, 6])
  expect(round(empty, [asks(1), asks(2, 'narrow')], 0, { ...calm, load: 12 }).pids).toEqual([1, 2])
})

test('a second command waits while memory is short', () => {
  expect(round(empty, [asks(1), asks(2)], 0, { ...calm, freeMb: 14_000 }).pids).toEqual([1])
})

test('once the first has warmed up, the measured load alone says whether a second fits', () => {
  const { state } = round(empty, [asks(1), asks(2)], 0, { ...calm, load: 12 })
  const me = { ...asks(2), seenAt: WARMING_MS }
  expect(round(state, [me], WARMING_MS, { ...calm, load: 25 }).pids).toEqual([1])
  expect(round(state, [me], WARMING_MS, { ...calm, load: 14 }).pids).toEqual([1, 2])
})

test('a machine overloaded by something else holds the first command a minute, then lets one through', () => {
  const overloaded = { ...calm, load: 90 }
  const { state, pids } = round(empty, [asks(1), asks(2)], 0, overloaded)
  expect(pids).toEqual([])
  expect(round(state, [asks(1), asks(2)], ALONE_WAIT_MS, overloaded).pids).toEqual([1])
})

test('commands start in the order they asked: a cheap one never passes a suite', () => {
  const { state } = round(empty, [asks(1), asks(2), asks(3, 'wide', 1), asks(4, 'narrow', 2)], 2)
  expect(round(state, [asks(4, 'narrow', 2)], 3).pids).toEqual([1, 2])
  const freed = { ...state, running: state.running.filter(r => r.pid !== 1) }
  expect(round(freed, [asks(4, 'narrow', 2), asks(3, 'wide', 1)], 4).pids).toEqual([2, 3])
})

test('a process that dies frees its place, and a waiter that dies is passed', () => {
  const { state } = round(empty, [1, 2, 3, 4].map(p => asks(p)), 0)
  const last = asks(4)
  expect(round(state, [last], 1000, calm, new Set([2, 3, 4])).pids).toEqual([2])
  expect(round(state, [last], 1000, calm, new Set([2, 4])).pids).toEqual([2, 4])
  // A live session whose hook was lost no longer says it waits.
  expect(round(state, [last], UNSEEN_MS, calm, new Set([2, 3, 4])).pids).toEqual([2, 4])
})

test('commands that never end stop holding the line', () => {
  const { state } = round(empty, [asks(1), asks(2)], 0)
  expect(round(state, [asks(3, 'wide', 1)], COUNTED_MS - 1).pids).toEqual([1, 2])
  expect(round(state, [asks(3, 'wide', 1)], COUNTED_MS).pids).toEqual([1, 2, 3])
})

test('the same command asked again takes back the place it left', () => {
  const { state } = round(empty, [asks(1), asks(2), asks(3, 'wide', 1), asks(4, 'wide', 2)], 2)
  const now = UNSEEN_MS + 2
  const again = { ...asks(5, 'wide', now), key: 'k3' }
  const waited = round(state, [asks(4, 'wide', 2), again], now)
  expect(round({ ...waited.state, running: [] }, [asks(4, 'wide', 2)], now).pids).toEqual([])
  expect(round({ ...waited.state, running: [] }, [again], now).pids).toEqual([5])
})

/** A background build looked at every fifteen seconds, its processes as `at(second)` answers them: when its place is freed, if it is. */
function freedAt(at: (second: number) => string): number | null {
  let state = movedTo(round(empty, [asks(1)], 0).state, 'w1', 10)
  for (let second = 15; second <= 600; second += 15) {
    state = withUsage(state, processesOf(at(second)), second * 1000)
    if (state.running.length === 0) return second
  }
  return null
}
const clockOf = (seconds: number) => `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(2).padStart(5, '0')}`

test('a build that leaves its dev server open gives its place back a minute after the work ends', () => {
  const server = (second: number) => `10 1 0:00.10 /bin/zsh -c x\n11 10 ${clockOf(Math.min(second, 120) * 4 + second * 0.03)} node metro\n99 1 ${clockOf(second * 8)} other`
  expect(freedAt(server)).toBe(180)
})

test('a command at work keeps its place, through short-lived processes or a build that runs elsewhere', () => {
  expect(freedAt(second => `10 1 0:00.10 zsh\n11 10 ${clockOf(second)} node vitest`)).toBeNull()
  expect(freedAt(second => `10 1 0:00.10 zsh\n${1000 + second} 10 0:04.00 clang a.c`)).toBeNull()
  expect(freedAt(() => '10 1 0:00.10 zsh\n11 10 0:01.00 /usr/bin/xcodebuild build')).toBeNull()
  expect(freedAt(() => '10 1 0:00.10 zsh\n11 10 0:01.00 /jdk/bin/java -cp gradle-wrapper.jar org.gradle.wrapper.GradleWrapperMain assemble')).toBeNull()
  expect(freedAt(() => '10 1 0:00.10 zsh\n11 10 0:01.00 /Applications/Android Studio.app/jbr/bin/java -jar gradle-wrapper.jar assemble')).toBeNull()
  // Each compiler ends before it has used a measurable time; a loop waits for its server before the suite.
  expect(freedAt(second => `10 1 0:00.10 zsh\n${1000 + second} 10 0:00.00 cc a.c`)).toBeNull()
})

test('process times are read in every form ps writes them', () => {
  expect(processesOf('  1 0 1:02.50 a\n2 1 01:00:01 /b/c d\n3 1 2-00:00:00 e\nnoise').map(p => [p.pid, p.seconds, p.program])).toEqual([[1, 62.5, 'a'], [2, 3601, 'c'], [3, 172_800, 'e']])
})

/** Several sessions of one machine on one store: each Bash call is made by the session `as` named, its command ending when the test says. */
function machine(on: On, atStart?: HeavyState) {
  const clock = mock.clock(on, { now: 1_000_000 })
  let heavy: unknown = atStart
  const outage = { isOn: false }
  on('store.get', { key: 'heavy' }, (_$, e, next) => {
    if (outage.isOn) throw new Error('store unavailable')
    return next(e)
  })
  on('store.set', { key: 'heavy' }, async (_$, e, next) => {
    const answer = await next(e)
    if ((answer as { value?: { isSet?: boolean } }).value?.isSet) heavy = e.value
    return answer
  })
  mock.store(on, atStart ? { heavy: atStart } : {})
  let pid = 1
  const dead = new Set<number>()
  const background = { shell: 900 }
  on('session.id', () => ({ value: `s${pid}` }))
  on('session.cwd', () => ({ value: `/w/s${pid}` }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('tool.register', (_$, e) => ({ value: { tool: e.name } }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }) as never)
  on('process.hookEnv', () => ({ value: { CLAUDE_PID: String(pid) } }) as never)
  on('fs.exists', () => ({ value: false }))
  let hasPushHook = false
  const gates = new Set<string>()
  /** Stretches the waits between two polls: a long wait in fewer steps. */
  const poll = { pace: 1 }
  on('process.run', async (_$, e) => {
    const done = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    const [program = '', , script = ''] = e.argv
    if (program === 'sleep') await clock.sleep(Number(e.argv[1]) * 1000 * poll.pace)
    if (program === 'touch') gates.add(e.argv[1] ?? '')
    if (program === 'rm') gates.delete(e.argv[2] ?? '')
    if (program === 'sysctl') return done('{ 3.00 3.00 3.00 }\n18\n51539607552\n')
    if (program === 'memory_pressure') return done('System-wide memory free percentage: 70%')
    if (program === '/bin/sh') return done('\n/h')
    if (script.startsWith('ls -d')) return done([...gates].filter(g => g.startsWith(script.slice(6, script.indexOf('*')))).join('\n'))
    if (script.includes('kill -0')) return done([...e.argv.slice(4).filter(p => !dead.has(Number(p))), 'end'].join('\n'))
    if (script.includes('lsof')) return done(`${background.shell}\nend`)
    if (script.includes('pre-push')) return done('', hasPushHook ? 0 : 1)
    return done('')
  })
  const started: string[] = []
  const ends = new Map<string, (result: unknown) => void>()
  on('tool.run', { tool: 'Bash' }, (_$, e) => {
    const name = (e as unknown as { description: string }).description
    started.push(name)
    return new Promise(resolve => ends.set(name, result => resolve({ result } as never)))
  })
  return {
    clock,
    dead,
    started,
    outage,
    gates,
    poll,
    background,
    /** Loads the mod in session `session`. */
    start: async ($: Engine, session: number) => {
      pid = session
      await $.session.start({ cwd: '/w', surface: null, isInteractive: false })
      await clock.advance(0)
    },
    pushHook: () => void (hasPushHook = true),
    end: (name: string, result: unknown = { stdout: '' }) => ends.get(name)?.(result),
    /** Starts `command` in session `session`, and steps far enough for its first try. */
    bash: async ($: Engine, session: number, command: string, isBackground = false, timeout = 7_200_000) => {
      pid = session
      const call = $.tool.run({ tool: 'Bash', command, description: `s${session}`, ...(isBackground ? { run_in_background: true, timeout } : {}) } as never) as Promise<{ deny?: string }>
      await clock.advance(0)
      return { call }
    },
    heavy: () => heavyStateOf(heavy),
  }
}

test('seven sessions at once: two run, each end lets the next one in, and all of them run', async ($, on) => {
  const m = machine(on)
  const sessions = [1, 2, 3, 4, 5, 6, 7]
  const calls = []
  for (const s of sessions) calls.push((await m.bash($, s, 'pnpm test')).call)
  await m.clock.advance(4000)
  expect(m.started).toEqual(['s1', 's2'])
  for (const s of sessions) {
    m.end(`s${s}`)
    await calls[s - 1]
    await m.clock.advance(4000)
    expect(m.started).toHaveLength(Math.min(7, s + 2))
  }
  expect(m.started).toEqual(sessions.map(s => `s${s}`))
  expect(m.heavy()).toEqual({ running: [], waiting: [] })
})

test('a command that waited says so in its answer, one that started at once does not', async ($, on) => {
  const m = machine(on)
  const calls = []
  for (const s of [1, 2, 3]) calls.push((await m.bash($, s, 'pnpm test')).call as Promise<{ context?: readonly string[] }>)
  await m.clock.advance(60_000)
  m.end('s1')
  await m.clock.advance(4000)
  m.end('s3')
  expect((await calls[0])?.context).toBeUndefined()
  expect((await calls[2])?.context?.[0]).toContain('for room on this machine before it started')
})

test('a command that waited, then ran because the line was turned off, says so too', async ($, on) => {
  const m = machine(on)
  const calls = []
  for (const s of [1, 2, 3]) calls.push((await m.bash($, s, 'pnpm test')).call as Promise<{ context?: readonly string[] }>)
  await m.clock.advance(60_000)
  await $.tool.call({ tool: 'mcp__machine-locks__locks', action: 'define', resource: 'heavy-commands', capacity: 0 } as never)
  await m.clock.advance(4000)
  m.end('s3')
  expect((await calls[2])?.context?.[0]).toContain('for room on this machine before it started')
})

test('a light command runs at once while the line is full', async ($, on) => {
  const m = machine(on)
  for (const s of [1, 2, 3]) await m.bash($, s, 'pnpm build')
  await m.bash($, 4, 'npx vitest run src/a.test.ts')
  await m.bash($, 5, 'rg "pnpm build"')
  await m.bash($, 6, 'git push')
  expect(m.started).toEqual(['s1', 's2', 's4', 's5', 's6'])
  m.pushHook()
  await m.bash($, 7, 'git push')
  expect(m.started).not.toContain('s7')
})

test('a background command keeps its place until its own shell ends', async ($, on) => {
  const m = machine(on)
  const first = await m.bash($, 1, 'pnpm build')
  await m.bash($, 2, 'pnpm build')
  await m.bash($, 3, 'pnpm build')
  m.end('s1', { stdout: '', backgroundTaskId: 'b1', backgroundOutputPath: '/tmp/b1.output' })
  await first.call
  await m.clock.advance(10_000)
  expect(m.started).toEqual(['s1', 's2'])
  m.dead.add(m.background.shell)
  await m.clock.advance(4000)
  expect(m.started).toEqual(['s1', 's2', 's3'])
})

test('a background call with no room is answered at once, then waits behind its gate while its agent works', async ($, on) => {
  const m = machine(on)
  for (const s of [1, 2]) await m.bash($, s, 'pnpm test')
  const refused = (await (await m.bash($, 3, 'pnpm build', true)).call).deny ?? ''
  expect(refused).toContain('not started')
  const loop = /while \[.*done;/.exec(refused)?.[0] ?? ''
  await m.bash($, 4, 'pnpm test')
  const { call } = await m.bash($, 3, `${loop} pnpm build`, true)
  expect(m.started).toEqual(['s1', 's2', 's3'])
  m.end('s3', { stdout: '', backgroundTaskId: 'b3', backgroundOutputPath: '/tmp/b3.output' })
  await call
  m.poll.pace = 10
  await m.clock.advance(5 * 60_000)
  m.poll.pace = 1
  await m.clock.advance(20_000)
  expect(m.gates.size).toBe(1)
  m.end('s1')
  await m.clock.advance(4000)
  expect(m.gates.size).toBe(0)
  expect(m.heavy().running.map(r => [r.session, r.pid])).toEqual([['s2', 2], ['s3', 900]])
  expect(m.started).toEqual(['s1', 's2', 's3'])
  m.dead.add(900)
  await m.clock.advance(4000)
  expect(m.started).toEqual(['s1', 's2', 's3', 's4'])
})

test('a command is not left behind its gate with a time limit that could end it before its turn', async ($, on) => {
  const m = machine(on)
  for (const s of [1, 2]) await m.bash($, s, 'pnpm test')
  const refused = (await (await m.bash($, 3, 'pnpm build', true)).call).deny ?? ''
  expect(refused).toContain('timeout 7200000')
  const command = `${/while \[.*done;/.exec(refused)?.[0]} pnpm build`
  const short = (await (await m.bash($, 3, command, true, 600_000)).call).deny ?? ''
  expect(short).toContain('timeout 7200000')
  expect(m.started).toEqual(['s1', 's2'])
  // Where Claude may not ask for that long, the second try runs as it is.
  await m.bash($, 3, command, true, 600_000)
  expect(m.started).toEqual(['s1', 's2', 's3'])
  // A loop serves one command.
  const reused = (await (await m.bash($, 3, command.replace('build', 'test'), true)).call).deny ?? ''
  expect(reused).toContain('belongs to another command')
  expect(m.started).toEqual(['s1', 's2', 's3'])
})

test('after the machine slept, the commands behind their gates still start one by one', async ($, on) => {
  const m = machine(on)
  for (const s of [1, 2]) await m.bash($, s, 'pnpm test')
  for (const s of [3, 4, 5]) {
    const refused = (await (await m.bash($, s, 'pnpm build', true)).call).deny ?? ''
    await m.bash($, s, `${/while \[.*done;/.exec(refused)?.[0]} pnpm build`, true)
  }
  await m.start($, 6)
  // The polls under way last five minutes: no session said it still waits in between.
  m.poll.pace = 150
  await m.clock.advance(4000)
  m.poll.pace = 1
  await m.clock.advance(5 * 60_000)
  expect(m.gates.size).toBe(3)
  m.end('s1')
  await m.clock.advance(6000)
  expect(m.gates.size).toBe(2)
})

test('the gates of sessions that are gone open one at a time, those of live sessions stay', async ($, on) => {
  const m = machine(on)
  const [live, ...lost] = [5, 6, 7].map(p => `/tmp/claude-machine-locks-room-${p}-1-1`) as [string, string, string]
  for (const gate of [live, ...lost]) m.gates.add(gate)
  m.dead.add(6).add(7)
  await m.start($, 1)
  const left = []
  for (let pass = 0; pass < 3; pass++) {
    await m.clock.advance(30_000)
    left.push(m.gates.size)
  }
  expect(left).toEqual([2, 1, 1])
  expect([...m.gates]).toEqual([live])
})

test('a reload of the mod takes up the gates it left: one in line waits on, one with no place opens', async ($, on) => {
  const [lost, kept] = [1, 2].map(n => `/tmp/claude-machine-locks-room-3-1-${n}`) as [string, string]
  const { state } = round(empty, [asks(1, 'wide', 1_000_000), asks(2, 'wide', 1_000_000)], 1_000_000)
  const m = machine(on, { ...state, waiting: [{ ...asks(3, 'wide', 1_000_000), gate: { file: kept, shell: 900 } }] })
  m.gates.add(lost).add(kept)
  await m.start($, 3)
  await m.clock.advance(4000)
  expect([...m.gates]).toEqual([kept])
  m.dead.add(1)
  await m.clock.advance(6000)
  expect(m.gates.size).toBe(0)
  expect(m.heavy().running.map(r => r.pid)).toEqual([2, 900])
})

test('a task stopped behind its gate leaves the line', async ($, on) => {
  const m = machine(on)
  for (const s of [1, 2]) await m.bash($, s, 'pnpm test')
  const refused = (await (await m.bash($, 3, 'pnpm build', true)).call).deny ?? ''
  const { call } = await m.bash($, 3, `${/while \[.*done;/.exec(refused)?.[0]} pnpm build`, true)
  m.end('s3', { stdout: '', backgroundTaskId: 'b3', backgroundOutputPath: '/tmp/b3.output' })
  await call
  await m.clock.advance(4000)
  expect(m.heavy().waiting).toHaveLength(1)
  m.dead.add(900)
  await m.clock.advance(6000)
  expect(m.heavy().waiting).toEqual([])
  expect(m.gates.size).toBe(0)
})

test('a wait past fifteen minutes is handed back to Claude, and the command keeps its place', async ($, on) => {
  const m = machine(on)
  for (const s of [1, 2, 3, 4]) await m.bash($, s, 'pnpm test')
  const { call } = await m.bash($, 5, 'pnpm test')
  m.poll.pace = 10
  await m.clock.advance(10 * 60_000)
  m.end('s1')
  m.end('s2')
  await m.clock.advance(40_000)
  expect(m.started).toEqual(['s1', 's2', 's3', 's4'])
  await m.clock.advance(5 * 60_000)
  expect((await call).deny).toContain('keeps its place in line')
  m.poll.pace = 1
  await m.bash($, 6, 'pnpm test')
  await m.clock.advance(4000)
  await m.bash($, 5, 'pnpm test')
  m.end('s3')
  await m.clock.advance(4000)
  expect(m.started).toEqual(['s1', 's2', 's3', 's4', 's5'])
})

test('capacity 0 turns the line off for every session, the ones already waiting included', async ($, on) => {
  const m = machine(on)
  for (const s of [1, 2, 3]) await m.bash($, s, 'pnpm test')
  expect(m.started).toEqual(['s1', 's2'])
  await $.tool.call({ tool: 'mcp__machine-locks__locks', action: 'define', resource: 'heavy-commands', capacity: 0 } as never)
  await m.clock.advance(4000)
  await m.bash($, 4, 'pnpm build')
  expect(m.started).toEqual(['s1', 's2', 's3', 's4'])
})

test('a line that cannot be read does not keep a command from running', async ($, on) => {
  const m = machine(on)
  m.outage.isOn = true
  await m.bash($, 1, 'pnpm test')
  expect(m.started).toEqual(['s1'])
})
