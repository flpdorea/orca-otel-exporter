// Opt-in polling of Orca's CLI for what its plugin API does not offer yet: which bot each
// workspace is under, the bots and automations there are, and how automation runs end. The CLI's
// JSON has no stability promise, so every field is checked: a record that is not what was expected
// is left out and counted as a parse failure, and a read that fails keeps the last good answer.
import type { BotLabel, BotPlaces } from './catalog'
import { trimPath } from './catalog'
import { type CliFailure, CliError, ERROR_CODE, isRecord, isSafeValue, resultOf, type RunCli } from './cli'
import type { Attributes, Metric } from './otlp'
import { METRICS, metric, VALUES } from './signals'
import { Counter, Histogram } from './tracker'

type Command = (typeof VALUES)['orca.cli.command'][number]
type Trigger = (typeof VALUES)['orca.automation.trigger'][number]
type FinalStatus = (typeof VALUES)['orca.automation.run.status'][number]
type WaitReason = (typeof VALUES)['orca.automation.wait.reason'][number]

const COMMANDS: readonly Command[] = VALUES['orca.cli.command']
const FAILURES: readonly CliFailure[] = VALUES['orca.cli.failure']
const TRIGGERS: readonly string[] = VALUES['orca.automation.trigger']
const FINAL: readonly string[] = VALUES['orca.automation.run.status']
/** The statuses of a run still under way. */
const OPEN_STATUSES = ['pending', 'dispatching', 'dispatched']
const WAIT_REASONS: readonly string[] = VALUES['orca.automation.wait.reason']

/** The OpenTelemetry value for an error outside the known set. */
const OTHER_ERROR = '_OTHER'
const MAX_ERROR_CODES = 64

const PAGE_SIZE = 100
const MAX_PAGES = 10
/** `worktree ps` lists this many workspaces at most. */
const WORKSPACE_LIMIT = 2000
/** Runs older than this are no longer followed. */
const HORIZON_MS = 7 * 24 * 3600_000

type Bot = { name: string; paused: boolean | null }
type Automation = { botId: string | null; enabled: boolean | null }
type Run = {
  id: string
  automationId: string
  createdAt: number
  trigger: Trigger
  /** null while the run is under way. */
  status: FinalStatus | null
  errorCode: string | null
  /** Seconds between the scheduled time and the hand-over to the agent, for a scheduled run. */
  startDelay: number | null
  waiting: WaitReason | null
}
type Known = { createdAt: number; final: boolean; delayed: boolean }

/** What the poller needs from the workspace catalog. */
export type BotSink = {
  setBots(bots: BotPlaces | null): void
  botLabel(name: string): BotLabel
  /** Whether a project filter is set: an automation with no bot to match against one stays out. */
  filtered(): boolean
}

type CounterPoint = { attributes: Attributes; value: number }
type HistogramPoint = ReturnType<Histogram['points']>[number]

/**
 * A counter whose series start at 0: what is added shows from the second time the points are
 * read. Runs are few, and a series that first appears at 1 hides that run from `increase()`.
 */
class LateCounter {
  private counter = new Counter()
  private pending: Attributes[] = []
  add(attributes: Attributes): void {
    this.counter.add(attributes, 0)
    this.pending.push(attributes)
  }
  points(): CounterPoint[] {
    const points = this.counter.points().map((point) => ({ ...point }))
    for (const attributes of this.pending.splice(0)) this.counter.add(attributes)
    return points
  }
}

/** The same for a histogram: a series is first read empty. */
class LateHistogram {
  private histogram: Histogram
  private pending: [Attributes, number][] = []
  constructor(private bounds: number[]) {
    this.histogram = new Histogram(bounds)
  }
  record(attributes: Attributes, value: number): void {
    this.pending.push([attributes, value])
  }
  points(): HistogramPoint[] {
    const points = this.histogram.points().map((point) => ({ ...point, counts: [...point.counts] }))
    const present = new Set(points.map((point) => JSON.stringify(point.attributes)))
    for (const [attributes, value] of this.pending.splice(0)) {
      const key = JSON.stringify(attributes)
      if (!present.has(key)) {
        present.add(key)
        points.push({ attributes, counts: new Array<number>(this.bounds.length + 1).fill(0), sum: 0, count: 0 })
      }
      this.histogram.record(attributes, value)
    }
    return points
  }
}

/** One record of a list: what it holds, or null when a field is not what was expected. */
type Read<T> = (record: Record<string, unknown>) => T | null

