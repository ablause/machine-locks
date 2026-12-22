import { expect, test } from 'claude-code/testing'

import { acquireIn, admitIn, budgetOf, builtInLockOf, linuxBudgetOf, resourceNameOf, withBuiltIns, deadHoldersOf, defineIn, guardVerdictOf, historyStatsOf, historyWith, HISTORY_SIZE, longHeldOf, LONG_HOLD_MS, releaseIn, removeIn, roomOf } from '../hooks/table'

const one = { simulator: { capacity: 1, holders: [], queue: [] } }
const a = { session: 'a', name: 'alpha', since: 0 }
const b = { session: 'b', name: 'beta', since: 0 }

test('the second session queues once the first fills the slot', () => {
  const first = acquireIn(one, 'simulator', a)
  const second = acquireIn(first.next, 'simulator', b)
  expect([first.outcome, second.outcome, second.ahead]).toEqual(['granted', 'queued', 0])
})

test('asking again for a slot already held or queued changes nothing', () => {
  const held = acquireIn(one, 'simulator', a).next
  const queued = acquireIn(held, 'simulator', b).next
  expect(acquireIn(queued, 'simulator', a).next).toBe(queued)
  expect(acquireIn(queued, 'simulator', b)).toEqual({ next: queued, outcome: 'queued', ahead: 0 })
})

test('a release hands the slot to the first in line, its hold starting now', () => {
  const queued = acquireIn(acquireIn(one, 'simulator', a).next, 'simulator', b).next
  const { next, released, promoted } = releaseIn(queued, 'simulator', { session: 'a' }, 500)
  expect(released.map(h => h.session)).toEqual(['a'])
  expect(promoted).toEqual([{ ...b, since: 500, waitedMs: 500 }])
  expect(next.simulator?.holders).toEqual([{ ...b, since: 500, waitedMs: 500 }])
})

test('a labelled release frees only that slot of the session', () => {
  const two = { build: { capacity: 2, holders: [{ ...a, label: 'T1' }, { ...a, label: 'T1#2' }], queue: [] } }
  const { next } = releaseIn(two, 'build', { session: 'a', label: 'T1#2' }, 1)
  expect(next.build?.holders.map(h => h.label)).toEqual(['T1'])
})

test('a resource nobody else holds is removed, one another session waits on is kept', () => {
  const queued = acquireIn(acquireIn(one, 'simulator', a).next, 'simulator', b).next
  expect(removeIn(queued, 'simulator', 'a').heldBy).toEqual(['beta'])
  expect(removeIn(acquireIn(one, 'simulator', a).next, 'simulator', 'a').next).toEqual({})
})

test('a raised capacity grants the queue at once', () => {
  const queued = acquireIn(acquireIn(one, 'simulator', a).next, 'simulator', b).next
  const { next, promoted } = defineIn(queued, 'simulator', 2, 9)
  expect(promoted.map(h => h.session)).toEqual(['b'])
  expect(next.simulator?.holders).toHaveLength(2)
})

const budget = { totalMb: 32_768, freeMb: 16_384, load: 2, cores: 10 }

const ios = { max: 6, memoryMb: 4096 }
const android = { max: 4, memoryMb: 4096 }
const c = { session: 'c', name: 'gamma', since: 2 }
// 16 GB free less the 6.4 GB floor: room for two 4 GB slots, not three.
const room = (all: Parameters<typeof roomOf>[0], now = 0) => roomOf(all, budget, now)

test('a budgeted lock only queues on acquire: the machine decides', () => {
  const table = { 'ios-simulator': { capacity: 6, holders: [], queue: [], scale: ios } }
  expect(acquireIn(table, 'ios-simulator', a).outcome).toBe('queued')
})

test('every budgeted resource draws on one room: an iOS slot still booting counts against Android', () => {
  const table = {
    'ios-simulator': { capacity: 6, holders: [{ ...a, since: 0 }, { ...c, since: 0 }], queue: [], scale: ios },
    'android-emulator': { capacity: 4, holders: [], queue: [b], scale: android },
  }
  expect(admitIn(table, room(table, 60_000), 60_000).promoted).toEqual([])
  expect(admitIn(table, room(table, 4 * 60_000), 4 * 60_000).promoted.map(p => p.resource)).toEqual(['android-emulator'])
})

