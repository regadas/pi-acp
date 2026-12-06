import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import acpExtension from '../../src/pi-rpc/acp-extension.js'
import { decodeTitleWidget, TITLE_WIDGET } from '../../src/acp/session-title.js'
import { WORKSPACE_INSTRUCTIONS_SECTION, WORKSPACE_ROOTS_ENV } from '../../src/pi-rpc/workspace-instructions.js'
import { CLIENT_SYSTEM_PROMPT_ENV, CLIENT_SYSTEM_PROMPT_SECTION } from '../../src/pi-rpc/client-system-prompt.js'
import { PI_ACP_MCP_SERVERS_FILE_ENV, writeClientMcpServersFile } from '../../src/pi-rpc/client-mcp-servers.js'

const key = Symbol.for('@agegr/pi-web/session-liveness/v1')
// Process-global cache of the adapter's workspace-root bridge config; mirrors
// the production registry symbol so tests can reset harness state.
const WORKSPACE_ROOTS_REGISTRY = Symbol.for('@regadas/pi-acp/workspace-roots/v1')
const CLIENT_SYSTEM_PROMPT_REGISTRY = Symbol.for('@regadas/pi-acp/client-system-prompt/v1')
const CLIENT_MCP_SERVERS_REGISTRY = Symbol.for('@regadas/pi-acp/client-mcp-servers/v1')
const globals = globalThis as Record<symbol, any>

function harness(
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
const owner = '11111111-1111-4111-8111-111111111111'
// One analogue of a real catalogue: a pricey session model, a cheap chat model,
// a cheaper one without credentials, and a non-chat model.
const CATALOGUE = [
  { provider: 'test', id: 'session-model', type: 'chat', cost: { input: 15, output: 75 } },
  { provider: 'test', id: 'cheap', type: 'chat', cost: { input: 0.1, output: 0.2 } },
  { provider: 'test', id: 'cheap-input', type: 'chat', cost: { input: 0.05, output: 40 } },
  { provider: 'test', id: 'cheap-output', type: 'chat', cost: { input: 40, output: 0.05 } },
  { provider: 'test', id: 'unauthed', type: 'chat', cost: { input: 0.01, output: 0.01 } },
  { provider: 'test', id: 'classifier', type: 'classifier', cost: { input: 0.001, output: 0.001 } },
  { provider: 'test', id: 'pinned', type: 'chat', cost: { input: 5, output: 5 } }
]

test('before_agent_start leaves the rendered system prompt unchanged; acp_detach stays exposed', t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const rendered = 'Base prompt\n\nGLOBAL_APPEND_SENTINEL\n\nProject context'
  const result = h.emit('before_agent_start', { prompt: 'question', systemPrompt: rendered })
  assert.equal(result?.systemPrompt, undefined, 'no replacement system prompt is returned')
  assert.equal(h.tools.get('acp_detach')?.parameters.required[0], 'runIds')
  assert.match(h.tools.get('acp_detach')!.description, /explicitly asked for background or fire-and-forget/)
})

for (const residual of ['pending-delivery', 'last-stop-synthesis', 'nested-descendant']) {
  test(`companion cancellation must not acknowledge terminal root with ${residual}`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] })
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    let live = false
    let pending = false
    let rootState = residual === 'last-stop-synthesis' ? 'running' : 'complete'
    h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => live })
    h.ctx.hasPendingMessages = () => pending
    await h.command(`begin ${owner}`)
    live = true
    pending = residual === 'pending-delivery'
    h.emit('tool_result', { toolName: 'subagent', details: { asyncId: 'owned-root' } })
    const stops: string[] = []
    h.events.on('subagents:rpc:v1:request', request => {
      if (request.method === 'stop') {
        stops.push(request.params.id)
        rootState = 'stopped'
        pending = true
      }
      h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
        version: 1,
        requestId: request.requestId,
        success: true,
        data:
          request.method === 'status'
            ? {
                asyncSnapshot: {
                  kind: 'pi-subagents.async-status-snapshot',
                  version: 1,
                  runs: [
                    {
                      id: 'owned-root',
                      state: rootState,
                      ...(residual === 'nested-descendant'
                        ? { children: [{ id: 'nested-live', kind: 'subagent', label: 'nested', state: 'running' }] }
                        : {})
                    }
                  ]
                }
              }
            : { runId: request.params.id }
      })
    })
    await h.command(`cancel ${owner}`)
    await h.command(`check ${owner}`)
    assert.equal(live, true, 'explicit host liveness still reports owned work/delivery')
    assert.equal(pending, residual !== 'nested-descendant')
    assert.deepEqual(stops, residual === 'last-stop-synthesis' ? ['owned-root'] : [])
    assert.equal(
      h.updates.some(update => update.state === 'cancelled'),
      false,
      'terminal root is not proof of delivery, synthesis, or descendant quiescence'
    )
    assert.equal(h.updates.at(-1).state, 'pending')
    live = false
    h.ctx.isIdle = () => false
    pending = true
    await h.command(`check ${owner}`)
    assert.equal(h.updates.at(-1).state, 'pending', 'native synthesis must settle too')
    h.ctx.isIdle = () => true
    pending = false
    await h.command(`check ${owner}`)
    assert.equal(h.updates.at(-1).state, 'cancelled')
  })
}

type Row = { id: string; state: string; kind?: string; children?: any[] }
// Deterministic stand-in for the public v1 status/stop bridge of stock pi-subagents 0.77.0.
function host(h: ReturnType<typeof harness>, rows: Row[] = []) {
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
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
}
// Advance mocked time until the awaited boundary returns or the bound elapses.
async function drive(t: any, pending: Promise<any>, ms: number, step = 100) {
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
async function foreground(h: ReturnType<typeof harness>, token = owner, text = 'do delegated work') {
  await h.command(`begin ${token}`)
  h.emit('input', { source: 'rpc', text })
  h.emit('before_agent_start', { prompt: text, systemPrompt: 'rendered' })
  h.emit('agent_start')
  h.emit('message_start', { message: { role: 'user', content: text } })
}
const launch = (h: ReturnType<typeof harness>, id: string, input: Record<string, unknown> = { async: true }) =>
  h.emit('tool_result', { toolName: 'subagent', input, details: { asyncId: id, runId: id } })
const notice = (h: ReturnType<typeof harness>, runs: Array<string | Record<string, unknown>>) =>
  h.emit('message_start', {
    message: {
      role: 'custom',
      customType: 'subagent-notify',
      content: 'completion',
      details: { runs: runs.map(run => (typeof run === 'string' ? { runId: run, status: 'completed' } : run)) }
    }
  })
const reply = (h: ReturnType<typeof harness>) => h.emit('message_end', { message: { role: 'assistant', content: [] } })
const boundary = (context: Record<string, unknown> = {}, entries: any[] = [], outcome = 'completed') => ({
  type: 'agent_before_settle',
  outcome,
  entries,
  continue: false,
  context: { pendingMessages: [], canContinue: false, ...context }
})
const settle = (h: ReturnType<typeof harness>, event = boundary()): Promise<any> =>
  Promise.resolve(h.emit('agent_before_settle', event))
const isProbe = (result: any) =>
  result?.continue === true && result.entries?.at(-1)?.customType === 'pi-acp-completion-wait'
const failures = (h: ReturnType<typeof harness>) => h.updates.filter(update => update.state === 'failed')
const timers = (t: any) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] })
}
const rootA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const rootB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const foreignRun = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

test('companion coexists with a previous host registry and restores it on shutdown', () => {
  let registrations = 0
  const previous = {
    version: 1,
    register: () => {
      registrations++
      return () => {
        registrations--
      }
    }
  }
  globals[key] = previous
  const h = harness()
  const release = h.register({
    name: 'pi-subagents',
    sessionId: 'session',
    sessionFile: '/session',
    isActive: () => true
  })
  assert.equal(registrations, 1)
  release()
  assert.equal(registrations, 0)
  h.emit('session_shutdown')
  assert.equal(globals[key], previous)
  delete globals[key]
})

test('required root prevents settlement beyond 30 minutes; new root from continuation remains required', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, state: 'running' },
    { id: foreignRun, state: 'running' }
  ])
  await foreground(h)
  launch(h, rootA)
  // Liveness that reports busy forever (foreign work) is irrelevant to exact completion.
  h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => true })
  const first = settle(h)
  const held = await drive(t, first, 31 * 60_000, 1_000)
  assert.equal(held.done, false, 'a running required root holds the boundary with no adapter runtime cap')
  status.rows.get(rootA)!.state = 'complete'
  const probed = await drive(t, first, 3_000)
  assert.ok(isProbe(probed.value), 'terminal capture without delivery requests a runnable continuation')
  launch(h, rootB)
  status.rows.set(rootB, { id: rootB, state: 'running' })
  notice(h, [rootA])
  reply(h)
  const secondBoundary = settle(h)
  const second = await drive(t, secondBoundary, 5_000)
  assert.equal(second.done, false, 'a root launched by the continuation extends the same owner')
  status.rows.get(rootB)!.state = 'complete'
  const secondProbe = await drive(t, secondBoundary, 3_000)
  assert.ok(isProbe(secondProbe.value))
  notice(h, [rootB])
  reply(h)
  const released = await drive(t, settle(h), 3_000)
  assert.equal(released.done, true)
  assert.equal(released.value, undefined)
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(status.stops, [], 'completion never stops work')
  assert.equal(status.rows.get(foreignRun)!.state, 'running', 'foreign work survives')
  assert.deepEqual(failures(h), [])
})

test('notice consumed before final provider cycle; final text predating delivery needs a continuation', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [{ id: rootA, state: 'complete' }])
  await foreground(h)
  reply(h)
  launch(h, rootA)
  await flush()
  notice(h, [rootA])
  const runnable = await drive(t, settle(h, boundary({ canContinue: true })), 1_000)
  assert.deepEqual(runnable.value, { continue: true }, 'the notice is runnable context; no draft needed')
  const assistantFinal = await drive(
    t,
    settle(h, boundary({ canContinue: false }, [{ type: 'custom', customType: 'prior' }])),
    1_000
  )
  assert.equal(assistantFinal.value.continue, true)
  assert.equal(assistantFinal.value.entries[0].customType, 'prior', 'prior boundary drafts are preserved')
  assert.equal(assistantFinal.value.entries[1].customType, 'pi-acp-completion-wait')
  assert.equal(assistantFinal.value.entries[1].display, false)
  reply(h)
  const released = await drive(t, settle(h), 1_000)
  assert.deepEqual(released, { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
})

test('delivery racing boundary: a queued entry-time message continues natively without probing', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [{ id: rootA, state: 'running' }])
  await foreground(h)
  launch(h, rootA)
  await flush()
  const before = status.statusCount
  const queued = await settle(h, boundary({ pendingMessages: [{ role: 'custom', customType: 'subagent-notify' }] }))
  assert.deepEqual(queued, { continue: true })
  assert.equal(status.statusCount, before, 'the entry-time preview is used before any awaited status')
  status.rows.get(rootA)!.state = 'complete'
  const probe = await drive(t, settle(h), 1_000)
  assert.ok(isProbe(probe.value), 'the queue continuation did not consume probe budget')
})

test('fast provider with notice after probe: probes keep 1 second owner cadence until consumption', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [{ id: rootA, state: 'complete' }])
  await foreground(h)
  launch(h, rootA)
  const first = await drive(t, settle(h), 100)
  assert.ok(isProbe(first.value))
  const firstAt = Date.now()
  reply(h)
  const second = await drive(t, settle(h), 2_000, 50)
  assert.ok(isProbe(second.value))
  assert.ok(Date.now() - firstAt >= 1_000, 'an immediate re-entry waits for the probe interval')
  notice(h, [rootA])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 100), { done: true, value: undefined })
  assert.deepEqual(failures(h), [])
})

test('terminal capture delivery while another root runs is still probed', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, state: 'running' },
    { id: rootB, state: 'complete' }
  ])
  await foreground(h)
  launch(h, rootA)
  launch(h, rootB)
  const probe = await drive(t, settle(h), 1_000)
  assert.ok(isProbe(probe.value))
  assert.match(probe.value.entries.at(-1).content, new RegExp(rootB))
  assert.doesNotMatch(probe.value.entries.at(-1).content, new RegExp(rootA))
  notice(h, [rootB])
  reply(h)
  const holding = settle(h)
  assert.equal((await drive(t, holding, 3_000)).done, false, 'the running root still holds')
  status.rows.get(rootA)!.state = 'failed'
  assert.ok(isProbe((await drive(t, holding, 3_000)).value))
  notice(h, [{ runId: rootA, status: 'failed' }])
  reply(h)
  assert.deepEqual(
    await drive(t, settle(h), 3_000),
    { done: true, value: undefined },
    'failed is an outcome, not a hang'
  )
})

test('probe cadence and count bound: 30 probes at 1 second, then the 30 second delivery deadline fails', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [{ id: rootA, state: 'complete' }])
  await foreground(h)
  launch(h, rootA)
  const probes: number[] = []
  let final: any
  for (let i = 0; i < 40; i++) {
    const result = await drive(t, settle(h), 5_000, 50)
    assert.equal(result.done, true)
    if (!isProbe(result.value)) {
      final = result
      break
    }
    probes.push(Date.now())
    reply(h)
  }
  assert.equal(probes.length, 30)
  for (let i = 1; i < probes.length; i++) assert.ok(probes[i]! - probes[i - 1]! >= 1_000)
  assert.equal(final.value, undefined)
  assert.ok(Date.now() >= 30_000, 'expiry is measured from terminal proof')
  assert.match(failures(h).at(-1).error, /not consumed within 30s/)
  assert.notEqual(h.updates.at(-1).state, 'idle', 'elapsed time is never successful delivery')
  assert.deepEqual(status.stops, [])
})

test('partial delivery and probe drafts are not delivery proof', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [
    { id: rootA, state: 'complete' },
    { id: rootB, state: 'complete' }
  ])
  await foreground(h)
  launch(h, rootA)
  launch(h, rootB)
  const probe = await drive(t, settle(h), 100)
  // Pi commits the waiting draft as a custom message; it is not a completion notice.
  h.emit('message_start', { message: { role: 'custom', customType: 'pi-acp-completion-wait', content: 'wait' } })
  notice(h, [rootA])
  reply(h)
  const again = await drive(t, settle(h, boundary({}, probe.value.entries)), 2_000, 50)
  assert.ok(isProbe(again.value), 'the undelivered capture is probed again')
  assert.match(again.value.entries.at(-1).content, new RegExp(rootB))
  assert.doesNotMatch(again.value.entries.at(-1).content, new RegExp(rootA))
})

test('terminal proof survives completed-record retention and resets on recapture', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, state: 'complete' },
    { id: rootB, state: 'running' }
  ])
  await foreground(h)
  launch(h, rootA)
  launch(h, rootB) // keeps status polling active after rootA's proof latches
  await flush()
  status.rows.delete(rootA) // stock drops completed jobs after 10 seconds
  for (let i = 0; i < 11; i++) {
    t.mock.timers.tick(1_000)
    await flush()
  }
  const probe = await drive(t, settle(h), 100)
  assert.ok(isProbe(probe.value), 'latched exact proof is kept across retention')
  notice(h, [rootA])
  status.rows.get(rootB)!.state = 'complete'
  notice(h, [rootB])
  reply(h)
  assert.equal((await drive(t, settle(h), 3_000)).done, true)
  // Same ID relaunched after its notice was consumed: a new capture with no inherited latch.
  status.rows.set(rootA, { id: rootA, state: 'running' })
  launch(h, rootA, { action: 'resume', id: rootA })
  assert.equal((await drive(t, settle(h), 3_000)).done, false)
  assert.deepEqual(failures(h), [])
})

for (const evidence of ['none', 'branch', 'fresh-id']) {
  test(`reused run ID delivery attribution with ${evidence} prior-notice evidence`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    host(h, [{ id: rootA, state: 'running' }])
    if (evidence === 'branch')
      (h.ctx.sessionManager as any).getBranch = () => [
        { type: 'custom_message', customType: 'subagent-notify', details: { runs: [{ runId: rootA }] } }
      ]
    await foreground(h)
    if (evidence !== 'fresh-id') launch(h, rootA) // the earlier attempt, notice never consumed
    const revived = evidence === 'fresh-id' ? rootB : rootA
    launch(h, revived, { action: 'resume', id: revived })
    const result = await drive(t, settle(h), 3_000)
    if (evidence === 'none') {
      assert.deepEqual(result, { done: true, value: undefined })
      assert.match(failures(h).at(-1).error, /reused before its previous completion notice/)
    } else if (evidence === 'branch') {
      assert.equal(result.done, false, 'a consumed earlier notice disambiguates the revival')
      assert.deepEqual(failures(h), [])
    } else {
      // The stock revives under a fresh run ID with no earlier attempt to confuse.
      assert.equal(result.done, false, 'a fresh-ID revival is newly owned work, not ambiguity')
      assert.deepEqual(failures(h), [])
      assert.ok(
        h.updates.some(update => update.state === 'active'),
        'the revived run was captured'
      )
    }
  })
}

for (const shape of ['status-action', 'management', 'error', 'foreign-session']) {
  test(`only launches create ownership: ${shape} results are not captured`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    host(h, [{ id: rootA, state: 'running' }])
    await foreground(h)
    if (shape === 'foreign-session') h.ctx.sessionManager.getSessionId = () => 'other'
    h.emit('tool_result', {
      toolName: 'subagent',
      input: shape === 'status-action' ? { action: 'status', id: rootA } : { async: true },
      isError: shape === 'error',
      details: { asyncId: rootA, ...(shape === 'management' ? { mode: 'management' } : {}) }
    })
    h.ctx.sessionManager.getSessionId = () => 'session'
    assert.equal(
      h.updates.some(update => update.state === 'active'),
      false
    )
    assert.deepEqual(await drive(t, settle(h), 100), { done: true, value: undefined })
    await assert.rejects(h.tool('acp_detach', { runIds: [rootA] }), /nothing was detached/)
  })
}