/** The records of `list` that read well, and whether any did not. */
function readAll<T>(list: unknown, read: Read<T>): { items: T[]; dropped: boolean } {
  if (!Array.isArray(list)) throw new CliError('parse', 'the Orca CLI answered without the list expected')
  const items: T[] = []
  let dropped = false
  for (const record of list) {
    const item = isRecord(record) ? read(record) : null
    if (item === null) dropped = true
    else items.push(item)
  }
  return { items, dropped }
}

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)
const time = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null)

const readPlace: Read<{ path: string; bot: string | null; home: boolean }> = (row) => {
  const path = text(row.path)
  if (path === null) return null
  // A workspace under no bot has no `bot` field.
  if (row.bot !== undefined && row.bot !== null && text(row.bot) === null) return null
  return { path: trimPath(path), bot: text(row.bot), home: row.botHome === true }
}

const readBot: Read<{ id: string } & Bot> = (row) => {
  const id = text(row.id)
  const name = text(row.name)
  if (id === null || name === null) return null
  return { id, name, paused: typeof row.paused === 'boolean' ? row.paused : null }
}

const readAutomation: Read<{ id: string } & Automation> = (row) => {
  const id = text(row.id)
  if (id === null) return null
  // An automation that runs in a project, not as a bot, has no `bot` field.
  let botId: string | null = null
  if (row.bot !== undefined && row.bot !== null) {
    botId = isRecord(row.bot) ? text(row.bot.botId) : null
    if (botId === null) return null
  }
  return { id, botId, enabled: typeof row.enabled === 'boolean' ? row.enabled : null }
}

const readRun: Read<Run> = (row) => {
  const id = text(row.id)
  const automationId = text(row.automationId)
  const createdAt = time(row.createdAt)
  const status = text(row.status)
  const trigger = text(row.trigger)
  if (id === null || automationId === null || createdAt === null || status === null || trigger === null) return null
  if (!TRIGGERS.includes(trigger) || (!FINAL.includes(status) && !OPEN_STATUSES.includes(status))) return null
  const scheduledFor = time(row.scheduledFor)
  const dispatchedAt = time(row.dispatchedAt)
  const waitingOn = isRecord(row.waiting) ? text(row.waiting.on) : null
  return {
    id,
    automationId,
    createdAt,
    trigger: trigger as Trigger,
    status: FINAL.includes(status) ? (status as FinalStatus) : null,
    errorCode: text(row.errorCode),
    startDelay: trigger === 'scheduled' && scheduledFor !== null && dispatchedAt !== null ? Math.max(0, (dispatchedAt - scheduledFor) / 1000) : null,
    waiting: waitingOn !== null && WAIT_REASONS.includes(waitingOn) ? (waitingOn as WaitReason) : null
  }
}

/** A run that names something this plugin does not know as what it waits on: the wait is not counted. */
const unknownWait = (row: Record<string, unknown>): boolean => {
  const on = isRecord(row.waiting) ? text(row.waiting.on) : null
  return on !== null && !WAIT_REASONS.includes(on)
}

export class Poller {
  private running = false
  private stopped = false
  private abort: AbortController | null = null
  private failures = new Counter()
  private runs = new LateCounter()
  private delays = new LateHistogram([...METRICS.automationStartDelay.bounds])
  private bots: Map<string, Bot> | null = null
  private automations: Map<string, Automation> | null = null
  private open: Run[] | null = null
  /** Runs seen so far, so each counts once; the first read only takes note of what is there. */
  private known = new Map<string, Known>()
  private baselineAt: number | null = null
  private errorCodes = new Set<string>()
  private gaugeKeys = new Map<string, Attributes>()
  private logged = new Set<string>()

  constructor(
    private run: RunCli,
    private sink: BotSink,
    private log: (message: string) => void = () => {}
  ) {
    // Every failure series exists at 0 from the start, so a rate over it has a first sample.
    for (const command of COMMANDS) for (const failure of FAILURES) this.failures.add(this.failureKey(command, failure), 0)
  }

  private failureKey(command: Command, failure: CliFailure): Attributes {
    return { 'orca.cli.command': command, 'orca.cli.failure': failure }
  }

  /** Counts a failed read and logs its reason once per command and kind, never the CLI's output. */
  private failed(command: Command, error: unknown): void {
    const failure: CliFailure = error instanceof CliError ? error.failure : 'call'
    this.failures.add(this.failureKey(command, failure))
    const key = `${command} ${failure}`
    if (this.logged.has(key)) return
    this.logged.add(key)
    this.log(`reading \`orca ${command}\` failed (${failure}): ${error instanceof Error ? error.message : String(error)}`)
  }

