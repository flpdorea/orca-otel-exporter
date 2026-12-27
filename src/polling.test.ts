import { assert, test } from 'orca/testing'
import { botOrca, emptyOrca, fakeCli, finishedRuns, type FakeOrca, type FakeRun } from '../e2e/fake-cli'
import { Catalog, type WorkspaceRow } from './catalog'
import type { RunCli } from './cli'
import { Poller } from './polling'
import { Privacy } from './privacy'

const NOW = 1_800_000_000_000

const rows: WorkspaceRow[] = [
  { id: 'folder:1', kind: 'folder', name: 'scout', path: '/home/u/.orca/bots/scout', branch: null },
  { id: 'p1::/home/u/w1', kind: 'worktree', name: 'w1', project: 'fleet', projectId: 'p1', path: '/home/u/w1', branch: 'feat/x' },
  { id: 'p1::/home/u/elsewhere', kind: 'worktree', name: 'elsewhere', project: 'fleet', projectId: 'p1', path: '/home/u/elsewhere', branch: 'main' }
]

async function catalogOf(privacy?: Privacy): Promise<Catalog> {
  const catalog = new Catalog(async () => ({ workspaces: rows, truncated: false }))
  if (privacy) catalog.setPrivacy(privacy)
  await catalog.refresh(true)
  return catalog
}

type Points = Record<string, number>

/** Each metric's points as `name{attributes}` to value, attributes without the ones left out. */
function points(poller: Poller, settled = true): Points {
  const out: Points = {}
  // What a run adds shows from the second read on: a new series is first sent at 0.
  if (settled) poller.metrics()
  for (const metric of poller.metrics()) {
    for (const point of metric.points) {
      const attributes = Object.entries(point.attributes)
        .filter(([, value]) => value !== null && value !== undefined)
        .map(([key, value]) => `${key}=${String(value)}`)
        .join(',')
      out[`${metric.name}{${attributes}}`] = 'value' in point ? point.value : point.count
    }
  }
  return out
}

const failures = (found: Points): Points =>
  Object.fromEntries(Object.entries(found).filter(([key, value]) => key.startsWith('orca.exporter.cli.failures') && value > 0))

async function setup(orca: FakeOrca, privacy?: Privacy) {
  const catalog = await catalogOf(privacy)
  const cli = fakeCli(orca)
  const logs: string[] = []
  const poller = new Poller(cli.run, catalog, (message) => logs.push(message))
  return { catalog, cli, logs, poller }
}

test('a workspace under a bot carries its name, the bot\'s home too, and others none', async () => {
  const { catalog, poller } = await setup(botOrca('/home/u/w1'))
  assert.equal(catalog.describe('p1::/home/u/w1').bot, null, 'unknown before the first read')
  assert.equal(await poller.poll(NOW), true)
  assert.equal(catalog.describe('p1::/home/u/w1').bot, 'Scout')
  assert.equal(catalog.describe('folder:1').bot, 'Scout')
  assert.equal(catalog.describe('p1::/home/u/elsewhere').bot, null)
  poller.stop()
  assert.equal(catalog.describe('p1::/home/u/w1').bot, null, 'forgotten once polling ends')
})

test('bots and automations are counted by state, and an automation by the bot it runs as', async () => {
  const { poller } = await setup(botOrca('/home/u/w1'))
  await poller.poll(NOW)
  const found = points(poller)
  assert.equal(found['orca.bot.count{orca.bot.state=active}'], 1)
  assert.equal(found['orca.bot.count{orca.bot.state=paused}'], 1)
  assert.equal(found['orca.automation.count{orca.bot=Scout,orca.automation.state=enabled}'], 1)
  assert.equal(found['orca.automation.count{orca.automation.state=disabled}'], 1)
  assert.deepEqual(failures(found), {})
})

test('an automation that goes away leaves its count at 0, not missing', async () => {
  const orca = botOrca('/home/u/w1')
  const { poller } = await setup(orca)
  await poller.poll(NOW)
  points(poller)
  orca.automations = []
  await poller.poll(NOW + 60_000)
  assert.equal(points(poller)['orca.automation.count{orca.bot=Scout,orca.automation.state=enabled}'], 0)
})

