import { EventEmitter } from 'node:events'
import acpExtension from '../../src/pi-rpc/acp-extension.js'
import { TITLE_WIDGET } from '../../src/acp/session-title.js'

export const key = Symbol.for('@agegr/pi-web/session-liveness/v1')

// Process-global cache of the adapter's workspace-root bridge config; mirrors
// the production registry symbol so tests can reset harness state.
export const WORKSPACE_ROOTS_REGISTRY = Symbol.for('@regadas/pi-acp/workspace-roots/v1')

export const CLIENT_SYSTEM_PROMPT_REGISTRY = Symbol.for('@regadas/pi-acp/client-system-prompt/v1')

export const CLIENT_MCP_SERVERS_REGISTRY = Symbol.for('@regadas/pi-acp/client-mcp-servers/v1')

export const globals = globalThis as Record<symbol, any>

export function harness(
  options: {
    entries?: unknown[]
    registerMcpServer?: (name: string, config: unknown) => void
  } = {}
) {
  // Real pi runs every registered handler for a hook, in registration order.
  const hooks = new Map<string, Array<(event: any, ctx: any) => any>>()
  const events = new EventEmitter()
  let command!: (args: string, ctx: any) => Promise<void>
  const tools = new Map<string, any>()
  const updates: any[] = []
  // Title widgets carry generated session titles; they never reach `updates`.
  const titleWidgets: string[][] = []
  const completeCalls: Array<{ model: unknown; context: any; options: any }> = []
  let completeResult = () => ({ content: [] as any[], stopReason: 'end_turn' })
  const entries = options.entries ?? [{ type: 'model_change' }, { type: 'thinking_level_change' }]
  const ctx = {
    isIdle: () => true,
    hasPendingMessages: () => false,
    waitForIdle: async () => {},
    model: { provider: 'test', id: 'session-model' },
    modelRegistry: {
      complete: async (model: unknown, context: any, opts: any) => {
        completeCalls.push({ model, context, options: opts })
        return completeResult()
      },
      find: (provider: string, id: string) => CATALOGUE.find(model => model.provider === provider && model.id === id),
      getAvailable: () => CATALOGUE,
      hasConfiguredAuth: (model: any) => model.id !== 'unauthed'
    },
    sessionManager: {
      getSessionId: () => 'session',
      getSessionFile: () => '/session',
      getEntries: () => entries
    },
    ui: {
      setWidget: (key: string, lines: string[]) => {
        if (key === TITLE_WIDGET) titleWidgets.push(lines)
        else updates.push(JSON.parse(lines[0]!))
      }
    }
  }
  acpExtension({
    events: {
      on: (name, handler) => {
        events.on(name, handler)
        return () => {
          events.off(name, handler)
        }
      },
      emit: (name, data) => {
        events.emit(name, data)
      }
    },
    on: (name, handler) => {
      hooks.set(name, [...(hooks.get(name) ?? []), handler])
    },
    registerCommand: (_name, value) => {
      command = value.handler
    },
    registerTool: tool => {
      tools.set(tool.name, tool)
    },
    ...(options.registerMcpServer ? { registerMcpServer: options.registerMcpServer } : {})
  })
  return {
    ctx,
    updates,
    titleWidgets,
    completeCalls,
    setCompleteResult: (value: () => any) => {
      completeResult = value
    },
    events,
    command: (args: string) => command(/^(cancel|check) /.test(args) ? `${args} ${Date.now() + 9_000}` : args, ctx),
    // Simulated native-idle driver; real Pi abort ordering is checked separately.
    async cancel(token: string) {
      const deadline = Date.now() + 9_000
      for (;;) {
        if (Date.now() >= deadline) throw new Error('termination could not be confirmed')
        await command(`cancel ${token} ${deadline}`, ctx)
        await command(`check ${token} ${deadline}`, ctx)
        if (updates.at(-1)?.state === 'cancelled') return
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    },
    emit: (name: string, event: any = {}): any => {
      let last: any
      for (const handler of hooks.get(name) ?? []) {
        const result = handler(event, ctx)
        if (result !== undefined) last = result
      }
      return last
    },
    tool: (name: string, params: unknown) => tools.get(name)!.execute('call', params, undefined, undefined, ctx),
    tools,
    register: (value: any) => globals[key].register(value)
  }
}

export const owner = '11111111-1111-4111-8111-111111111111'

// One analogue of a real catalogue: a pricey session model, a cheap chat model,
// a cheaper one without credentials, and a non-chat model.
export const CATALOGUE = [
  { provider: 'test', id: 'session-model', type: 'chat', cost: { input: 15, output: 75 } },
  { provider: 'test', id: 'cheap', type: 'chat', cost: { input: 0.1, output: 0.2 } },
  { provider: 'test', id: 'cheap-input', type: 'chat', cost: { input: 0.05, output: 40 } },
  { provider: 'test', id: 'cheap-output', type: 'chat', cost: { input: 40, output: 0.05 } },
  { provider: 'test', id: 'unauthed', type: 'chat', cost: { input: 0.01, output: 0.01 } },
  { provider: 'test', id: 'classifier', type: 'classifier', cost: { input: 0.001, output: 0.001 } },
  { provider: 'test', id: 'pinned', type: 'chat', cost: { input: 5, output: 5 } }
]

export type Row = { id: string; state: string; kind?: string; children?: any[] }

// Deterministic stand-in for the public v1 status/stop bridge of stock pi-subagents 0.77.0.
export function host(h: ReturnType<typeof harness>, rows: Row[] = []) {
  const state = {
    rows: new Map(rows.map(row => [row.id, row])),
    workflowChildren: new Map<string, unknown>(),
    statusText: new Map<string, string>(),
    targetFailure: new Map<string, unknown>(),
    targetHold: new Set<string>(),
    omitted: { runs: 0, children: 0, byteLimitExceeded: false } as any,
    failure: undefined as any,
    held: undefined as undefined | Array<() => void>,
    statusCount: 0,
    statusTargets: [] as string[],
    stops: [] as string[],
    interrupts: [] as string[]
  }
  h.events.on('subagents:rpc:v1:request', request => {
    let body: any = { success: true, data: {} }
    if (request.method === 'status' && !request.params.id) {
      state.statusCount++
      body = state.failure ?? {
        success: true,
        data: {
          asyncSnapshot: {
            kind: 'pi-subagents.async-status-snapshot',
            version: 1,
            caps: { maxStringLength: 160 },
            ...(state.omitted ? { omitted: { ...state.omitted } } : {}),
            runs: [...state.rows.values()].map(row => structuredClone(row))
          }
        }
      }
    } else if (request.method === 'status') {
      state.statusTargets.push(request.params.id)
      const failure = state.targetFailure.get(request.params.id)
      const workflowChildren = state.workflowChildren.get(request.params.id)
      if (failure) {
        state.targetFailure.delete(request.params.id)
        body = failure
      } else if (state.targetHold.has(request.params.id)) return
      else if (workflowChildren) body = { success: true, data: { details: { workflowChildren } } }
      else if (state.statusText.has(request.params.id))
        body = { success: true, data: { text: state.statusText.get(request.params.id) } }
    } else if (request.method === 'interrupt') {
      state.interrupts.push(request.params.id)
      body = { success: true, data: { runId: request.params.id } }
    } else if (request.method === 'stop') {
      state.stops.push(request.params.id)
      const row = state.rows.get(request.params.id)
      if (row) row.state = 'stopped'
      body = { success: true, data: { runId: request.params.id } }
    }
    const send = () =>
      h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
        version: 1,
        requestId: request.requestId,
        ...body
      })
    if (state.held) state.held.push(send)
    else send()
  })
  return state
}

