import { expect, test } from 'claude-code/testing'

import { simpleCommandsOf, workOf } from '../hooks/commands'

const weigh = (command: string) => workOf(command).heavy?.weight ?? null
const weights = (commands: string[]) => Object.fromEntries(commands.map(c => [c, weigh(c)]))
const all = (commands: string[], weight: string | null) => Object.fromEntries(commands.map(c => [c, weight]))

test('test suites and builds are wide, however they are started', () => {
  const commands = [
    ...['npm test', 'npm t', 'npm run test:unit -- --coverage', 'pnpm test', 'pnpm -r test', 'pnpm --filter web test', 'pnpm -C apps/web run build', 'yarn workspace web build', 'yarn workspaces foreach -A run test'],
    ...['bun test', 'bun run build', 'npx vitest run', 'pnpm vitest', 'pnpm exec jest --runInBand', './node_modules/.bin/vitest run', 'npx playwright test', 'node --test', 'python3 -m pytest -q', 'uv run pytest', 'bundle exec rspec'],
    ...['go test ./...', 'cargo test', 'cargo +nightly build --release', 'swift build', 'xcodebuild -scheme App build', 'cd android && ./gradlew assembleDebug', 'mvn -q verify', 'make', 'make -j 8 test', 'cmake --build out'],
    ...['npx next build', 'pnpm turbo run lint', 'turbo build --filter=web', 'npx nx run-many -t test', 'npx expo run:ios', 'docker compose build api', 'bash scripts/test.sh', './build.sh'],
    ...['CI=1 NODE_ENV=test pnpm test 2>&1 | tail -20', 'cd apps/web && time nice -n 10 pnpm build', 'timeout 300 pnpm test', 'for p in a b; do pnpm --filter $p test; done', 'if ! pnpm test; then echo no; fi'],
    ...['bash -lc "cd web && pnpm test"', 'eval "pnpm test"', 'OUT=$(pnpm test 2>&1); echo "$OUT"', 'echo "$(npx vitest run)"', 'bash <<EOF\npnpm build\nEOF', 'cat > a.txt <<EOF\nhello\nEOF\npnpm test'],
    ...['npx vitest run --config vitest.e2e.ts', 'npx vitest run "src/**/*.test.ts"', 'npx vitest run -t "adds a row"', 'pnpm test --watch=false', 'pnpm typecheck && pnpm test'],
    ...['make clean build', 'caffeinate -s pnpm build', 'npx vitest@latest run', 'time -p make', 'uv run --with x pytest', 'docker compose -f a.yml build api', 'docker compose --progress plain build', 'pnpm lint-and-test', 'bash scripts/build.sh -n', '/usr/bin/time -p make', 'git commit -m "$(cat <<\'EOF\'\ndon\'t (1) stop\nEOF\n)" && pnpm test'],
  ]
  expect(weights(commands)).toEqual(all(commands, 'wide'))
})

test('a typecheck is narrow', () => {
  const commands = ['npx tsc --noEmit', 'pnpm typecheck', 'pnpm -r type-check', 'npm run check:types', 'pnpm lint:types', 'tsc -p tsconfig.json', 'npx vue-tsc --noEmit', 'mypy .', 'uv run pyright']
  expect(weights(commands)).toEqual(all(commands, 'narrow'))
})

test('light commands, and text that only names a heavy one, are left alone', () => {
  const commands = [
    ...['rg -n "pnpm test" .', "grep -rn 'vitest run' package.json", 'rg vitest', 'git commit -m "run pnpm test && pnpm build"', 'git log --grep=build', 'echo pnpm test', 'ls # pnpm test', 'cat vitest.config.ts', 'which tsc', 'man make'],
    ...["cat > README.md <<'EOF'\npnpm test\nEOF", 'git commit -F - <<EOF\npnpm build\nEOF\ngit status', 'gh pr create --body "$(cat <<\'EOF\'\npnpm test\nEOF\n)"', 'ssh host pnpm build', 'sed -i "" s/test/build/ a.sh', 'echo hi > test.sh'],
    ...['npx vitest run src/a.test.ts', 'pnpm test src/a.test.ts src/b.test.ts', 'pnpm --filter web test -- "src/a.spec.tsx"', 'bun test tests/a.test.ts', 'pytest tests/test_a.py::test_b', 'npx playwright test e2e/login.spec.ts:12'],
    ...['npx jest -c jest.config.js a.test.js', 'go test ./pkg/a', 'bundle exec rspec spec/a_spec.rb:3', 'npx tsc --version', 'npx vitest --help', 'npx playwright test --list', 'npx playwright install', 'xcodebuild -list', './gradlew tasks'],
    ...['pnpm install', 'npm ci', 'pnpm add -D vitest', 'pnpm why webpack', 'pnpm dev', 'pnpm run build:watch', 'npx tsc --watch', 'npx next dev', 'pnpm lint', 'make clean', 'cargo fmt', 'docker ps', 'npm run format:check', 'node build.js', 'git status'],
    ...['command -v tsc', 'pnpm run lint:check', 'pnpm lint:ci', 'docker compose logs build', 'bash -n scripts/build.sh', 'cat <<\\EOF\npnpm test\nEOF', 'npx webpack -w'],
    ...['', '"', '$(', "'unclosed", '<<EOF', 'constructor', 'pnpm toString'],
  ]
  expect(weights(commands)).toEqual(all(commands, null))
})

test('a push is found with the folders that lead to it', () => {
  expect(workOf('git push -u origin HEAD').pushes).toEqual([[]])
  expect(workOf('cd "my app" && git -C web push && gh pr create').pushes).toEqual([['my app', 'web']])
  expect(workOf('(cd a && ls); (cd b && git push)').pushes).toEqual([['b']])
  expect(workOf('cd "$DIR" && git push').pushes).toEqual([['$DIR']])
  expect(workOf('git commit -m "$(cat <<\'EOF\'\nIt doesn\'t wait\nEOF\n)" && git push').pushes).toEqual([[]])
  expect(workOf('git push --no-verify').pushes).toEqual([])
  expect(workOf('git stash push -m x; git commit -m "git push"').pushes).toEqual([])
})

test('a long command is read in no time', () => {
  const body = 'echo "some $(date) text" | sed s/a/b/ \n'.repeat(5000)
  const start = performance.now()
  simpleCommandsOf(`cat > f <<'EOF'\n${body}EOF\n${body}`)
  expect(performance.now() - start).toBeLessThan(2000)
})