for (const shape of [
  'omitted-children',
  'omitted-root',
  'missing-accounting',
  'malformed-row',
  'status-failure',
  'missing-snapshot',
  'unstructured-notice',
  'left-status'
]) {
  test(`unsupported completion evidence fails visibly without stopping work: ${shape}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [
      { id: rootA, state: shape === 'unstructured-notice' ? 'complete' : 'running' },
      { id: foreignRun, state: 'running' }
    ])
    await foreground(h)
    launch(h, rootA)
    await flush()
    const root = status.rows.get(rootA)!
    if (shape === 'omitted-children') {
      root.state = 'complete'
      status.omitted.children = 1
    }
    if (shape === 'omitted-root') {
      status.rows.delete(rootA)
      status.omitted.runs = 1
    }
    if (shape === 'missing-accounting') {
      root.state = 'complete'
      status.omitted = undefined
    }
    if (shape === 'malformed-row') Object.assign(root, { state: 'complete', children: [{ id: 'x', kind: 'subagent' }] })
    if (shape === 'status-failure') status.failure = { success: false, error: { code: 'denied', message: 'denied' } }
    if (shape === 'missing-snapshot') status.failure = { success: true, data: { text: 'no snapshot' } }
    if (shape === 'unstructured-notice')
      h.emit('message_start', { message: { role: 'custom', customType: 'subagent-notify', content: 'done' } })
    if (shape === 'left-status') status.rows.delete(rootA)
    const result = await drive(t, settle(h), 3_000)
    assert.deepEqual(result, { done: true, value: undefined })
    assert.equal(failures(h).length, 1)
    assert.notEqual(h.updates.at(-1).state, 'idle')
    assert.deepEqual(status.stops, [], 'failure is not broad termination')
    assert.equal(status.rows.get(foreignRun)!.state, 'running')
  })
}

test('terminal root with live descendant rows or notice-reported children holds until exact drain and delivery', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, state: 'complete', children: [{ id: 'step:0', kind: 'step', state: 'running' }] },
    { id: 'child-run', state: 'running' }
  ])
  await foreground(h)
  launch(h, rootA)
  const first = settle(h)
  assert.equal((await drive(t, first, 3_000)).done, false, 'a live display row under a terminal root holds')
  status.rows.get(rootA)!.children![0].state = 'complete'
  const probe = await drive(t, first, 3_000)
  assert.ok(isProbe(probe.value))
  notice(h, [{ runId: rootA, status: 'completed', childRuns: [{ runId: 'child-run', status: 'running' }] }])
  reply(h)
  const second = settle(h)
  assert.equal((await drive(t, second, 3_000)).done, false, 'a promoted live child reported by the notice holds')
  status.rows.get('child-run')!.state = 'complete'
  const childProbe = await drive(t, second, 3_000)
  assert.ok(isProbe(childProbe.value), 'a terminal promoted child still owes its own completion notice')
  assert.match(childProbe.value.entries.at(-1).content, /child-run/)
  reply(h)
  status.rows.set('grandchild-run', { id: 'grandchild-run', state: 'running' })
  notice(h, [{ runId: 'child-run', status: 'completed', childRuns: [{ runId: 'grandchild-run', status: 'running' }] }])
  const third = settle(h)
  assert.equal((await drive(t, third, 3_000)).done, false, 'a live run reported by a descendant notice holds')
  status.rows.get('grandchild-run')!.state = 'complete'
  assert.ok(isProbe((await drive(t, third, 3_000)).value))
  notice(h, ['grandchild-run'])
  const unanswered = await drive(t, settle(h), 3_000)
  assert.equal(unanswered.value.continue, true, 'a consumed descendant notice needs a later provider cycle')
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(failures(h), [])
})

test('atomic acp_detach validates the whole batch; detached and foreign work survive cancellation', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, state: 'running' },
    { id: rootB, state: 'running' },
    { id: foreignRun, state: 'running' }
  ])
  h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => true })
  await foreground(h)
  launch(h, rootA)
  launch(h, rootB)
  for (const runIds of [[rootA, foreignRun], [rootA, rootA], [], [''], 'x'])
    await assert.rejects(h.tool('acp_detach', { runIds }))
  h.ctx.sessionManager.getSessionFile = () => '/other-file'
  await assert.rejects(h.tool('acp_detach', { runIds: [rootA] }), /only available/)
  h.ctx.sessionManager.getSessionFile = () => '/session'
  const detached = await h.tool('acp_detach', { runIds: [rootA] })
  assert.deepEqual(detached.details, { runIds: [rootA] })
  await assert.rejects(h.tool('acp_detach', { runIds: [rootA] }), /nothing was detached/, 'already detached')
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false, 'the unmentioned root stays required')
  await h.command(`cancel ${owner}`)
  assert.equal((await drive(t, holding, 0)).done, true, 'the cancel control wakes the suspended boundary')
  await h.cancel(owner)
  assert.deepEqual(status.stops, [rootB])
  assert.equal(status.rows.get(rootA)!.state, 'running', 'detached work survives')
  assert.equal(status.rows.get(foreignRun)!.state, 'running', 'foreign work survives')
  assert.equal(h.updates.at(-1).state, 'cancelled', 'exact proof does not wait on busy foreign liveness')
  notice(h, [rootA])
  const next = '77777777-7777-4777-8777-777777777777'
  await foreground(h, next)
  assert.deepEqual(await drive(t, settle(h), 100), { done: true, value: undefined }, 'a later owner adopts nothing')
  await assert.rejects(h.tool('acp_detach', { runIds: [rootB] }), /nothing was detached/)
})

test('owner replacement, stale awaited replies and shutdown end a suspended boundary without settlement', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [{ id: rootA, state: 'running' }])
  await foreground(h)
  launch(h, rootA)
  await flush()
  status.held = []
  const holding = settle(h)
  await flush()
  const next = '77777777-7777-4777-8777-777777777777'
  await h.command(`begin ${next}`)
  const returned = await drive(t, holding, 100)
  assert.deepEqual(returned, { done: true, value: undefined })
  status.rows.get(rootA)!.state = 'complete'
  for (const send of status.held.splice(0)) send()
  status.held = undefined
  await flush()
  assert.equal(
    h.updates.some(update => update.owner === owner && ['idle', 'failed'].includes(update.state)),
    false,
    'a stale reply has no authority'
  )
  launch(h, rootB)
  status.rows.set(rootB, { id: rootB, state: 'running' })
  const shutdownHold = settle(h)
  await flush()
  h.emit('session_shutdown')
  assert.deepEqual(await drive(t, shutdownHold, 100), { done: true, value: undefined })
  const count = status.statusCount
  t.mock.timers.tick(5_000)
  await flush()
  assert.equal(status.statusCount, count, 'shutdown stops status polling')
})

for (const outcome of ['error', 'aborted']) {
  test(`hard ${outcome} exit is never overridden and never successful`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [{ id: rootA, state: 'running' }])
    await foreground(h)
    launch(h, rootA)
    await flush()
    const count = status.statusCount
    assert.equal(await settle(h, boundary({ canContinue: true }, [], outcome)), undefined)
    assert.equal(status.statusCount, count)
    h.emit('agent_settled')
    assert.match(failures(h).at(-1).error, /settled before required/)
    assert.deepEqual(status.stops, [])
  })
}

test('companion stops only owned live IDs, skips proven terminal IDs, rejects foreign ownership', async () => {
  const h = harness()
  let active = false
  h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => active })
  await h.command(`begin ${owner}`)
  active = true
  for (const id of ['live', 'terminal']) h.emit('tool_result', { toolName: 'subagent', details: { asyncId: id } })
  const stopped: string[] = []
  h.events.on('subagents:rpc:v1:request', request => {
    let data
    if (request.method === 'status')
      data = {
        asyncSnapshot: {
          kind: 'pi-subagents.async-status-snapshot',
          version: 1,
          runs: [
            { id: 'live', state: active ? 'running' : 'stopped' },
            { id: 'terminal', state: 'complete' },
            { id: 'foreign', state: 'running' }
          ]
        }
      }
    else {
      stopped.push(request.params.id)
      active = false
      data = { runId: request.params.id }
    }
    h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
      version: 1,
      requestId: request.requestId,
      success: true,
      data
    })
  })
  await assert.rejects(h.cancel('foreign'), /Invalid ACP lifecycle owner/)
  await h.cancel(owner)
  assert.deepEqual(stopped, ['live'])
  assert.equal(h.updates.at(-1).state, 'cancelled')
  h.emit('session_shutdown')
})

test('stop rejection and missing RPC replies are explicit failures, never successful drain', async () => {
  for (const respond of [true, false]) {
    const h = harness()
    let active = false
    h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => active })
    await h.command(`begin ${owner}`)
    active = true
    h.emit('tool_result', { toolName: 'subagent', details: { asyncId: 'owned' } })
    if (respond)
      h.events.on('subagents:rpc:v1:request', request => {
        h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
          version: 1,
          requestId: request.requestId,
          success: false,
          error: { message: 'denied' }
        })
      })
    await assert.rejects(
      h.cancel(owner),
      respond ? /pi-subagents status failed: denied/ : /pi-subagents status timed out$/
    )
    assert.equal(h.updates.at(-1).state, 'error')
    h.emit('session_shutdown')
  }
})

test('pre-existing same-session work is not adopted; ordinary Pi needs no optional provider', async () => {
  const h = harness()
  await h.command(`begin ${owner}`)
  h.emit('agent_end')
  h.emit('agent_settled')
  assert.equal(h.updates.at(-1).state, 'ready')
  let busy = true
  h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => busy })
  await h.command(`begin ${owner}`)
  assert.equal(h.updates.at(-1).state, 'ready', 'live restored children are not model ownership')
  busy = false
  await h.command(`begin ${owner}`)
  assert.equal(h.updates.at(-1).state, 'ready')
  h.emit('session_shutdown')
})

for (const drain of [true, false]) {
  test(`companion cancellation keeps its deadline after long-running work and slow status/stop/drain (${drain})`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] })
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    let busy = false
    h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => busy })
    await h.command(`begin ${owner}`)
    busy = true
    h.emit('tool_result', { toolName: 'subagent', details: { asyncId: 'owned' } })
    t.mock.timers.tick(60 * 60_000)
    assert.equal(h.updates.at(-1).state, 'active')
    let requests = 0
    h.events.on('subagents:rpc:v1:request', request => {
      requests++
      setTimeout(
        () => {
          h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
            version: 1,
            requestId: request.requestId,
            success: true,
            data:
              request.method === 'status'
                ? {
                    asyncSnapshot: {
                      kind: 'pi-subagents.async-status-snapshot',
                      version: 1,
                      runs: [{ id: 'owned', state: busy ? 'running' : 'stopped' }]
                    }
                  }
                : { runId: 'owned' }
          })
        },
        requests <= 2 ? 4000 : 0
      )
    })
    const pending = h.cancel(owner)
    const result = drain ? pending : assert.rejects(pending, /termination could not be confirmed/)
    for (let i = 0; i < 2; i++) {
      t.mock.timers.tick(4000)
      await new Promise(resolve => setImmediate(resolve))
    }
    if (drain) busy = false
    for (let i = 0; i < (drain ? 5 : 10); i++) {
      t.mock.timers.tick(100)
      await new Promise(resolve => setImmediate(resolve))
    }
    await result
    assert.equal(
      h.updates.some(update => update.state === 'cancelled'),
      drain
    )
    assert.equal(h.updates.at(-1).state, drain ? 'cancelled' : 'pending')
    h.emit('session_shutdown')
  })
}

for (const transition of ['invalid_state', 'not_found', 'unrelated']) {
  test(`owned cancellation retries ${transition} and retains exact terminal IDs while aggregate liveness is inconclusive`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] })
    const h = harness()
    let busy = false
    h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => busy })
    await h.command(`begin ${owner}`)
    busy = true
    h.emit('tool_result', { toolName: 'subagent', details: { asyncId: 'owned' } })
    let stops = 0
    let state = transition === 'unrelated' ? 'running' : 'queued'
    h.events.on('subagents:rpc:v1:request', request => {
      const reply = {
        version: 1,
        requestId: request.requestId,
        success: true,
        data: {} as any,
        error: undefined as any
      }
      if (request.method === 'status')
        reply.data = {
          asyncSnapshot: {
            kind: 'pi-subagents.async-status-snapshot',
            version: 1,
            runs: [
              { id: 'owned', state },
              { id: 'foreign', state: 'running' }
            ]
          }
        }
      else {
        assert.equal(request.params.id, 'owned')
        stops++
        if (stops === 1 && transition !== 'unrelated') {
          reply.success = false
          reply.error = {
            code: transition,
            message:
              transition === 'not_found'
                ? "Status file not found for async run 'owned'."
                : 'Async run owned is queued; stop only supports running async runs.'
          }
          state = 'running'
        } else {
          state = 'stopped'
          reply.data = { runId: 'owned' }
        }
      }
      h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, reply)
    })
    let error: unknown
    const pending = h.cancel(owner).catch(e => {
      error = e
    })
    for (let i = 0; i < 12; i++) {
      t.mock.timers.tick(1000)
      await new Promise(resolve => setImmediate(resolve))
    }
    await pending
    h.emit('session_shutdown')
    assert.match(String(error), /termination could not be confirmed/)
    assert.equal(stops, transition === 'unrelated' ? 1 : 2)
    assert.ok(!h.updates.some(update => update.state === 'cancelled'))
    assert.equal(busy, true, 'unrelated liveness is unknown ownership, never stop authority')
  })
}

for (const failure of ['omitted', 'wrong-session', 'permission', 'malformed']) {
  test(`companion never claims cancellation on ${failure} status/stop`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] })
    const h = harness()
    let busy = false
    h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => busy })
    await h.command(`begin ${owner}`)
    busy = true
    h.emit('tool_result', { toolName: 'subagent', details: { asyncId: 'owned' } })
    let stops = 0
    h.events.on('subagents:rpc:v1:request', request => {
      const reply = {
        version: 1,
        requestId: request.requestId,
        success: true,
        data: {} as any,
        error: undefined as any
      }
      if (request.method === 'status')
        reply.data = {
          asyncSnapshot: {
            kind: 'pi-subagents.async-status-snapshot',
            version: 1,
            runs: failure === 'omitted' ? [] : [{ id: 'owned', state: 'running' }]
          }
        }
      else {
        stops++
        reply.success = failure === 'malformed'
        reply.error =
          failure === 'wrong-session'
            ? { code: 'not_found', message: "Async run 'owned' was not found in the active session." }
            : { code: 'permission_denied', message: 'denied' }
      }
      h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, reply)
    })
    const result = assert.rejects(
      h.cancel(owner),
      failure === 'omitted' ? /termination could not be confirmed/ : /stop failed/
    )
    for (let i = 0; i < 10; i++) {
      t.mock.timers.tick(1000)
      await new Promise(resolve => setImmediate(resolve))
    }
    await result
    assert.equal(stops, failure === 'omitted' ? 0 : 1)
    assert.ok(!h.updates.some(update => update.state === 'cancelled'))
    h.emit('session_shutdown')
  })
}

test('companion retains owner across native settlement and repeated post-stop tool results', async () => {
  const h = harness()
  let busy = false
  h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => busy })
  await h.command(`begin ${owner}`)
  h.emit('agent_settled')
  await h.cancel(owner)
  busy = true
  h.emit('tool_result', { toolName: 'subagent', details: { asyncId: 'late' } })
  h.events.on('subagents:rpc:v1:request', request => {
    h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
      version: 1,
      requestId: request.requestId,
      success: true,
      data: {
        asyncSnapshot: {
          kind: 'pi-subagents.async-status-snapshot',
          version: 1,
          runs: [{ id: 'late', state: 'stopped' }]
        }
      }
    })
  })
  await h.command(`cancel ${owner}`)
  await h.command(`check ${owner}`)
  assert.equal(h.updates.at(-1).state, 'pending')
  await h.command(`begin ${owner}`)
  assert.equal(h.updates.at(-1).state, 'rejected', 'unconfirmed ownership must not be forgotten')
  busy = false
  await h.command(`check ${owner}`)
  assert.equal(h.updates.at(-1).state, 'cancelled')
  h.emit('session_shutdown')
})

const ownedRoot = '22222222-2222-4222-8222-222222222222'
const nestedId = '33333333-3333-4333-8333-333333333333'
const deeperId = '44444444-4444-4444-8444-444444444444'
const routeRoot = '55555555-5555-4555-8555-555555555555'
const foreignRoot = '66666666-6666-4666-8666-666666666666'
function statusHeaders(id: string, parent = ownedRoot, root = routeRoot, state = 'running') {
  return `Status target: run ${id}\nSpawn budget: unlimited\nActive async capacity: 0/unlimited used\nNested run: ${id}\nRoot: ${root}\nParent: ${parent} step 1\nState: ${state}\nAgent: fixture`
}

for (const method of ['status', 'interrupt']) {
  test(`companion reconciles stock nested ${method} execution_failed across owned roots`, async t => {
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    let live = false
    let stale = true
    let terminal = false
    h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => live })
    await h.command(`begin ${owner}`)
    live = true
    for (const asyncId of [ownedRoot, foreignRoot])
      h.emit('tool_result', { toolName: 'subagent', details: { asyncId } })
    const stops: string[] = []
    const interrupts: string[] = []
    const targeted: string[] = []
    h.events.on('subagents:rpc:v1:request', request => {
      const id = request.params.id
      if (request.method === 'status' && id) targeted.push(id)
      if (request.method === 'interrupt') interrupts.push(id)
      if (request.method === method && id === nestedId && stale) {
        h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
          version: 1,
          requestId: request.requestId,
          success: false,
          error: {
            code: 'execution_failed',
            message:
              method === 'status'
                ? 'Async run not found. Provide id or dir.'
                : `Nested run ${id} is already complete and cannot be interrupted.`
          }
        })
        return
      }
      if (request.method === 'stop') stops.push(id)
      h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
        version: 1,
        requestId: request.requestId,
        success: true,
        data:
          request.method === 'status'
            ? id
              ? {
                  text: statusHeaders(
                    id,
                    id === nestedId ? ownedRoot : foreignRoot,
                    routeRoot,
                    stale ? 'running' : 'complete'
                  )
                }
              : {
                  asyncSnapshot: {
                    kind: 'pi-subagents.async-status-snapshot',
                    version: 1,
                    caps: { maxStringLength: 160 },
                    runs: [ownedRoot, foreignRoot].map((root, index) => ({
                      id: root,
                      state: terminal ? 'complete' : 'running',
                      children: [{ id: index === 0 ? nestedId : deeperId, kind: 'subagent', state: 'running' }]
                    }))
                  }
                }
            : { runId: id }
      })
    })
    await h.command(`cancel ${owner}`)
    assert.deepEqual(stops, [ownedRoot, foreignRoot], 'a stale descendant must not skip either owned root stop')
    assert.ok(interrupts.includes(deeperId), 'the next owned root still receives nested control')
    assert.match(h.updates.at(-1).error, /pi-subagents (status|interrupt) failed/)
    await h.command(`check ${owner}`)
    assert.equal(h.updates.at(-1).state, 'pending')
    assert.match(h.updates.at(-1).error, /not found|already complete/)
    stale = false
    terminal = true
    await h.command(`cancel ${owner}`)
    assert.equal(targeted.filter(id => id === nestedId).length, 2, 're-observe failed targets on the next pass')
    await h.command(`check ${owner}`)
    assert.equal(h.updates.at(-1).state, 'pending', 'terminal records still cannot replace aggregate quiescence')
    live = false
    await h.command(`check ${owner}`)
    assert.equal(h.updates.at(-1).state, 'cancelled')
    assert.equal(h.updates.at(-1).error, undefined, 'independent quiescence resolves the unconfirmed outcome')
  })
}

for (const method of ['status', 'interrupt']) {
  for (const code of ['invalid_params', 'unsupported_method', 'no_active_session', 'denied', undefined]) {
    test(`companion preserves fatal nested ${method} rejection: ${code ?? 'malformed reply'}`, async t => {
      const h = harness()
      t.after(() => h.emit('session_shutdown'))
      let live = false
      h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => live })
      await h.command(`begin ${owner}`)
      live = true
      h.emit('tool_result', { toolName: 'subagent', details: { asyncId: ownedRoot } })
      h.events.on('subagents:rpc:v1:request', request => {
        const fail = request.method === method && request.params.id === nestedId
        h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
          version: 1,
          requestId: request.requestId,
          ...(fail
            ? { success: false, error: { code, message: 'rejected control' } }
            : {
                success: true,
                data: request.params.id
                  ? { text: statusHeaders(nestedId) }
                  : {
                      asyncSnapshot: {
                        kind: 'pi-subagents.async-status-snapshot',
                        version: 1,
                        caps: { maxStringLength: 160 },
                        runs: [{ id: ownedRoot, state: 'complete', children: [{ id: nestedId, kind: 'subagent' }] }]
                      }
                    }
              })
        })
      })
      await assert.rejects(h.command(`cancel ${owner}`), /rejected control/)
      assert.equal(h.updates.at(-1).state, 'error')
      assert.equal(
        h.updates.some(update => update.state === 'cancelled'),
        false
      )
    })
  }
}

for (const shape of [
  'direct',
  'deep-live-parent',
  'sibling-routes',
  'deep-terminal-parent',
  'wrong-parent',
  'wrong-route',
  'missing-parent',
  'cycle',
  'stale',
  'stale-status',
  'stale-interrupt',
  'normalized',
  'truncated',
  'injected',
  'duplicate',
  'control',
  'foreign-sibling'
]) {
  test(`companion verifies canonical nested ancestry before interrupt: ${shape}`, async t => {
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    let live = false
    h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => live })
    await h.command(`begin ${owner}`)
    live = true
    h.emit('tool_result', { toolName: 'subagent', details: { asyncId: ownedRoot } })
    const nested = { id: nestedId, kind: 'subagent', state: 'running' }
    const deeper = { id: deeperId, kind: 'subagent', state: 'running' }
    const children = shape === 'missing-parent' ? [deeper] : shape === 'direct' ? [nested] : [nested, deeper]
    const controls: string[] = []
    h.events.on('subagents:rpc:v1:request', request => {
      let data: object
      if (
        (shape === 'stale-status' && request.method === 'status' && request.params.id) ||
        (shape === 'stale-interrupt' && request.method === 'interrupt')
      ) {
        if (request.method === 'interrupt') controls.push(request.params.id)
        h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
          version: 1,
          requestId: request.requestId,
          success: false,
          error: {
            code: 'execution_failed',
            message: 'Target already settled'
          }
        })
        return
      }
      if (request.method === 'interrupt') {
        controls.push(request.params.id)
        data = {}
      } else if (request.params.id) {
        let text =
          request.params.id === deeperId
            ? statusHeaders(
                deeperId,
                shape === 'sibling-routes' ? ownedRoot : nestedId,
                shape === 'wrong-route' || shape === 'sibling-routes' ? foreignRoot : routeRoot
              )
            : statusHeaders(
                nestedId,
                shape === 'wrong-parent' ? foreignRoot : shape === 'cycle' ? deeperId : ownedRoot,
                routeRoot,
                shape === 'deep-terminal-parent' || shape === 'stale' ? 'complete' : 'running'
              )
        if (shape === 'normalized')
          text = text.replace(`Nested run: ${request.params.id}`, `Nested run:  ${request.params.id}`)
        if (shape === 'injected') text = `Agent: fake\n${text}`
        if (shape === 'duplicate') text += `\nRoot: ${foreignRoot}`
        if (shape === 'control') text += '\u001b[0m'
        data = { text }
      } else
        data = {
          asyncSnapshot: {
            kind: 'pi-subagents.async-status-snapshot',
            version: 1,
            caps: { maxStringLength: shape === 'truncated' ? 36 : 160 },
            runs: [
              {
                id: ownedRoot,
                state: 'complete',
                children: shape === 'foreign-sibling' ? [] : shape === 'stale' ? [nested] : children
              },
              { id: foreignRoot, state: 'running', children: [nested] }
            ]
          }
        }
      h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
        version: 1,
        requestId: request.requestId,
        success: true,
        data
      })
    })
    await h.command(`cancel ${owner}`)
    assert.equal(h.updates.at(-1).state, 'stopping')
    assert.deepEqual(
      controls.sort(),
      ['deep-live-parent', 'sibling-routes', 'stale-interrupt'].includes(shape)
        ? [nestedId, deeperId]
        : shape === 'deep-terminal-parent'
          ? [deeperId]
          : shape === 'wrong-route' || shape === 'direct'
            ? [nestedId]
            : []
    )
    await h.command(`check ${owner}`)
    assert.equal(h.updates.at(-1).state, 'pending', 'interrupt ACK and root state do not prove quiescence')
    live = false
    await h.command(`check ${owner}`)
    assert.equal(h.updates.at(-1).state, 'cancelled')
  })
}

test('companion stages exact tokens while busy and ignores readiness after withdrawal or replacement', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const waiters: Array<() => void> = []
  h.ctx.waitForIdle = () => new Promise<void>(resolve => waiters.push(resolve))
  h.ctx.isIdle = () => false
  h.emit('agent_start')
  await h.command(`begin ${owner}`)
  assert.equal(h.updates.at(-1).state, 'waiting')
  await h.command(`withdraw ${owner}`)
  const next = '77777777-7777-4777-8777-777777777777'
  await h.command(`begin ${next}`)
  h.ctx.isIdle = () => true
  h.emit('agent_settled')
  waiters[0]!()
  await Promise.resolve()
  assert.equal(h.updates.at(-1).state, 'waiting', 'withdrawn token cannot emit late readiness')
  waiters[1]!()
  await Promise.resolve()
  assert.deepEqual(h.updates.at(-1), { version: 1, owner: next, state: 'ready' })
})

test('companion admits a live restored child without claiming it or a foreign model run', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => true })
  await h.command(`begin ${owner}`)
  assert.equal(h.updates.at(-1).state, 'ready')
  h.emit('agent_start')
  h.emit('tool_result', { toolName: 'subagent', details: { asyncId: 'foreign-child' } })
  assert.equal(
    h.updates.some(update => update.state === 'active'),
    false
  )
  h.emit('agent_settled')
  const next = '77777777-7777-4777-8777-777777777777'
  await h.command(`begin ${next}`)
  const requests: string[] = []
  h.events.on('subagents:rpc:v1:request', request => requests.push(request.method))
  await h.command(`cancel ${next}`)
  assert.deepEqual(requests, [], 'new foreground token has no stop authority over restored/foreign children')
})

for (const residual of ['idle', 'native-run', 'pending-messages']) {
  test(`companion cancellation with no owned children ignores foreign liveness but preserves ${residual}`, async t => {
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    let livenessReads = 0
    h.register({
      name: 'pi-subagents',
      sessionId: 'session',
      isActive: () => {
        livenessReads++
        return true
      }
    })
    const requests: string[] = []
    h.events.on('subagents:rpc:v1:request', request => requests.push(request.method))
    await h.command(`begin ${owner}`)
    h.emit('input', { source: 'rpc', text: 'ordinary question' })
    h.emit('before_agent_start', { prompt: 'ordinary question' })
    h.emit('agent_start')
    h.emit('message_start', { message: { role: 'user', content: 'ordinary question' } })
    h.emit('agent_settled')
    h.ctx.isIdle = () => residual !== 'native-run'
    h.ctx.hasPendingMessages = () => residual === 'pending-messages'
    await h.command(`cancel ${owner}`)
    await h.command(`check ${owner}`)
    assert.equal(h.updates.at(-1).state, residual === 'idle' ? 'cancelled' : 'pending')
    h.ctx.isIdle = () => true
    h.ctx.hasPendingMessages = () => false
    await h.command(`check ${owner}`)
    assert.equal(h.updates.at(-1).state, 'cancelled', 'foreign provider cannot hold an empty cancellation scope')
    assert.equal(livenessReads, 0, 'foreign child liveness is irrelevant without observed owned IDs')
    assert.deepEqual(requests, [], 'no status, interrupt or stop authority over unrelated work')
  })
}

for (const normalization of ['unchanged', 'resized', 'failed', 'text-only-prefix', 'foreign-image-input']) {
  test(`companion correlates image normalization without adopting foreign input: ${normalization}`, async t => {
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const image = { type: 'image', data: 'fixture', mimeType: 'image/png' }
    const hasImages = normalization !== 'text-only-prefix'
    let live = true
    h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => live })
    await h.command(`begin ${owner}`)
    h.emit('input', { source: 'rpc', text: '/inspect', images: hasImages ? [image] : undefined })
    // Pi expands input before this hook and appends normalization hints afterward.
    h.emit('before_agent_start', { prompt: 'expanded inspection', images: hasImages ? [image] : undefined })
    if (normalization === 'foreign-image-input') {
      h.emit('input', { source: 'extension', text: 'expanded inspection', images: [image] })
      h.emit('before_agent_start', { prompt: 'expanded inspection', images: [image] })
    }
    h.emit('agent_start')
    const hints = normalization === 'unchanged' ? '' : '\n\nImage processing hint'
    h.emit('message_start', {
      message: {
        role: 'user',
        content: [
          { type: 'text', text: `expanded inspection${hints}` },
          ...(hasImages && normalization !== 'failed' ? [image] : [])
        ]
      }
    })
    h.emit('tool_result', { toolName: 'subagent', details: { asyncId: 'owned-image-child' } })
    const stops: string[] = []
    h.events.on('subagents:rpc:v1:request', request => {
      if (request.method === 'stop') stops.push(request.params.id)
      h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
        version: 1,
        requestId: request.requestId,
        success: true,
        data:
          request.method === 'status'
            ? {
                asyncSnapshot: {
                  kind: 'pi-subagents.async-status-snapshot',
                  version: 1,
                  runs: [
                    { id: 'owned-image-child', state: 'running' },
                    { id: 'unrelated-child', state: 'running' }
                  ]
                }
              }
            : { runId: request.params.id }
      })
    })
    await h.command(`cancel ${owner}`)
    assert.deepEqual(
      stops,
      ['text-only-prefix', 'foreign-image-input'].includes(normalization) ? [] : ['owned-image-child']
    )
    live = false
  })
}

// A bare Pi process: markers timestamp the child's own script phases from streamed stdout.
async function runExtensionChild(body: string): Promise<{ markers: Map<string, number>; exitAt: number }> {
  const { spawn } = await import('node:child_process')
  const extension = new URL('../../src/pi-rpc/acp-extension.ts', import.meta.url).pathname
  const script = `
    const { default: acpExtension } = await import(${JSON.stringify(extension)})
    const hooks = new Map(); let command
    const ctx = { isIdle: () => true, hasPendingMessages: () => false, waitForIdle: async () => {},
      sessionManager: { getSessionId: () => 's', getSessionFile: () => '/s' }, ui: { setWidget() {} } }
    acpExtension({ events: { on: () => () => {}, emit() {} }, on: (n, h) => hooks.set(n, h),
      registerCommand: (_n, c) => { command = c.handler }, registerTool() {} })
    await command('begin 11111111-1111-4111-8111-111111111111', ctx)
    hooks.get('tool_result')({ toolName: 'subagent', details: { asyncId: 'leak' } }, ctx)
    ${body}
  `
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'inherit']
  })
  const markers = new Map<string, number>()
  let buffered = ''
  let exitAt = 0
  child.stdout.on('data', (chunk: Buffer) => {
    buffered += String(chunk)
    const lines = buffered.split('\n')
    buffered = lines.pop() ?? ''
    for (const line of lines) if (line && !markers.has(line)) markers.set(line, Date.now())
  })
  const kill = setTimeout(() => child.kill(), 30_000)
  try {
    await new Promise<void>((resolve, reject) =>
      child.on('error', reject).on('close', () => {
        exitAt = Date.now()
        resolve()
      })
    )
  } finally {
    clearTimeout(kill)
  }
  return { markers, exitAt }
}

test('an unreleased status poll does not keep the Pi process alive', { timeout: 45_000 }, async () => {
  const child = await runExtensionChild(`console.log('SCRIPT-END')`)
  assert.ok(child.markers.has('SCRIPT-END'), 'the child reported its script end')
  const held = child.exitAt - child.markers.get('SCRIPT-END')!
  assert.ok(
    held < 1_500,
    `the unanswered advisory status poll held the event loop open for ${held}ms after the script ended`
  )
})

test('an unanswered control status holds the process until its deadline rejection', { timeout: 45_000 }, async () => {
  const child = await runExtensionChild(`
    console.log('CANCEL-START')
    const deadline = Date.now() + 9_000
    await command('cancel 11111111-1111-4111-8111-111111111111 ' + deadline, ctx).catch(() => {})
    console.log('CANCEL-REJECTED')
  `)
  assert.ok(
    child.markers.has('CANCEL-START') && child.markers.has('CANCEL-REJECTED'),
    'the control deadline rejection was awaited inside the live process'
  )
  const held = child.markers.get('CANCEL-REJECTED')! - child.markers.get('CANCEL-START')!
  assert.ok(held >= 3_500 && held <= 8_000, `the required control deadline must still meter out, took ${held}ms`)
})

const promoted = (root: string, child: string) => ({
  runId: root,
  status: 'completed',
  childRuns: [{ runId: child, status: 'running' }]
})

test('cancellation stops promoted descendants of captured roots, never detached or foreign work', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, state: 'complete', kind: 'workflow' },
    { id: nestedId, state: 'running' },
    { id: rootB, state: 'complete' },
    { id: deeperId, state: 'running' },
    { id: foreignRun, state: 'running' }
  ])
  h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => true })
  await foreground(h)
  launch(h, rootA)
  launch(h, rootB)
  await flush()
  notice(h, [promoted(rootA, nestedId), promoted(rootB, deeperId)])
  await assert.rejects(
    h.tool('acp_detach', { runIds: [nestedId] }),
    /nothing was detached/,
    'not independently detachable'
  )
  await h.tool('acp_detach', { runIds: [rootB] })
  await h.command(`cancel ${owner}`)
  await h.command(`check ${owner}`)
  assert.deepEqual(status.stops, [nestedId], 'the live child of a completed dispatch root is owned work')
  assert.equal(h.updates.at(-1).state, 'cancelled')
  assert.equal(status.rows.get(deeperId)!.state, 'running', 'detaching a root removes its descendant authority')
  assert.equal(status.rows.get(foreignRun)!.state, 'running', 'foreign work survives')
})

test('a latched parent leaving status keeps its separately reported descendant observable', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, state: 'complete' },
    { id: 'child-run', state: 'running' }
  ])
  await foreground(h)
  launch(h, rootA)
  await flush()
  notice(h, [promoted(rootA, 'child-run')])
  reply(h)
  status.rows.delete(rootA) // completed-record retention expired
  const holding = settle(h)
  assert.equal((await drive(t, holding, 15_000, 1_000)).done, false, 'the live child still holds')
  status.rows.get('child-run')!.state = 'complete'
  const probe = await drive(t, holding, 3_000)
  assert.ok(isProbe(probe.value), 'the child terminal state is still observed')
  assert.match(probe.value.entries.at(-1).content, /child-run/)
  notice(h, ['child-run'])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(failures(h), [])
})

for (const shape of ['omitted-children', 'missing-accounting', 'preserved-latch']) {
  test(`descendant terminal proof requires complete status accounting: ${shape}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [
      { id: rootA, state: 'complete' },
      { id: 'child-run', state: 'running' }
    ])
    await foreground(h)
    launch(h, rootA)
    await flush()
    notice(h, [promoted(rootA, 'child-run')])
    reply(h)
    if (shape === 'preserved-latch') {
      status.rows.get('child-run')!.state = 'complete'
      assert.ok(isProbe((await drive(t, settle(h), 3_000)).value), 'validated descendant latch')
      status.omitted = undefined
      notice(h, ['child-run'])
      reply(h)
      assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
      assert.equal(h.updates.at(-1).state, 'idle', 'a later lossy snapshot does not revoke validated proof')
      assert.deepEqual(failures(h), [])
      return
    }
    if (shape === 'omitted-children') status.omitted.children = 1
    else status.omitted = undefined
    status.rows.get('child-run')!.state = 'complete'
    assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
    assert.match(failures(h).at(-1)?.error ?? '', /cannot prove descendants of child-run drained/)
    assert.notEqual(h.updates.at(-1).state, 'idle')
    assert.deepEqual(status.stops, [])
  })
}

