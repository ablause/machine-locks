/** How much of the machine a heavy command takes: `wide` runs on every core (a suite, a build), `narrow` on one or two (a typecheck). */
export type Weight = 'wide' | 'narrow'

/** A heavy command as its shell line names it. */
export type Heavy = { name: string; weight: Weight }

/** What a Bash command runs: its heaviest command if any, and the folders it pushes from, each as the `cd` steps that lead there. */
export type Work = { heavy: Heavy | null; pushes: string[][] }

const MAX_DEPTH = 4

/** A heredoc's opening, its delimiter in the second group. */
const HEREDOC = /^<<(?!<)-?[ \t]*(['"\\]?)([\w.-]+)['"]?/

/** Where the heredoc opened at `at` ends, or the last `<` when none opens: its body is text, whatever quotes it holds. */
function afterHeredoc(src: string, at: number): number {
  const opening = HEREDOC.exec(src.slice(at, at + 200))
  if (!opening) return src.startsWith('<<<', at) ? at + 2 : at + 1
  let line = src.indexOf('\n', at)
  while (line >= 0) {
    const end = src.indexOf('\n', line + 1)
    if (src.slice(line + 1, end < 0 ? src.length : end).trim() === opening[2]) return (end < 0 ? src.length : end) - 1
    line = end
  }
  return at + 1
}

/** The end of the `$(` or backtick text that starts at `from`, quotes skipped. */
function closingOf(src: string, from: number, close: ')' | '`'): number {
  let depth = 1
  for (let i = from; i < src.length; i++) {
    const c = src[i]
    if (c === '\\') i++
    else if (c === '<' && close === ')' && src[i + 1] === '<') i = afterHeredoc(src, i)
    else if (close === '`') {
      if (c === '`') return i
    } else if (c === "'" || c === '"') {
      for (i++; i < src.length && src[i] !== c; i++) if (c === '"' && src[i] === '\\') i++
    } else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return i
  }
  return src.length
}

/** A subshell's ends, in the list of commands: a `cd` inside one does not outlive it. */
const OPEN = ['(']
const CLOSE = [')']

const isShell = (word: string | undefined) => word !== undefined && /^(?:ba|z|da|k)?sh$/.test(baseOf(word))
const baseOf = (word: string) => word.slice(word.lastIndexOf('/') + 1)

/**
 * The simple commands a shell line runs, each as its words, quotes resolved. Text the line only carries (a quoted
 * argument, a comment, a heredoc body) stays inside a word or is dropped; what a substitution or a shell reading a
 * heredoc runs is listed too. OPEN and CLOSE stand around what a subshell runs.
 */
export function simpleCommandsOf(src: string, depth = 0): string[][] {
  if (depth > MAX_DEPTH) return []
  const out: string[][] = []
  let words: string[] = []
  let word: string | null = null
  let isTarget = false
  let heredocs: { delimiter: string; isRun: boolean }[] = []
  const add = (text: string) => void (word = (word ?? '') + text)
  const endWord = () => {
    if (word !== null && !isTarget) words.push(word)
    if (word !== null) isTarget = false
    word = null
  }
  const endCommand = () => {
    endWord()
    isTarget = false
    if (words.length > 0) out.push(words)
    words = []
  }
  /** Reads a substitution at `i`, if one starts there, and answers where it ends. */
  const substitution = (i: number): number | null => {
    const isParen = src[i] === '$' && src[i + 1] === '('
    if (!isParen && src[i] !== '`') return null
    const start = isParen ? i + 2 : i + 1
    const end = closingOf(src, start, isParen ? ')' : '`')
    out.push(OPEN, ...simpleCommandsOf(src.slice(start, end), depth + 1), CLOSE)
    add('$()')
    return end
  }
  for (let i = 0; i < src.length; i++) {
    const c = src[i] as string
    const sub = substitution(i)
    if (sub !== null) i = sub
    else if (c === '\\') {
      i++
      if (src[i] !== '\n') add(src[i] ?? '')
    } else if (c === "'") {
      const end = src.indexOf("'", i + 1)
      add(src.slice(i + 1, end < 0 ? src.length : end))
      i = end < 0 ? src.length : end
    } else if (c === '"') {
      add('')
      for (i++; i < src.length && src[i] !== '"'; i++) {
        const inner = substitution(i)
        if (inner !== null) i = inner
        else if (src[i] === '\\') add(src[++i] ?? '')
        else add(src[i] as string)
      }
    } else if (c === '#' && word === null) {
      const end = src.indexOf('\n', i)
      i = (end < 0 ? src.length : end) - 1
    } else if (c === '<' || c === '>') {
      if (word !== null && /^\d+$/.test(word)) word = null
      endWord()
      const heredoc = HEREDOC.exec(src.slice(i, i + 200))
      if (heredoc) {
        heredocs.push({ delimiter: heredoc[2] as string, isRun: words.some(isShell) })
        i += heredoc[0].length - 1
        continue
      }
      while ('<>&|'.includes(src[i + 1] ?? ' ')) i++
      isTarget = true
    } else if (c === '&' && src[i + 1] === '>') endWord()
    else if (c === '\n') {
      endCommand()
      for (const { delimiter, isRun } of heredocs) {
        const lines = src.slice(i + 1).split('\n')
        const last = lines.findIndex(l => l.trim() === delimiter)
        const body = lines.slice(0, last < 0 ? lines.length : last)
        if (isRun) out.push(...simpleCommandsOf(body.join('\n'), depth + 1))
        i += body.join('\n').length + (body.length > 0 ? 1 : 0) + (last < 0 ? 0 : (lines[last] as string).length)
      }
      heredocs = []
    } else if (c === '(' || c === ')') {
      endCommand()
      out.push(c === '(' ? OPEN : CLOSE)
    } else if (';&|'.includes(c)) endCommand()
    else if (c === ' ' || c === '\t' || c === '\r') endWord()
    else add(c)
  }
  endCommand()
  return out
}

const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{'])
const WRAPPERS = new Set(['command', 'exec', 'builtin', 'nohup', 'caffeinate', 'nice', 'ionice', 'taskpolicy', 'env', 'sudo', 'stdbuf', 'xvfb-run', 'timeout', 'gtimeout', 'unbuffer', 'arch', 'xargs', 'npx', 'bunx', 'pnpx', 'cross-env'])
/** The wrapper options that take a value of their own, by wrapper. */
const WRAPPER_VALUES: Record<string, readonly string[]> = { env: ['-u'], sudo: ['-u'], taskpolicy: ['-c'], timeout: ['-k', '-s', '--signal'], gtimeout: ['-k', '-s', '--signal'], xargs: ['-I'], npx: ['-p', '--package'], bunx: ['-p', '--package'] }
const RUNNER_VALUES = new Set(['--with', '--extra', '--group', '--python', '-p', '--project', '--directory', '--env-file', '-e', '-c', '--config'])
/** `uv run pytest`, `bundle exec rspec`: what follows the second word is the command. */
const RUNNERS: Record<string, string> = { uv: 'run', poetry: 'run', pipenv: 'run', hatch: 'run', bundle: 'exec', mise: 'exec', doppler: 'run', op: 'run', infisical: 'run' }
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/

/** The command itself, without the keywords, variables and wrappers in front of it. */
function unwrap(words: readonly string[]): string[] {
  let rest = [...words]
  for (;;) {
    const head = rest[0]
    if (head === undefined) return []
    const name = baseOf(head)
    if (name === 'command' && /^-[vV]$/.test(rest[1] ?? '')) return []
    if (name === 'time') {
      rest = rest.slice(1)
      while (rest[0]?.startsWith('-')) rest = rest.slice(1)
    } else if (KEYWORDS.has(head) || ASSIGNMENT.test(head)) rest = rest.slice(1)
    else if (WRAPPERS.has(name)) {
      rest = rest.slice(1)
      while (rest[0] !== undefined && (/^-/.test(rest[0]) || /^\d+(?:\.\d+)?[smhd]?$/.test(rest[0]) || ASSIGNMENT.test(rest[0]))) rest = rest.slice(WRAPPER_VALUES[name]?.includes(rest[0]) ? 2 : 1)
    } else if (rest.length > 1 && (RUNNERS[name] === rest[1] || name === 'dotenv')) {
      const dashes = rest.indexOf('--')
      rest = dashes > 0 ? rest.slice(dashes + 1) : rest.slice(name === 'dotenv' ? 1 : 2)
      while (rest[0]?.startsWith('-')) rest = rest.slice(RUNNER_VALUES.has(rest[0]) ? 2 : 1)
    } else return rest
  }
}

const INFO = new Set(['--help', '-h', '--version', '--init', '--showConfig', '--list', '--listTests', '--list-tests', '--collect-only', '--co'])
const WATCH = new Set(['--watch', '--watchAll', '--ui', '--watch=true'])
const isWatch = (args: readonly string[]) => args.some(a => WATCH.has(a))

const TEST_FILE = /(?:[._-](?:test|tests|spec|e2e|cy)\.\w+|(?:^|\/)test_[^/]+\.py|(?:Test|Tests|Spec)\.(?:php|java|kt|swift|cs|scala))(?:::?[^/]*)?$/
const FILE_LIMIT = 3
/** Options whose value can look like a test file: a config named after the suite it runs. */
const FILE_OPTIONS = new Set(['-c', '--config', '-p', '--project', '--exclude', '--ignore', '--setupFiles', '--rootdir'])

/** True for a run on a few named test files, which costs what one file costs. */
function isFewFiles(args: readonly string[]): boolean {
  const files = args.filter((a, i) => !a.startsWith('-') && !FILE_OPTIONS.has(args[i - 1] ?? '') && TEST_FILE.test(a))
  return files.length > 0 && files.length <= FILE_LIMIT && !files.some(f => /[*{?$]/.test(f))
}

const NARROW_NAMES = new Set(['typecheck', 'typechecks', 'types', 'type', 'tsc', 'typescript'])
const WIDE_NAMES = new Set(['test', 'tests', 'unit', 'e2e', 'integration', 'spec', 'coverage', 'build', 'builds', 'compile', 'bundle', 'check', 'checks', 'verify', 'validate', 'ci'])
const LIGHT_NAMES = new Set(['watch', 'dev', 'start', 'serve', 'server', 'preview', 'ui', 'open', 'clean', 'format', 'fmt', 'prettier', 'install', 'seed', 'migrate', 'generate', 'report'])
const LINT_WORDS = new Set(['check', 'checks', 'verify', 'validate', 'ci'])

const partsOf = (name: string) => name.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase().split(/[^a-z0-9]+/)

/** What a package script or a make target does, judged by its name: `test:unit`, `type-check`, `build`. */
function weightOfName(name: string): Weight | null {
  const named = partsOf(name)
  // `lint:check` and `lint:ci` only lint; `lint-and-test` does more.
  const parts = named.includes('lint') ? named.filter(p => !LINT_WORDS.has(p)) : named
  if (parts.some(p => LIGHT_NAMES.has(p))) return null
  if (parts.some(p => NARROW_NAMES.has(p))) return 'narrow'
  return parts.some(p => WIDE_NAMES.has(p)) ? 'wide' : null
}

const named = (args: readonly string[]) => args.filter(a => !a.startsWith('-') && !ASSIGNMENT.test(a))
const hasAny = (args: readonly string[], names: readonly string[]) => named(args).some(a => names.includes(a))
const startsWith = (args: readonly string[], names: readonly string[]) => names.includes(named(args)[0] ?? '')

type Rule = (args: readonly string[]) => Weight | null
const wideIf = (isHeavy: boolean): Weight | null => (isHeavy ? 'wide' : null)
const suite: Rule = args => wideIf(!isFewFiles(args))
const sub = (...names: string[]): Rule => args => wideIf(startsWith(args, names))
const typecheck: Rule = args => (args.some(a => ['-w', '-v', '-watch'].includes(a) || /\.(?:[cm]?tsx?|py)$/.test(a)) ? null : 'narrow')
const gradle: Rule = args => wideIf(named(args).some(a => /(?:build|assemble|bundle|test|check|compile|install|lint|connected)/i.test(a)))
const maven: Rule = args => wideIf(hasAny(args, ['compile', 'test', 'package', 'verify', 'install', 'deploy']))

/** `build` in `docker compose -f a.yml build api`. */
const dockerCommandOf = (args: readonly string[]) => args.filter((a, i) => !a.startsWith('-') && !/^(?:-f|--file|-p|--project-name|--profile|--env-file|--builder|--progress|--parallel|--ansi)$/.test(args[i - 1] ?? ''))[1] ?? ''

const isHeavyMake = (targets: readonly string[]) => targets.length === 0 || targets.some(t => t === 'all' || weightOfName(t) !== null)

/** The targets of a make line; with none, make builds its default. */
const makeTargetsOf = (args: readonly string[]) => args.filter((a, i) => !a.startsWith('-') && !ASSIGNMENT.test(a) && !['-C', '-f', '-j'].includes(args[i - 1] ?? ''))

const RULES: Record<string, Rule> = {
  vitest: args => (startsWith(args, ['watch', 'dev', 'list', 'init']) ? null : suite(args)),
  jest: suite,
  mocha: suite,
  ava: suite,
  rspec: suite,
  phpunit: suite,
  pest: suite,
  paratest: suite,
  pytest: suite,
  'py.test': suite,
  tox: () => 'wide',
  nox: () => 'wide',
  playwright: args => (startsWith(args, ['test']) ? suite(args) : null),
  cypress: args => wideIf(startsWith(args, ['run']) && !args.some(a => a.startsWith('--spec'))),
  deno: args => (startsWith(args, ['test']) ? suite(args) : startsWith(args, ['check']) ? 'narrow' : null),
  node: args => (args.includes('--test') ? suite(args) : null),
  php: args => (startsWith(args, ['artisan']) && named(args)[1] === 'test' ? suite(args) : /(?:^|\/)(?:phpunit|pest|paratest)$/.test(named(args)[0] ?? '') ? suite(args) : null),
  tsc: typecheck,
  tsgo: typecheck,
  'vue-tsc': typecheck,
  'svelte-check': typecheck,
  pyright: typecheck,
  basedpyright: typecheck,
  mypy: typecheck,
  phpstan: args => (startsWith(args, ['analyse', 'analyze']) ? 'wide' : null),
  next: sub('build'),
  nuxt: sub('build', 'generate', 'typecheck'),
  nuxi: sub('build', 'generate', 'typecheck'),
  vite: sub('build'),
  astro: sub('build', 'check'),
  remix: sub('build', 'vite:build'),
  'react-router': sub('build', 'typecheck'),
  ng: sub('build', 'test'),
  parcel: sub('build'),
  webpack: args => wideIf(!startsWith(args, ['serve', 'watch']) && !args.includes('-w')),
  rollup: args => wideIf(!args.includes('-w') && args.length > 0),
  tsup: () => 'wide',
  storybook: sub('build'),
  'build-storybook': () => 'wide',
  'electron-builder': () => 'wide',
  'electron-vite': sub('build'),
  tauri: sub('build'),
  turbo: args => {
    const tasks = named(args).filter(a => a !== 'run')
    return wideIf(tasks.some(t => weightOfName(t) !== null || partsOf(t).includes('lint')))
  },
  nx: args => wideIf(startsWith(args, ['run-many', 'affected', 'build', 'test']) || (startsWith(args, ['run']) && weightOfName(named(args)[1] ?? '') !== null)),
  lerna: args => wideIf(startsWith(args, ['run']) && weightOfName(named(args)[1] ?? '') !== null),
  xcodebuild: args => wideIf(!args.some(a => /^-(?:list|version|showsdks|showBuildSettings|showdestinations|help)$/.test(a))),
  swift: sub('build', 'test'),
  expo: sub('run:ios', 'run:android', 'export'),
  'react-native': sub('run-ios', 'run-android', 'build-ios', 'build-android', 'bundle'),
  eas: args => wideIf(startsWith(args, ['build']) && args.includes('--local')),
  flutter: args => (startsWith(args, ['test']) ? suite(args) : wideIf(startsWith(args, ['build', 'run', 'drive']))),
  gradle,
  gradlew: gradle,
  mvn: maven,
  mvnw: maven,
  cargo: args => wideIf(startsWith(args.filter(a => !a.startsWith('+')), ['build', 'b', 'test', 't', 'check', 'c', 'clippy', 'bench', 'nextest', 'install'])),
  go: args => wideIf((startsWith(args, ['test', 'vet']) && args.some(a => a.includes('...'))) || startsWith(args, ['build', 'install'])),
  dotnet: sub('build', 'test', 'publish'),
  cmake: args => wideIf(args.includes('--build')),
  ctest: () => 'wide',
  ninja: () => 'wide',
  bazel: sub('build', 'test'),
  make: args => wideIf(!args.includes('-n') && isHeavyMake(makeTargetsOf(args))),
  docker: args => wideIf(startsWith(args, ['build']) || (startsWith(args, ['buildx', 'compose']) && ['build', 'bake'].includes(dockerCommandOf(args)))),
}

const MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const MANAGER_VALUES = new Set(['--filter', '-F', '-C', '--dir', '--prefix', '--cwd', '--workspace', '--workspace-concurrency'])
const MANAGER_COMMANDS = new Set(['install', 'i', 'ci', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade', 'why', 'ls', 'list', 'outdated', 'audit', 'publish', 'pack', 'link', 'init', 'create', 'config', 'store', 'info', 'view', 'cache', 'login', 'dedupe', 'rebuild', 'build', 'pm'])

function heavyOfManager(manager: string, args: readonly string[]): Heavy | null {
  let rest = [...args]
  const skipOptions = () => {
    while (rest[0]?.startsWith('-')) rest = rest.slice(MANAGER_VALUES.has(rest[0]) || (manager === 'npm' && rest[0] === '-w') ? 2 : 1)
  }
  skipOptions()
  if (manager === 'yarn' && rest[0] === 'workspace') rest = rest.slice(2)
  if (manager === 'yarn' && rest[0] === 'workspaces') rest = rest.slice(2)
  skipOptions()
  const command = rest[0]
  if (command === undefined) return null
  if (command === 'exec' || command === 'dlx' || command === 'x') {
    rest = rest.slice(1)
    skipOptions()
    return heavyOf(rest)
  }
  const isRun = command === 'run' || command === 'run-script'
  if (isRun) {
    rest = rest.slice(1)
    skipOptions()
  } else if (manager === 'npm' && !['test', 't', 'tst'].includes(command)) return null
  else if (manager === 'bun' && command === 'test') return heavyOfTool('bun test', rest.slice(1), suite)
  // pnpm and yarn run a script under its bare name; only npm and bun have a `build` of their own.
  else if (MANAGER_COMMANDS.has(command) && !(command === 'build' && manager !== 'bun')) return null
  const [script = '', ...scriptArgs] = rest
  const tool = RULES[baseOf(script)]
  if (tool && !WIDE_NAMES.has(script) && !NARROW_NAMES.has(script)) return heavyOf(rest)
  const weight = weightOfName(['t', 'tst'].includes(script) ? 'test' : script)
  return weight ? heavyOfTool(`${manager} ${isRun ? 'run ' : ''}${script}`, scriptArgs, args => (partsOf(script).some(p => p === 'test' || p === 'tests' || p === 'e2e' || p === 'unit') && isFewFiles(args) ? null : weight)) : null
}

const heavyOfTool = (name: string, args: readonly string[], rule: Rule): Heavy | null => {
  if (args.some(a => INFO.has(a)) || isWatch(args)) return null
  const weight = rule(args)
  return weight ? { name, weight } : null
}

const SCRIPT_NAMES = new Set(['test', 'tests', 'build', 'typecheck', 'e2e'])

/** A shell script named after a suite or a build: `./scripts/test.sh`. */
const heavyOfScript = (file: string): Heavy | null => {
  const parts = partsOf(baseOf(file))
  return /\.(?:ba|z)?sh$/.test(file) && parts.some(p => SCRIPT_NAMES.has(p)) && !parts.some(p => LIGHT_NAMES.has(p)) ? { name: baseOf(file), weight: 'wide' } : null
}

function heavyOf(words: readonly string[]): Heavy | null {
  const [head, ...args] = unwrap(words)
  if (head === undefined) return null
  // `npx vitest@latest` runs vitest.
  const name = baseOf(head).replace(/(.)@.*$/, '$1')
  if (MANAGERS.has(name)) return heavyOfManager(name, args)
  if (/^python[\d.]*$/.test(name)) return args[0] === '-m' ? heavyOf(args.slice(1)) : null
  const rule = Object.hasOwn(RULES, name) ? RULES[name] : undefined
  if (rule) return heavyOfTool(startsWith(args, ['build', 'test', 'run', 'check']) ? `${name} ${named(args)[0]}` : name, args, rule)
  if (isShell(head)) {
    const script = args.findIndex(a => !a.startsWith('-'))
    // `bash -n` only reads the script.
    return script < 0 || args.slice(0, script).includes('-n') ? null : heavyOfScript(args[script] as string)
  }
  return heavyOfScript(head)
}

/** The `-C` folders and the subcommand of a git command line. */
function gitOf(args: readonly string[]): { dirs: string[]; rest: string[] } {
  const dirs: string[] = []
  let i = 0
  for (; args[i]?.startsWith('-'); i++) {
    if (args[i] === '-C') dirs.push(args[++i] ?? '')
    else if (args[i] === '-c' || args[i] === '--git-dir' || args[i] === '--work-tree') i++
  }
  return { dirs, rest: args.slice(i) }
}

/** What a Bash command runs that can load the machine. Reads the text alone: it starts nothing and reads no file. */
export function workOf(command: string, depth = 0): Work {
  let heavy: Heavy | null = null
  const pushes: string[][] = []
  let cds: string[] = []
  const outer: string[][] = []
  const keep = (found: Heavy | null) => {
    if (found && (!heavy || (heavy.weight === 'narrow' && found.weight === 'wide'))) heavy = found
  }
  if (depth > MAX_DEPTH) return { heavy, pushes }
  for (const words of simpleCommandsOf(command)) {
    if (words === OPEN) outer.push([...cds])
    if (words === CLOSE) cds = outer.pop() ?? cds
    if (words === OPEN || words === CLOSE) continue
    const [head = '', ...args] = unwrap(words)
    const name = baseOf(head)
    const inline = name === 'eval' ? args.join(' ') : isShell(head) ? args[args.findIndex(a => /^-[a-z]*c$/.test(a)) + 1 || args.length] : undefined
    if (inline !== undefined) {
      const inner = workOf(inline, depth + 1)
      keep(inner.heavy)
      pushes.push(...inner.pushes.map(p => [...cds, ...p]))
    } else if (name === 'cd') cds.push(args.find(a => !a.startsWith('-')) ?? '~')
    else if (name === 'git') {
      const { dirs, rest } = gitOf(args)
      if (rest[0] === 'push' && !rest.includes('--no-verify') && !rest.includes('--help')) pushes.push([...cds, ...dirs])
    } else keep(heavyOf(words))
  }
  return { heavy, pushes }
}