export const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
}

// Advance mocked time until the awaited boundary returns or the bound elapses.
export async function drive(t: any, pending: Promise<any>, ms: number, step = 100) {
  let done = false
  let value: any
  void pending.then(result => {
    done = true
    value = result
  })
  await flush()
  for (let elapsed = 0; elapsed < ms && !done; elapsed += step) {
    t.mock.timers.tick(step)
    await flush()
  }
  return { done, value }
}

export async function foreground(h: ReturnType<typeof harness>, token = owner, text = 'do delegated work') {
  await h.command(`begin ${token}`)
  h.emit('input', { source: 'rpc', text })
  h.emit('before_agent_start', { prompt: text, systemPrompt: 'rendered' })
  h.emit('agent_start')
  h.emit('message_start', { message: { role: 'user', content: text } })
}

export const launch = (h: ReturnType<typeof harness>, id: string, input: Record<string, unknown> = { async: true }) =>
  h.emit('tool_result', { toolName: 'subagent', input, details: { asyncId: id, runId: id } })

export const notice = (h: ReturnType<typeof harness>, runs: Array<string | Record<string, unknown>>) =>
  h.emit('message_start', {
    message: {
      role: 'custom',
      customType: 'subagent-notify',
      content: 'completion',
      details: { runs: runs.map(run => (typeof run === 'string' ? { runId: run, status: 'completed' } : run)) }
    }
  })

export const reply = (h: ReturnType<typeof harness>) =>
  h.emit('message_end', { message: { role: 'assistant', content: [] } })

export const boundary = (context: Record<string, unknown> = {}, entries: any[] = [], outcome = 'completed') => ({
  type: 'agent_before_settle',
  outcome,
  entries,
  continue: false,
  context: { pendingMessages: [], canContinue: false, ...context }
})

export const settle = (h: ReturnType<typeof harness>, event = boundary()): Promise<any> =>
  Promise.resolve(h.emit('agent_before_settle', event))

export const isProbe = (result: any) =>
  result?.continue === true && result.entries?.at(-1)?.customType === 'pi-acp-completion-wait'

export const failures = (h: ReturnType<typeof harness>) => h.updates.filter(update => update.state === 'failed')

export const timers = (t: any) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] })
}

export const rootA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

export const rootB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

export const foreignRun = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

export const promoted = (root: string, child: string) => ({
  runId: root,
  status: 'completed',
  childRuns: [{ runId: child, status: 'running' }]
})

// Pi drains queued native messages only after provider, tool and awaited-hook work returns;
// only this owner's before-settle wait is metered as ACP waiting.
export const outside = async (t: any, ms: number) => {
  t.mock.timers.tick(ms)
  await flush()
}

export const wfChild = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