test('the line is served in asking order across resources and stops at the first that does not fit', () => {
  const table = {
    'android-emulator': { capacity: 4, holders: [], queue: [{ ...b, since: 1 }], scale: { max: 4, memoryMb: 8192 } },
    'ios-simulator': { capacity: 6, holders: [], queue: [{ ...c, since: 2 }], scale: { max: 6, memoryMb: 1024 } },
  }
  expect(admitIn(table, { memoryMb: 5000, cores: 8 }, 0).promoted).toEqual([])
  expect(admitIn(table, { memoryMb: 9000, cores: 8 }, 0).promoted.map(p => p.holder.session)).toEqual(['b'])
  expect(admitIn(table, { memoryMb: 9500, cores: 8 }, 0).promoted.map(p => p.holder.session)).toEqual(['b', 'c'])
})

test('a waiter whose own lock is at its max is passed, and without a measure only the max counts', () => {
  const table = {
    'ios-simulator': { capacity: 1, holders: [a], queue: [{ ...c, since: 1 }], scale: { max: 1, memoryMb: 1024 } },
    'android-emulator': { capacity: 4, holders: [], queue: [{ ...b, since: 2 }], scale: android },
  }
  expect(admitIn(table, { memoryMb: 9000, cores: 8 }, 0).promoted.map(p => p.holder.session)).toEqual(['b'])
  expect(admitIn(table, null, 0).promoted.map(p => p.holder.session)).toEqual(['b'])
})

test('the machine budget is read from sysctl and memory_pressure', () => {
  expect(budgetOf('{ 2.50 2.00 1.00 }\n10\n34359738368\n', 'System-wide memory free percentage: 40%')).toEqual({ totalMb: 32_768, freeMb: 13_107.2, load: 2.5, cores: 10 })
  expect(budgetOf('', '')).toBeNull()
})

test('the machine budget is read from /proc on Linux', () => {
  const meminfo = 'MemTotal:       32768000 kB\nMemFree:         1000000 kB\nMemAvailable:   16384000 kB\n'
  expect(linuxBudgetOf('2.50 2.00 1.00 3/900 12345\n', '8\n', meminfo)).toEqual({ totalMb: 32_000, freeMb: 16_000, load: 2.5, cores: 8 })
  expect(linuxBudgetOf('', '', '')).toBeNull()
})

test('a long hold is reported once, to its own session only', () => {
  const held = { simulator: { capacity: 1, holders: [a], queue: [b] } }
  const found = longHeldOf(held, 'a', LONG_HOLD_MS + 60_000, {})
  expect(found.map(f => f.line)).toEqual(['- simulator, held for 46 min, 1 waiting'])
  expect(longHeldOf(held, 'a', LONG_HOLD_MS + 60_000, { [found[0]?.key ?? '']: 1 })).toEqual([])
  expect(longHeldOf(held, 'b', LONG_HOLD_MS + 60_000, {})).toEqual([])
})

test('a failed session loses its slot at once, one that is only not listed once someone waits', () => {
  const rows = [{ sessionId: 'b', state: 'blocked' }, { sessionId: 'failed', state: 'failed' }]
  const failed = { ...a, session: 'failed' }
  const all = {
    simulator: { capacity: 1, holders: [a], queue: [b] },
    db: { capacity: 2, holders: [a, b], queue: [] },
    build: { capacity: 1, holders: [failed], queue: [] },
  }
  expect(deadHoldersOf(all, rows)).toEqual([{ resource: 'simulator', holder: a }, { resource: 'build', holder: failed }])
})

const devices = {
  'ios-simulator': { capacity: 2, holders: [a], queue: [b] },
  'android-emulator': { capacity: 2, holders: [], queue: [] },
}
const verdict = (command: string, session = 'a') => guardVerdictOf(devices, command, session, 'locks')

test('booting a device needs a slot of its resource', () => {
  expect(verdict('U=$($D up ios "app T1")')).toBeNull()
  expect(verdict('xcrun simctl boot 1234')).toBeNull()
  expect(verdict('S=$(~/.claude/skills/mobile-devices/scripts/device up android "app T1")')).toContain('needs a android-emulator slot. Take one first')
  expect(verdict('nohup emulator -avd Pixel_9 &')).toContain('android-emulator')
  expect(verdict('xcrun simctl create x y z', 'b')).toContain('still queued')
})

test('reads and commands aimed at one device pass', () => {
  for (const command of ['xcrun simctl list devices booted', 'adb devices', 'adb -s emulator-5554 shell ls', 'xcrun simctl io 1234 screenshot s.png', 'git commit -m "up ios screen"']) {
    expect(verdict(command, 'c')).toBeNull()
  }
})