  private async read<T>(command: Command, args: string[], list: string, read: Read<T>): Promise<{ items: T[]; result: Record<string, unknown> }> {
    const result = resultOf(await this.run([...command.split(' '), ...args], this.abort?.signal))
    const { items, dropped } = readAll(result[list], read)
    if (dropped) this.failed(command, new CliError('parse', 'some records were not what was expected and were left out'))
    return { items, result }
  }

  /**
   * Reads the CLI once. Returns false, reading nothing, while the read before is still running:
   * polls never overlap, and a slow one costs its cycle.
   */
  async poll(nowMs: number): Promise<boolean> {
    if (this.running || this.stopped) return false
    this.running = true
    this.abort = new AbortController()
    try {
      await this.step('worktree ps', () => this.readPlaces())
      await this.step('bot list', () => this.readBots())
      await this.step('automations list', () => this.readAutomations())
      await this.step('automations runs', () => this.readRuns(nowMs))
    } finally {
      this.running = false
      this.abort = null
    }
    return true
  }

  /** One read: its failure is counted and never reaches the caller. */
  private async step(command: Command, read: () => Promise<void>): Promise<void> {
    if (this.stopped) return
    try {
      await read()
    } catch (error) {
      if (!this.stopped) this.failed(command, error)
    }
  }

  private async readPlaces(): Promise<void> {
    const { items, result } = await this.read('worktree ps', ['--limit', String(WORKSPACE_LIMIT)], 'worktrees', readPlace)
    if (result.truncated === true && !this.logged.has('truncated')) {
      this.logged.add('truncated')
      this.log(`Orca lists more than ${WORKSPACE_LIMIT} workspaces: the bots of the ones left out are unknown`)
    }
    const byPath = new Map<string, string>()
    const homes = new Map<string, string>()
    for (const { path, bot, home } of items) {
      if (bot === null) continue
      byPath.set(path, bot)
      if (home) homes.set(bot, path)
    }
    if (!this.stopped) this.sink.setBots({ byPath, homes })
  }

  private async readBots(): Promise<void> {
    const { items } = await this.read('bot list', [], 'bots', readBot)
    if (items.some((bot) => bot.paused === null)) this.failed('bot list', new CliError('parse', 'a bot does not say whether it is paused'))
    this.bots = new Map(items.map(({ id, ...bot }) => [id, bot]))
  }

  private async readAutomations(): Promise<void> {
    const { items } = await this.read('automations list', [], 'automations', readAutomation)
    if (items.some((automation) => automation.enabled === null)) {
      this.failed('automations list', new CliError('parse', 'an automation does not say whether it is enabled'))
    }
    this.automations = new Map(items.map(({ id, ...automation }) => [id, automation]))
  }

