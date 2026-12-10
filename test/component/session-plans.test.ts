import test, { beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { createPiAcpProtocolRouter } from '../../src/acp/app.js'
import { PiAcpSession } from '../../src/acp/session.js'
import { SessionStore } from '../../src/acp/session-store.js'
import { replaySessionHistory } from '../../src/acp/history-replay.js'
import { ACP_PLAN_TOOL_NAME } from '../../src/acp/translate/plans.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import extension from '../../src/pi-rpc/acp-extension.js'
import { FakeAgentSideConnection, FakePiRpcProcess, acpStreamPair, asAgentConn } from '../helpers/fakes.js'

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), 2_000)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${label} timed out`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function connectV2(store?: SessionStore) {
  const updates: v2.UpdateSessionNotification[] = []
  const [agentSide, clientSide] = acpStreamPair()
  createPiAcpProtocolRouter({ store }).connect(agentSide as unknown as v2.Stream)
  const conn = v2
    .client({ name: 'pi-acp-plan-v2-tests' })
    .onNotification(v2.methods.client.session.update, ctx => {
      updates.push(ctx.params)
    })
    .connect(clientSide as unknown as v2.Stream)
  return {
    conn,
    updates,
    received: (sessionUpdate: string) => updates.filter(u => u.update.sessionUpdate === sessionUpdate)
  }
}

let oldAgentDir: string | undefined
let oldAcpDir: string | undefined
let testCwd: string

beforeEach(() => {
  oldAgentDir = process.env.PI_CODING_AGENT_DIR
  oldAcpDir = process.env.PI_ACP_DIR
  process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), 'pi-acp-plan-agent-'))
  process.env.PI_ACP_DIR = mkdtempSync(join(tmpdir(), 'pi-acp-plan-store-'))
  testCwd = mkdtempSync(join(tmpdir(), 'pi-acp-plan-cwd-'))
})

afterEach(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir
  if (oldAcpDir === undefined) delete process.env.PI_ACP_DIR
  else process.env.PI_ACP_DIR = oldAcpDir
})

test('acp-extension registers acp_plan, honors ctx.cwd, and preserves relative markdown paths', async () => {
  type PiApi = Parameters<typeof extension>[0]
  type RegisteredTool = Parameters<PiApi['registerTool']>[0]
  const tools = new Map<string, RegisteredTool>()
  let shutdown: (() => void) | undefined
  const piApi: PiApi = {
    events: { on: () => () => {}, emit: () => {} },
    on: (name, fn) => {
      if (name === 'session_shutdown') shutdown = fn as () => void
    },
    registerCommand: () => {},
    registerTool: tool => {
      tools.set(tool.name, tool)
    }
  }
  extension(piApi)
  try {
    const planTool = tools.get(ACP_PLAN_TOOL_NAME)
    assert.ok(planTool, 'acp_plan should be registered')
    const ctxWithCwd = { cwd: testCwd } as Parameters<RegisteredTool['execute']>[4]
    const res = await planTool.execute(
      'c1',
      {
        type: 'items',
        entries: [{ content: 'Check code', status: 'in_progress' }]
      },
      undefined,
      undefined,
      ctxWithCwd
    )
    assert.deepEqual(res.details, {
      kind: 'acp_plan',
      type: 'items',
      planId: 'plan',
      entries: [{ content: 'Check code', status: 'in_progress', priority: 'medium' }]
    })

    // Relative markdown paths validate against ctx.cwd and stay relative in details.path
    // (including trailing spaces) so live symlinked roots and forked replays resolve against session cwd.
    const mdRes = await planTool.execute(
      'c2',
      { type: 'markdown', planId: 'spec', content: '# Spec', path: 'docs/plan.md ' },
      undefined,
      undefined,
      ctxWithCwd
    )
    assert.deepEqual(mdRes.details, {
      kind: 'acp_plan',
      type: 'markdown',
      planId: 'spec',
      content: '# Spec',
      path: 'docs/plan.md '
    })

    // Invalid ctx.cwd causes relative path validation to fail closed instead of silently using process.cwd().
    await assert.rejects(
      () =>
        planTool.execute('c3', { type: 'markdown', content: '# Bad cwd', path: 'docs/plan.md' }, undefined, undefined, {
          cwd: 'not-an-absolute-cwd'
        } as Parameters<RegisteredTool['execute']>[4]),
      /absolute/
    )

    await assert.rejects(
      () => planTool.execute('c4', { type: 'markdown', content: '' }, undefined, undefined, ctxWithCwd),
      /non-empty content/
    )
  } finally {
    shutdown?.()
  }
})

test('initialize negotiates clientCapabilities.plan and suppresses acp_plan tool cards', async () => {
  const originalSpawn = PiRpcProcess.spawn
  const sessionFile = join(testCwd, 's-plan.jsonl')
  writeFileSync(sessionFile, `${JSON.stringify({ type: 'session', id: 's-plan', cwd: testCwd })}\n`, 'utf8')
  const store = new SessionStore(join(process.env.PI_ACP_DIR!, 'session-map.json'))
  store.upsert({ sessionId: 's-plan', cwd: testCwd, sessionFile })

  const procs: FakePiRpcProcess[] = []
  ;(PiRpcProcess as any).spawn = async () => {
    const proc = new FakePiRpcProcess()
    proc.terminateOnDispose = true
    proc.state = { sessionId: 's-plan', sessionFile, model: { provider: 'test', id: 'm1' }, thinkingLevel: 'off' }
    procs.push(proc)
    return proc
  }

  try {
    // Client with `clientCapabilities.plan: {}` receives plan_update + plan_removed and no tool cards.
    const connOn = new FakeAgentSideConnection()
    const agentOn = new PiAcpAgent(asAgentConn(connOn), store)
    await agentOn.initialize({ protocolVersion: 1, clientCapabilities: { plan: {} } })
    await agentOn.newSession({ cwd: testCwd, mcpServers: [] })
    const procOn = procs[0]!

    procOn.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 'call_p1', toolName: ACP_PLAN_TOOL_NAME }
    })
    procOn.emit({
      type: 'tool_execution_start',
      toolCallId: 'call_p1',
      toolName: ACP_PLAN_TOOL_NAME,
      args: { type: 'markdown', planId: 'spec', content: '# Plan' }
    })
    procOn.emit({
      type: 'tool_execution_end',
      toolCallId: 'call_p1',
      toolName: ACP_PLAN_TOOL_NAME,
      isError: false,
      result: {
        content: [{ type: 'text', text: 'Updated markdown plan "spec".' }],
        details: { kind: 'acp_plan', type: 'markdown', planId: 'spec', content: '# Plan', path: 'PLAN.md' }
      }
    })
    // Errored call emits neither a tool card nor a plan update.
    procOn.emit({
      type: 'tool_execution_start',
      toolCallId: 'call_p2',
      toolName: ACP_PLAN_TOOL_NAME,
      args: { type: 'remove' }
    })
    procOn.emit({
      type: 'tool_execution_end',
      toolCallId: 'call_p2',
      toolName: ACP_PLAN_TOOL_NAME,
      isError: true,
      result: { content: [{ type: 'text', text: 'invalid' }] }
    })
    procOn.emit({
      type: 'tool_execution_end',
      toolCallId: 'call_p3',
      toolName: ACP_PLAN_TOOL_NAME,
      isError: false,
      result: {
        content: [{ type: 'text', text: 'Removed plan "spec".' }],
        details: { kind: 'acp_plan', type: 'remove', planId: 'spec' }
      }
    })
    await tick()

    const kindsOn = connOn.updates.map(u => u.update.sessionUpdate)
    assert.ok(!kindsOn.includes('tool_call'), 'acp_plan must not emit tool_call')
    assert.ok(!kindsOn.includes('tool_call_update'), 'acp_plan must not emit tool_call_update')
    assert.deepEqual(
      connOn.updates.filter(u => u.update.sessionUpdate === 'plan_update' || u.update.sessionUpdate === 'plan_removed'),
      [
        {
          sessionId: 's-plan',
          update: {
            sessionUpdate: 'plan_update',
            plan: { type: 'markdown', planId: 'spec', content: '# Plan', path: join(testCwd, 'PLAN.md') }
          }
        },
        {
          sessionId: 's-plan',
          update: { sessionUpdate: 'plan_removed', planId: 'spec' }
        }
      ]
    )
    agentOn.dispose()

    // Legacy v1 client without `clientCapabilities.plan` gets legacy `plan` and text fallback, never `plan_update`.
    const connOff = new FakeAgentSideConnection()
    const agentOff = new PiAcpAgent(asAgentConn(connOff), store)
    await agentOff.initialize({ protocolVersion: 1, clientCapabilities: {} })
    await agentOff.newSession({ cwd: testCwd, mcpServers: [] })
    const procOff = procs[1]!
    procOff.emit({
      type: 'tool_execution_end',
      toolCallId: 'call_legacy_1',
      toolName: ACP_PLAN_TOOL_NAME,
      isError: false,
      result: {
        details: {
          kind: 'acp_plan',
          type: 'items',
          planId: 'plan',
          entries: [{ content: 'Step A', status: 'pending', priority: 'medium' }]
        }
      }
    })
    procOff.emit({
      type: 'tool_execution_end',
      toolCallId: 'call_legacy_2',
      toolName: ACP_PLAN_TOOL_NAME,
      isError: false,
      result: {
        details: { kind: 'acp_plan', type: 'markdown', planId: 'plan', content: '## Markdown fallback' }
      }
    })
    await tick()

    assert.ok(!connOff.updates.some(u => u.update.sessionUpdate === 'plan_update'))
    assert.ok(!connOff.updates.some(u => u.update.sessionUpdate === 'plan_removed'))
    assert.deepEqual(
      connOff.updates.filter(
        u => u.update.sessionUpdate === 'plan' || u.update.sessionUpdate === 'agent_message_chunk'
      ),
      [
        {
          sessionId: 's-plan',
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Step A', status: 'pending', priority: 'medium' }]
          }
        },
        {
          sessionId: 's-plan',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '\n\n## Markdown fallback\n\n' }
          }
        }
      ]
    )
    agentOff.dispose()
  } finally {
    ;(PiRpcProcess as any).spawn = originalSpawn
  }
})

test('replaySessionHistory replays acp_plan results as plan updates without tool cards', async () => {
  const proc = new FakePiRpcProcess()
  proc.entrySnapshot = {
    entries: [
      {
        type: 'message',
        id: 'e1',
        parentId: null,
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Planning...' },
            {
              type: 'toolCall',
              id: 'call_plan_1',
              name: ACP_PLAN_TOOL_NAME,
              arguments: { type: 'items', entries: [{ content: 'Step 1', status: 'completed' }] }
            }
          ]
        }
      },
      {
        type: 'message',
        id: 'e2',
        parentId: 'e1',
        message: {
          role: 'toolResult',
          toolCallId: 'call_plan_1',
          toolName: ACP_PLAN_TOOL_NAME,
          isError: false,
          content: [{ type: 'text', text: 'Updated plan "plan" (1 entry).' }],
          details: {
            kind: 'acp_plan',
            type: 'items',
            planId: 'plan',
            entries: [{ content: 'Step 1', status: 'completed', priority: 'medium' }]
          }
        }
      }
    ],
    leafId: 'e2'
  }
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: 's-replay',
    cwd: testCwd,
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsPlanOperations: true
  })

  const replayed: Array<unknown> = []
  await replaySessionHistory({
    session,
    cwd: testCwd,
    supportsTerminalOutputMeta: false,
    supportsPlanOperations: true,
    assertActive: () => {},
    sendUpdate: async n => {
      replayed.push(JSON.parse(JSON.stringify(n.update)))
    }
  })

  assert.deepEqual(replayed, [
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Planning...' } },
    {
      sessionUpdate: 'plan_update',
      plan: {
        type: 'items',
        planId: 'plan',
        entries: [{ content: 'Step 1', status: 'completed', priority: 'medium' }]
      }
    }
  ])
  session.dispose()
})

test('late-named acp_plan closes any pending card opened before toolName was known', async () => {
  const proc = new FakePiRpcProcess()
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: 's-late-plan',
    cwd: testCwd,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    supportsPlanOperations: true
  })

  try {
    // Provider streams toolcall_start with an id but no toolName yet, opening a pending "tool" card.
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 'call_late_ok' }
    })
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'call_late_ok',
      toolName: ACP_PLAN_TOOL_NAME,
      args: { type: 'items', entries: [{ content: 'Done', status: 'completed' }] }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'call_late_ok',
      toolName: ACP_PLAN_TOOL_NAME,
      isError: false,
      result: {
        details: {
          kind: 'acp_plan',
          type: 'items',
          planId: 'plan',
          entries: [{ content: 'Done', status: 'completed', priority: 'medium' }]
        }
      }
    })

    // Same late-named pattern when execution fails: card closes as failed and no plan_update is emitted.
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_start', contentIndex: 1, id: 'call_late_err' }
    })
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'call_late_err',
      toolName: ACP_PLAN_TOOL_NAME,
      args: { type: 'markdown', content: '' }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'call_late_err',
      toolName: ACP_PLAN_TOOL_NAME,
      isError: true,
      result: { content: [{ type: 'text', text: 'invalid' }] }
    })

    await tick()

    const okTerminal = conn.updates.find(
      u => u.update.sessionUpdate === 'tool_call_update' && u.update.toolCallId === 'call_late_ok'
    )
    assert.ok(okTerminal, 'pending card for late-named acp_plan must be closed')
    assert.equal(okTerminal.update.sessionUpdate, 'tool_call_update')
    assert.equal(okTerminal.update.status, 'completed')

    const planUpdates = conn.updates.filter(u => u.update.sessionUpdate === 'plan_update')
    assert.equal(planUpdates.length, 1)
    assert.ok(
      conn.updates.indexOf(okTerminal) < conn.updates.indexOf(planUpdates[0]!),
      'closing tool_call_update precedes the plan_update'
    )

    const errTerminal = conn.updates.find(
      u => u.update.sessionUpdate === 'tool_call_update' && u.update.toolCallId === 'call_late_err'
    )
    assert.ok(errTerminal, 'pending card for failed late-named acp_plan must be closed')
    assert.equal(errTerminal.update.sessionUpdate, 'tool_call_update')
    assert.equal(errTerminal.update.status, 'failed')
  } finally {
    session.dispose()
  }
})

test('ACP v2 live streaming delivers plan_update and plan_removed without splitting messageId or emitting tool cards', async () => {
  const originalSpawn = PiRpcProcess.spawn
  const sessionFile = join(testCwd, 's-v2-plan-live.jsonl')
  writeFileSync(sessionFile, `${JSON.stringify({ type: 'session', id: 's-v2-plan-live', cwd: testCwd })}\n`, 'utf8')
  const proc = new FakePiRpcProcess()
  proc.terminateOnDispose = true
  proc.state = {
    sessionId: 's-v2-plan-live',
    sessionFile,
    isStreaming: true,
    model: { provider: 'test', id: 'model', reasoning: true },
    thinkingLevel: 'medium'
  }
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async () => proc

  const { conn, updates, received } = connectV2()
  try {
    await withTimeout(
      conn.agent.request(v2.methods.agent.initialize, {
        protocolVersion: 2,
        info: { name: 'pi-acp-plan-v2-tests', version: '0.0.0' }
      }),
      'initialize'
    )
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: testCwd }), 'session/new')

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 's-v2-plan-live',
      prompt: [{ type: 'text', text: 'plan this task' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')

    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Before plan. ' } })
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 'call_v2_p1', toolName: ACP_PLAN_TOOL_NAME }
    })
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_delta',
        contentIndex: 0,
        argumentsDelta: '{"type":"items","entries":[{"content":"Step 1","status":"in_progress"}]}'
      }
    })
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { id: 'call_v2_p1', name: ACP_PLAN_TOOL_NAME }
      }
    })
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'call_v2_p1',
      toolName: ACP_PLAN_TOOL_NAME,
      args: { type: 'items', entries: [{ content: 'Step 1', status: 'in_progress' }] }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'call_v2_p1',
      toolName: ACP_PLAN_TOOL_NAME,
      isError: false,
      result: {
        details: {
          kind: 'acp_plan',
          type: 'items',
          planId: 'plan',
          entries: [{ content: 'Step 1', status: 'in_progress', priority: 'high' }]
        }
      }
    })
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'call_v2_p2',
      toolName: ACP_PLAN_TOOL_NAME,
      args: { type: 'remove', planId: 'plan' }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'call_v2_p2',
      toolName: ACP_PLAN_TOOL_NAME,
      isError: false,
      result: {
        details: { kind: 'acp_plan', type: 'remove', planId: 'plan' }
      }
    })
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'After plan.' } })
    proc.emit({ type: 'agent_settled' })

    const response = await withTimeout(prompt, 'session/prompt')
    assert.equal(typeof response.messageId, 'string')
    await waitFor(() => received('agent_message_chunk').length === 2, 'two assistant text chunks')
    await waitFor(() => received('plan_removed').length === 1, 'plan_removed')

    const chunks = received('agent_message_chunk')
    const chunkIds = chunks.map(c => (c.update as { messageId: string }).messageId)
    assert.equal(chunkIds[0], chunkIds[1], 'plan updates must not split the streamed assistant messageId')
    assert.deepEqual(
      chunks.map(c => (c.update as { content: { type: string; text: string } }).content),
      [
        { type: 'text', text: 'Before plan. ' },
        { type: 'text', text: 'After plan.' }
      ]
    )

    const planUpdates = received('plan_update')
    const planRemoveds = received('plan_removed')
    assert.equal(planUpdates.length, 1)
    assert.equal(planRemoveds.length, 1)
    assert.deepEqual(planUpdates[0]!.update, {
      sessionUpdate: 'plan_update',
      plan: {
        type: 'items',
        planId: 'plan',
        entries: [{ content: 'Step 1', status: 'in_progress', priority: 'high' }]
      }
    })
    assert.deepEqual(planRemoveds[0]!.update, { sessionUpdate: 'plan_removed', planId: 'plan' })

    assert.ok(
      updates.indexOf(chunks[0]!) < updates.indexOf(planUpdates[0]!) &&
        updates.indexOf(planUpdates[0]!) < updates.indexOf(planRemoveds[0]!) &&
        updates.indexOf(planRemoveds[0]!) < updates.indexOf(chunks[1]!),
      'plan_update and plan_removed interleave the two chunks of the same assistant message'
    )
    assert.equal(received('tool_call_update').length, 0, 'acp_plan must not emit any v2 tool_call_update card')
  } finally {
    conn.close()
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('ACP v2 session/resume replays persisted acp_plan as plan_update before replay_complete without tool cards', async () => {
  const originalSpawn = PiRpcProcess.spawn
  const sessionFile = join(testCwd, 's-v2-plan-replay.jsonl')
  writeFileSync(sessionFile, `${JSON.stringify({ type: 'session', id: 's-v2-plan-replay', cwd: testCwd })}\n`, 'utf8')
  const proc = new FakePiRpcProcess()
  proc.terminateOnDispose = true
  proc.state = {
    sessionId: 's-v2-plan-replay',
    sessionFile,
    isStreaming: false,
    model: { provider: 'test', id: 'model', reasoning: true },
    thinkingLevel: 'medium'
  }
  proc.entrySnapshot = {
    entries: [
      { id: 'e1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'Draft a plan' } },
      {
        id: 'e2',
        parentId: 'e1',
        timestamp: '',
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Drafting plan.' },
            {
              type: 'toolCall',
              id: 'call_v2_replay_1',
              name: ACP_PLAN_TOOL_NAME,
              arguments: { type: 'markdown', planId: 'spec', content: '# Spec', path: 'SPEC.md' }
            },
            { type: 'text', text: ' Plan saved.' }
          ]
        }
      },
      {
        id: 'e3',
        parentId: 'e2',
        timestamp: '',
        type: 'message',
        message: {
          role: 'toolResult',
          toolCallId: 'call_v2_replay_1',
          toolName: ACP_PLAN_TOOL_NAME,
          isError: false,
          content: [{ type: 'text', text: 'Updated markdown plan "spec".' }],
          details: { kind: 'acp_plan', type: 'markdown', planId: 'spec', content: '# Spec', path: 'SPEC.md' }
        }
      }
    ],
    leafId: 'e3'
  }
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async () => proc

  const store = {
    get: () => ({
      sessionId: 's-v2-plan-replay',
      cwd: testCwd,
      sessionFile,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore

  const { conn, updates, received } = connectV2(store)
  try {
    await withTimeout(
      conn.agent.request(v2.methods.agent.initialize, {
        protocolVersion: 2,
        info: { name: 'pi-acp-plan-v2-tests', version: '0.0.0' }
      }),
      'initialize'
    )

    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 's-v2-plan-replay',
        cwd: testCwd,
        replayFrom: { type: 'start' }
      }),
      'session/resume'
    )

    await waitFor(() => received('replay_complete').length === 1, 'replay_complete')

    const planUpdates = received('plan_update')
    assert.equal(planUpdates.length, 1)
    assert.deepEqual(planUpdates[0]!.update, {
      sessionUpdate: 'plan_update',
      plan: { type: 'markdown', planId: 'spec', content: '# Spec', path: join(testCwd, 'SPEC.md') }
    })

    const replayComplete = received('replay_complete')[0]!
    assert.ok(
      updates.indexOf(planUpdates[0]!) < updates.indexOf(replayComplete),
      'plan_update precedes replay_complete'
    )
    assert.equal(received('tool_call_update').length, 0, 'replayed acp_plan must not emit any tool_call_update card')

    const agentMessages = received('agent_message')
    assert.equal(agentMessages.length, 1, 'surrounding assistant text stays in one replayed agent_message')
    assert.deepEqual(agentMessages[0]!.update, {
      sessionUpdate: 'agent_message',
      messageId: 'replay:e2',
      content: [
        { type: 'text', text: 'Drafting plan.' },
        { type: 'text', text: ' Plan saved.' }
      ]
    })
  } finally {
    conn.close()
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('legacy v1 singleton checklist ownership works across turns live and during replay', async () => {
  const specEntry = { content: 'Spec step', status: 'in_progress' as const, priority: 'high' as const }
  const otherEntry = { content: 'Other step', status: 'pending' as const, priority: 'medium' as const }

  // Live session: ownership persists across turns.
  const proc = new FakePiRpcProcess()
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: 's-legacy-live',
    cwd: testCwd,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    supportsPlanOperations: false
  })
  try {
    const emitPlanResult = (id: string, details: unknown) => {
      proc.emit({
        type: 'tool_execution_end',
        toolCallId: id,
        toolName: ACP_PLAN_TOOL_NAME,
        isError: false,
        result: { details }
      })
    }

    // Turn 1: items("spec", [...]) -> remove("plan") & items("other", []) do NOT clear "spec".
    proc.emit({ type: 'agent_start' })
    emitPlanResult('c1', { kind: 'acp_plan', type: 'items', planId: 'spec', entries: [specEntry] })
    emitPlanResult('c2', { kind: 'acp_plan', type: 'remove', planId: 'plan' })
    emitPlanResult('c3', { kind: 'acp_plan', type: 'items', planId: 'other', entries: [] })
    proc.emit({ type: 'agent_settled' })

    // Turn 2: remove("spec") clears it; then items("spec") -> items("other") -> remove("spec") keeps "other", remove("other") clears it.
    proc.emit({ type: 'agent_start' })
    emitPlanResult('c4', { kind: 'acp_plan', type: 'remove', planId: 'spec' })
    emitPlanResult('c5', { kind: 'acp_plan', type: 'items', planId: 'spec', entries: [specEntry] })
    emitPlanResult('c6', { kind: 'acp_plan', type: 'items', planId: 'other', entries: [otherEntry] })
    emitPlanResult('c7', { kind: 'acp_plan', type: 'remove', planId: 'spec' })
    emitPlanResult('c8', { kind: 'acp_plan', type: 'remove', planId: 'other' })
    proc.emit({ type: 'agent_settled' })
    await tick()

    assert.deepEqual(
      conn.updates.filter(u => u.update.sessionUpdate === 'plan').map(u => u.update),
      [
        { sessionUpdate: 'plan', entries: [specEntry] },
        { sessionUpdate: 'plan', entries: [] },
        { sessionUpdate: 'plan', entries: [specEntry] },
        { sessionUpdate: 'plan', entries: [otherEntry] },
        { sessionUpdate: 'plan', entries: [] }
      ]
    )
  } finally {
    session.dispose()
  }

  // Replay: same sequences produce identical legacy checklist updates.
  const replayProc = new FakePiRpcProcess()
  const detailsSequence = [
    { kind: 'acp_plan', type: 'items', planId: 'spec', entries: [specEntry] },
    { kind: 'acp_plan', type: 'remove', planId: 'plan' },
    { kind: 'acp_plan', type: 'items', planId: 'other', entries: [] },
    { kind: 'acp_plan', type: 'remove', planId: 'spec' },
    { kind: 'acp_plan', type: 'items', planId: 'spec', entries: [specEntry] },
    { kind: 'acp_plan', type: 'items', planId: 'other', entries: [otherEntry] },
    { kind: 'acp_plan', type: 'remove', planId: 'spec' },
    { kind: 'acp_plan', type: 'remove', planId: 'other' }
  ]
  replayProc.entrySnapshot = {
    entries: detailsSequence.map((details, i) => ({
      type: 'message',
      id: `e${i + 1}`,
      parentId: i === 0 ? null : `e${i}`,
      message: {
        role: 'toolResult',
        toolCallId: `rc${i + 1}`,
        toolName: ACP_PLAN_TOOL_NAME,
        isError: false,
        content: [{ type: 'text', text: 'ok' }],
        details
      }
    })),
    leafId: `e${detailsSequence.length}`
  }
  const replayConn = new FakeAgentSideConnection()
  const replaySession = new PiAcpSession({
    sessionId: 's-legacy-replay',
    cwd: testCwd,
    proc: replayProc as unknown as PiRpcProcess,
    conn: asAgentConn(replayConn),
    supportsPlanOperations: false
  })
  try {
    const replayed: Array<unknown> = []
    await replaySessionHistory({
      session: replaySession,
      cwd: testCwd,
      supportsTerminalOutputMeta: false,
      supportsPlanOperations: false,
      assertActive: () => {},
      sendUpdate: async n => {
        replayed.push(JSON.parse(JSON.stringify(n.update)))
      }
    })
    assert.deepEqual(replayed, [
      { sessionUpdate: 'plan', entries: [specEntry] },
      { sessionUpdate: 'plan', entries: [] },
      { sessionUpdate: 'plan', entries: [specEntry] },
      { sessionUpdate: 'plan', entries: [otherEntry] },
      { sessionUpdate: 'plan', entries: [] }
    ])
  } finally {
    replaySession.dispose()
  }
})

test('relative markdown path from acp-extension resolves against symlinked session cwd and forked replay cwd', async () => {
  type PiApi = Parameters<typeof extension>[0]
  type RegisteredTool = Parameters<PiApi['registerTool']>[0]
  const tools = new Map<string, RegisteredTool>()
  let shutdown: (() => void) | undefined
  extension({
    events: { on: () => () => {}, emit: () => {} },
    on: (name, fn) => {
      if (name === 'session_shutdown') shutdown = fn as () => void
    },
    registerCommand: () => {},
    registerTool: tool => {
      tools.set(tool.name, tool)
    }
  })

  const linkParent = mkdtempSync(join(tmpdir(), 'pi-acp-plan-link-'))
  const symlinkedCwd = join(linkParent, 'workspace-link')
  symlinkSync(testCwd, symlinkedCwd, process.platform === 'win32' ? 'junction' : 'dir')
  const forkedCwd = mkdtempSync(join(tmpdir(), 'pi-acp-plan-fork-'))

  const proc = new FakePiRpcProcess()
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: 's-symlink-plan',
    cwd: symlinkedCwd,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    supportsPlanOperations: true
  })

  try {
    const planTool = tools.get(ACP_PLAN_TOOL_NAME)!
    // Extension runs with canonical testCwd (simulating process.cwd() / realpath), while ACP session uses symlinkedCwd.
    const toolRes = await planTool.execute(
      'c_rel',
      { type: 'markdown', planId: 'spec', content: '# Plan', path: 'docs/plan.md' },
      undefined,
      undefined,
      { cwd: testCwd } as Parameters<RegisteredTool['execute']>[4]
    )

    // Live emission resolves against the ACP session's symlinked cwd.
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'c_rel',
      toolName: ACP_PLAN_TOOL_NAME,
      isError: false,
      result: toolRes
    })
    await tick()

    assert.deepEqual(
      conn.updates.filter(u => u.update.sessionUpdate === 'plan_update').map(u => u.update),
      [
        {
          sessionUpdate: 'plan_update',
          plan: { type: 'markdown', planId: 'spec', content: '# Plan', path: resolve(symlinkedCwd, 'docs/plan.md') }
        }
      ]
    )

    // Forked session replay resolves the same persisted details against the forked session cwd.
    const forkProc = new FakePiRpcProcess()
    forkProc.entrySnapshot = {
      entries: [
        {
          type: 'message',
          id: 'e1',
          parentId: null,
          message: {
            role: 'toolResult',
            toolCallId: 'c_rel',
            toolName: ACP_PLAN_TOOL_NAME,
            isError: false,
            content: toolRes.content,
            details: toolRes.details
          }
        }
      ],
      leafId: 'e1'
    }
    const forkConn = new FakeAgentSideConnection()
    const forkSession = new PiAcpSession({
      sessionId: 's-forked-plan',
      cwd: forkedCwd,
      proc: forkProc as unknown as PiRpcProcess,
      conn: asAgentConn(forkConn),
      supportsPlanOperations: true
    })
    try {
      const replayed: Array<unknown> = []
      await replaySessionHistory({
        session: forkSession,
        cwd: forkedCwd,
        supportsTerminalOutputMeta: false,
        supportsPlanOperations: true,
        assertActive: () => {},
        sendUpdate: async n => {
          replayed.push(JSON.parse(JSON.stringify(n.update)))
        }
      })
      assert.deepEqual(replayed, [
        {
          sessionUpdate: 'plan_update',
          plan: { type: 'markdown', planId: 'spec', content: '# Plan', path: resolve(forkedCwd, 'docs/plan.md') }
        }
      ])
    } finally {
      forkSession.dispose()
    }
  } finally {
    session.dispose()
    shutdown?.()
  }
})

test('replaySessionHistory suppresses unnamed assistant toolCall paired with acp_plan toolResult', async () => {
  const proc = new FakePiRpcProcess()
  proc.entrySnapshot = {
    entries: [
      {
        type: 'message',
        id: 'e1',
        parentId: null,
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Planning...' },
            {
              type: 'toolCall',
              id: 'call_unnamed_plan',
              arguments: { type: 'items', entries: [{ content: 'Step 1', status: 'pending' }] }
            }
          ]
        }
      },
      {
        type: 'message',
        id: 'e2',
        parentId: 'e1',
        message: {
          role: 'toolResult',
          toolCallId: 'call_unnamed_plan',
          toolName: ACP_PLAN_TOOL_NAME,
          isError: false,
          content: [{ type: 'text', text: 'Updated plan "plan" (1 entry).' }],
          details: {
            kind: 'acp_plan',
            type: 'items',
            planId: 'plan',
            entries: [{ content: 'Step 1', status: 'pending', priority: 'medium' }]
          }
        }
      }
    ],
    leafId: 'e2'
  }
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: 's-unnamed-replay',
    cwd: testCwd,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    supportsPlanOperations: true
  })

  try {
    const replayed: Array<Record<string, unknown>> = []
    await replaySessionHistory({
      session,
      cwd: testCwd,
      supportsTerminalOutputMeta: false,
      supportsPlanOperations: true,
      assertActive: () => {},
      sendUpdate: async n => {
        replayed.push(JSON.parse(JSON.stringify(n.update)) as Record<string, unknown>)
      }
    })

    assert.ok(!replayed.some(u => u.sessionUpdate === 'tool_call'), 'must not emit tool_call for unnamed acp_plan')
    assert.ok(
      !replayed.some(u => u.sessionUpdate === 'tool_call_update'),
      'must not emit tool_call_update for unnamed acp_plan'
    )
    assert.deepEqual(replayed, [
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Planning...' } },
      {
        sessionUpdate: 'plan_update',
        plan: {
          type: 'items',
          planId: 'plan',
          entries: [{ content: 'Step 1', status: 'pending', priority: 'medium' }]
        }
      }
    ])
  } finally {
    session.dispose()
  }
})

test('legacy v1 markdown fallback separates both preceding and following assistant prose', async () => {
  const proc = new FakePiRpcProcess()
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: 's-legacy-md-prose',
    cwd: testCwd,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    supportsPlanOperations: false
  })

  try {
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Here is the plan:' } })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'call_md',
      toolName: ACP_PLAN_TOOL_NAME,
      isError: false,
      result: {
        details: { kind: 'acp_plan', type: 'markdown', planId: 'plan', content: '# Plan\n- Step 1' }
      }
    })
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Starting step 1 now.' } })
    await tick()

    const combined = conn.updates
      .filter(u => u.update.sessionUpdate === 'agent_message_chunk')
      .map(u =>
        u.update.sessionUpdate === 'agent_message_chunk' && u.update.content.type === 'text'
          ? u.update.content.text
          : ''
      )
      .join('')
    assert.equal(combined, 'Here is the plan:\n\n# Plan\n- Step 1\n\nStarting step 1 now.')
  } finally {
    session.dispose()
  }
})

test('late toolcall_start for executing acp_plan does not wipe another tool buffer reusing contentIndex', async () => {
  const proc = new FakePiRpcProcess()
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: 's-late-plan-index',
    cwd: testCwd,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    supportsPlanOperations: true
  })

  try {
    // 1) acp_plan starts executing (registers in planToolCallIds).
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'call_plan_exec',
      toolName: ACP_PLAN_TOOL_NAME,
      args: { type: 'items', entries: [{ content: 'Step 1', status: 'in_progress' }] }
    })

    // 2) Normal tool starts streaming at contentIndex 0 with first argument fragment.
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 'call_read_1', toolName: 'read' }
    })
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, argumentsDelta: '{"path":' }
    })

    // 3) Late toolcall_start for the executing acp_plan arrives reusing contentIndex 0.
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_start',
        contentIndex: 0,
        id: 'call_plan_exec',
        toolName: ACP_PLAN_TOOL_NAME
      }
    })

    // 4) Stray ID-less toolcall_delta carrying toolName: 'acp_plan' at contentIndex 0 must be ignored
    // without borrowing call_read_1's buffer ID or deleting its buffer.
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_delta',
        contentIndex: 0,
        toolName: ACP_PLAN_TOOL_NAME,
        argumentsDelta: '{"type":"remove"}'
      }
    })

    // 5) Subsequent ID-less toolcall_delta for the normal tool at contentIndex 0 must retain accumulated args.
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, argumentsDelta: '"README.md"}' }
    })

    // 6) Once the normal tool is in_progress, an ID-less acp_plan toolcall_end at contentIndex 0 must not
    // delete its indexed argument buffer; normal completion cleans up the buffer instead.
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'call_read_1',
      toolName: 'read',
      args: { path: 'README.md' }
    })
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { name: ACP_PLAN_TOOL_NAME }
      }
    })
    const streamedToolCalls = (
      session as unknown as {
        streamedToolCalls: Map<number, { id: string; name: string | null; argumentsText: string }>
      }
    ).streamedToolCalls
    assert.deepEqual(streamedToolCalls.get(0), {
      id: 'call_read_1',
      name: 'read',
      argumentsText: '{"path":"README.md"}'
    })

    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'call_read_1',
      toolName: 'read',
      isError: false,
      result: { content: [{ type: 'text', text: '# Hello' }] }
    })
    assert.equal(streamedToolCalls.has(0), false, 'normal completion cleans up the indexed argument buffer')
    await tick()

    const readUpdates = conn.updates
      .map(u => u.update)
      .filter(
        u =>
          (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') && u.toolCallId === 'call_read_1'
      )
    assert.ok(readUpdates.length >= 4, 'normal tool should receive initial card, delta, in_progress, and completion')
    const deltaUpdate = readUpdates.find(
      u =>
        u.sessionUpdate === 'tool_call_update' &&
        u.rawInput !== undefined &&
        'path' in (u.rawInput as Record<string, unknown>) &&
        u.status !== 'in_progress'
    )
    assert.ok(deltaUpdate && deltaUpdate.sessionUpdate === 'tool_call_update')
    assert.deepEqual(deltaUpdate.rawInput, { path: 'README.md' })
    const endUpdate = readUpdates[readUpdates.length - 1]!
    assert.equal(endUpdate.sessionUpdate, 'tool_call_update')
    assert.equal(endUpdate.status, 'completed')
    assert.equal(
      conn.updates.some(u => u.update.sessionUpdate === 'plan_update' || u.update.sessionUpdate === 'plan_removed'),
      false,
      'stray ID-less acp_plan delta/end must not emit plan updates'
    )
  } finally {
    session.dispose()
  }
})

test('replaySessionHistory holds legacy checklist operations across load: overlap dedup, gated ordering, post-boundary retention, and failure/supersede discard', async () => {
  const oldEntry = { content: 'Old replayed step', status: 'in_progress' as const, priority: 'medium' as const }
  const liveEntry = { content: 'New live step', status: 'in_progress' as const, priority: 'high' as const }
  const newEntry = { content: 'Post-snapshot step', status: 'pending' as const, priority: 'low' as const }

  const makePlanEntry = (id: string, toolCallId: string, details: unknown) => ({
    type: 'message',
    id,
    parentId: null,
    message: {
      role: 'toolResult',
      toolCallId,
      toolName: ACP_PLAN_TOOL_NAME,
      isError: false,
      content: [{ type: 'text', text: 'ok' }],
      details
    }
  })

  const emitLivePlan = (proc: FakePiRpcProcess, toolCallId: string, details: unknown) => {
    proc.emit({
      type: 'tool_execution_end',
      toolCallId,
      toolName: ACP_PLAN_TOOL_NAME,
      isError: false,
      result: { details }
    })
  }

  const planUpdates = (conn: FakeAgentSideConnection) =>
    conn.updates.filter(u => u.update.sessionUpdate === 'plan').map(u => JSON.parse(JSON.stringify(u.update)))

  // (a) Pre-response overlap is consumed once while unmatched live operation is retained in order.
  {
    const proc = new FakePiRpcProcess()
    const oldDetails = { kind: 'acp_plan', type: 'items', planId: 'old-plan', entries: [oldEntry] }
    proc.entrySnapshot = {
      entries: [makePlanEntry('e1', 'call_old_plan', oldDetails)],
      leafId: 'e1'
    }
    const conn = new FakeAgentSideConnection()
    const session = new PiAcpSession({
      sessionId: 's-legacy-overlap',
      cwd: testCwd,
      proc: proc as unknown as PiRpcProcess,
      conn: asAgentConn(conn),
      supportsPlanOperations: false
    })
    const baseGetEntries = proc.getEntries.bind(proc)
    proc.getEntries = async beforeResponseResolve => {
      emitLivePlan(proc, 'call_old_plan', oldDetails)
      emitLivePlan(proc, 'call_live_plan', {
        kind: 'acp_plan',
        type: 'items',
        planId: 'live-plan',
        entries: [liveEntry]
      })
      return baseGetEntries(beforeResponseResolve)
    }

    try {
      await replaySessionHistory({
        session,
        cwd: testCwd,
        supportsTerminalOutputMeta: false,
        supportsPlanOperations: false,
        assertActive: () => {},
        sendUpdate: n => session.sendSessionUpdate(n)
      })

      emitLivePlan(proc, 'call_live_remove', { kind: 'acp_plan', type: 'remove', planId: 'live-plan' })
      await tick()

      assert.deepEqual(planUpdates(conn), [
        { sessionUpdate: 'plan', entries: [oldEntry] },
        { sessionUpdate: 'plan', entries: [liveEntry] },
        { sessionUpdate: 'plan', entries: [] }
      ])
    } finally {
      session.dispose()
    }
  }

  // (b) Gated replay send with post-snapshot remove(old) -> items(new), followed by live remove(new) after load.
  {
    const proc = new FakePiRpcProcess()
    proc.entrySnapshot = {
      entries: [
        makePlanEntry('e1', 'call_old_plan', {
          kind: 'acp_plan',
          type: 'items',
          planId: 'old-plan',
          entries: [oldEntry]
        })
      ],
      leafId: 'e1'
    }
    const conn = new FakeAgentSideConnection()
    const session = new PiAcpSession({
      sessionId: 's-legacy-gated',
      cwd: testCwd,
      proc: proc as unknown as PiRpcProcess,
      conn: asAgentConn(conn),
      supportsPlanOperations: false
    })

    let resolveGateEntered!: () => void
    const gateEntered = new Promise<void>(resolve => {
      resolveGateEntered = resolve
    })
    let releaseReplayGate!: () => void
    const replayGate = new Promise<void>(resolve => {
      releaseReplayGate = resolve
    })
    let gatedFirst = false

    try {
      const replayPromise = replaySessionHistory({
        session,
        cwd: testCwd,
        supportsTerminalOutputMeta: false,
        supportsPlanOperations: false,
        assertActive: () => {},
        sendUpdate: async n => {
          if (!gatedFirst) {
            gatedFirst = true
            resolveGateEntered()
            await replayGate
          }
          await session.sendSessionUpdate(n)
        }
      })

      await gateEntered
      emitLivePlan(proc, 'call_remove_old', { kind: 'acp_plan', type: 'remove', planId: 'old-plan' })
      emitLivePlan(proc, 'call_new_plan', {
        kind: 'acp_plan',
        type: 'items',
        planId: 'new-plan',
        entries: [newEntry]
      })
      await tick()
      assert.equal(conn.updates.length, 0, 'held legacy checklist ops must not emit before replay completes')

      releaseReplayGate()
      await replayPromise

      emitLivePlan(proc, 'call_remove_new', { kind: 'acp_plan', type: 'remove', planId: 'new-plan' })
      await tick()

      assert.deepEqual(planUpdates(conn), [
        { sessionUpdate: 'plan', entries: [oldEntry] },
        { sessionUpdate: 'plan', entries: [] },
        { sessionUpdate: 'plan', entries: [newEntry] },
        { sessionUpdate: 'plan', entries: [] }
      ])
    } finally {
      session.dispose()
    }
  }

  // (c) Post-boundary operation identical to a retained snapshot entry is NOT deduped.
  {
    const proc = new FakePiRpcProcess()
    const dupDetails = { kind: 'acp_plan', type: 'items', planId: 'dup-plan', entries: [oldEntry] }
    proc.entrySnapshot = {
      entries: [makePlanEntry('e1', 'call_dup', dupDetails)],
      leafId: 'e1'
    }
    const conn = new FakeAgentSideConnection()
    const session = new PiAcpSession({
      sessionId: 's-legacy-post-boundary',
      cwd: testCwd,
      proc: proc as unknown as PiRpcProcess,
      conn: asAgentConn(conn),
      supportsPlanOperations: false
    })
    const baseGetEntries = proc.getEntries.bind(proc)
    proc.getEntries = async beforeResponseResolve => {
      const snapshot = await baseGetEntries(beforeResponseResolve)
      // Arrives after beforeResponseResolve captured heldBoundary: must not be consumed.
      emitLivePlan(proc, 'call_dup', dupDetails)
      return snapshot
    }

    try {
      await replaySessionHistory({
        session,
        cwd: testCwd,
        supportsTerminalOutputMeta: false,
        supportsPlanOperations: false,
        assertActive: () => {},
        sendUpdate: n => session.sendSessionUpdate(n)
      })
      await tick()

      assert.deepEqual(planUpdates(conn), [
        { sessionUpdate: 'plan', entries: [oldEntry] },
        { sessionUpdate: 'plan', entries: [oldEntry] }
      ])
    } finally {
      session.dispose()
    }
  }

  // (d) Failed or superseded load discards its held events without leaking or clearing a newer load's hold.
  {
    const proc = new FakePiRpcProcess()
    const conn = new FakeAgentSideConnection()
    const session = new PiAcpSession({
      sessionId: 's-legacy-fail-supersede',
      cwd: testCwd,
      proc: proc as unknown as PiRpcProcess,
      conn: asAgentConn(conn),
      supportsPlanOperations: false
    })

    try {
      // Failed load discards held op and releases hold.
      proc.getEntries = async () => {
        emitLivePlan(proc, 'call_failed_held', {
          kind: 'acp_plan',
          type: 'items',
          planId: 'leaked',
          entries: [liveEntry]
        })
        throw new Error('get_entries failed')
      }
      await assert.rejects(
        () =>
          replaySessionHistory({
            session,
            cwd: testCwd,
            supportsTerminalOutputMeta: false,
            supportsPlanOperations: false,
            assertActive: () => {},
            sendUpdate: n => session.sendSessionUpdate(n)
          }),
        /get_entries failed/
      )
      await tick()
      assert.equal(
        conn.updates.filter(u => u.update.sessionUpdate === 'plan').length,
        0,
        'failed load must discard held events'
      )

      // Fresh live checklist before the next replay must deliver immediately, proving the failed hold was released.
      emitLivePlan(proc, 'call_after_failed_load', {
        kind: 'acp_plan',
        type: 'items',
        planId: 'after-failed',
        entries: [newEntry]
      })
      await tick()
      assert.deepEqual(
        planUpdates(conn),
        [{ sessionUpdate: 'plan', entries: [newEntry] }],
        'failed load must release hold so subsequent live plans deliver immediately'
      )
      conn.updates.length = 0

      // Superseded load cannot clear a newer load's hold or leak its own held events.
      let releaseFirstGetEntries!: () => void
      const firstGetEntriesGate = new Promise<void>(resolve => {
        releaseFirstGetEntries = resolve
      })
      let releaseSecondGetEntries!: () => void
      const secondGetEntriesGate = new Promise<void>(resolve => {
        releaseSecondGetEntries = resolve
      })
      let getEntriesCalls = 0
      const winnerSnapshot = {
        entries: [
          makePlanEntry('e1', 'call_winner_replay', {
            kind: 'acp_plan',
            type: 'items',
            planId: 'winner-replay',
            entries: [oldEntry]
          })
        ],
        leafId: 'e1'
      }
      proc.getEntries = async beforeResponseResolve => {
        getEntriesCalls++
        if (getEntriesCalls === 1) {
          emitLivePlan(proc, 'call_stale_held', {
            kind: 'acp_plan',
            type: 'items',
            planId: 'stale-plan',
            entries: [newEntry]
          })
          await firstGetEntriesGate
          beforeResponseResolve?.()
          return { entries: [], leafId: null }
        }
        await secondGetEntriesGate
        beforeResponseResolve?.()
        return winnerSnapshot
      }

      let load1Active = true
      const load1 = replaySessionHistory({
        session,
        cwd: testCwd,
        supportsTerminalOutputMeta: false,
        supportsPlanOperations: false,
        assertActive: () => {
          if (!load1Active) throw new Error('superseded')
        },
        sendUpdate: n => session.sendSessionUpdate(n)
      })

      // Start load 2 (superseding load 1) before load 1 settles.
      load1Active = false
      const load2 = replaySessionHistory({
        session,
        cwd: testCwd,
        supportsTerminalOutputMeta: false,
        supportsPlanOperations: false,
        assertActive: () => {},
        sendUpdate: n => session.sendSessionUpdate(n)
      })

      releaseFirstGetEntries()
      await assert.rejects(() => load1, /superseded/)

      // Load 2's hold must still be active after load 1's finally ran.
      emitLivePlan(proc, 'call_winner_live', {
        kind: 'acp_plan',
        type: 'items',
        planId: 'winner-live',
        entries: [liveEntry]
      })
      await tick()
      assert.equal(
        conn.updates.filter(u => u.update.sessionUpdate === 'plan').length,
        0,
        'load 1 finally must not clear load 2 hold'
      )

      releaseSecondGetEntries()
      await load2
      await tick()

      assert.deepEqual(planUpdates(conn), [
        { sessionUpdate: 'plan', entries: [oldEntry] },
        { sessionUpdate: 'plan', entries: [liveEntry] }
      ])
    } finally {
      session.dispose()
    }
  }

  // (e) Pre-boundary live op rewritten before get_entries snapshot reconciles by toolCallId without draining stale A.
  {
    const proc = new FakePiRpcProcess()
    const checklistA = {
      kind: 'acp_plan',
      type: 'items',
      planId: 'rewrite-plan',
      entries: [oldEntry]
    }
    const checklistB = {
      kind: 'acp_plan',
      type: 'items',
      planId: 'rewrite-plan',
      entries: [newEntry]
    }
    proc.entrySnapshot = {
      entries: [makePlanEntry('e1', 'call_rewrite', checklistB)],
      leafId: 'e1'
    }
    const conn = new FakeAgentSideConnection()
    const session = new PiAcpSession({
      sessionId: 's-legacy-rewrite',
      cwd: testCwd,
      proc: proc as unknown as PiRpcProcess,
      conn: asAgentConn(conn),
      supportsPlanOperations: false
    })
    const baseGetEntries = proc.getEntries.bind(proc)
    proc.getEntries = async beforeResponseResolve => {
      // Live tool_execution_end holds pre-rewrite checklist A before get_entries captures heldBoundary.
      emitLivePlan(proc, 'call_rewrite', checklistA)
      return baseGetEntries(beforeResponseResolve)
    }

    try {
      await replaySessionHistory({
        session,
        cwd: testCwd,
        supportsTerminalOutputMeta: false,
        supportsPlanOperations: false,
        assertActive: () => {},
        sendUpdate: n => session.sendSessionUpdate(n)
      })
      await tick()

      assert.deepEqual(
        planUpdates(conn),
        [{ sessionUpdate: 'plan', entries: [newEntry] }],
        'replay must emit finalized rewritten checklist B without draining stale held checklist A'
      )
    } finally {
      session.dispose()
    }
  }
})

test('replaySessionHistory preserves named tool call and result when later acp_plan reuses toolCallId', async () => {
  const proc = new FakePiRpcProcess()
  proc.entrySnapshot = {
    entries: [
      {
        type: 'message',
        id: 'e1',
        parentId: null,
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'call_0', name: 'read', arguments: { path: 'README.md' } }]
        }
      },
      {
        type: 'message',
        id: 'e2',
        parentId: 'e1',
        message: {
          role: 'toolResult',
          toolCallId: 'call_0',
          toolName: 'read',
          isError: false,
          content: [{ type: 'text', text: 'file contents' }]
        }
      },
      {
        type: 'message',
        id: 'e3',
        parentId: 'e2',
        message: {
          role: 'toolResult',
          toolCallId: 'call_0',
          toolName: ACP_PLAN_TOOL_NAME,
          isError: false,
          content: [{ type: 'text', text: 'Updated plan "plan" (1 entry).' }],
          details: {
            kind: 'acp_plan',
            type: 'items',
            planId: 'plan',
            entries: [{ content: 'Step 1', status: 'pending', priority: 'medium' }]
          }
        }
      }
    ],
    leafId: 'e3'
  }
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: 's-reused-id-replay',
    cwd: testCwd,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    supportsPlanOperations: true
  })

  try {
    const replayed: Array<Record<string, unknown>> = []
    await replaySessionHistory({
      session,
      cwd: testCwd,
      supportsTerminalOutputMeta: false,
      supportsPlanOperations: true,
      assertActive: () => {},
      sendUpdate: async n => {
        replayed.push(JSON.parse(JSON.stringify(n.update)) as Record<string, unknown>)
      }
    })

    const toolCall = replayed.find(u => u.sessionUpdate === 'tool_call')
    assert.ok(toolCall, 'Turn 1 read tool_call must be preserved')
    assert.equal(toolCall.toolCallId, 'call_0')
    assert.equal(toolCall.name, 'read')

    const toolResult = replayed.find(u => u.sessionUpdate === 'tool_call_update')
    assert.ok(toolResult, 'Turn 1 read tool_call_update must be preserved')
    assert.equal(toolResult.toolCallId, 'call_0')
    assert.equal(toolResult.status, 'completed')
  } finally {
    session.dispose()
  }
})