test('runs there before the first read are history; a run counts once when it ends, with its start delay', async () => {
  const orca = botOrca('/home/u/w1')
  const old: FakeRun = { id: 'r0', automationId: 'a1', status: 'completed', trigger: 'scheduled', createdAt: NOW - 1000, scheduledFor: NOW - 3000, dispatchedAt: NOW - 1000 }
  orca.runs = [old]
  const { poller } = await setup(orca)
  await poller.poll(NOW)
  assert.equal(points(poller)['orca.automation.runs{orca.bot=Scout,orca.automation.trigger=scheduled,orca.automation.run.status=completed}'], undefined)

  // A scheduled run is handed over 4 seconds late and waits on a question.
  const run: FakeRun = { id: 'r1', automationId: 'a1', status: 'dispatched', trigger: 'scheduled', createdAt: NOW + 1000, scheduledFor: NOW - 3000, dispatchedAt: NOW + 1000, waiting: { on: 'question', since: NOW + 2000 } }
  orca.runs = [run, old]
  await poller.poll(NOW + 60_000)
  let found = points(poller)
  assert.equal(found['orca.automation.run.start.delay{orca.bot=Scout}'], 1)
  assert.equal(found['orca.automation.run.waiting{orca.bot=Scout,orca.automation.wait.reason=question}'], 1)

  // It ends on an error; reading again changes nothing.
  orca.runs = [{ ...run, status: 'completed', errorCode: 'agentStoppedOnError', waiting: undefined }, old]
  await poller.poll(NOW + 120_000)
  await poller.poll(NOW + 180_000)
  found = points(poller)
  assert.equal(found['orca.automation.runs{orca.bot=Scout,orca.automation.trigger=scheduled,orca.automation.run.status=completed,error.type=agentStoppedOnError}'], 1)
  assert.equal(found['orca.automation.run.start.delay{orca.bot=Scout}'], 1)
  assert.equal(found['orca.automation.run.waiting{orca.bot=Scout,orca.automation.wait.reason=question}'], 0)
  assert.deepEqual(failures(found), {})
})

test('a run of an automation outside any bot counts without a bot, and an odd error code as _OTHER', async () => {
  const orca = botOrca('/home/u/w1')
  const { poller } = await setup(orca)
  await poller.poll(NOW)
  orca.runs = [
    { id: 'r1', automationId: 'a2', status: 'dispatch_failed', trigger: 'event', createdAt: NOW + 1, errorCode: 'No Orca window was available' },
    { id: 'r2', automationId: 'gone', status: 'skipped_missed', trigger: 'manual', createdAt: NOW + 2 }
  ]
  await poller.poll(NOW + 60_000)
  const found = points(poller)
  assert.equal(found['orca.automation.runs{orca.automation.trigger=event,orca.automation.run.status=dispatch_failed,error.type=_OTHER}'], 1)
  assert.equal(found['orca.automation.runs{orca.automation.trigger=manual,orca.automation.run.status=skipped_missed}'], 1)
})

test('the history is read a page at a time, back to the oldest run still under way', async () => {
  const orca = botOrca('/home/u/w1')
  const run = (index: number, status = 'completed'): FakeRun => ({ id: `r${index}`, automationId: 'a1', status, trigger: 'manual', createdAt: NOW + index })
  // Newest first: r5 … r1, with r2 still under way.
  orca.runs = [run(5), run(4), run(3), run(2, 'dispatched'), run(1)]
  const catalog = await catalogOf()
  const cli = fakeCli(orca, 2)
  const poller = new Poller(cli.run, catalog)
  const pages = (): number => cli.calls.filter((call) => call.startsWith('automations runs')).length
  await poller.poll(NOW)
  assert.equal(pages(), 3, 'the first read goes through the whole history')
  orca.runs = [run(7), run(6), ...orca.runs]
  await poller.poll(NOW + 60_000)
  assert.equal(pages(), 3 + 3, 'far enough back to reach r2')
  orca.runs = orca.runs.map((entry) => (entry.id === 'r2' ? run(2) : entry))
  await poller.poll(NOW + 120_000)
  await poller.poll(NOW + 180_000)
  assert.equal(pages(), 6 + 3 + 1, 'with nothing under way, the first page is enough')
  assert.equal(points(poller)['orca.automation.runs{orca.bot=Scout,orca.automation.trigger=manual,orca.automation.run.status=completed}'], 3)
})

