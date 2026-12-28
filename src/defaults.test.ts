import { assert, test } from 'orca/testing'
import { DEFAULTS_FILE, DefaultsFile } from './defaults'

/** A defaults file reader over `files` (path to text, or an error code), with what it logged. */
function reader(folder: string | undefined, files: Record<string, string | { code: string }>) {
  const logs: string[] = []
  const paths: string[] = []
  const file = new DefaultsFile(folder, (message) => logs.push(message), async (path) => {
    paths.push(path)
    const found = files[path]
    if (typeof found === 'string') return found
    throw Object.assign(new Error('a message naming /a/secret/path'), { code: found?.code ?? 'ENOENT' })
  })
  return { file, logs, paths, files }
}

const PATH = `/data/orca/${DEFAULTS_FILE}`

test('the defaults file gives the polling settings, from the user data folder', async () => {
  const { file, logs, paths } = reader('/data/orca', { [PATH]: '{"pollCli": true, "pollIntervalSeconds": 120}' })
  assert.deepEqual(await file.read(), { pollCli: true, pollIntervalSeconds: 120 })
  assert.deepEqual(paths, ['/data/orca/otel-exporter.json'])
  assert.deepEqual(logs, [])
})

test('no file, no folder or a folder that is not absolute is normal and silent', async () => {
  for (const folder of ['/data/orca', undefined, '', 'relative/folder']) {
    const { file, logs } = reader(folder, { [`relative/folder/${DEFAULTS_FILE}`]: '{"pollCli": true}' })
    assert.deepEqual(await file.read(), {}, String(folder))
    assert.deepEqual(logs, [], String(folder))
  }
})

test('a file that cannot be read or is not a JSON object is ignored, and said once', async () => {
  const cases: [string | { code: string }, string][] = [
    [{ code: 'EACCES' }, 'defaults file otel-exporter.json: cannot be read (EACCES); ignored'],
    [{ code: 'a code that is not one' }, 'defaults file otel-exporter.json: cannot be read (error); ignored'],
    ['{"pollCli": tru', 'defaults file otel-exporter.json: is not valid JSON; ignored'],
    ['[true]', 'defaults file otel-exporter.json: is not a JSON object; ignored'],
    ['null', 'defaults file otel-exporter.json: is not a JSON object; ignored'],
    [`{"pollCli": true, "x": "${'x'.repeat(70_000)}"}`, 'defaults file otel-exporter.json: is too large; ignored']
  ]
  for (const [content, message] of cases) {
    const { file, logs } = reader('/data/orca', { [PATH]: content })
    assert.deepEqual(await file.read(), {}, message)
    assert.deepEqual(await file.read(), {}, message)
    assert.deepEqual(logs, [message])
  }
})

test('a setting of the wrong type is left out alone, and nothing the file holds is logged', async () => {
  const { file, logs } = reader('/data/orca', { [PATH]: '{"pollCli": "a secret", "pollIntervalSeconds": 90, "token": "another secret"}' })
  assert.deepEqual(await file.read(), { pollIntervalSeconds: 90 })
  assert.deepEqual(logs, ['defaults file otel-exporter.json: pollCli must be true or false; only pollCli and pollIntervalSeconds are read from it'])
  const other = reader('/data/orca', { [PATH]: '{"pollCli": false, "pollIntervalSeconds": "60"}' })
  assert.deepEqual(await other.file.read(), { pollCli: false })
  assert.deepEqual(other.logs, ['defaults file otel-exporter.json: pollIntervalSeconds must be a number'])
})

test('a problem is said again only after it changed or went away', async () => {
  const { file, logs, files } = reader('/data/orca', { [PATH]: 'not json' })
  await file.read()
  await file.read()
  files[PATH] = '{"pollCli": true}'
  assert.deepEqual(await file.read(), { pollCli: true })
  files[PATH] = 'not json'
  assert.deepEqual(await file.read(), {})
  delete files[PATH]
  assert.deepEqual(await file.read(), {})
  assert.equal(logs.length, 2)
})
