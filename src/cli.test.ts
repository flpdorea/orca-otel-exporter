import { assert, test } from 'orca/testing'
import { CliError, cliCommands, execCli, isSafeValue, resultOf } from './cli'

test('the CLI is the launcher Orca names, or orca and orca-ide from the PATH', () => {
  assert.deepEqual(cliCommands({ ORCA_CLI_COMMAND: ' /Applications/Orca.app/orca ' }), ['/Applications/Orca.app/orca'])
  assert.deepEqual(cliCommands({}), ['orca', 'orca-ide'])
})

test('an answer gives its result, a refusal its code only, and anything else is a parse failure', () => {
  assert.deepEqual(resultOf('{"ok":true,"result":{"bots":[]}}'), { bots: [] })
  const failure = (stdout: string): unknown => {
    try {
      resultOf(stdout)
    } catch (error) {
      return error instanceof CliError ? [error.failure, error.message] : error
    }
    return 'no error'
  }
  assert.deepEqual(failure('{"ok":false,"error":{"code":"runtime_unavailable","message":"a secret path"}}'), ['call', 'the Orca CLI refused: runtime_unavailable'])
  assert.deepEqual(failure('{"ok":false,"error":{"code":"a prompt, or anything else that is not a code"}}'), ['call', 'the Orca CLI refused: no reason given'])
  assert.deepEqual(failure('Usage: orca'), ['parse', 'the Orca CLI did not answer in JSON'])
  assert.deepEqual(failure('[]'), ['parse', 'the Orca CLI answered something other than an object'])
  assert.deepEqual(failure('{"ok":true,"result":[]}'), ['parse', "the Orca CLI's answer has no result"])
})

test('a command that is not installed gives way to the next, and none at all is a call failure', async () => {
  // Node refuses the --json flag: the second command ran, and its failure ends the search.
  const node = execCli(['orca-otel-no-such-command', process.execPath, 'orca-otel-nor-this-one'])
  await assert.rejects(node(['--version']), (error: unknown) => error instanceof CliError && /exit code \d+$/.test(error.message))
  await assert.rejects(execCli(['orca-otel-no-such-command'])(['bot', 'list']), (error: unknown) => error instanceof CliError && error.failure === 'call' && /ENOENT$/.test(error.message))
})

test('a command stopped half-way is a call failure, whatever it printed before', async () => {
  // Node prints, then is killed by the abort: its output is not taken for an answer.
  const abort = new AbortController()
  const running = execCli([process.execPath])(['-p', 'setTimeout(()=>0,60000).ref()&&1'], abort.signal)
  setTimeout(() => abort.abort(), 300)
  await assert.rejects(running, (error: unknown) => error instanceof CliError && error.failure === 'call')
})

test('a value from the CLI goes back to it only when it is a plain word that is no option', () => {
  assert.equal(isSafeValue('eyJ2ZXJzaW9uIjoyfQ=='), true)
  assert.equal(isSafeValue('200'), true)
  assert.equal(isSafeValue('--pairing-code'), false)
  assert.equal(isSafeValue('{"offset":2}'), false)
})

test('an argument that is not a plain word never reaches a command', async () => {
  await assert.rejects(execCli([process.execPath])(['-e', 'process.exit(0) // $(x)']), /refused/)
})