for (const shape of ['held-expiry-consumption', 'slow-probe-turn', 'slow-preview', 'timely-slow-synthesis']) {
  test(`ACP waiting window governs consumption, not synthesis: ${shape}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    host(h, [{ id: rootA, state: 'complete' }])
    await foreground(h)
    launch(h, rootA)
    await flush()
    if (shape === 'slow-preview') {
      // Slow parent work outside the barrier; the notice queued meanwhile is previewed at entry.
      t.mock.timers.tick(31_000)
      await flush()
      const preview = boundary({ pendingMessages: [{ role: 'custom', customType: 'subagent-notify' }] })
      assert.deepEqual(await settle(h, preview), { continue: true }, 'outside time never expires a queued notice')
      assert.deepEqual(failures(h), [])
      notice(h, [rootA])
      reply(h)
      assert.deepEqual(await drive(t, settle(h), 1_000), { done: true, value: undefined })
      assert.equal(h.updates.at(-1).state, 'idle')
      return
    }
    assert.ok(isProbe((await drive(t, settle(h), 100)).value))
    if (shape === 'held-expiry-consumption') {
      reply(h)
      // Re-entry inside the probe interval waits in the barrier; all 31s pass inside this owner's wait.
      const holding = settle(h)
      await flush()
      t.mock.timers.tick(31_000)
      notice(h, [rootA])
      reply(h)
      assert.deepEqual(await drive(t, holding, 1_000), { done: true, value: undefined })
      assert.match(
        failures(h).at(-1)?.error ?? '',
        new RegExp(`completion notice for required run ${rootA} was not consumed within 30s of ACP waiting`)
      )
      assert.notEqual(h.updates.at(-1).state, 'idle')
      return
    }
    // The probe's provider call is slow; the notice queues and is consumed only afterwards.
    t.mock.timers.tick(shape === 'slow-probe-turn' ? 31_000 : 5_000)
    await flush()
    notice(h, [rootA])
    if (shape === 'timely-slow-synthesis') {
      t.mock.timers.tick(60_000)
      await flush()
      const synthesis = await drive(t, settle(h), 1_000)
      assert.equal(synthesis.value?.continue, true, 'timely delivery ends the deadline; synthesis is not timed')
    }
    reply(h)
    const result = await drive(t, settle(h), 1_000)
    assert.deepEqual(result, { done: true, value: undefined })
    assert.deepEqual(failures(h), [])
    assert.equal(h.updates.at(-1).state, 'idle')
  })
}

// Pi drains queued native messages only after provider, tool and awaited-hook work returns;
// only this owner's before-settle wait is metered as ACP waiting.
const outside = async (t: any, ms: number) => {
  t.mock.timers.tick(ms)
  await flush()
}
for (const shape of ['provider', 'tool']) {
  test(`slow initial parent ${shape} work over 30s is not ACP waiting; the later notice is delivery`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [{ id: rootA, state: 'complete' }])
    await foreground(h)
    launch(h, rootA)
    await flush()
    if (shape === 'tool') h.emit('tool_call', { toolName: 'read', toolCallId: 'slow-read', input: { path: 'x' } })
    await outside(t, 35_000)
    if (shape === 'tool')
      h.emit('tool_result', { toolName: 'read', toolCallId: 'slow-read', input: { path: 'x' }, isError: false })
    notice(h, [rootA])
    reply(h)
    assert.deepEqual(await drive(t, settle(h), 1_000), { done: true, value: undefined })
    assert.deepEqual(failures(h), [])
    assert.equal(h.updates.at(-1).state, 'idle')
    assert.deepEqual(status.stops, [])
  })
}

test('a supervisor request queued during long parent work is consumed afterwards within its ACP waiting window', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [{ id: rootA, state: 'running' }])
  await foreground(h)
  launch(h, rootA)
  await flush()
  ask(h, 'req-long', rootA) // the wake arrives while the parent provider is still busy
  await outside(t, 35_000)
  answer(h, 'req-long', rootA)
  reply(h)
  const holding = settle(h)
  assert.equal((await drive(t, holding, 3_000)).done, false, 'the answered child still holds')
  assert.deepEqual(failures(h), [])
  status.rows.get(rootA)!.state = 'complete'
  assert.ok(isProbe((await drive(t, holding, 3_000)).value))
  notice(h, [rootA])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.deepEqual(failures(h), [])
  assert.equal(h.updates.at(-1).state, 'idle')
})

test('ACP waiting accumulates across continuations; outside time neither spends nor refreshes it', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [{ id: rootA, state: 'complete' }])
  await foreground(h)
  launch(h, rootA)
  await flush()
  let probes = 0
  let inside = 0
  let last = 0
  let final: any
  for (let i = 0; i < 40; i++) {
    const start = Date.now()
    const result = await drive(t, settle(h), 40_000, 50)
    last = Date.now() - start
    inside += last
    assert.equal(result.done, true)
    if (!isProbe(result.value)) {
      final = result
      break
    }
    probes++
    if (probes === 20) assert.deepEqual(failures(h), [], 'no failure after well over 30s of wall time')
    // Alternate slow probe provider turns (outside) with fast ones (the next entry waits for the cadence).
    if (probes % 2) await outside(t, 10_000)
    reply(h)
  }
  assert.equal(probes, 30, 'the probe count stays bounded')
  assert.equal(final.value, undefined)
  assert.ok(Date.now() >= 150_000, 'outside time passed without failing the owner')
  assert.ok(inside >= 30_000 && inside < 31_500, `expiry after 30s of ACP waiting (${inside}ms)`)
  assert.ok(last < 20_000, `spent waiting carried across continuations (${last}ms in the final wait)`)
  assert.match(
    failures(h).at(-1)?.error ?? '',
    new RegExp(`completion notice for required run ${rootA} was not consumed within 30s of ACP waiting`)
  )
  assert.notEqual(h.updates.at(-1).state, 'idle')
  assert.deepEqual(status.stops, [])
})

for (const shape of ['delivered', 'missing', 'overlapping']) {
  test(`a replaced owner's stale barrier cannot move the replacement's ACP waiting clock: ${shape}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [
      { id: rootA, state: 'running' },
      { id: rootB, state: 'complete' }
    ])
    await foreground(h)
    launch(h, rootA)
    await flush()
    const stale = settle(h)
    assert.equal((await drive(t, stale, 25_000, 1_000)).done, false, 'the first owner waits 25s in its barrier')
    const next = '77777777-7777-4777-8777-777777777777'
    let waiting: Promise<any> | undefined
    if (shape === 'overlapping') {
      // Synchronous replacement: its wait starts before the stale wait's finalizer runs.
      void h.command(`begin ${next}`)
      h.emit('input', { source: 'rpc', text: 'next work' })
      h.emit('before_agent_start', { prompt: 'next work', systemPrompt: 'rendered' })
      h.emit('agent_start')
      h.emit('message_start', { message: { role: 'user', content: 'next work' } })
      launch(h, rootB)
      waiting = settle(h)
    } else await foreground(h, next)
    assert.deepEqual(await drive(t, stale, 100), { done: true, value: undefined })
    if (!waiting) launch(h, rootB)
    await flush()
    if (shape === 'delivered') {
      await outside(t, 35_000)
      notice(h, [rootB])
      reply(h)
      assert.deepEqual(await drive(t, settle(h), 1_000), { done: true, value: undefined })
      assert.deepEqual(failures(h), [])
      assert.equal(h.updates.at(-1).owner, next)
      assert.equal(h.updates.at(-1).state, 'idle')
    } else {
      let inside = 0
      for (let i = 0; i < 40; i++) {
        const start = Date.now()
        const result = await drive(t, waiting ?? settle(h), 40_000, 50)
        waiting = undefined
        inside += Date.now() - start
        if (!isProbe(result.value)) break
        reply(h)
      }
      assert.ok(inside >= 30_000 && inside < 31_500, `the replacement gets its own full window (${inside}ms)`)
      assert.match(failures(h).at(-1)?.error ?? '', new RegExp(`required run ${rootB} .*30s of ACP waiting`))
      assert.equal(failures(h).at(-1)?.owner, next)
    }
    assert.equal(
      h.updates.some(update => update.owner === owner && ['idle', 'failed'].includes(update.state)),
      false,
      'the stale owner gains no outcome'
    )
    assert.deepEqual(status.stops, [])
  })
}

