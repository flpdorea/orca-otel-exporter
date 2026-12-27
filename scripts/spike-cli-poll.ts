// Spike, not part of the plugin: what the exporter would gain by polling the orca CLI, which
// Orca 1.4.324 puts on a plugin worker's PATH (ORCA_CLI_COMMAND on macOS and Windows only).
// Orca has no plugin events for bots or automation runs (stablyai/orca#73417, #73418), so
// polling is the only way to see them today. This reads what the CLI returns on this machine
// and prints the signals it could feed, without sending anything.
//
//   node scripts/spike-cli-poll.ts [--days 7]
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const cli = process.env.ORCA_CLI_COMMAND || 'orca'
const days = Number(process.argv[process.argv.indexOf('--days') + 1]) || 7
const since = Date.now() - days * 86_400_000

type Timed<T> = { value: T; ms: number }

/** Runs `orca <args> --json` and returns its result, with how long the call took. */
async function orca<T>(...args: string[]): Promise<Timed<T>> {
  const start = performance.now()
  const { stdout } = await run(cli, [...args, '--json'], { maxBuffer: 64 * 1024 * 1024, timeout: 30_000 })
  const body = JSON.parse(stdout)
  if (!body.ok) throw new Error(`orca ${args.join(' ')}: ${body.error?.message ?? stdout}`)
  return { value: body.result as T, ms: Math.round(performance.now() - start) }
}

type Bot = { id: string; name: string; agent: string; paused: boolean }
type Automation = { id: string; name: string; enabled: boolean; bot?: { botId: string } }
type Run = {
  id: string
  automationId: string
  status: string
  trigger: string
  scheduledFor: number
  dispatchedAt: number | null
  createdAt: number
  errorCode?: string
  waiting?: { on: string; since: number }
}

const FINAL = new Set(['completed', 'dispatch_failed', 'skipped_precheck', 'skipped_missed', 'skipped_unavailable', 'skipped_needs_interactive_auth'])

/** Every run since `since`, following the cursor. */
async function runsSince(): Promise<Timed<Run[]>> {
  const runs: Run[] = []
  let ms = 0
  let cursor: string | null = null
  do {
    const page: Timed<{ runs: Run[]; nextCursor: string | null }> = await orca('automations', 'runs', '--limit', '200', ...(cursor ? ['--cursor', cursor] : []))
    ms += page.ms
    runs.push(...page.value.runs)
    cursor = page.value.runs.some((r) => r.createdAt < since) ? null : page.value.nextCursor
  } while (cursor)
  return { value: runs.filter((r) => r.createdAt >= since), ms }
}

function count<T>(items: T[], key: (item: T) => string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const item of items) out[key(item)] = (out[key(item)] ?? 0) + 1
  return out
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]
}

const bots = await orca<{ bots: Bot[] }>('bot', 'list')
const automations = await orca<{ automations: Automation[] }>('automations', 'list')
const runs = await runsSince()

const botName = new Map(bots.value.bots.map((b) => [b.id, b.name]))
const automation = new Map(automations.value.automations.map((a) => [a.id, a]))
const botOf = (r: Run) => {
  const id = automation.get(r.automationId)?.bot?.botId
  return id ? (botName.get(id) ?? 'unknown bot') : 'not a bot'
}
const finished = runs.value.filter((r) => FINAL.has(r.status))
const late = finished
  .filter((r) => r.trigger === 'scheduled' && r.dispatchedAt)
  .map((r) => ((r.dispatchedAt as number) - r.scheduledFor) / 1000)

console.log(JSON.stringify({
  cli,
  callMs: { botList: bots.ms, automationsList: automations.ms, runs: runs.ms },
  'orca.bot.count {orca.bot.paused}': count(bots.value.bots, (b) => String(b.paused)),
  'orca.automation.count {orca.bot.name, enabled}': count(automations.value.automations, (a) => `${a.bot ? (botName.get(a.bot.botId) ?? 'unknown bot') : 'not a bot'} / ${a.enabled}`),
  [`orca.automation.runs over ${days} days {orca.bot.name, trigger, status}`]: count(finished, (r) => `${botOf(r)} / ${r.trigger} / ${r.status}`),
  'failure codes': count(finished.filter((r) => r.errorCode), (r) => r.errorCode as string),
  'start delay of scheduled runs, s {p50, p95}': { p50: percentile(late, 50), p95: percentile(late, 95) },
  'runs waiting now {on}': count(runs.value.filter((r) => r.waiting), (r) => (r.waiting as { on: string }).on)
}, null, 2))
