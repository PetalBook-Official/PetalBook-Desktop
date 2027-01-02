// Runs every test of the running app, one file after the other. What is given goes to
// the test runner: `npm run test:app -- --test-shard=1/2` runs one half of the files.
import { spawnSync } from 'node:child_process'

const { status } = spawnSync(
  process.execPath,
  [
    '--test',
    '--test-concurrency=1',
    '--test-timeout=600000',
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    '--test-reporter=./test/app/failures.ts',
    '--test-reporter-destination=stdout',
    ...process.argv.slice(2),
    'test/app/*.test.ts',
  ],
  { stdio: 'inherit' },
)
process.exit(status ?? 1)