const steering = (state: string, replacementRunId?: string) => ({
  mode: 'management',
  results: [],
  steering: {
    requestId: 'request',
    state,
    deliveryStatus: 'delivered',
    sourceRunId: rootA,
    ...(replacementRunId ? { replacementRunId } : {}),
    targets: [{ index: 0, state, ...(replacementRunId ? { replacementRunId } : {}) }]
  }
})
for (const shape of [
  'recovered-steer',
  'padded-resume',
  'delivered-steer',
  'pending-steer',
  'source-replacement',
  'status-with-steering',
  'padded-status'
]) {
  test(`revival capture follows runner receipts and action normalization: ${shape}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [
      { id: rootA, state: 'running' },
      { id: rootB, state: 'running' }
    ])
    await foreground(h)
    const steer = { action: 'steer', id: rootA, message: 'change course' }
    const [input, details] = (
      {
        'recovered-steer': [steer, steering('recovered', rootB)],
        'padded-resume': [
          { action: ' resume ', id: rootA },
          { asyncId: rootB, runId: rootB }
        ],
        'delivered-steer': [steer, steering('delivered')],
        'pending-steer': [steer, steering('pending', rootB)],
        'source-replacement': [steer, steering('recovered', rootA)],
        'status-with-steering': [{ action: 'status', id: rootA }, steering('recovered', rootB)],
        'padded-status': [{ action: ' status ', id: rootB }, { asyncId: rootB }]
      } as Record<string, [object, object]>
    )[shape]!
    h.emit('tool_result', { toolName: 'subagent', input, details })
    const captured = shape === 'recovered-steer' || shape === 'padded-resume'
    assert.equal(
      h.updates.some(update => update.state === 'active'),
      captured
    )
    if (!captured) {
      assert.deepEqual(await drive(t, settle(h), 100), { done: true, value: undefined })
      await assert.rejects(h.tool('acp_detach', { runIds: [rootB] }), /nothing was detached/)
      return
    }
    assert.equal((await drive(t, settle(h), 2_000)).done, false, 'the fresh replacement is required')
    await h.command(`cancel ${owner}`)
    await h.command(`check ${owner}`)
    assert.deepEqual(status.stops, [rootB], 'only the replacement gains cancellation authority')
    assert.equal(h.updates.at(-1).state, 'cancelled')
    assert.equal(status.rows.get(rootA)!.state, 'running')
  })
}

for (const shape of ['rejected', 'malformed']) {
  test(`a stale owner's ${shape} status poll cannot fail the replacement owner`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [{ id: rootA, state: 'running' }])
    await foreground(h)
    launch(h, rootA)
    await flush()
    status.held = []
    status.failure =
      shape === 'rejected'
        ? { success: false, error: { code: 'denied', message: 'denied' } }
        : { success: true, data: { text: 'no snapshot' } }
    const holding = settle(h)
    await flush()
    const next = '77777777-7777-4777-8777-777777777777'
    await h.command(`begin ${next}`)
    assert.deepEqual(await drive(t, holding, 100), { done: true, value: undefined })
    const held = status.held.splice(0)
    status.held = undefined
    status.failure = undefined
    await foreground(h, next)
    status.rows.set(rootB, { id: rootB, state: 'running' })
    launch(h, rootB)
    const current = settle(h)
    for (const send of held) send()
    await flush()
    assert.equal((await drive(t, current, 3_000)).done, false, 'the replacement owner keeps waiting')
    assert.deepEqual(failures(h), [], 'stale RPC or validation failure has no authority')
    status.rows.get(rootB)!.state = 'complete'
    assert.ok(isProbe((await drive(t, current, 3_000)).value), 'the replacement gets a fresh assessment')
  })
}

test('waiting draft is position-independent and acknowledges already consumed notices', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [{ id: rootA, state: 'complete' }])
  await foreground(h)
  launch(h, rootA)
  const probe = await drive(t, settle(h, boundary({}, [{ type: 'custom', customType: 'prior' }])), 100)
  assert.equal(probe.value.entries[0].customType, 'prior', 'earlier handler drafts are preserved')
  const draft = probe.value.entries.at(-1).content
  assert.doesNotMatch(draft, /above/, 'the notice may be consumed after the draft')
  assert.match(draft, /before or after/)
  notice(h, [rootA]) // consumed before the next draft
  const synthesis = await drive(t, settle(h), 2_000, 50)
  const again = synthesis.value.entries.at(-1).content
  assert.match(again, /already/, 'a consumed notice is acknowledged rather than awaited')
  assert.doesNotMatch(again, /above/)
})

// Stock git-main native-supervisor-channel: queued triggerTurn message, then this public bus event.
const ask = (h: ReturnType<typeof harness>, requestId: string, runId: string) =>
  h.events.emit('pi-intercom:detach-request', { requestId, runId, agent: 'worker', childIndex: 0 })
const answer = (h: ReturnType<typeof harness>, requestId: string, runId: string) =>
  h.emit('message_start', {
    message: {
      role: 'custom',
      customType: 'subagent_supervisor_request',
      content: 'question',
      details: { id: requestId, requestId, runId, agent: 'worker', childIndex: 0, expectsReply: true }
    }
  })

test('owned supervisor wake: a running child asks during the barrier, parent answers, child then finishes', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [{ id: rootA, state: 'running' }])
  await foreground(h)
  launch(h, rootA)
  const holding = settle(h, boundary({}, [{ type: 'custom', customType: 'prior' }]))
  assert.equal((await drive(t, holding, 3_000)).done, false)
  ask(h, 'req-1', rootA)
  const wake = await drive(t, holding, 1_000)
  assert.ok(isProbe(wake.value), 'an attributable supervisor request permits a native continuation')
  assert.equal(wake.value.entries[0].customType, 'prior')
  assert.match(wake.value.entries.at(-1).content, /supervisor request/)
  assert.match(wake.value.entries.at(-1).content, /req-1/)
  answer(h, 'req-1', rootA)
  reply(h)
  const next = settle(h)
  assert.equal((await drive(t, next, 45_000, 1_000)).done, false, 'consumption closes the window; child still runs')
  assert.deepEqual(failures(h), [])
  status.rows.get(rootA)!.state = 'complete'
  assert.ok(isProbe((await drive(t, next, 3_000)).value))
  notice(h, [rootA])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(status.stops, [])
})

test('supervisor wake bounds: 30 attempts at 1 second cadence, then visible 30 second failure', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [{ id: rootA, state: 'running' }])
  await foreground(h)
  launch(h, rootA)
  await flush()
  ask(h, 'req-1', rootA)
  const probes: number[] = []
  let final: any
  for (let i = 0; i < 40; i++) {
    const result = await drive(t, settle(h), 5_000, 50)
    assert.equal(result.done, true)
    if (!isProbe(result.value)) {
      final = result
      break
    }
    probes.push(Date.now())
    if (i === 10) ask(h, 'req-1', rootA) // a duplicate cannot reset the budget or window
    reply(h)
  }
  assert.equal(probes.length, 30)
  for (let i = 1; i < probes.length; i++) assert.ok(probes[i]! - probes[i - 1]! >= 1_000)
  assert.equal(final.value, undefined)
  assert.ok(Date.now() >= 30_000 && Date.now() < 35_000, 'measured from observation; the duplicate did not extend it')
  assert.match(failures(h).at(-1).error, /supervisor request req-1 from required run .* not consumed within 30s/)
  assert.notEqual(h.updates.at(-1).state, 'idle')
  assert.deepEqual(status.stops, [])
})

test('a supervisor request opened after >30s of ACP waiting gets its own window from opening', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [{ id: rootA, state: 'running' }])
  await foreground(h)
  launch(h, rootA)
  await flush()
  const holding = settle(h)
  assert.equal((await drive(t, holding, 35_000, 1_000)).done, false, 'the running root spends 35s in the barrier')
  ask(h, 'req-late', rootA)
  assert.ok(isProbe((await drive(t, holding, 1_000)).value), 'the late request is exactly attributed and probed')
  answer(h, 'req-late', rootA)
  reply(h)
  const next = settle(h)
  assert.equal((await drive(t, next, 2_000)).done, false, 'timely consumption; the running root still holds')
  assert.deepEqual(failures(h), [])
  ask(h, 'req-fresh', rootA)
  let inside = 0
  let pending: Promise<any> = next
  for (let i = 0; i < 40; i++) {
    const start = Date.now()
    const result = await drive(t, pending, 40_000, 50)
    inside += Date.now() - start
    if (!isProbe(result.value)) break
    reply(h)
    pending = settle(h)
  }
  assert.ok(inside >= 30_000 && inside < 31_500, `an unanswered request gets a full window from opening (${inside}ms)`)
  assert.match(failures(h).at(-1)?.error ?? '', /supervisor request req-fresh from required run .* 30s of ACP waiting/)
  assert.deepEqual(status.stops, [])
})

test('supervisor and completion-delivery probes share one owner cadence', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [
    { id: rootA, state: 'running' },
    { id: rootB, state: 'complete' }
  ])
  await foreground(h)
  launch(h, rootA)
  launch(h, rootB)
  await flush()
  ask(h, 'req-1', rootA)
  const first = await drive(t, settle(h), 100)
  assert.ok(isProbe(first.value))
  assert.match(first.value.entries.at(-1).content, /req-1/)
  assert.match(first.value.entries.at(-1).content, new RegExp(rootB), 'one probe covers both obligations')
  const firstAt = Date.now()
  reply(h)
  assert.ok(isProbe((await drive(t, settle(h), 2_000, 50)).value))
  assert.ok(Date.now() - firstAt >= 1_000)
})

for (const shape of ['foreign', 'detached', 'stale-consumed', 'old-owner', 'cancelling', 'malformed']) {
  test(`supervisor attention without exact ownership grants no continuation: ${shape}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [
      { id: rootA, state: 'running' },
      { id: rootB, state: 'running' },
      { id: foreignRun, state: 'running' }
    ])
    await foreground(h)
    launch(h, rootA)
    launch(h, rootB)
    if (shape === 'detached') {
      ask(h, 'req-b', rootB) // opened before detach, removed with its root
      await h.tool('acp_detach', { runIds: [rootB] })
      ask(h, 'req-b2', rootB)
    }
    if (shape === 'foreign') ask(h, 'req-f', foreignRun)
    if (shape === 'stale-consumed') {
      answer(h, 'req-1', rootA) // consumed before its bus event
      ask(h, 'req-1', rootA)
    }
    if (shape === 'old-owner') {
      await foreground(h, '77777777-7777-4777-8777-777777777777')
      status.rows.set('new-root', { id: 'new-root', state: 'running' })
      launch(h, 'new-root')
      ask(h, 'req-old', rootA)
    }
    if (shape === 'malformed') {
      h.events.emit('pi-intercom:detach-request', { runId: rootA })
      h.events.emit('pi-intercom:detach-request', { requestId: 'req-x' })
    }
    const holding = settle(h)
    if (shape === 'cancelling') {
      await h.command(`cancel ${owner}`)
      ask(h, 'req-c', rootA)
      assert.deepEqual(await drive(t, holding, 100), { done: true, value: undefined })
      assert.deepEqual(status.stops.sort(), [rootA, rootB].sort())
      return
    }
    assert.equal((await drive(t, holding, 35_000, 1_000)).done, false, 'no probe and no attention deadline')
    assert.deepEqual(failures(h), [])
    assert.equal(status.rows.get(foreignRun)!.state, 'running')
  })
}

test('supervisor attention from a proven descendant opens a window; consumption after 30s of ACP waiting fails visibly', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [
    { id: rootA, state: 'complete' },
    { id: 'child-run', state: 'running' }
  ])
  await foreground(h)
  launch(h, rootA)
  await flush()
  notice(h, [promoted(rootA, 'child-run')])
  reply(h)
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false)
  ask(h, 'req-d', 'child-run')
  assert.ok(isProbe((await drive(t, holding, 1_000)).value), 'descendant attention is owned through its root')
  reply(h)
  // Re-entry inside the probe interval waits in the barrier; all 31s pass inside this owner's wait.
  const waiting = settle(h)
  await flush()
  t.mock.timers.tick(31_000)
  answer(h, 'req-d', 'child-run')
  reply(h)
  assert.deepEqual(await drive(t, waiting, 3_000), { done: true, value: undefined })
  assert.match(failures(h).at(-1)?.error ?? '', /supervisor request req-d .*30s of ACP waiting/)
})

test('a slow parent turn outside the barrier never expires a descendant supervisor request', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [
    { id: rootA, state: 'complete' },
    { id: 'child-run', state: 'running' }
  ])
  await foreground(h)
  launch(h, rootA)
  await flush()
  notice(h, [promoted(rootA, 'child-run')])
  reply(h)
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false)
  ask(h, 'req-d', 'child-run')
  assert.ok(isProbe((await drive(t, holding, 1_000)).value))
  await outside(t, 31_000) // slow probe provider turn: the queued request is consumed afterwards
  answer(h, 'req-d', 'child-run')
  reply(h)
  assert.equal((await drive(t, settle(h), 3_000)).done, false, 'the running descendant still holds')
  assert.deepEqual(failures(h), [])
})

test('awaited runs.all workflow child supervisor ask wakes the barrier without requiring a child completion notice', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    {
      id: rootA,
      kind: 'workflow',
      state: 'running',
      children: [{ id: 'correctness', kind: 'step', state: 'running' }]
    }
  ])
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  h.events.emit('subagent:child-status', {
    type: 'subagent.child-status',
    version: 1,
    runId: rootA,
    childId: 'correctness',
    status: 'started',
    childRunId: wfChild,
    workflowKey: 'correctness'
  })
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false)
  ask(h, 'req-wf-1', wfChild)
  const wake = await drive(t, holding, 1_000)
  assert.ok(isProbe(wake.value), 'an awaited workflow child supervisor request wakes the parent workflow barrier')
  assert.match(wake.value.entries.at(-1).content, /req-wf-1/)
  assert.match(wake.value.entries.at(-1).content, new RegExp(wfChild))
  answer(h, 'req-wf-1', wfChild)
  reply(h)
  const next = settle(h)
  assert.equal((await drive(t, next, 35_000, 1_000)).done, false, 'workflow still holds after ask is consumed')
  assert.deepEqual(failures(h), [])
  // Awaited workflow children fold into the workflow result and never emit their own subagent-notify.
  status.rows.get(rootA)!.state = 'complete'
  status.rows.get(rootA)!.children = [{ id: 'correctness', kind: 'step', state: 'complete', startedAt: 1, endedAt: 2 }]
  assert.ok(isProbe((await drive(t, next, 3_000)).value))
  notice(h, [rootA])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(failures(h), [])
})

test('nested workflow child supervisor ask attributed through subagent:async-started wakes the root barrier', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [{ id: rootA, kind: 'workflow', state: 'running' }])
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  const subWf = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const grandChild = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  h.events.emit('subagent:async-started', { id: subWf, parentWorkflowRunId: rootA })
  h.events.emit('subagent:async-started', { id: grandChild, parentWorkflowRunId: subWf })
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false)
  ask(h, 'req-nested', grandChild)
  const wake = await drive(t, holding, 1_000)
  assert.ok(isProbe(wake.value))
  assert.match(wake.value.entries.at(-1).content, /req-nested/)
  answer(h, 'req-nested', grandChild)
  reply(h)
  assert.equal((await drive(t, settle(h), 3_000)).done, false)
  assert.deepEqual(failures(h), [])
})

test('a reattached workflow child wake without child-status events is proven by targeted status', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [{ id: rootA, kind: 'workflow', state: 'running' }])
  status.workflowChildren.set(rootA, {
    workflowRunId: rootA,
    children: [{ childId: 'correctness', state: 'running', runId: wfChild }]
  })
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false)
  ask(h, 'req-foreign', foreignRun)
  assert.equal((await drive(t, holding, 2_000)).done, false, 'a foreign ask grants no continuation')
  const probes = status.statusTargets.length
  ask(h, 'req-foreign', foreignRun)
  await flush()
  assert.equal(status.statusTargets.length, probes, 'a duplicate foreign wake never fans out a second lineage probe')
  ask(h, 'req-reattach', wfChild)
  const wake = await drive(t, holding, 1_000)
  assert.ok(isProbe(wake.value), 'targeted workflowChildren proves the reattached child lineage')
  assert.match(wake.value.entries.at(-1).content, /req-reattach/)
  assert.match(wake.value.entries.at(-1).content, new RegExp(wfChild))
  assert.deepEqual(failures(h), [])
  answer(h, 'req-reattach', wfChild)
  reply(h)
  const next = settle(h)
  assert.equal((await drive(t, next, 3_000)).done, false, 'the workflow still holds after ask is consumed')
  status.rows.get(rootA)!.state = 'complete'
  status.rows.get(rootA)!.children = [{ id: 'correctness', kind: 'step', state: 'complete', startedAt: 1, endedAt: 2 }]
  assert.ok(isProbe((await drive(t, next, 3_000)).value))
  notice(h, [rootA])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(failures(h), [])
})

for (const shape of ['foreign', 'detached', 'old-owner', 'cycle']) {
  test(`workflow child supervisor attention without exact root ownership grants no continuation: ${shape}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [
      { id: rootA, kind: 'workflow', state: 'running' },
      { id: rootB, kind: 'workflow', state: 'running' },
      { id: foreignRun, kind: 'workflow', state: 'running' }
    ])
    await foreground(h)
    launch(h, rootA, { workflow: true, async: true })
    launch(h, rootB, { workflow: true, async: true })
    const child = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    if (shape === 'foreign') {
      h.events.emit('subagent:async-started', { id: child, parentWorkflowRunId: foreignRun })
      ask(h, 'req-f', child)
    } else if (shape === 'detached') {
      h.events.emit('subagent:child-status', { version: 1, runId: rootB, status: 'started', childRunId: child })
      await h.tool('acp_detach', { runIds: [rootB] })
      ask(h, 'req-det', child)
    } else if (shape === 'old-owner') {
      h.events.emit('subagent:child-status', { version: 1, runId: rootA, status: 'started', childRunId: child })
      await foreground(h, '77777777-7777-4777-8777-777777777777')
      status.rows.set('new-root', { id: 'new-root', kind: 'workflow', state: 'running' })
      launch(h, 'new-root', { workflow: true, async: true })
      ask(h, 'req-old', child)
    } else if (shape === 'cycle') {
      const other = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
      h.events.emit('subagent:async-started', { id: child, parentWorkflowRunId: other })
      h.events.emit('subagent:async-started', { id: other, parentWorkflowRunId: child })
      ask(h, 'req-cyc', child)
    }
    const holding = settle(h)
    assert.equal((await drive(t, holding, 35_000, 1_000)).done, false)
    assert.deepEqual(failures(h), [])
  })
}