test('records that are not what was expected are left out and counted, and the rest still goes out', async () => {
  const orca = botOrca('/home/u/w1') as unknown as Record<string, unknown[]>
  orca.worktrees.push({ path: 42 }, { path: '/home/u/odd', bot: { name: 'x' } }, 'nonsense')
  orca.bots.push({ id: 'b3' }, { id: 'b4', name: 'Maybe', paused: 'yes' })
  orca.automations.push({ id: 'a3', enabled: true, bot: 'b1' }, { id: 'a4', enabled: 'yes' })
  const { catalog, poller, logs } = await setup(orca as unknown as FakeOrca)
  await poller.poll(NOW)
  ;(orca.runs as unknown[]) = [
    { id: 'r1', automationId: 'a1', status: 'exploded', trigger: 'manual', createdAt: NOW + 1 },
    { id: 'r2', automationId: 'a1', status: 'completed', trigger: 'telepathy', createdAt: NOW + 2 },
    { id: 'r3', automationId: 'a1', status: 'completed', trigger: 'manual' },
    { id: 'r4', automationId: 'a1', status: 'dispatched', trigger: 'manual', createdAt: NOW + 4, waiting: { on: 'the weather' } },
    { id: 'r5', automationId: 'a1', status: 'completed', trigger: 'manual', createdAt: NOW + 5 }
  ]
  await poller.poll(NOW + 60_000)
  const found = points(poller)
  assert.equal(catalog.describe('p1::/home/u/w1').bot, 'Scout')
  assert.equal(found['orca.bot.count{orca.bot.state=active}'], 1)
  assert.equal(found['orca.bot.count{orca.bot.state=paused}'], 1)
  assert.equal(found['orca.automation.count{orca.bot=Scout,orca.automation.state=enabled}'], 1)
  assert.equal(found['orca.automation.runs{orca.bot=Scout,orca.automation.trigger=manual,orca.automation.run.status=completed}'], 1)
  assert.equal(found['orca.automation.run.waiting{orca.bot=Scout,orca.automation.wait.reason=question}'], undefined)
  for (const command of ['worktree ps', 'bot list', 'automations list', 'automations runs']) {
    assert.ok(found[`orca.exporter.cli.failures{orca.cli.command=${command},orca.cli.failure=parse}`] > 0, command)
  }
  assert.ok(!logs.join('\n').includes('the weather'), 'what the CLI printed stays out of the log')
})

test('a read that fails is counted and keeps the last answer; the other reads go on', async () => {
  const orca = botOrca('/home/u/w1')
  const catalog = await catalogOf()
  const cli = fakeCli(orca)
  let broken = false
  const run: RunCli = async (args) => {
    if (!broken) return cli.run(args)
    if (args[0] === 'worktree') throw new Error('spawn orca ENOENT')
    if (args[0] === 'bot') return 'Usage: orca bot'
    if (args[1] === 'list') return JSON.stringify({ ok: false, error: { code: 'runtime_unavailable' } })
    return JSON.stringify({ ok: true, result: { runs: 'none' } })
  }
  const logs: string[] = []
  const poller = new Poller(run, catalog, (message) => logs.push(message))
  await poller.poll(NOW)
  broken = true
  await poller.poll(NOW + 60_000)
  await poller.poll(NOW + 120_000)
  const found = points(poller)
  assert.deepEqual(failures(found), {
    'orca.exporter.cli.failures{orca.cli.command=worktree ps,orca.cli.failure=call}': 2,
    'orca.exporter.cli.failures{orca.cli.command=bot list,orca.cli.failure=parse}': 2,
    'orca.exporter.cli.failures{orca.cli.command=automations list,orca.cli.failure=call}': 2,
    'orca.exporter.cli.failures{orca.cli.command=automations runs,orca.cli.failure=parse}': 2
  })
  assert.equal(catalog.describe('p1::/home/u/w1').bot, 'Scout')
  assert.equal(found['orca.bot.count{orca.bot.state=active}'], 1)
  assert.equal(logs.length, 4, 'each kind of failure is logged once')
})

test('every failure series starts at 0, before anything was read', async () => {
  const { poller } = await setup(emptyOrca())
  const found = points(poller)
  assert.equal(Object.keys(found).filter((key) => key.startsWith('orca.exporter.cli.failures')).length, 8)
  assert.deepEqual(failures(found), {})
})