test('commands that hit every session at once never run, slot or not', () => {
  for (const command of ['xcrun simctl shutdown all', 'xcrun simctl openurl booted app://x', 'killall Simulator', 'adb kill-server', 'pkill -f qemu-system']) {
    expect(verdict(command)).toContain('acts on every session')
  }
})

test("a lock's own guard replaces the default, and a broken pattern guards nothing", () => {
  const table = { db: { capacity: 1, holders: [], queue: [], guard: { needs: ['\\bpsql\\b', '('] } }, 'ios-simulator': { capacity: 1, holders: [], queue: [], guard: {} } }
  expect(guardVerdictOf(table, 'psql -c "drop table x"', 'a', 'locks')).toContain('needs a db slot')
  expect(guardVerdictOf(table, 'xcrun simctl boot 1234', 'a', 'locks')).toBeNull()
})

test('define keeps a guard it is not given', () => {
  const guarded = defineIn({}, 'db', 1, 0, undefined, { needs: ['psql'] }).next
  expect(defineIn(guarded, 'db', 2, 0).next.db?.guard).toEqual({ needs: ['psql'] })
  expect(defineIn(guarded, 'db', 2, 0, undefined, null).next.db?.guard).toBeUndefined()
})

test('a release records the hold with the wait that preceded it', () => {
  const held = acquireIn(one, 'simulator', a).next
  const queued = acquireIn(held, 'simulator', { ...b, since: 60_000 }).next
  const first = releaseIn(queued, 'simulator', { session: 'a' }, 240_000)
  expect(first.holds).toEqual([{ resource: 'simulator', name: 'alpha', releasedAt: 240_000, heldMs: 240_000, waitedMs: 0 }])
  const second = releaseIn(first.next, 'simulator', { session: 'b' }, 600_000)
  expect(second.holds[0]).toMatchObject({ name: 'beta', heldMs: 360_000, waitedMs: 180_000 })
})

test('a queued slot given up records no hold, and the history keeps only the latest', () => {
  const queued = acquireIn(acquireIn(one, 'simulator', a).next, 'simulator', b).next
  expect(releaseIn(queued, 'simulator', { session: 'b' }, 1).holds).toEqual([])
  const hold = { resource: 'simulator', name: 'alpha', releasedAt: 0, heldMs: 0, waitedMs: 0 }
  expect(historyWith(Array(HISTORY_SIZE).fill(hold), [{ ...hold, name: 'last' }]).at(-1)?.name).toBe('last')
  expect(historyWith(Array(HISTORY_SIZE).fill(hold), [hold])).toHaveLength(HISTORY_SIZE)
})

test('history stats count the queued holds and read wait and hold in minutes', () => {
  const hold = (waitedMs: number, heldMs: number) => ({ resource: 'simulator', name: 'x', releasedAt: 0, heldMs, waitedMs })
  expect(historyStatsOf([hold(0, 600_000), hold(120_000, 1_200_000), hold(0, 1_800_000)])).toEqual({
    simulator: { holds: 3, queued: 1, waitMinutes: { p50: 0, p90: 2 }, holdMinutes: { p50: 20, p90: 30 }, since: 0 },
  })
})

test('a worker subagent needs the slot its own lineage took, never one another worker of the session holds', () => {
  const table = { 'ios-simulator': { capacity: 2, holders: [{ session: 'a', name: 'session-a', label: 'T1', agent: 'w1' }], queue: [{ session: 'a', name: 'session-a', label: 'T2', agent: 'w2' }] } }
  const boot = 'xcrun simctl boot 1234'
  expect(guardVerdictOf(table, boot, 'a', 'locks', ['w1'])).toBeNull()
  expect(guardVerdictOf(table, boot, 'a', 'locks', ['verify-1', 'w1'])).toBeNull()
  expect(guardVerdictOf(table, boot, 'a', 'locks', ['w2'])).toContain('still queued')
  expect(guardVerdictOf(table, boot, 'a', 'locks', ['w3'])).toContain('needs a ios-simulator slot. Take one first')
  expect(guardVerdictOf(table, boot, 'a', 'locks')).toBeNull()
})

test('the simulator, the emulator and fixed ports queue without a define', () => {
  for (const resource of ['ios-simulator', 'android-emulator', 'port:8081']) {
    const first = acquireIn({}, resource, a)
    const second = acquireIn(first.next, resource, b)
    expect([first.outcome, second.outcome, second.ahead]).toEqual(['granted', 'queued', 0])
    expect(second.next[resource]).toEqual({ capacity: 1, holders: [a], queue: [b] })
  }
  expect(acquireIn({}, 'simulator', a).outcome).toBe('unknown')
  expect(builtInLockOf('port:http')).toBeNull()
})