// git-main explicit async workflow child: dispatch notice maps runId to workflowKey; the child's own native notice follows later.
const wfChild = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

const childStarted = (h: ReturnType<typeof harness>, runId: string, childRunId: string) =>
  h.events.emit('subagent:child-status', {
    type: 'subagent.child-status',
    version: 1,
    runId,
    childId: 'correctness',
    status: 'started',
    childRunId,
    workflowKey: 'correctness'
  })

test('a terminal workflow split from its live awaited child stays uncancelled until that child exits', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, kind: 'workflow', state: 'running' },
    { id: wfChild, state: 'running' }
  ])
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  childStarted(h, rootA, wfChild)
  await flush()
  // Stock promotes the still-running awaited child to a top-level row and omits it from rootA.children.
  status.rows.get(rootA)!.state = 'stopped'
  await h.command(`cancel ${owner}`)
  assert.deepEqual(status.stops, [wfChild], 'the split child is stopped, not only its terminal workflow')
  status.rows.get(wfChild)!.state = 'running' // stop is asynchronous: the runner still reports running
  await h.command(`check ${owner}`)
  assert.equal(h.updates.at(-1).state, 'pending', 'a live split child refuses "cancelled"')
  status.rows.get(wfChild)!.state = 'complete'
  await h.command(`check ${owner}`)
  assert.equal(h.updates.at(-1).state, 'cancelled')
  assert.equal(h.updates.filter(update => update.state === 'cancelled').length, 1)
})

test('a live split workflow child holds the barrier after its failed workflow notice, then settles alone', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, kind: 'workflow', state: 'running' },
    { id: wfChild, state: 'running' }
  ])
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  childStarted(h, rootA, wfChild)
  status.rows.get(rootA)!.state = 'failed'
  notice(h, [{ runId: rootA, status: 'failed' }])
  reply(h)
  const holding = settle(h)
  assert.equal(
    (await drive(t, holding, 35_000, 1_000)).done,
    false,
    'the live split child holds the failed workflow open'
  )
  assert.deepEqual(failures(h), [])
  assert.equal(
    h.updates.some(update => update.state === 'idle'),
    false
  )
  status.rows.get(wfChild)!.state = 'complete'
  assert.deepEqual(await drive(t, holding, 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(failures(h), [])
})

test('a drained workflow with known children survives later unrelated status omission', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, kind: 'workflow', state: 'complete' },
    { id: rootB, state: 'running' }
  ])
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  launch(h, rootB)
  childStarted(h, rootA, wfChild) // lineage is known even though the drained child already left status
  await flush()
  notice(h, [rootA])
  reply(h)
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false, 'unsettled rootB keeps the barrier open')
  assert.deepEqual(failures(h), [])
  // Stock always lists running/queued rows ahead of terminal ones: a terminal row still proves no live row was omitted.
  status.omitted.runs = 1
  assert.equal((await drive(t, holding, 5_000)).done, false)
  assert.deepEqual(failures(h), [], 'a later lossy snapshot cannot revoke latched terminal proof')
  status.rows.get(rootB)!.state = 'complete'
  notice(h, [rootB])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 5_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(failures(h), [])
})

test('an explicit async workflow dispatch is probed while its split child still runs', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, kind: 'workflow', state: 'running' },
    { id: wfChild, state: 'running' }
  ])
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  childStarted(h, rootA, wfChild)
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false, 'the live split child holds the dispatching workflow')
  // Stock finishes dispatching the explicit async workflow while its child is still a separate live row.
  status.rows.get(rootA)!.state = 'complete'
  const probe = await drive(t, holding, 3_000)
  assert.ok(isProbe(probe.value), "the workflow's queued dispatch notice is probed, never starved")
  assert.match(probe.value.entries.at(-1).content, new RegExp(rootA))
  assert.equal(
    h.updates.some(update => update.state === 'idle'),
    false
  )
  dispatch(h) // the dispatch notice moves the running child under the workflow as a descendant
  reply(h)
  const next = settle(h)
  assert.equal((await drive(t, next, 3_000)).done, false, 'the dispatched child still holds')
  status.rows.get(wfChild)!.state = 'complete'
  assert.ok(isProbe((await drive(t, next, 3_000)).value), "the child's own notice is still owed")
  notice(h, [wfChild])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(failures(h), [])
})

test('a workflow child reported during cancellation is still stopped and awaited', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const rows = new Map([[rootA, 'running']])
  const stops: string[] = []
  let armed = false
  h.events.on('subagents:rpc:v1:request', request => {
    let body: any = { success: true, data: {} }
    if (request.method === 'status' && !request.params.id) {
      if (armed) {
        armed = false
        // cancel already set its cancellation state; stock still emits the child's lineage while aborting.
        childStarted(h, rootA, wfChild)
        rows.set(wfChild, 'running')
        rows.set(rootA, 'stopped')
      }
      body = {
        success: true,
        data: {
          asyncSnapshot: {
            kind: 'pi-subagents.async-status-snapshot',
            version: 1,
            caps: { maxStringLength: 160 },
            omitted: { runs: 0, children: 0, byteLimitExceeded: false },
            runs: [...rows].map(([id, state]) => ({ id, state }))
          }
        }
      }
    } else if (request.method === 'stop') {
      stops.push(request.params.id)
      body = { success: true, data: { runId: request.params.id } }
    }
    h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
      version: 1,
      requestId: request.requestId,
      ...body
    })
  })
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  await flush()
  armed = true
  await h.command(`cancel ${owner}`)
  assert.deepEqual(stops, [wfChild], 'the child spawned during cancellation is stopped')
  rows.set(wfChild, 'running') // stop is asynchronous: the runner still reports running
  await h.command(`check ${owner}`)
  assert.equal(h.updates.at(-1).state, 'pending', 'a live workflow child refuses "cancelled"')
  rows.set(wfChild, 'complete')
  await h.command(`check ${owner}`)
  assert.equal(h.updates.at(-1).state, 'cancelled')
  assert.equal(h.updates.filter(update => update.state === 'cancelled').length, 1)
})

test('a reattached workflow child identified only by targeted status holds the failed workflow', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, kind: 'workflow', state: 'running' },
    { id: wfChild, state: 'running' }
  ])
  status.workflowChildren.set(rootA, {
    workflowRunId: rootA,
    children: [{ childId: 'correctness', state: 'running', runId: wfChild }]
  })
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  status.rows.get(rootA)!.state = 'failed'
  notice(h, [{ runId: rootA, status: 'failed' }])
  reply(h)
  const holding = settle(h)
  assert.equal(
    (await drive(t, holding, 35_000, 1_000)).done,
    false,
    'polling hydrates the reattached child so it holds the failed workflow'
  )
  assert.deepEqual(failures(h), [])
  assert.equal(
    h.updates.some(update => update.state === 'idle'),
    false
  )
  status.rows.get(wfChild)!.state = 'complete'
  assert.deepEqual(await drive(t, holding, 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(failures(h), [])
})

test('cancellation hydrates a reattached workflow child, stops it, and waits for its exit', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, kind: 'workflow', state: 'running' },
    { id: wfChild, state: 'running' }
  ])
  status.workflowChildren.set(rootA, {
    workflowRunId: rootA,
    children: [{ childId: 'correctness', state: 'running', runId: wfChild }]
  })
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  await flush()
  status.rows.get(rootA)!.state = 'stopped'
  await h.command(`cancel ${owner}`)
  assert.deepEqual(status.stops, [wfChild], 'the hydrated reattached child is stopped')
  status.rows.get(wfChild)!.state = 'running' // stop is asynchronous: the runner still reports running
  await h.command(`check ${owner}`)
  assert.equal(h.updates.at(-1).state, 'pending', 'a live reattached child refuses "cancelled"')
  status.rows.get(wfChild)!.state = 'complete'
  await h.command(`check ${owner}`)
  assert.equal(h.updates.at(-1).state, 'cancelled')
})

const dispatch = (
  h: ReturnType<typeof harness>,
  childRuns: unknown[] = [{ runId: wfChild, workflowKey: 'child', status: 'running' }]
) => notice(h, [{ runId: rootA, workflowRunId: rootA, agent: 'workflow', status: 'completed', childRuns }])
const folded = (extra: Record<string, unknown> = {}) => ({
  id: 'child',
  kind: 'step',
  state: 'complete',
  startedAt: 1,
  endedAt: 2,
  ...extra
})

test('a snapshot omitting a known live split workflow child fails closed', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, kind: 'workflow', state: 'running' },
    { id: wfChild, kind: 'subagent', state: 'running' }
  ])
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  childStarted(h, rootA, wfChild)
  status.rows.get(rootA)!.state = 'failed'
  notice(h, [{ runId: rootA, status: 'failed' }])
  reply(h)
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false, 'the visible live split child holds')
  // Both the latched root and its known live split child leave the bounded snapshot; no terminal row remains.
  status.rows.clear()
  status.rows.set(foreignRun, { id: foreignRun, state: 'running' })
  status.omitted.runs = 2
  assert.deepEqual(await drive(t, holding, 5_000), { done: true, value: undefined })
  assert.match(failures(h).at(-1)?.error ?? '', /bounded status cannot prove descendants of .* drained/)
  assert.notEqual(h.updates.at(-1).state, 'idle')
})

test('a folded-back terminal workflow child carrying a live nested subagent holds the barrier', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, kind: 'workflow', state: 'running' },
    { id: wfChild, kind: 'subagent', state: 'running' }
  ])
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  childStarted(h, rootA, wfChild)
  status.rows.get(rootA)!.state = 'failed'
  notice(h, [{ runId: rootA, status: 'failed' }])
  reply(h)
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false, 'the split child holds while still top-level')
  // Stock folds the terminal child back under its root, but its nested subagent is still running.
  status.rows.delete(wfChild)
  status.rows.get(rootA)!.children = [folded({ children: [{ id: 'nested', kind: 'subagent', state: 'running' }] })]
  assert.equal((await drive(t, holding, 5_000)).done, false, 'a live nested subagent under the folded child holds')
  assert.deepEqual(failures(h), [])
  assert.equal(
    h.updates.some(update => update.state === 'idle'),
    false
  )
  status.rows.get(rootA)!.children = [folded({ children: [{ id: 'nested', kind: 'subagent', state: 'complete' }] })]
  assert.deepEqual(await drive(t, holding, 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(failures(h), [])
})

test('a terminal split workflow child carrying a live nested subagent is still cancelled', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, kind: 'workflow', state: 'running' },
    { id: wfChild, kind: 'subagent', state: 'running' }
  ])
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  childStarted(h, rootA, wfChild)
  await flush()
  status.rows.get(rootA)!.state = 'stopped'
  // The split child itself finished, but its own nested subagent is still running.
  const nested = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  status.rows.get(wfChild)!.state = 'complete'
  status.rows.get(wfChild)!.children = [{ id: nested, kind: 'subagent', state: 'running' }]
  status.statusText.set(
    nested,
    `Status target: run ${nested}\nSpawn budget: unlimited\nActive async capacity: 1/unlimited used\n` +
      `Nested run: ${nested}\nRoot: ${wfChild}\nParent: ${wfChild}\nState: running`
  )
  await h.command(`cancel ${owner}`)
  assert.deepEqual(status.interrupts, [nested], 'the nested subagent under the terminal split child is interrupted')
  await h.command(`check ${owner}`)
  assert.equal(h.updates.at(-1).state, 'pending', 'a live nested subagent refuses "cancelled"')
  status.rows.get(wfChild)!.children = [{ id: nested, kind: 'subagent', state: 'complete' }]
  await h.command(`check ${owner}`)
  assert.equal(h.updates.at(-1).state, 'cancelled')
})

test('a failed advisory hydration of a terminal workflow is not cached and never settles', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, kind: 'workflow', state: 'failed' },
    { id: wfChild, kind: 'subagent', state: 'running' }
  ])
  status.targetFailure.set(rootA, {
    success: false,
    error: { code: 'execution_failed', message: 'targeted status is temporarily unavailable' }
  })
  status.workflowChildren.set(rootA, {
    workflowRunId: rootA,
    children: [{ childId: 'correctness', state: 'running', runId: wfChild }]
  })
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  await flush()
  assert.deepEqual(failures(h), [], 'an advisory poll failure is not a barrier failure')
  assert.equal(
    h.updates.some(update => update.state === 'idle'),
    false
  )
  assert.deepEqual(status.statusTargets, [rootA], 'the transient failure was observed once')
  notice(h, [{ runId: rootA, status: 'failed' }])
  reply(h)
  const holding = settle(h)
  assert.equal((await drive(t, holding, 35_000, 1_000)).done, false, 'the retried hydration holds the failed workflow')
  assert.ok(status.statusTargets.length >= 2, 'a failed hydration is retried, never cached as terminal')
  assert.deepEqual(failures(h), [])
  status.rows.get(wfChild)!.state = 'complete'
  assert.deepEqual(await drive(t, holding, 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(failures(h), [])
})

