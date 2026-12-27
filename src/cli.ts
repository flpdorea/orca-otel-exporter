// Runs Orca's own CLI from the worker. Orca has no plugin events for bots or automation runs
// (stablyai/orca#73417, #73418), so the CLI is the only way to read them. Its JSON carries no
// stability promise: everything read from it is checked field by field (see polling.ts).
import { execFile } from 'node:child_process'

/** Runs `orca <args> --json` and resolves with what it printed. */
export type RunCli = (args: string[], signal?: AbortSignal) => Promise<string>

/** Why a read failed: the CLI could not be run or refused, or its answer was not what was expected. */
export type CliFailure = 'call' | 'parse'

export class CliError extends Error {
  constructor(
    readonly failure: CliFailure,
    message: string
  ) {
    super(message)
  }
}

const TIMEOUT_MS = 30_000
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024

/** Arguments are fixed words, numbers and the CLI's own cursors: anything else is refused. */
const SAFE_ARGUMENT = /^[A-Za-z0-9_=+/.:-]+$/

/** Whether a value the CLI returned, such as a cursor, can be handed back to it as an argument. */
export const isSafeValue = (value: string): boolean => SAFE_ARGUMENT.test(value) && !value.startsWith('-')

/** What an error code of the CLI looks like, such as `runtime_unavailable`. */
export const ERROR_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/

/**
 * The commands to try, in order. Orca names its launcher in `ORCA_CLI_COMMAND` on macOS and
 * Windows; on Linux it puts the CLI's folder first on the worker's `PATH`, as `orca` and, where
 * that name is taken (Nix), as `orca-ide`.
 */
export function cliCommands(env: NodeJS.ProcessEnv = process.env): string[] {
  const named = env.ORCA_CLI_COMMAND?.trim()
  return named ? [named] : ['orca', 'orca-ide']
}

function run(command: string, args: string[], signal?: AbortSignal): Promise<string> {
  // Node starts a Windows batch launcher only through a shell; the arguments are checked above.
  const batch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)
  return new Promise((resolve, reject) => {
    execFile(
      batch ? `"${command}"` : command,
      args,
      { timeout: TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true, shell: batch, signal },
      // A command that exits with an error still prints its JSON answer, which says why. One
      // that was stopped (too slow, too much output, the plugin ending) printed only part of it.
      (error, stdout) => (error && (!stdout || error.killed || typeof error.code !== 'number') ? reject(error) : resolve(stdout))
    )
  })
}

/** The CLI as the worker reaches it; the next command is tried only when one is not installed. */
export function execCli(commands: string[] = cliCommands()): RunCli {
  return async (args, signal) => {
    const unsafe = args.find((arg) => !SAFE_ARGUMENT.test(arg))
    if (unsafe !== undefined) throw new CliError('call', 'an argument for the Orca CLI was refused')
    let last: unknown
    for (const command of commands) {
      try {
        return await run(command, [...args, '--json'], signal)
      } catch (error) {
        last = error
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') break
      }
    }
    throw new CliError('call', `the Orca CLI could not be run: ${reason(last)}`)
  }
}

/** Why a command failed, without what it printed: that may hold names this plugin never logs. */
function reason(error: unknown): string {
  const { code, killed, name } = error as { code?: unknown; killed?: boolean; name?: string }
  if (name === 'AbortError') return 'the read was cut short'
  if (killed) return 'it ran too long and was stopped'
  if (typeof code === 'number') return `exit code ${code}`
  return typeof code === 'string' ? code : 'unknown error'
}

/** The `result` of the CLI's JSON answer `{ ok, result, error }`. */
export function resultOf(stdout: string): Record<string, unknown> {
  let body: unknown
  try {
    body = JSON.parse(stdout)
  } catch {
    throw new CliError('parse', 'the Orca CLI did not answer in JSON')
  }
  if (!isRecord(body)) throw new CliError('parse', 'the Orca CLI answered something other than an object')
  if (body.ok !== true) {
    const code = isRecord(body.error) ? body.error.code : null
    const error = typeof code === 'string' && ERROR_CODE.test(code) ? code : 'no reason given'
    throw new CliError('call', `the Orca CLI refused: ${error}`)
  }
  if (!isRecord(body.result)) throw new CliError('parse', "the Orca CLI's answer has no result")
  return body.result
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
