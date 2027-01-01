// Loaded before the app's own code (helpers.ts): what each engine writes to stderr, and how it ends, is also added to
// the file in PB_TEST_ENGINE_LOG.
const childProcess = require('node:child_process')
const { appendFileSync } = require('node:fs')

const { spawn } = childProcess
childProcess.spawn = function (program, ...rest) {
  const child = spawn.call(this, program, ...rest)
  if (!/petalbook-engine/.test(String(program))) return child
  const note = (text) => {
    try {
      appendFileSync(process.env.PB_TEST_ENGINE_LOG, text)
    } catch {
      // The folder of the run is gone already.
    }
  }
  const stamp = () => new Date().toISOString().slice(11, 23)
  note(`[${stamp()} engine ${child.pid} starts: ${rest[0]?.[0] ?? ''}]\n`)
  // (Not "data" on the stream: the app reads it, and must be the one that sets it going.)
  const { stderr } = child
  const push = stderr?.push
  if (push)
    stderr.push = function (chunk, ...more) {
      if (chunk) note(String(chunk).replace(/(\S)\?[^\s"']+/g, '$1?…'))
      return push.call(this, chunk, ...more)
    }
  child.once('exit', (code, signal) => note(`[${stamp()} engine ${child.pid} ended: ${signal ?? code}]\n`))
  return child
}