for (const shape of ['execution_failed', 'timeout']) {
  test(`cancellation fails closed when targeted workflow hydration fails: ${shape}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [
      { id: rootA, kind: 'workflow', state: 'running' },
      { id: wfChild, kind: 'subagent', state: 'running' }
    ])
    h.register({ name: 'pi-subagents', sessionId: 'session', isActive: () => true })
    await foreground(h)
    launch(h, rootA, { workflow: true, async: true })
    await flush()
    status.rows.get(rootA)!.state = 'stopped'
    if (shape === 'execution_failed')
      status.targetFailure.set(rootA, {
        success: false,
        error: { code: 'execution_failed', message: 'targeted workflow status rejected' }
      })
    else status.targetHold.add(rootA)
    const checking = h.command(`check ${owner}`).then(
      () => undefined,
      (error: unknown) => error
    )
    const result = await drive(t, checking, 12_000)
    assert.equal(result.done, true)
    assert.equal(
      h.updates.some(update => update.state === 'cancelled'),
      false
    )
    if (shape === 'execution_failed') {
      assert.equal(result.value, undefined)
      assert.equal(h.updates.at(-1).state, 'pending', 'unproven hydration cannot prove cancellation')
    } else {
      assert.match(String(result.value), /timed out/)
      assert.equal(h.updates.at(-1).state, 'error', 'a hydration timeout fails the check closed')
    }
  })
}

test('an owned resumed workflow reattaches an unowned workflow child and claims its wakes', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [{ id: rootA, kind: 'workflow', state: 'running' }])
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  // W1 is not this owner's workflow: its unowned lineage never attributes the child.
  h.events.emit('subagent:async-started', { id: wfChild, parentWorkflowRunId: foreignRun })
  status.workflowChildren.set(rootA, {
    workflowRunId: rootA,
    children: [{ childId: 'correctness', state: 'running', runId: wfChild }]
  })
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false)
  ask(h, 'req-foreign', foreignRun)
  await flush()
  ask(h, 'req-reattach', wfChild)
  const wake = await drive(t, holding, 1_000)
  assert.ok(isProbe(wake.value), 'the owned resumed workflow claims the reattached child wake')
  assert.match(wake.value.entries.at(-1).content, /req-reattach/)
  assert.match(wake.value.entries.at(-1).content, new RegExp(wfChild))
  answer(h, 'req-reattach', wfChild)
  reply(h)
  assert.deepEqual(failures(h), [])
})
let toolCalls = 0
const collect = (
  h: ReturnType<typeof harness>,
  id: string,
  result: Record<string, unknown> = {},
  toolName = 'bg_wait'
) => {
  const toolCallId = `call-${++toolCalls}`
  const input = toolName === 'bg_wait' ? { id } : { action: 'status', id }
  h.emit('tool_call', { toolName, toolCallId, input })
  return () =>
    h.emit('tool_result', {
      toolName,
      toolCallId,
      input,
      isError: false,
      details: {
        mode: 'management',
        results: [],
        completions: [
          { runId: id, state: 'complete', success: true, results: [{ success: true, outputState: 'present' }] }
        ]
      },
      ...result
    })
}
async function workflowBarrier(t: any, h: ReturnType<typeof harness>, status: ReturnType<typeof host>) {
  await foreground(h)
  launch(h, rootA)
  await flush()
  dispatch(h)
  reply(h)
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false, 'the promoted live child holds')
  status.rows.delete(wfChild)
  status.rows.get(rootA)!.children = [folded()]
  return { holding } // a bare pending promise would be adopted by this async function
}

test('workflow dispatch child: an exact post-terminal bg_wait result never substitutes for its native notice', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, state: 'complete', kind: 'workflow' },
    { id: wfChild, state: 'running', kind: 'subagent' }
  ])
  const { holding } = await workflowBarrier(t, h, status)
  const probe = await drive(t, holding, 3_000)
  assert.ok(isProbe(probe.value), 'the folded keyed step proves the child terminal')
  assert.doesNotMatch(probe.value.entries.at(-1).content, /bg_wait|sends no notice/)
  collect(h, wfChild)()
  reply(h)
  const stillOwed = await drive(t, settle(h), 3_000, 50)
  assert.ok(isProbe(stillOwed.value), 'collection is not delivery: the native notice is still owed')
  notice(h, [wfChild])
  const unanswered = await drive(t, settle(h), 3_000)
  assert.equal(unanswered.value?.continue, true, 'the child notice needs a later provider cycle')
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(failures(h), [])
})

for (const shape of [
  'exact-post-terminal',
  'early-query',
  'failed',
  'empty',
  'unrelated',
  'prefix',
  'missing-results',
  'status-action',
  'no-call'
]) {
  test(`status or bg_wait replies never substitute for a workflow child notice: ${shape}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [
      { id: rootA, state: 'complete', kind: 'workflow' },
      { id: wfChild, state: 'running', kind: 'subagent' }
    ])
    await foreground(h)
    launch(h, rootA)
    await flush()
    dispatch(h)
    reply(h)
    const begun = shape === 'early-query' ? collect(h, wfChild) : undefined // started while the child still runs
    const holding = settle(h)
    assert.equal((await drive(t, holding, 2_000)).done, false)
    status.rows.delete(wfChild)
    status.rows.get(rootA)!.children = [folded()]
    assert.ok(isProbe((await drive(t, holding, 3_000)).value))
    if (begun) begun()
    else if (shape === 'exact-post-terminal') collect(h, wfChild)()
    else if (shape === 'failed') collect(h, wfChild, { isError: true })()
    else if (shape === 'empty') collect(h, wfChild, { details: { mode: 'management', results: [] } })()
    else if (shape === 'unrelated') collect(h, foreignRun)()
    else if (shape === 'prefix') {
      const id = wfChild.slice(0, 8)
      h.emit('tool_call', { toolName: 'bg_wait', toolCallId: 'prefix', input: { id } })
      h.emit('tool_result', {
        toolName: 'bg_wait',
        toolCallId: 'prefix',
        input: { id },
        details: { completions: [{ runId: wfChild, state: 'complete', results: [{ success: true }] }] }
      })
    } else if (shape === 'missing-results')
      collect(h, wfChild, {
        details: { completions: [{ runId: wfChild, state: 'complete', success: true, results: [] }] }
      })()
    else if (shape === 'status-action') collect(h, wfChild, {}, 'subagent')()
    reply(h)
    let final: any
    for (let i = 0; i < 40; i++) {
      final = await drive(t, settle(h), 5_000, 50)
      if (!isProbe(final.value)) break
      reply(h)
    }
    assert.deepEqual(final, { done: true, value: undefined })
    assert.match(
      failures(h).at(-1)?.error ?? '',
      new RegExp(`completion notice for required run ${wfChild} was not consumed within 30s`)
    )
    assert.notEqual(h.updates.at(-1).state, 'idle')
  })
}

for (const shape of [
  'duplicate-step',
  'virtual-step',
  'omitted-children',
  'parent-retention',
  'duplicate-mapping',
  'missing-key',
  'conflicting-key'
]) {
  test(`workflow child identity and terminal proof must be unique and exhaustive: ${shape}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [
      { id: rootA, state: 'complete', kind: 'workflow' },
      { id: wfChild, state: 'running', kind: 'subagent' }
    ])
    await foreground(h)
    launch(h, rootA)
    await flush()
    const child = { runId: wfChild, workflowKey: 'child', status: 'running' }
    if (shape === 'duplicate-mapping') dispatch(h, [child, { ...child, workflowKey: 'other' }])
    else if (shape === 'missing-key') dispatch(h, [{ runId: wfChild, status: 'running' }])
    else if (shape === 'conflicting-key') {
      dispatch(h)
      dispatch(h, [{ ...child, workflowKey: 'other' }])
    } else dispatch(h)
    reply(h)
    const holding = settle(h)
    if (['duplicate-mapping', 'missing-key', 'conflicting-key'].includes(shape)) {
      assert.deepEqual(await drive(t, holding, 3_000), { done: true, value: undefined })
      assert.match(failures(h).at(-1)?.error ?? '', /workflow child/)
      return
    }
    assert.equal((await drive(t, holding, 2_000)).done, false)
    status.rows.delete(wfChild)
    const root = status.rows.get(rootA)!
    if (shape === 'duplicate-step') root.children = [folded(), folded()]
    if (shape === 'virtual-step') root.children = [{ id: 'child', kind: 'step', state: 'complete' }]
    if (shape === 'omitted-children') {
      root.children = [folded()]
      status.omitted.children = 1
    }
    if (shape === 'parent-retention') status.rows.delete(rootA)
    assert.deepEqual(await drive(t, holding, 3_000), { done: true, value: undefined })
    assert.equal(failures(h).length, 1)
    assert.notEqual(h.updates.at(-1).state, 'idle')
  })
}

test('fast workflow child already folded at first assessment still owes its native notice', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [{ id: rootA, state: 'complete', kind: 'workflow', children: [folded()] }])
  await foreground(h)
  launch(h, rootA)
  await flush()
  dispatch(h)
  reply(h)
  const probe = await drive(t, settle(h), 3_000)
  assert.ok(isProbe(probe.value), 'no bypass: the undelivered fast child is probed')
  collect(h, wfChild)()
  reply(h)
  assert.ok(isProbe((await drive(t, settle(h), 3_000, 50)).value), 'collection does not bypass the notice')
  notice(h, [wfChild])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
})

test('bg_wait results never create ownership: foreign and detached results are ignored', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [{ id: rootB, state: 'running' }])
  await foreground(h)
  collect(h, foreignRun)()
  assert.equal(
    h.updates.some(update => update.state === 'active'),
    false
  )
  launch(h, rootB)
  await h.tool('acp_detach', { runIds: [rootB] })
  collect(h, rootB)()
  assert.deepEqual(await drive(t, settle(h), 100), { done: true, value: undefined })
  assert.deepEqual(failures(h), [])
})

test('an awaited workflow child whose result the workflow already delivered owes nothing more', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [{ id: rootA, state: 'complete', kind: 'workflow', children: [folded()] }])
  await foreground(h)
  launch(h, rootA)
  await flush()
  dispatch(h, [{ runId: wfChild, workflowKey: 'child', status: 'completed' }])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
})

test("a workflow child's native completion notice after folding is its delivery", async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, state: 'complete', kind: 'workflow' },
    { id: wfChild, state: 'running', kind: 'subagent' }
  ])
  const { holding } = await workflowBarrier(t, h, status)
  assert.ok(isProbe((await drive(t, holding, 3_000)).value))
  notice(h, [wfChild])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
})

test('slow parent turns around a workflow dispatch keep the promoted child required until its own notice', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, state: 'complete', kind: 'workflow' },
    { id: wfChild, state: 'running', kind: 'subagent' }
  ])
  await foreground(h)
  launch(h, rootA)
  await flush()
  await outside(t, 35_000) // the dispatch completes while a slow parent provider request is in flight
  dispatch(h)
  reply(h) // the dispatch synthesis is not the final descendant synthesis
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false, 'the promoted live child holds')
  assert.deepEqual(failures(h), [])
  status.rows.delete(wfChild)
  status.rows.get(rootA)!.children = [folded()]
  assert.ok(isProbe((await drive(t, holding, 3_000)).value))
  await outside(t, 35_000) // a slow probe provider turn; the child's native notice queues behind it
  reply(h)
  const waiting = settle(h)
  assert.ok(isProbe((await drive(t, waiting, 3_000)).value), 'collection or elapsed time never substitutes')
  notice(h, [wfChild])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.deepEqual(failures(h), [])
  assert.equal(h.updates.at(-1).state, 'idle')
})

test('a stop racing runner shutdown (execution_failed) is retried within the deadline, never fatal', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  let attempts = 0
  let state = 'running'
  h.events.on('subagents:rpc:v1:request', request => {
    let body: any
    if (request.method === 'status')
      body = {
        success: true,
        data: {
          asyncSnapshot: {
            kind: 'pi-subagents.async-status-snapshot',
            version: 1,
            caps: { maxStringLength: 160 },
            omitted: { runs: 0, children: 0, byteLimitExceeded: false },
            runs: [{ id: rootA, state }]
          }
        }
      }
    else if (++attempts === 1)
      body = {
        success: false,
        error: {
          code: 'execution_failed',
          message: 'Runner stop inbox is closed. Retry stop after runner shutdown is observed.'
        }
      }
    else {
      state = 'stopped'
      body = { success: true, data: { runId: request.params.id } }
    }
    h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, { version: 1, requestId: request.requestId, ...body })
  })
  await foreground(h)
  launch(h, rootA)
  await h.command(`cancel ${owner}`)
  assert.equal(h.updates.at(-1).state, 'stopping', 'the shutdown race is a retryable transition')
  await h.command(`check ${owner}`)
  await h.command(`cancel ${owner}`)
  await h.command(`check ${owner}`)
  assert.equal(attempts, 2)
  assert.equal(h.updates.at(-1).state, 'cancelled')
  assert.equal(
    h.updates.some(update => update.state === 'error'),
    false
  )
})

for (const message of [
  'Runner crashed while stopping.',
  'Runner stop inbox is closed. Retry stop after runner shutdown is observed. (extra)',
  'runner stop inbox is closed. retry stop after runner shutdown is observed.',
  undefined
]) {
  test(`a root-stop execution_failed other than the closed-inbox race stays fatal: ${message ?? 'missing message'}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    let stops = 0
    h.events.on('subagents:rpc:v1:request', request => {
      const body =
        request.method === 'status'
          ? {
              success: true,
              data: {
                asyncSnapshot: {
                  kind: 'pi-subagents.async-status-snapshot',
                  version: 1,
                  caps: { maxStringLength: 160 },
                  omitted: { runs: 0, children: 0, byteLimitExceeded: false },
                  runs: [{ id: rootA, state: 'running' }]
                }
              }
            }
          : (stops++, { success: false, error: { code: 'execution_failed', ...(message ? { message } : {}) } })
      h.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
        version: 1,
        requestId: request.requestId,
        ...body
      })
    })
    await foreground(h)
    launch(h, rootA)
    await assert.rejects(h.command(`cancel ${owner}`), /pi-subagents stop failed/)
    assert.equal(stops, 1)
    assert.equal(h.updates.at(-1).state, 'error', 'no retry authority: the control failure is visible')
    assert.equal(
      h.updates.some(update => update.state === 'cancelled'),
      false
    )
  })
}

// Round-2 R1: only the first undelivered -> delivered transition is checked against the deadline or advances the fence.
for (const target of ['root', 'descendant']) {
  test(`a late duplicate of a timely ${target} notice neither fails nor reopens delivery`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [
      { id: rootA, state: 'complete' },
      { id: rootB, state: 'running' },
      { id: 'child-run', state: 'running' }
    ])
    await foreground(h)
    launch(h, rootA)
    launch(h, rootB) // keeps the barrier open beyond the delivery window
    await flush()
    const duplicate = target === 'root' ? rootA : 'child-run'
    if (target === 'root') notice(h, [rootA])
    else {
      notice(h, [promoted(rootA, 'child-run')])
      reply(h)
      status.rows.get('child-run')!.state = 'complete'
      assert.ok(isProbe((await drive(t, settle(h), 3_000)).value))
      notice(h, ['child-run'])
    }
    reply(h)
    const holding = settle(h)
    assert.equal((await drive(t, holding, 35_000, 1_000)).done, false, 'the running root holds past the window')
    notice(h, [duplicate]) // replayed after 30s
    status.rows.get(rootB)!.state = 'complete'
    assert.ok(isProbe((await drive(t, holding, 3_000)).value))
    notice(h, [rootB])
    reply(h)
    assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
    assert.deepEqual(failures(h), [], 'timely consumption ended that window permanently')
    assert.equal(h.updates.at(-1).state, 'idle')
  })
}

test('a timely duplicate notice does not reopen the provider-cycle fence', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [{ id: rootA, state: 'complete' }])
  await foreground(h)
  launch(h, rootA)
  await flush()
  notice(h, [rootA])
  reply(h)
  notice(h, [rootA]) // duplicate after the answering provider cycle
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
})

// Round-2 R2: stock v1 accounting is { runs: number; children: number; byteLimitExceeded: boolean }.
const malformedAccounting: Record<string, Record<string, unknown>> = {
  'missing-byte-limit': { runs: 0, children: 0 },
  'non-boolean-byte-limit': { runs: 0, children: 0, byteLimitExceeded: 'false' },
  'missing-runs': { children: 0, byteLimitExceeded: false },
  'missing-children': { runs: 0, byteLimitExceeded: false },
  'negative-children': { runs: 0, children: -1, byteLimitExceeded: false },
  'negative-runs': { runs: -1, children: 0, byteLimitExceeded: false },
  'fractional-children': { runs: 0, children: 0.5, byteLimitExceeded: false },
  'unsafe-runs': { runs: 2 ** 53, children: 0, byteLimitExceeded: false },
  'byte-limit-exceeded': { runs: 0, children: 0, byteLimitExceeded: true }
}
for (const [shape, omitted] of Object.entries(malformedAccounting)) {
  for (const target of ['root', 'descendant', 'folded']) {
    test(`malformed omission accounting cannot yield first ${target} terminal proof: ${shape}`, async t => {
      timers(t)
      const h = harness()
      t.after(() => h.emit('session_shutdown'))
      const status = host(h, [
        { id: rootA, state: target === 'root' ? 'running' : 'complete', kind: 'workflow' },
        { id: wfChild, state: 'running', kind: 'subagent' }
      ])
      await foreground(h)
      launch(h, rootA)
      await flush()
      if (target === 'descendant') notice(h, [promoted(rootA, wfChild)])
      if (target === 'folded') dispatch(h)
      if (target !== 'root') reply(h)
      const holding = settle(h)
      assert.equal((await drive(t, holding, 2_000)).done, false)
      status.omitted = omitted
      if (target === 'root') status.rows.get(rootA)!.state = 'complete'
      else if (target === 'descendant') status.rows.get(wfChild)!.state = 'complete'
      else {
        status.rows.delete(wfChild)
        status.rows.get(rootA)!.children = [folded()]
      }
      const result = await drive(t, holding, 3_000)
      assert.deepEqual(result, { done: true, value: undefined }, 'no probe: terminal proof was not established')
      assert.equal(failures(h).length, 1)
      assert.notEqual(h.updates.at(-1).state, 'idle')
    })
  }
}

// Round-2 R3: stock notify childStatus statuses are running/completed/failed/paused/stopped/detached.
for (const [shape, childRuns] of Object.entries({
  'non-array': { runId: 'child-run', status: 'running' },
  'null-collection': null,
  'null-row': [null],
  'string-row': ['child-run'],
  'missing-status': [{ runId: 'child-run' }],
  'snapshot-label': [{ runId: 'child-run', status: 'complete' }],
  'unknown-status': [{ runId: 'child-run', status: 'queued' }]
} as Record<string, unknown>)) {
  test(`malformed notice child metadata fails closed instead of releasing: ${shape}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [
      { id: rootA, state: 'complete' },
      { id: 'child-run', state: 'running' }
    ])
    await foreground(h)
    launch(h, rootA)
    await flush()
    notice(h, [{ runId: rootA, status: 'completed', childRuns }])
    reply(h)
    assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
    assert.match(failures(h).at(-1)?.error ?? '', /child run metadata/)
    assert.notEqual(h.updates.at(-1).state, 'idle')
    assert.deepEqual(status.stops, [])
  })
}

for (const [shape, childRuns] of Object.entries({
  absent: undefined,
  empty: [],
  completed: [{ runId: 'child-done', status: 'completed' }],
  'terminal-unavailable': [{ runId: 'unavailable', workflowKey: 'k', status: 'failed' }],
  stopped: [{ runId: 'child-done', status: 'stopped' }],
  paused: [{ runId: 'child-done', status: 'paused' }]
} as Record<string, unknown>)) {
  test(`legitimate no-live-child notice metadata releases normally: ${shape}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    host(h, [{ id: rootA, state: 'complete' }])
    await foreground(h)
    launch(h, rootA)
    await flush()
    notice(h, [{ runId: rootA, status: 'completed', ...(childRuns === undefined ? {} : { childRuns }) }])
    reply(h)
    assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
    assert.deepEqual(failures(h), [])
    assert.equal(h.updates.at(-1).state, 'idle')
  })
}

// Round-2 R4: consumption closes an episode only with its exact requestId and stored runId.
const answerAs = (h: ReturnType<typeof harness>, requestId: string, details: Record<string, unknown>) =>
  h.emit('message_start', {
    message: {
      role: 'custom',
      customType: 'subagent_supervisor_request',
      content: 'question',
      details: { id: requestId, requestId, agent: 'worker', childIndex: 0, expectsReply: true, ...details }
    }
  })
for (const shape of ['missing-run', 'foreign-run', 'other-owned-run']) {
  test(`supervisor consumption with ${shape} attribution does not close the owned episode`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    host(h, [
      { id: rootA, state: 'running' },
      { id: rootB, state: 'running' },
      { id: foreignRun, state: 'running' }
    ])
    await foreground(h)
    launch(h, rootA)
    launch(h, rootB)
    await flush()
    ask(h, 'req-1', rootA)
    assert.ok(isProbe((await drive(t, settle(h), 1_000)).value))
    answerAs(h, 'req-1', shape === 'missing-run' ? {} : { runId: shape === 'foreign-run' ? foreignRun : rootB })
    reply(h)
    let final: any
    for (let i = 0; i < 40; i++) {
      final = await drive(t, settle(h), 5_000, 50)
      if (!isProbe(final.value)) break
      reply(h)
    }
    assert.deepEqual(final, { done: true, value: undefined })
    assert.match(
      failures(h).at(-1)?.error ?? '',
      /supervisor request req-1 from required run .* not consumed within 30s/
    )
  })

  test(`pre-wake supervisor consumption with ${shape} attribution cannot suppress the genuine wake`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    host(h, [
      { id: rootA, state: 'running' },
      { id: rootB, state: 'running' }
    ])
    await foreground(h)
    launch(h, rootA)
    launch(h, rootB)
    await flush()
    answerAs(h, 'req-1', shape === 'missing-run' ? {} : { runId: shape === 'foreign-run' ? foreignRun : rootB })
    ask(h, 'req-1', rootA)
    const wake = await drive(t, settle(h), 1_000)
    assert.ok(isProbe(wake.value), 'the genuine owned request still opens its episode')
    answer(h, 'req-1', rootA)
    reply(h)
    assert.equal((await drive(t, settle(h), 35_000, 1_000)).done, false, 'exact consumption closes it; roots run')
    assert.deepEqual(failures(h), [])
  })
}