test('polls never overlap: one asked for while another runs is skipped', async () => {
  const catalog = await catalogOf()
  const cli = fakeCli(botOrca('/home/u/w1'))
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  const poller = new Poller(async (args) => {
    await gate
    return cli.run(args)
  }, catalog)
  const first = poller.poll(NOW)
  assert.equal(await poller.poll(NOW), false)
  release()
  assert.equal(await first, true)
  assert.equal(cli.calls.length, 4)
  assert.equal(await poller.poll(NOW + 60_000), true)
})

test('stopping cuts a read short without counting it, and nothing is read afterwards', async () => {
  const catalog = await catalogOf()
  let aborted = false
  const poller = new Poller(
    (_args, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          aborted = true
          reject(new Error('aborted'))
        })
      }),
    catalog
  )
  const running = poller.poll(NOW)
  poller.stop()
  assert.equal(await running, true)
  assert.equal(aborted, true)
  assert.deepEqual(failures(points(poller)), {})
  assert.equal(await poller.poll(NOW), false)
})

test('bot names follow the project name setting, and a bot whose home is filtered out is left out', async () => {
  const privacy = (options: Partial<ConstructorParameters<typeof Privacy>[0]>): Privacy =>
    new Privacy({ include: [], exclude: [], projectNames: 'keep', otherNames: 'keep', salt: 's', ...options })
  const orca = (): FakeOrca => ({ ...botOrca('/home/u/w1'), runs: [] })

  const hashed = await setup(orca(), privacy({ projectNames: 'hash' }))
  await hashed.poller.poll(NOW)
  const hash = hashed.catalog.describe('p1::/home/u/w1').bot
  assert.match(String(hash), /^h-[0-9a-f]{12}$/)
  assert.equal(points(hashed.poller)[`orca.automation.count{orca.bot=${hash},orca.automation.state=enabled}`], 1)

  const dropped = await setup(orca(), privacy({ projectNames: 'drop' }))
  await dropped.poller.poll(NOW)
  assert.equal(dropped.catalog.describe('p1::/home/u/w1').bot, null)
  assert.equal(points(dropped.poller)['orca.automation.count{orca.automation.state=enabled}'], 1)

  // By the home folder's name, by its path, or by the bot's own name.
  for (const exclude of ['scout', '~/.orca/bots/**', 'Scout']) {
    const fake = orca()
    const excluded = await setup(fake, new Privacy({ include: [], exclude: [exclude], projectNames: 'keep', otherNames: 'keep', salt: 's' }, '/home/u'))
    await excluded.poller.poll(NOW)
    fake.runs = finishedRuns(NOW + 1000)
    await excluded.poller.poll(NOW + 60_000)
    const found = points(excluded.poller)
    assert.equal(excluded.catalog.describe('p1::/home/u/w1').bot ?? null, null, exclude)
    assert.deepEqual(Object.keys(found).filter((key) => key.includes('Scout')), [], exclude)
    assert.equal(found['orca.bot.count{orca.bot.state=active}'], 0, exclude)
    assert.equal(found['orca.automation.count{orca.automation.state=disabled}'], undefined, `${exclude}: an automation outside bots cannot be matched`)
  }
})

test('a new run series is first sent at 0, so the rate over it sees its first run', async () => {
  const orca = botOrca('/home/u/w1')
  const { poller } = await setup(orca)
  await poller.poll(NOW)
  orca.runs = finishedRuns(NOW + 1000)
  await poller.poll(NOW + 60_000)
  const run = 'orca.automation.runs{orca.bot=Scout,orca.automation.trigger=scheduled,orca.automation.run.status=completed,error.type=agentStoppedOnError}'
  const delay = 'orca.automation.run.start.delay{orca.bot=Scout}'
  const first = points(poller, false)
  assert.deepEqual([first[run], first[delay]], [0, 0])
  const second = points(poller, false)
  assert.deepEqual([second[run], second[delay]], [1, 1])
})

test('a run older than a week on a page still read is not counted again', async () => {
  const orca = botOrca('/home/u/w1')
  const { poller } = await setup(orca)
  await poller.poll(NOW)
  orca.runs = [{ id: 'r1', automationId: 'a1', status: 'completed', trigger: 'scheduled', createdAt: NOW + 1000, scheduledFor: NOW, dispatchedAt: NOW + 1000 }]
  await poller.poll(NOW + 60_000)
  const day = 24 * 3600_000
  for (const days of [8, 8.1, 8.2, 9]) await poller.poll(NOW + days * day)
  const found = points(poller)
  assert.equal(found['orca.automation.runs{orca.bot=Scout,orca.automation.trigger=scheduled,orca.automation.run.status=completed}'], 1)
  assert.equal(found['orca.automation.run.start.delay{orca.bot=Scout}'], 1)
})

