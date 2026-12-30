// A test reporter that tells each failure as it happens. The usual one gives the
// reasons only after the last test, and a run that is cut off never gets there.
import type { TestEvent } from 'node:test/reporters'
import { inspect } from 'node:util'

export default async function* failures(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  for await (const event of source) {
    if (event.type !== 'test:fail') continue
    const { name, file, line, details } = event.data
    const { cause } = details.error
    // Known to fail.
    if (event.data.todo) continue
    // Of a file or a group only the count of what failed in it.
    if ((details.error as { failureType?: string }).failureType === 'subtestsFailed') continue
    yield `\nFAILED ${name} (${file}:${line})\n${inspect(cause ?? details.error)}\n\n`
  }
}