// Round-3 R6: a child notice consumed before its owned dispatch exposes lineage is candidate evidence only.
const wfRoot = (childRuns: unknown[] = [{ runId: wfChild, workflowKey: 'child', status: 'running' }]) => ({
  runId: rootA,
  workflowRunId: rootA,
  agent: 'workflow',
  status: 'completed',
  childRuns
})
for (const order of ['separate-early', 'grouped-reversed']) {
  test(`a workflow child notice consumed before dispatch lineage is delivery once exactly mapped: ${order}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [
      { id: rootA, state: 'complete', kind: 'workflow' },
      { id: wfChild, state: 'complete', kind: 'subagent' }
    ])
    await foreground(h)
    launch(h, rootA)
    await flush()
    const before = status.statusCount
    if (order === 'separate-early') {
      notice(h, [wfChild])
      assert.equal(h.updates.filter(update => update.state === 'active').length, 1, 'candidate evidence adopts nothing')
      t.mock.timers.tick(5_000)
      await flush()
      assert.equal(status.statusCount - before <= 6, true)
      notice(h, [wfRoot()])
    } else notice(h, [{ runId: wfChild, status: 'completed' }, wfRoot()])
    const unanswered = await drive(t, settle(h), 3_000)
    assert.equal(unanswered.value?.continue, true, 'the provider fence still follows the consumed notices')
    reply(h)
    assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
    assert.equal(h.updates.at(-1).state, 'idle', 'no second child notice is required')
    assert.deepEqual(failures(h), [])
  })
}

test('an early child notice answered before dispatch still needs a reply after the later dispatch notice', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [
    { id: rootA, state: 'complete', kind: 'workflow' },
    { id: wfChild, state: 'complete', kind: 'subagent' }
  ])
  await foreground(h)
  launch(h, rootA)
  await flush()
  notice(h, [wfChild])
  reply(h) // provider cycle after the early candidate, before dispatch
  notice(h, [wfRoot()])
  const unanswered = await drive(t, settle(h), 3_000)
  assert.equal(
    unanswered.value?.continue,
    true,
    'the fence follows the later dispatch notice, not the earlier candidate'
  )
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(failures(h), [])
})

test('an early child notice keeps its own lineage once associated', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    { id: rootA, state: 'complete', kind: 'workflow' },
    { id: wfChild, state: 'complete', kind: 'subagent' },
    { id: 'grand-run', state: 'running' }
  ])
  await foreground(h)
  launch(h, rootA)
  await flush()
  notice(h, [{ runId: wfChild, status: 'completed', childRuns: [{ runId: 'grand-run', status: 'running' }] }])
  notice(h, [wfRoot()])
  reply(h)
  const holding = settle(h)
  assert.equal(
    (await drive(t, holding, 3_000)).done,
    false,
    'the live descendant reported by the early notice is required'
  )
  status.rows.get('grand-run')!.state = 'complete'
  assert.ok(isProbe((await drive(t, holding, 3_000)).value))
  notice(h, ['grand-run'])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
})

for (const shape of ['stale-owner', 'foreign-scope', 'unmapped']) {
  test(`candidate child-notice evidence grants no delivery, ownership or control: ${shape}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [
      { id: rootA, state: 'complete', kind: 'workflow' },
      { id: wfChild, state: 'running', kind: 'subagent' }
    ])
    if (shape === 'stale-owner') {
      await foreground(h)
      notice(h, [wfChild]) // consumed under a previous owner
      await foreground(h, '77777777-7777-4777-8777-777777777777')
    } else {
      await foreground(h)
      if (shape === 'foreign-scope') {
        h.ctx.sessionManager.getSessionId = () => 'other'
        notice(h, [wfChild])
        h.ctx.sessionManager.getSessionId = () => 'session'
      }
    }
    launch(h, rootA)
    await flush()
    if (shape === 'unmapped') {
      notice(h, [wfChild])
      await assert.rejects(h.tool('acp_detach', { runIds: [wfChild] }), /nothing was detached/)
      await h.command(`cancel ${h.updates.at(-1).owner}`)
      assert.deepEqual(status.stops, [], 'no stop authority over unmapped candidate evidence')
      return
    }
    notice(h, [wfRoot()])
    reply(h)
    status.rows.get(wfChild)!.state = 'complete'
    const probe = await drive(t, settle(h), 3_000)
    assert.ok(isProbe(probe.value), 'the child notice is still owed')
    assert.deepEqual(failures(h), [])
  })
}

// Round-3 R7: attention is stored and looked up by the same (requestId, runId) pair as dedupe.
for (const shape of ['root-descendant', 'siblings']) {
  for (const answered of ['first', 'second']) {
    test(`colliding supervisor request IDs keep separate episodes (${shape}, answer ${answered})`, async t => {
      timers(t)
      const h = harness()
      t.after(() => h.emit('session_shutdown'))
      host(h, [
        { id: rootA, state: 'complete' },
        { id: 'child-a', state: 'running' },
        { id: 'child-b', state: 'running' }
      ])
      await foreground(h)
      launch(h, rootA)
      await flush()
      notice(h, [
        {
          runId: rootA,
          status: 'completed',
          childRuns: [
            { runId: 'child-a', status: 'running' },
            { runId: 'child-b', status: 'running' }
          ]
        }
      ])
      reply(h)
      const [first, second] = shape === 'siblings' ? ['child-a', 'child-b'] : [rootA, 'child-a']
      ask(h, 'req-same', first)
      ask(h, 'req-same', second)
      const consumed = answered === 'first' ? first : second
      const open = answered === 'first' ? second : first
      answer(h, 'req-same', consumed)
      let final: any
      for (let i = 0; i < 40; i++) {
        final = await drive(t, settle(h), 5_000, 50)
        if (!isProbe(final.value)) break
        reply(h)
      }
      assert.deepEqual(final, { done: true, value: undefined })
      assert.match(
        failures(h).at(-1)?.error ?? '',
        new RegExp(`supervisor request req-same from required run ${open} was not consumed within 30s`)
      )
    })
  }
}

