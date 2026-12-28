// Defaults for settings from a file, for setups that configure Orca declaratively: Orca has no
// way yet to set a plugin's settings outside the app. A value here is used only while the
// setting was never changed in Orca's Settings.
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

/** The file's name, in Orca's user data folder (`ORCA_USER_DATA_PATH`). */
export const DEFAULTS_FILE = 'otel-exporter.json'

/** More than any honest file holds; a larger one is not parsed. */
const MAX_LENGTH = 65_536

/** The settings the file may give a default for. */
export type FileDefaults = { pollCli?: boolean; pollIntervalSeconds?: number }

export type ReadText = (path: string) => Promise<string>

/**
 * Reads the defaults file. A missing file is normal and says nothing. A file that cannot be
 * read or is not what is expected is ignored, in whole or for that setting, and logged once
 * until the problem changes. Nothing the file holds is ever logged.
 */
export class DefaultsFile {
  private said = ''

  constructor(
    private readonly folder: string | undefined,
    private readonly log: (message: string) => void,
    private readonly readText: ReadText = (path) => readFile(path, 'utf8')
  ) {}

  async read(): Promise<FileDefaults> {
    const found: FileDefaults = {}
    const problem = await this.fill(found)
    if (problem !== this.said) {
      this.said = problem
      if (problem) {
        this.log(`defaults file ${DEFAULTS_FILE}: ${problem}`)
      }
    }
    return found
  }

  /** Puts the file's valid values in `found`; returns what is wrong with it, or ''. */
  private async fill(found: FileDefaults): Promise<string> {
    if (!this.folder || !isAbsolute(this.folder)) {
      return ''
    }
    let text: string
    try {
      text = await this.readText(join(this.folder, DEFAULTS_FILE))
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (code === 'ENOENT') {
        return ''
      }
      return `cannot be read (${typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'error'}); ignored`
    }
    if (text.length > MAX_LENGTH) {
      return 'is too large; ignored'
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return 'is not valid JSON; ignored'
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return 'is not a JSON object; ignored'
    }
    const values = parsed as Record<string, unknown>
    const wrong: string[] = []
    if (Object.hasOwn(values, 'pollCli')) {
      if (typeof values.pollCli === 'boolean') {
        found.pollCli = values.pollCli
      } else {
        wrong.push('pollCli must be true or false')
      }
    }
    if (Object.hasOwn(values, 'pollIntervalSeconds')) {
      if (typeof values.pollIntervalSeconds === 'number' && Number.isFinite(values.pollIntervalSeconds)) {
        found.pollIntervalSeconds = values.pollIntervalSeconds
      } else {
        wrong.push('pollIntervalSeconds must be a number')
      }
    }
    if (Object.keys(values).some((key) => key !== 'pollCli' && key !== 'pollIntervalSeconds')) {
      wrong.push('only pollCli and pollIntervalSeconds are read from it')
    }
    return wrong.join('; ')
  }
}