test('a define replaces a built-in resource, and the table lists the built-ins nobody used yet', () => {
  const defined = defineIn({}, 'ios-simulator', 3, 0).next
  expect(acquireIn(acquireIn(defined, 'ios-simulator', a).next, 'ios-simulator', b).outcome).toBe('granted')
  expect(Object.keys(withBuiltIns({ db: { capacity: 1, holders: [], queue: [] } }))).toEqual(['ios-simulator', 'android-emulator', 'db'])
  expect(withBuiltIns(defined)['ios-simulator']?.capacity).toBe(3)
})

test('a device nobody took yet asks for a slot before a boot, and refuses the commands on every device once taken', () => {
  expect(guardVerdictOf({}, 'xcrun simctl boot 1234', 'a', 'locks')).toContain('needs a ios-simulator slot. Take one first')
  expect(guardVerdictOf({}, 'emulator -avd Pixel_9', 'a', 'locks')).toContain('android-emulator')
  expect(guardVerdictOf({}, 'xcrun simctl shutdown all', 'a', 'locks')).toBeNull()
  expect(guardVerdictOf({}, 'xcrun simctl openurl booted myapp://x', 'a', 'locks')).toBeNull()
  expect(guardVerdictOf({}, 'npx expo start --port 8081', 'a', 'locks')).toBeNull()
  const taken = acquireIn({}, 'ios-simulator', a).next
  expect(guardVerdictOf(taken, 'xcrun simctl boot 1234', 'a', 'locks')).toBeNull()
  expect(guardVerdictOf(taken, 'xcrun simctl io booted screenshot x.png', 'a', 'locks')).toBeNull()
  expect(guardVerdictOf(taken, 'xcrun simctl shutdown all', 'b', 'locks')).toContain('at once')
  expect(guardVerdictOf(acquireIn(taken, 'ios-simulator', b).next, 'xcrun simctl shutdown all', 'a', 'locks')).toContain('at once')
  expect(guardVerdictOf(defineIn({}, 'ios-simulator', 2, 0).next, 'xcrun simctl shutdown all', 'a', 'locks')).toContain('at once')
  expect(guardVerdictOf(taken, 'xcrun simctl boot 1234 && echo booted', 'a', 'locks')).toBeNull()
  expect(guardVerdictOf({ 'ios-simulator': { capacity: 1, holders: [], queue: [], guard: {} } }, 'xcrun simctl boot 1234', 'a', 'locks')).toBeNull()
})

test('a port has one name, and its lock leaves the table once nobody holds or waits on it', () => {
  expect(resourceNameOf('port:08081')).toBe('port:8081')
  expect(builtInLockOf('port:0')).toBeNull()
  expect(builtInLockOf('port:99999')).toBeNull()
  const held = acquireIn({}, 'port:8081', a).next
  expect(releaseIn(held, 'port:8081', { session: 'a' }, 1).next).toEqual({})
  const defined = defineIn({}, 'port:5432', 2, 0).next
  expect(releaseIn(acquireIn(defined, 'port:5432', a).next, 'port:5432', { session: 'a' }, 1).next['port:5432']?.capacity).toBe(2)
})

test('the guards read what the shell runs, not the text it carries', () => {
  expect(guardVerdictOf({}, "rg -n 'simctl boot' hooks", 'a', 'locks')).toBeNull()
  expect(guardVerdictOf({}, 'git commit -m "fix: emulator -avd flag"', 'a', 'locks')).toBeNull()
  expect(guardVerdictOf({}, "cat > README.md <<'EOF'\nxcrun simctl boot 1234\nEOF\ngit add README.md", 'a', 'locks')).toBeNull()
  expect(guardVerdictOf({}, 'xcrun simctl boot "iPhone 16" && echo ok', 'a', 'locks')).toContain('needs a ios-simulator slot')
  expect(guardVerdictOf({}, "cat <<EOF > x\nhi\nEOF\nxcrun simctl boot 1234", 'a', 'locks')).toContain('needs a ios-simulator slot')
  expect(guardVerdictOf({}, 'bash -c "xcrun simctl boot 1234"', 'a', 'locks')).toContain('needs a ios-simulator slot')
  expect(guardVerdictOf({}, "eval 'xcrun simctl boot 1234'", 'a', 'locks')).toContain('needs a ios-simulator slot')
  expect(guardVerdictOf({}, "zsh <<'EOF'\nxcrun simctl boot 1234\nEOF", 'a', 'locks')).toContain('needs a ios-simulator slot')
})