// P2 pins: a detached child row is live until visible terminal proof and its own notice; absent row fails visibly.
for (const visible of [true, false]) {
  test(`a detached notice child is required work: ${visible ? 'visible row and own notice' : 'absent row fails'}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [
      { id: rootA, state: 'complete' },
      ...(visible ? [{ id: 'child-run', state: 'running' }] : [])
    ])
    await foreground(h)
    launch(h, rootA)
    await flush()
    notice(h, [{ runId: rootA, status: 'completed', childRuns: [{ runId: 'child-run', status: 'detached' }] }])
    reply(h)
    const holding = settle(h)
    if (!visible) {
      assert.deepEqual(await drive(t, holding, 3_000), { done: true, value: undefined })
      assert.match(failures(h).at(-1)?.error ?? '', /descendant child-run .* not visible in status/)
      return
    }
    assert.equal((await drive(t, holding, 3_000)).done, false)
    status.rows.get('child-run')!.state = 'complete'
    assert.ok(isProbe((await drive(t, holding, 3_000)).value))
    notice(h, ['child-run'])
    reply(h)
    assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
    assert.equal(h.updates.at(-1).state, 'idle')
  })
}

test('before_agent_start assigns the root-scoped workspace section once per run', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-ws-hook-'))
  writeFileSync(join(root, 'AGENTS.md'), 'multi-root guidance')

  const previous = process.env[WORKSPACE_ROOTS_ENV]
  process.env[WORKSPACE_ROOTS_ENV] = JSON.stringify([root])
  t.after(() => {
    if (previous === undefined) delete process.env[WORKSPACE_ROOTS_ENV]
    else process.env[WORKSPACE_ROOTS_ENV] = previous
  })

  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  assert.equal(
    process.env[WORKSPACE_ROOTS_ENV],
    undefined,
    'the extension consumes and scrubs the bridge env so tool descendants never inherit it'
  )
  const options = { sections: {} as Record<string, string> }
  const first = h.emit('before_agent_start', { prompt: 'question', systemPromptOptions: options })
  assert.equal(first?.systemPrompt, undefined, 'the section is added, not a whole-prompt replacement')
  assert.ok(options.sections[WORKSPACE_INSTRUCTIONS_SECTION]!.includes('multi-root guidance'))
  assert.ok(options.sections[WORKSPACE_INSTRUCTIONS_SECTION]!.includes(`root="${root}"`))
  assert.ok(/apply only within their own root/.test(options.sections[WORKSPACE_INSTRUCTIONS_SECTION]!))

  const section = options.sections[WORKSPACE_INSTRUCTIONS_SECTION]!
  h.emit('before_agent_start', { prompt: 'next turn', systemPromptOptions: options })
  assert.equal(options.sections[WORKSPACE_INSTRUCTIONS_SECTION], section, 'repeated turns never duplicate context')

  writeFileSync(join(root, 'AGENTS.override.md'), 'fresh override guidance')
  h.emit('before_agent_start', { prompt: 'third turn', systemPromptOptions: options })
  assert.ok(options.sections[WORKSPACE_INSTRUCTIONS_SECTION]!.includes('fresh override guidance'))
  assert.ok(!options.sections[WORKSPACE_INSTRUCTIONS_SECTION]!.includes('multi-root guidance'))
})

test('before_agent_start clears a stale workspace section when no roots are configured', () => {
  // The extension caches process-start roots in a process-global registry;
  // this env-absent test must not observe another test's cached roots.
  delete (globalThis as Record<symbol, unknown>)[WORKSPACE_ROOTS_REGISTRY]
  const h = harness()
  const options = { sections: { [WORKSPACE_INSTRUCTIONS_SECTION]: 'stale workspace context' } }
  const result = h.emit('before_agent_start', { prompt: 'question', systemPromptOptions: options })
  assert.equal(result?.systemPrompt, undefined)
  assert.equal(options.sections[WORKSPACE_INSTRUCTIONS_SECTION], undefined, 'no stale section survives')
})

test('workspace roots survive an extension factory reload with the scrubbed env', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-ws-reload-'))
  writeFileSync(join(root, 'AGENTS.md'), 'reload-stable guidance')

  const registryGlobals = globalThis as Record<symbol, unknown>
  delete registryGlobals[WORKSPACE_ROOTS_REGISTRY]
  t.after(() => {
    delete registryGlobals[WORKSPACE_ROOTS_REGISTRY]
  })

  const previous = process.env[WORKSPACE_ROOTS_ENV]
  process.env[WORKSPACE_ROOTS_ENV] = JSON.stringify([root])
  t.after(() => {
    if (previous === undefined) delete process.env[WORKSPACE_ROOTS_ENV]
    else process.env[WORKSPACE_ROOTS_ENV] = previous
  })

  const hook = (h: ReturnType<typeof harness>) => {
    const options = { sections: {} as Record<string, string> }
    h.emit('before_agent_start', { prompt: 'question', systemPromptOptions: options })
    return options.sections[WORKSPACE_INSTRUCTIONS_SECTION] ?? null
  }

  // First factory load: pi's extension loader parses the env, caches the
  // process-start config, and scrubs the env before tool descendants.
  const first = harness()
  t.after(() => first.emit('session_shutdown'))
  assert.ok(hook(first)?.includes('reload-stable guidance'))
  assert.equal(process.env[WORKSPACE_ROOTS_ENV], undefined, 'the bridge env is scrubbed after the first load')

  // Supported pi reloads extensions with moduleCache:false, re-running the
  // factory with the already-scrubbed env: the process-start roots must
  // survive instead of silently parsing as none.
  const second = harness()
  t.after(() => second.emit('session_shutdown'))
  assert.ok(
    hook(second)?.includes('reload-stable guidance'),
    'a factory reload must not lose the process-start workspace roots'
  )
})

test('before_agent_start: client systemPrompt append uses dedicated section, scrubs env, and survives reload', t => {
  const registryGlobals = globalThis as Record<symbol, unknown>
  delete registryGlobals[WORKSPACE_ROOTS_REGISTRY]
  delete registryGlobals[CLIENT_SYSTEM_PROMPT_REGISTRY]
  const previousPrompt = process.env[CLIENT_SYSTEM_PROMPT_ENV]
  process.env[CLIENT_SYSTEM_PROMPT_ENV] = JSON.stringify({ mode: 'append', text: 'Follow strict review style.' })
  t.after(() => {
    delete registryGlobals[CLIENT_SYSTEM_PROMPT_REGISTRY]
    if (previousPrompt === undefined) delete process.env[CLIENT_SYSTEM_PROMPT_ENV]
    else process.env[CLIENT_SYSTEM_PROMPT_ENV] = previousPrompt
  })

  const first = harness()
  t.after(() => first.emit('session_shutdown'))
  assert.equal(process.env[CLIENT_SYSTEM_PROMPT_ENV], undefined, 'bridge env must be scrubbed immediately')

  const options = { sections: {} as Record<string, string> }
  const res = first.emit('before_agent_start', {
    prompt: 'hello',
    systemPrompt: 'Pi default',
    systemPromptOptions: options
  })
  assert.equal(res?.systemPrompt, undefined, 'append with sections keeps Pi native prompt & caching intact')
  assert.equal(options.sections[CLIENT_SYSTEM_PROMPT_SECTION], 'Follow strict review style.')

  // Fallback when systemPromptOptions.sections is absent.
  const fallback = first.emit('before_agent_start', { prompt: 'hello', systemPrompt: 'Pi default' })
  assert.equal(fallback?.systemPrompt, 'Pi default\n\nFollow strict review style.')
  const fallbackEmpty = first.emit('before_agent_start', { prompt: 'hello' })
  assert.equal(fallbackEmpty?.systemPrompt, 'Follow strict review style.')

  // Factory reload with scrubbed env retains clientSystemPrompt.
  const reloaded = harness()
  t.after(() => reloaded.emit('session_shutdown'))
  const reloadOptions = { sections: {} as Record<string, string> }
  reloaded.emit('before_agent_start', { prompt: 'after reload', systemPromptOptions: reloadOptions })
  assert.equal(reloadOptions.sections[CLIENT_SYSTEM_PROMPT_SECTION], 'Follow strict review style.')
})

test('before_agent_start: client systemPrompt override replaces default prompt and preserves workspace instructions', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-sp-override-'))
  writeFileSync(join(root, 'AGENTS.md'), 'workspace root rules')

  const registryGlobals = globalThis as Record<symbol, unknown>
  delete registryGlobals[WORKSPACE_ROOTS_REGISTRY]
  delete registryGlobals[CLIENT_SYSTEM_PROMPT_REGISTRY]
  const previousRoots = process.env[WORKSPACE_ROOTS_ENV]
  const previousPrompt = process.env[CLIENT_SYSTEM_PROMPT_ENV]
  process.env[WORKSPACE_ROOTS_ENV] = JSON.stringify([root])
  process.env[CLIENT_SYSTEM_PROMPT_ENV] = JSON.stringify({ mode: 'override', text: 'Custom system prompt.' })
  t.after(() => {
    delete registryGlobals[WORKSPACE_ROOTS_REGISTRY]
    delete registryGlobals[CLIENT_SYSTEM_PROMPT_REGISTRY]
    if (previousRoots === undefined) delete process.env[WORKSPACE_ROOTS_ENV]
    else process.env[WORKSPACE_ROOTS_ENV] = previousRoots
    if (previousPrompt === undefined) delete process.env[CLIENT_SYSTEM_PROMPT_ENV]
    else process.env[CLIENT_SYSTEM_PROMPT_ENV] = previousPrompt
  })

  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const options = { sections: { [CLIENT_SYSTEM_PROMPT_SECTION]: 'stale' } as Record<string, string> }
  const withWorkspace = h.emit('before_agent_start', {
    prompt: 'hello',
    systemPrompt: 'Pi default prompt that must be replaced',
    systemPromptOptions: options
  })
  assert.equal(options.sections[CLIENT_SYSTEM_PROMPT_SECTION], undefined, 'override clears stale append section')
  assert.ok(withWorkspace?.systemPrompt?.startsWith('Custom system prompt.\n\n'))
  assert.ok(withWorkspace?.systemPrompt?.includes('workspace root rules'))
  assert.ok(!withWorkspace?.systemPrompt?.includes('Pi default prompt'))

  // Without workspace roots, override emits only the client prompt (unless mcp_servers section is present).
  delete registryGlobals[WORKSPACE_ROOTS_REGISTRY]
  process.env[WORKSPACE_ROOTS_ENV] = '[]'
  const hNoWs = harness()
  t.after(() => hNoWs.emit('session_shutdown'))
  const withoutWorkspace = hNoWs.emit('before_agent_start', {
    prompt: 'hello',
    systemPrompt: 'Pi default prompt'
  })
  assert.equal(withoutWorkspace?.systemPrompt, 'Custom system prompt.')

  // Override preserves non-empty sections.mcp_servers alongside workspace instructions (and alone), ignoring blank values.
  const withWorkspaceAndMcp = h.emit('before_agent_start', {
    prompt: 'hello',
    systemPrompt: 'Pi default prompt',
    systemPromptOptions: { sections: { mcp_servers: 'Available MCP servers:\n- docs' } }
  })
  assert.ok(withWorkspaceAndMcp?.systemPrompt?.startsWith('Custom system prompt.\n\n'))
  assert.ok(withWorkspaceAndMcp?.systemPrompt?.includes('workspace root rules'))
  assert.ok(withWorkspaceAndMcp?.systemPrompt?.endsWith('\n\nAvailable MCP servers:\n- docs'))

  const withMcpOnly = hNoWs.emit('before_agent_start', {
    prompt: 'hello',
    systemPrompt: 'Pi default prompt',
    systemPromptOptions: { sections: { mcp_servers: 'Available MCP servers:\n- github' } }
  })
  assert.equal(withMcpOnly?.systemPrompt, 'Custom system prompt.\n\nAvailable MCP servers:\n- github')

  const withBlankMcp = hNoWs.emit('before_agent_start', {
    prompt: 'hello',
    systemPrompt: 'Pi default prompt',
    systemPromptOptions: { sections: { mcp_servers: '   ' } }
  })
  assert.equal(withBlankMcp?.systemPrompt, 'Custom system prompt.')

  // Real Pi runs CLI extensions before builtin:mcp populates sections.mcp_servers:
  // agent_start refreshes forceSystemPrompt on the shared systemPromptOptions object.
  const lateOptions: { sections: Record<string, string>; forceSystemPrompt?: string } = { sections: {} }
  const initialOverride = hNoWs.emit('before_agent_start', {
    prompt: 'hello',
    systemPrompt: 'Pi default prompt',
    systemPromptOptions: lateOptions
  })
  lateOptions.forceSystemPrompt = initialOverride?.systemPrompt
  assert.equal(lateOptions.forceSystemPrompt, 'Custom system prompt.')
  // Simulate builtin:mcp running after acp-extension in before_agent_start:
  lateOptions.sections.mcp_servers = 'Available MCP servers:\n- late_server'
  hNoWs.emit('agent_start', {})
  assert.equal(lateOptions.forceSystemPrompt, 'Custom system prompt.\n\nAvailable MCP servers:\n- late_server')
})

test('titles: generates once per session at prompt time with the cheap model', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '```json\n{"title":"Derive ACP Titles"}\n```' }] }))

  h.emit('session_start', {})
  h.emit('input', { source: 'rpc', text: 'my threads all say New Thread, can we derive titles?' })
  await flush()

  assert.equal(h.completeCalls.length, 1, 'one model call')
  // Parity with the Claude and Codex agents: a cheap model, not the session's.
  assert.deepEqual(h.completeCalls[0]!.model, {
    provider: 'test',
    id: 'cheap',
    type: 'chat',
    cost: { input: 0.1, output: 0.2 }
  })
  assert.equal(
    (h.completeCalls[0]!.context.messages[0].content[0].text as string).startsWith('Generate a very short title'),
    true
  )
  assert.deepEqual(h.completeCalls[0]!.options.maxTokens, 512)
  assert.equal(h.completeCalls[0]!.options.signal instanceof AbortSignal, true, 'the call is bounded by a timeout')
  // Provisional title lands immediately; the model replaces it.
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[0]), {
    title: 'my threads all say New Thread, can we derive titles?',
    provisional: true
  })
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[1]), { title: 'Derive ACP Titles', provisional: false })

  h.emit('input', { source: 'rpc', text: 'a later prompt' })
  await flush()
  assert.equal(h.completeCalls.length, 1, 'never regenerated')
})

test('titles: a skill invocation is titled from its arguments, not the command', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '{"title":"Audit The Code Again"}' }] }))

  h.emit('session_start', {})
  // pi rewrites a user slash command into a skill prompt before extensions see it.
  h.emit('input', { source: 'extension', text: '/skill:ponytail-audit lets audit this code again' })
  await flush()

  assert.equal(h.completeCalls.length, 1, 'a skill invocation is a real request')
  const prompt = h.completeCalls[0]!.context.messages[0].content[0].text as string
  assert.equal(prompt.includes('lets audit this code again'), true)
  assert.equal(prompt.includes('/skill:'), false, 'the command token is not conversation content')
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[0]), {
    title: 'lets audit this code again',
    provisional: true
  })
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[1]), { title: 'Audit The Code Again', provisional: false })
})

test('titles: a prompt that starts with a path or a URL keeps its first word', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '{"title":"Users Endpoint Returning 500"}' }] }))
  h.emit('session_start', {})
  h.emit('input', { source: 'rpc', text: '/api/v1/users returns 500 after login' })
  await flush()
  assert.equal(h.completeCalls.length, 1)
  const prompt = h.completeCalls[0]!.context.messages[0].content[0].text as string
  assert.equal(prompt.includes('/api/v1/users returns 500 after login'), true, 'the subject survives')
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[0]), {
    title: '/api/v1/users returns 500 after login',
    provisional: true
  })
})

test('titles: a command sent as a raw rpc prompt is titled from its arguments', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '{"title":"Reviewing App Entry Point"}' }] }))
  h.emit('session_start', {})
  // Prompt templates and /skill:<name> reach the hook raw, not as pi's rewrite.
  h.emit('input', { source: 'rpc', text: '/review src/app.ts' })
  await flush()
  assert.equal(h.completeCalls.length, 1)
  const prompt = h.completeCalls[0]!.context.messages[0].content[0].text as string
  assert.equal(prompt.includes('src/app.ts'), true)
  assert.equal(prompt.includes('/review'), false, 'the command token is not conversation content')
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[0]), { title: 'src/app.ts', provisional: true })
})

test('titles: a bare command or an extension-sent notice is not a title source', async t => {
  const bare = harness()
  t.after(() => bare.emit('session_shutdown'))
  bare.emit('session_start', {})
  bare.emit('input', { source: 'extension', text: '/skill:ponytail-audit' })
  bare.emit('message_end', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'Audit report follows' }] }
  })
  bare.emit('agent_settled', {})
  await flush()
  assert.equal(bare.completeCalls.length, 0, 'a bare command has nothing to title from')
  assert.deepEqual(bare.titleWidgets, [])

  const notice = harness()
  t.after(() => notice.emit('session_shutdown'))
  notice.emit('session_start', {})
  notice.emit('input', { source: 'extension', text: 'Detached subagent-abc: it keeps running in the background.' })
  await flush()
  assert.equal(notice.completeCalls.length, 0, 'foreign extension prose is not a user request')

  const lone = harness()
  t.after(() => lone.emit('session_shutdown'))
  lone.emit('session_start', {})
  lone.emit('input', { source: 'rpc', text: ' / ' })
  lone.emit('message_end', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'Nothing to do here, friend.' }] }
  })
  lone.emit('agent_settled', {})
  await flush()
  assert.equal(lone.completeCalls.length, 0, 'a lone slash is not a prompt')
  assert.deepEqual(lone.titleWidgets, [])
})

test('titles: a short opener is titled at the end of its turn from the collected text', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '{"title":"Greeting Exchange"}' }] }))

  h.emit('session_start', {})
  // "hi" carries no title: nothing is asked at prompt time.
  h.emit('input', { source: 'rpc', text: 'hi' })
  await flush()
  assert.equal(h.completeCalls.length, 0)

  h.emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'Hello! How can I help?' }] } })
  h.emit('agent_settled', {})
  await flush()

  assert.equal(h.completeCalls.length, 1, 'titled from the turn, like the Claude agent')
  // The placeholder is the user's own first message, never user+assistant run together.
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[0]), { title: 'hi', provisional: true })
  const prompt = h.completeCalls[0]!.context.messages[0].content[0].text as string
  // The turn-end call site uses the shared neutral instruction and header.
  assert.match(prompt, /^Generate a very short title for this conversation/)
  assert.equal(prompt.includes('Conversation excerpt:'), true)
  assert.equal(prompt.includes('hi'), true)
  assert.equal(prompt.includes('Hello! How can I help?'), true)
  assert.deepEqual(decodeTitleWidget(h.titleWidgets.at(-1)), { title: 'Greeting Exchange', provisional: false })
})

test('titles: a failed prompt-time attempt is not retried by the same turn end', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => ({ content: [], stopReason: 'end_turn' }))

  h.emit('session_start', {})
  h.emit('input', { source: 'rpc', text: 'derive a thread title' })
  await flush()
  assert.equal(h.completeCalls.length, 1)

  // Same turn: the prompt already asked, so the turn end must not ask again.
  h.emit('message_end', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'A long enough reply to title from.' }] }
  })
  h.emit('agent_settled', {})
  await flush()
  assert.equal(h.completeCalls.length, 1, 'one attempt per turn')

  // The next prompt retries, because the failure reopened the latch.
  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '{"title":"Second Attempt"}' }] }))
  h.emit('input', { source: 'rpc', text: 'another prompt here' })
  await flush()
  assert.equal(h.completeCalls.length, 2)
})

test('titles: a turn end below the context floor asks nothing', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))

  h.emit('session_start', {})
  h.emit('input', { source: 'rpc', text: 'hi' })
  // "hi" plus a two-character reply stays under the ten-character floor.
  h.emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } })
  h.emit('agent_settled', {})
  await flush()

  assert.equal(h.completeCalls.length, 0)
  assert.deepEqual(h.titleWidgets, [])
})

test('titles: a turn-end title is generated once per session', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '{"title":"Greeting Exchange"}' }] }))

  h.emit('session_start', {})
  h.emit('input', { source: 'rpc', text: 'hi' })
  h.emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'Hello! How can I help?' }] } })
  h.emit('agent_settled', {})
  await flush()
  assert.equal(h.completeCalls.length, 1)
  const settledWidgets = h.titleWidgets.length

  // A later turn must not title the session again.
  h.emit('input', { source: 'rpc', text: 'another reasonably long prompt' })
  h.emit('message_end', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'A second reply follows.' }] }
  })
  h.emit('agent_settled', {})
  await flush()
  assert.equal(h.completeCalls.length, 1, 'the settled title is never regenerated')
  assert.equal(h.titleWidgets.length, settledWidgets, 'and no further title is published')

  // A name arriving before the turn end suppresses the turn-end title entirely.
  const named = harness()
  t.after(() => named.emit('session_shutdown'))
  named.emit('session_start', {})
  named.emit('input', { source: 'rpc', text: 'hi' })
  named.emit('session_info_changed', { name: 'Chosen Later' })
  named.emit('message_end', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'Hello! How can I help?' }] }
  })
  named.emit('agent_settled', {})
  await flush()
  assert.equal(named.completeCalls.length, 0)
  assert.deepEqual(named.titleWidgets, [])
})

test('titles: a failed generation is retried on the next prompt', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => ({ content: [], stopReason: 'end_turn' }))

  h.emit('session_start', {})
  h.emit('input', { source: 'rpc', text: 'first attempt please' })
  await flush()
  assert.equal(h.completeCalls.length, 1)
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[0]), { title: 'first attempt please', provisional: true })

  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '{"title":"Second Time Lucky"}' }] }))
  h.emit('input', { source: 'rpc', text: 'second attempt please, a much later message' })
  await flush()
  assert.equal(h.completeCalls.length, 2, 'the latch is released after a failed attempt')
  // The retry names the thread from the first message, never from the later prompt.
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[1]), { title: 'first attempt please', provisional: true })
  assert.deepEqual(decodeTitleWidget(h.titleWidgets.at(-1)), { title: 'Second Time Lucky', provisional: false })
})

test('titles: skipped for restored sessions, named sessions, slash commands and typed prompts', async t => {
  const restored = harness({
    entries: [
      { type: 'model_change' },
      { type: 'message', message: { role: 'user' } },
      { type: 'message', message: { role: 'assistant' } }
    ]
  })
  t.after(() => restored.emit('session_shutdown'))
  restored.emit('session_start', {})
  restored.emit('input', { source: 'rpc', text: 'history already exists' })
  await flush()
  assert.equal(restored.completeCalls.length, 0)

  const named = harness()
  t.after(() => named.emit('session_shutdown'))
  named.emit('session_start', {})
  named.emit('session_info_changed', { name: '/rename wins' })
  named.emit('input', { source: 'rpc', text: 'a perfectly good prompt' })
  await flush()
  assert.equal(named.completeCalls.length, 0)

  const fresh = harness()
  t.after(() => fresh.emit('session_shutdown'))
  fresh.emit('session_start', {})
  fresh.emit('input', { source: 'rpc', text: '/compact' })
  fresh.emit('input', { source: 'interactive', text: 'typed in the tui' })
  fresh.emit('input', { source: 'interactive', text: '/skill:demo typed in the tui' })
  await flush()
  assert.equal(fresh.completeCalls.length, 0)
})

test('titles: an empty or aborted model response leaves the provisional title', async () => {
  for (const result of [
    () => ({ content: [], stopReason: 'end_turn' }),
    () => ({ content: [{ type: 'text', text: '{"title":"ignored"}' }], stopReason: 'aborted' })
  ]) {
    const h = harness()
    h.setCompleteResult(result as () => any)
    h.emit('session_start', {})
    h.emit('input', { source: 'rpc', text: 'derive a title' })
    await flush()
    // Only the provisional title survives a failed model call.
    assert.equal(h.titleWidgets.length, 1)
    assert.deepEqual(decodeTitleWidget(h.titleWidgets[0]), { title: 'derive a title', provisional: true })
    h.emit('session_shutdown')
  }
})

test('titles: PI_ACP_TITLE_MODEL pins a catalogue model over the cheap default', async t => {
  const previous = process.env.PI_ACP_TITLE_MODEL
  t.after(() => {
    if (previous === undefined) delete process.env.PI_ACP_TITLE_MODEL
    else process.env.PI_ACP_TITLE_MODEL = previous
  })

  process.env.PI_ACP_TITLE_MODEL = 'test/pinned'
  const pinned = harness()
  t.after(() => pinned.emit('session_shutdown'))
  pinned.emit('session_start', {})
  pinned.emit('input', { source: 'rpc', text: 'derive a title' })
  await flush()
  assert.equal((pinned.completeCalls[0]!.model as { id: string }).id, 'pinned')

  // An unknown pin falls through to the cheap model, never to the session's.
  process.env.PI_ACP_TITLE_MODEL = 'nope/missing'
  const missing = harness()
  t.after(() => missing.emit('session_shutdown'))
  missing.emit('session_start', {})
  missing.emit('input', { source: 'rpc', text: 'derive a title' })
  await flush()
  assert.equal((missing.completeCalls[0]!.model as { id: string }).id, 'cheap')
})

test('titles: the cheapest model is chosen by input plus output cost', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.emit('session_start', {})
  h.emit('input', { source: 'rpc', text: 'derive a title' })
  await flush()
  // The catalogue holds a model cheaper by input alone (0.05, expensive output)
  // and one cheaper by output alone (0.05, expensive input): only the summed
  // cost picks `cheap`, so this test can tell all three rules apart.
  assert.equal((h.completeCalls[0]!.model as { id: string }).id, 'cheap')
})

test('titles: the prompt-time gate is exactly ten trimmed characters', async t => {
  const short = harness()
  const exact = harness()
  const padded = harness()
  t.after(() => {
    short.emit('session_shutdown')
    exact.emit('session_shutdown')
    padded.emit('session_shutdown')
  })
  for (const h of [short, exact, padded]) h.emit('session_start', {})

  short.emit('input', { source: 'rpc', text: '123456789' })
  exact.emit('input', { source: 'rpc', text: '1234567890' })
  padded.emit('input', { source: 'rpc', text: '   123456789   ' })
  await flush()

  assert.equal(short.completeCalls.length, 0, 'nine characters is too short to title from')
  assert.equal(exact.completeCalls.length, 1, 'ten characters is enough')
  assert.equal(padded.completeCalls.length, 0, 'the prompt is trimmed before the gate')
})

test('titles: a rejected model call reopens the title for a later prompt', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => {
    throw new Error('provider exploded')
  })

  h.emit('session_start', {})
  h.emit('input', { source: 'rpc', text: 'derive a title' })
  await flush()
  assert.equal(h.completeCalls.length, 1)
  // The rejection must not escape into pi and must keep the provisional title.
  assert.equal(h.titleWidgets.length, 1)
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[0]), { title: 'derive a title', provisional: true })

  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '{"title":"Recovered"}' }] }))
  h.emit('input', { source: 'rpc', text: 'try this instead' })
  await flush()
  assert.equal(h.completeCalls.length, 2, 'a rejection reopens the latch like an empty reply')
  assert.deepEqual(decodeTitleWidget(h.titleWidgets.at(-1)), { title: 'Recovered', provisional: false })
})

test('titles: a restored session is never titled at turn end either', async t => {
  const restored = harness({
    entries: [
      { type: 'model_change' },
      { type: 'message', message: { role: 'user' } },
      { type: 'message', message: { role: 'assistant' } }
    ]
  })
  t.after(() => restored.emit('session_shutdown'))
  restored.emit('session_start', {})
  restored.emit('input', { source: 'rpc', text: 'history already exists' })
  restored.emit('message_end', {
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'A long assistant reply for the restored session.' }]
    }
  })
  restored.emit('agent_settled', {})
  await flush()
  assert.equal(restored.completeCalls.length, 0)
  assert.deepEqual(restored.titleWidgets, [], 'a restored session is never titled')
})

test('titles: a fresh session whose only prompt was a command is never titled from the reply', async t => {
  const commandFirst = harness()
  t.after(() => commandFirst.emit('session_shutdown'))
  commandFirst.emit('session_start', {})
  commandFirst.emit('input', { source: 'rpc', text: '/compact' })
  commandFirst.emit('message_end', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'Compacted the conversation successfully.' }] }
  })
  commandFirst.emit('agent_settled', {})
  await flush()
  assert.equal(commandFirst.completeCalls.length, 0)
  assert.deepEqual(commandFirst.titleWidgets, [], 'no title without a real user prompt')
})

test('client MCP servers: consumes one-shot file, registers servers, survives /reload with cloned config, unlinks file, scrubs env, and logs sanitized errors', t => {
  const registryGlobals = globalThis as Record<symbol, unknown>
  delete registryGlobals[CLIENT_MCP_SERVERS_REGISTRY]
  const previous = process.env[PI_ACP_MCP_SERVERS_FILE_ENV]
  const originalConsoleError = console.error
  const errors: string[] = []
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(' '))
  }
  t.after(() => {
    delete registryGlobals[CLIENT_MCP_SERVERS_REGISTRY]
    console.error = originalConsoleError
    if (previous === undefined) delete process.env[PI_ACP_MCP_SERVERS_FILE_ENV]
    else process.env[PI_ACP_MCP_SERVERS_FILE_ENV] = previous
  })

  const secret = 'secret-bearer-xyz'
  const written = writeClientMcpServersFile([
    { name: 'local', config: { command: '/usr/bin/mcp', args: ['--stdio'], env: { API_KEY: secret } } },
    { name: 'failing', config: { url: 'https://mcp.example.com', headers: { Authorization: `Bearer ${secret}` } } },
    {
      name: 'bridged',
      config: {
        url: 'http://127.0.0.1:9999/mcp-s',
        headers: { Authorization: `Bearer ${secret}` },
        protocol: '2026-07-28'
      }
    }
  ])
  process.env[PI_ACP_MCP_SERVERS_FILE_ENV] = written.filePath

  const registered: Array<{ name: string; config: unknown }> = []
  const h = harness({
    registerMcpServer: (name, config) => {
      if (name === 'failing') throw new TypeError(`failed with secret ${secret}`)
      // Mutate the received config object to verify /reload gets a clean structuredClone.
      const mutable = config as { args?: string[]; headers?: Record<string, string> }
      if (mutable.args) mutable.args.push('--mutated')
      if (mutable.headers) mutable.headers['X-Mutated'] = '1'
      registered.push({ name, config: structuredClone(config) })
    }
  })
  t.after(() => h.emit('session_shutdown'))

  assert.equal(process.env[PI_ACP_MCP_SERVERS_FILE_ENV], undefined, 'env var must be scrubbed')
  assert.equal(existsSync(written.filePath), false, 'one-shot file must be unlinked on load')
  assert.equal(existsSync(dirname(written.filePath)), false, 'private parent dir must be removed')
  assert.equal(registered.length, 2)
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /failed to register client MCP server "failing" \(TypeError\)/)
  assert.ok(!errors.join('\n').includes(secret), 'stderr warning must never leak secret values')

  // Factory /reload with scrubbed env re-registers all cached client MCP servers from clean clones.
  const reloadedRegistrations: Array<{ name: string; config: unknown }> = []
  const reloaded = harness({
    registerMcpServer: (name, config) => {
      reloadedRegistrations.push({ name, config })
    }
  })
  t.after(() => reloaded.emit('session_shutdown'))
  assert.deepEqual(reloadedRegistrations, [
    { name: 'local', config: { command: '/usr/bin/mcp', args: ['--stdio'], env: { API_KEY: secret } } },
    { name: 'failing', config: { url: 'https://mcp.example.com', headers: { Authorization: `Bearer ${secret}` } } },
    {
      name: 'bridged',
      config: {
        url: 'http://127.0.0.1:9999/mcp-s',
        headers: { Authorization: `Bearer ${secret}` },
        protocol: '2026-07-28'
      }
    }
  ])

  // Explicit empty env clears the cache so subsequent reload registers nothing.
  process.env[PI_ACP_MCP_SERVERS_FILE_ENV] = ''
  const clearedRegistrations: Array<{ name: string; config: unknown }> = []
  const cleared = harness({
    registerMcpServer: (name, config) => {
      clearedRegistrations.push({ name, config })
    }
  })
  t.after(() => cleared.emit('session_shutdown'))
  assert.deepEqual(clearedRegistrations, [])

  // Missing registerMcpServer logs a single warning and still unlinks the file.
  errors.length = 0
  const written2 = writeClientMcpServersFile([{ name: 'srv', config: { command: '/usr/bin/mcp' } }])
  process.env[PI_ACP_MCP_SERVERS_FILE_ENV] = written2.filePath
  const h2 = harness()
  t.after(() => h2.emit('session_shutdown'))
  assert.equal(existsSync(written2.filePath), false)
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /does not support registerMcpServer/)
})
