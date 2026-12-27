// A stand-in for Orca's CLI in tests: answers `orca <command> --json` from made-up data, in the
// shape Orca 1.4.324 prints. Tests set it as `cli.run` of the worker, or hand it to a Poller.

export type FakeRun = {
  id: string
  automationId: string
  status: string
  trigger: string
  createdAt: number
  scheduledFor?: number
  dispatchedAt?: number | null
  errorCode?: string
  waiting?: { on: string; since: number }
}

export type FakeOrca = {
  /** Workspaces as `worktree ps` lists them: a `bot` for the ones under a bot. */
  worktrees: { path: string; bot?: string; botHome?: boolean }[]
  bots: { id: string; name: string; paused: boolean }[]
  automations: { id: string; enabled: boolean; bot?: { botId: string } }[]
  /** Newest first, as the CLI lists them. */
  runs: FakeRun[]
}

export const emptyOrca = (): FakeOrca => ({ worktrees: [], bots: [], automations: [], runs: [] })

/** One bot with a worker's worktree under it, an enabled automation, and nothing run yet. */
export function botOrca(worktree: string): FakeOrca {
  return {
    worktrees: [
      { path: '/home/u/.orca/bots/scout', bot: 'Scout', botHome: true },
      { path: worktree, bot: 'Scout' },
      { path: '/home/u/elsewhere' }
    ],
    bots: [
      { id: 'b1', name: 'Scout', paused: false },
      { id: 'b2', name: 'Idle', paused: true }
    ],
    automations: [
      { id: 'a1', enabled: true, bot: { botId: 'b1' } },
      { id: 'a2', enabled: false }
    ],
    runs: []
  }
}

/** A finished scheduled run that failed, and a run still waiting on a question. */
export function finishedRuns(now: number): FakeRun[] {
  return [
    { id: 'r2', automationId: 'a1', status: 'dispatched', trigger: 'manual', createdAt: now, waiting: { on: 'question', since: now } },
    { id: 'r1', automationId: 'a1', status: 'completed', trigger: 'scheduled', createdAt: now, scheduledFor: now - 4000, dispatchedAt: now, errorCode: 'agentStoppedOnError' }
  ]
}

const answer = (result: unknown): string => JSON.stringify({ id: 'x', ok: true, result, _meta: { runtimeId: 'r' } })

/** The CLI over `orca`, which a test may change between reads; `calls` lists what was asked. */
export function fakeCli(orca: FakeOrca, pageSize = 100): { run: (args: string[]) => Promise<string>; calls: string[] } {
  const calls: string[] = []
  const run = async (args: string[]): Promise<string> => {
    calls.push(args.join(' '))
    const command = args.slice(0, 2).join(' ')
    if (command === 'worktree ps') return answer({ worktrees: orca.worktrees, truncated: false, totalCount: orca.worktrees.length })
    if (command === 'bot list') return answer({ bots: orca.bots, unreachable: [] })
    if (command === 'automations list') return answer({ automations: orca.automations, items: [], orphanCount: 0 })
    if (command === 'automations runs') {
      const cursor = args.indexOf('--cursor')
      const start = cursor < 0 ? 0 : Number(args[cursor + 1])
      const next = start + pageSize
      return answer({ runs: orca.runs.slice(start, next), nextCursor: next < orca.runs.length ? String(next) : null })
    }
    return JSON.stringify({ id: 'x', ok: false, error: { code: 'invalid_argument', message: 'unknown command' } })
  }
  return { run, calls }
}