  /**
   * Reads the run history, newest first, a page at a time, as far back as the oldest run still
   * under way, and no further than a page that holds a run already seen.
   */
  private async readRuns(nowMs: number): Promise<void> {
    const first = this.baselineAt === null
    const horizon = nowMs - HORIZON_MS
    let oldestOpen = Infinity
    for (const run of this.known.values()) if (!run.final) oldestOpen = Math.min(oldestOpen, run.createdAt)
    const runs: Run[] = []
    let cursor: string | null = null
    let oddWait = false
    let oddCursor = false
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const { items, result } = await this.read<Run>(
        'automations runs',
        ['--limit', String(PAGE_SIZE), ...(cursor ? ['--cursor', cursor] : [])],
        'runs',
        (row) => {
          oddWait ||= unknownWait(row)
          return readRun(row)
        }
      )
      runs.push(...items)
      cursor = text(result.nextCursor)
      // A cursor that cannot go back as an argument ends the read with the pages there are.
      if (cursor !== null && !isSafeValue(cursor)) {
        oddCursor = true
        cursor = null
      }
      const oldest = Math.min(...items.map((run) => run.createdAt))
      const reachedKnown = !first && items.some((run) => this.known.has(run.id)) && oldest <= oldestOpen
      if (cursor === null || items.length === 0 || oldest < horizon || reachedKnown) break
    }
    if (oddWait) this.failed('automations runs', new CliError('parse', 'a run waits on something unknown'))
    if (oddCursor) this.failed('automations runs', new CliError('parse', 'the cursor for the next page was not what was expected'))
    this.baselineAt ??= nowMs
    // A run past the horizon is no longer followed, nor remembered: taking note of it again
    // would count it on every read.
    for (const run of runs) if (run.createdAt >= horizon) this.note(run, first)
    for (const [id, run] of this.known) if (run.createdAt < horizon) this.known.delete(id)
    this.open = runs.filter((run) => run.status === null && run.createdAt >= horizon)
  }

  /** Counts what is new about a run since it was last seen. */
  private note(run: Run, first: boolean): void {
    const before = this.known.get(run.id)
    const now: Known = { createdAt: run.createdAt, final: run.status !== null, delayed: run.startDelay !== null }
    this.known.set(run.id, now)
    // What was there before the plugin looked is history: counting it would count it again after
    // every restart.
    if (first || (!before && run.createdAt < (this.baselineAt ?? 0))) return
    const bot = this.botOf(run.automationId)
    if (bot.excluded) return
    if (now.delayed && !before?.delayed) this.delays.record({ 'orca.bot': bot.name }, run.startDelay ?? 0)
    if (run.status !== null && !before?.final) {
      this.runs.add({
        'orca.bot': bot.name,
        'orca.automation.trigger': run.trigger,
        'orca.automation.run.status': run.status,
        'error.type': run.errorCode === null ? null : this.errorType(run.errorCode)
      })
    }
  }

  /** A known error code as it is; the set stays small whatever the CLI returns. */
  private errorType(code: string): string {
    if (!ERROR_CODE.test(code)) return OTHER_ERROR
    if (!this.errorCodes.has(code) && this.errorCodes.size >= MAX_ERROR_CODES) return OTHER_ERROR
    this.errorCodes.add(code)
    return code
  }

  /**
   * The bot an automation runs as; no name for one that runs in a project or whose bot is unknown.
   * Those cannot be matched against a project filter (the CLI's project is not read), so under
   * any filter they stay out.
   */
  private botOf(automationId: string): BotLabel {
    const botId = this.automations?.get(automationId)?.botId
    const name = botId ? this.bots?.get(botId)?.name : undefined
    return name === undefined ? { name: null, excluded: this.sink.filtered() } : this.sink.botLabel(name)
  }

  /** A gauge point that disappears would keep its last value in Prometheus for a while: send 0. */
  private withZeros(name: string, counter: Counter): { attributes: Attributes; value: number }[] {
    const points = counter.points()
    const present = new Set(points.map((point) => JSON.stringify(point.attributes)))
    for (const point of points) this.gaugeKeys.set(`${name} ${JSON.stringify(point.attributes)}`, point.attributes)
    const zeros = [...this.gaugeKeys]
      .filter(([key]) => key.startsWith(`${name} `) && !present.has(key.slice(name.length + 1)))
      .map(([, attributes]) => ({ attributes, value: 0 }))
    return [...points, ...zeros]
  }

  metrics(): Metric[] {
    const out: Metric[] = [metric(METRICS.cliFailures, this.failures.points())]
    if (this.bots) {
      const bots = new Counter()
      for (const state of VALUES['orca.bot.state']) bots.add({ 'orca.bot.state': state }, 0)
      for (const bot of this.bots.values()) {
        if (bot.paused === null || this.sink.botLabel(bot.name).excluded) continue
        bots.add({ 'orca.bot.state': bot.paused ? 'paused' : 'active' })
      }
      out.push(metric(METRICS.bots, bots.points()))
    }
    if (this.automations) {
      const automations = new Counter()
      for (const [id, automation] of this.automations) {
        const bot = this.botOf(id)
        if (automation.enabled === null || bot.excluded) continue
        automations.add({ 'orca.bot': bot.name, 'orca.automation.state': automation.enabled ? 'enabled' : 'disabled' })
      }
      out.push(metric(METRICS.automations, this.withZeros(METRICS.automations.name, automations)))
    }
    if (this.open) {
      const waiting = new Counter()
      for (const run of this.open) {
        const bot = this.botOf(run.automationId)
        if (run.waiting === null || bot.excluded) continue
        waiting.add({ 'orca.bot': bot.name, 'orca.automation.wait.reason': run.waiting })
      }
      out.push(metric(METRICS.automationWaiting, this.withZeros(METRICS.automationWaiting.name, waiting)))
    }
    out.push(metric(METRICS.automationRuns, this.runs.points()), metric(METRICS.automationStartDelay, this.delays.points()))
    return out
  }

  /**
   * Starts the counters over, after the privacy settings changed: the series built so far carry
   * bot names as they were. Runs already counted stay counted.
   */
  restartCounters(): void {
    this.runs = new LateCounter()
    this.delays = new LateHistogram([...METRICS.automationStartDelay.bounds])
    this.gaugeKeys.clear()
  }

  /** Ends the poller: a read under way is cut short, and the bots of workspaces are forgotten. */
  stop(): void {
    this.stopped = true
    this.abort?.abort()
    this.sink.setBots(null)
  }
}