test('under a project filter, what cannot be matched stays out: automations outside bots, and a bot with no home found', async () => {
  const orca = botOrca('/home/u/w1')
  // The bot's home is not listed: only its name could be matched, and a filter may name its folder.
  orca.worktrees = orca.worktrees.filter((row) => !row.botHome)
  const { poller, catalog } = await setup(orca, new Privacy({ include: [], exclude: ['scout'], projectNames: 'keep', otherNames: 'keep', salt: 's' }))
  await poller.poll(NOW)
  orca.runs = [
    { id: 'r1', automationId: 'a2', status: 'completed', trigger: 'manual', createdAt: NOW + 1 },
    { id: 'r2', automationId: 'a1', status: 'completed', trigger: 'manual', createdAt: NOW + 2 }
  ]
  await poller.poll(NOW + 60_000)
  const found = points(poller)
  assert.deepEqual(Object.keys(found).filter((key) => key.startsWith('orca.automation')), [])
  assert.equal(found['orca.bot.count{orca.bot.state=active}'], 0)
  assert.equal(catalog.describe('p1::/home/u/w1').bot, null)
})

test('a run that waits on nothing named is not a failure, and an unknown wait counts once a read', async () => {
  const orca = botOrca('/home/u/w1') as unknown as Record<string, unknown[]>
  const { poller } = await setup(orca as unknown as FakeOrca)
  await poller.poll(NOW)
  const run = { automationId: 'a1', status: 'dispatched', trigger: 'manual', createdAt: NOW + 1 }
  orca.runs = [{ ...run, id: 'r1', waiting: {} }, { ...run, id: 'r2', waiting: { on: null } }]
  await poller.poll(NOW + 60_000)
  assert.deepEqual(failures(points(poller)), {})
  orca.runs = [{ ...run, id: 'r1', waiting: { on: 'the weather' } }, { ...run, id: 'r2', waiting: { on: 'the tide' } }]
  await poller.poll(NOW + 120_000)
  assert.deepEqual(failures(points(poller)), { 'orca.exporter.cli.failures{orca.cli.command=automations runs,orca.cli.failure=parse}': 1 })
})

test('a cursor that cannot go back as an argument ends the read with the first page, counted once', async () => {
  const orca = botOrca('/home/u/w1')
  const catalog = await catalogOf()
  const cli = fakeCli(orca)
  const run: RunCli = async (args) => {
    const answer = await cli.run(args)
    return args[1] === 'runs' ? answer.replace('"nextCursor":null', '"nextCursor":"--pairing-code x"') : answer
  }
  const poller = new Poller(run, catalog)
  await poller.poll(NOW)
  orca.runs = [{ id: 'r1', automationId: 'a1', status: 'completed', trigger: 'manual', createdAt: NOW + 1 }]
  await poller.poll(NOW + 60_000)
  const found = points(poller)
  assert.equal(found['orca.automation.runs{orca.bot=Scout,orca.automation.trigger=manual,orca.automation.run.status=completed}'], 1)
  assert.equal(found['orca.exporter.cli.failures{orca.cli.command=automations runs,orca.cli.failure=parse}'], 2)
  assert.equal(cli.calls.filter((call) => call.includes('--cursor')).length, 0)
})

test('a workspace removed keeps its bot for its agents\' last signals', async () => {
  const list = { workspaces: rows, truncated: false }
  const catalog = new Catalog(async () => list)
  await catalog.refresh(true)
  const orca = botOrca('/home/u/w1')
  const poller = new Poller(fakeCli(orca).run, catalog)
  await poller.poll(NOW)
  list.workspaces = rows.filter((row) => row.path !== '/home/u/w1')
  orca.worktrees = orca.worktrees.filter((row) => row.path !== '/home/u/w1')
  await catalog.refresh(true)
  await poller.poll(NOW + 60_000)
  await poller.poll(NOW + 120_000)
  assert.equal(catalog.describe('p1::/home/u/w1').bot, 'Scout')
})
