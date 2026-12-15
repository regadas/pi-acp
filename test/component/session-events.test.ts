import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { PiAcpSession } from '../../src/acp/session.js'
import { decodePiRecord } from '../../src/pi-rpc/protocol.js'
import type { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

// Isolated workspace: repository-local .pi settings/commands must not leak in.
const TEST_CWD = mkdtempSync(join(tmpdir(), 'pi-acp-session-events-cwd-'))

test('PiAcpSession: emits agent_message_chunk for text_delta', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'hi' }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.equal(conn.updates[0]!.sessionId, 's1')
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'hi' }
  })
})

test('PiAcpSession: emits visible custom messages in-turn and omits hidden custom messages', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const prompt = session.prompt('test prompt')
  proc.emit({
    type: 'message_end',
    message: {
      role: 'custom',
      display: true,
      content: [
        { type: 'text', text: 'Background task ' },
        { type: 'image', data: 'ignored' },
        { type: 'text', text: 'completed.' }
      ]
    }
  })
  proc.emit({
    type: 'message_end',
    message: { role: 'custom', display: false, content: 'Hidden custom message' }
  })
  proc.emit({
    type: 'message_end',
    message: { role: 'custom', content: 'Display flag absent' }
  })
  proc.emit({
    type: 'message_end',
    message: { role: 'custom', display: true, content: [] }
  })
  proc.emit({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Already streamed' }] }
  })
  proc.emit({ type: 'agent_settled' })

  assert.equal(await prompt, 'end_turn')
  await new Promise(r => setTimeout(r, 0))

  const agentChunks = conn.updates
    .map(update => update.update)
    .filter(update => update.sessionUpdate === 'agent_message_chunk')
  assert.equal(agentChunks.length, 1)
  assert.deepEqual(agentChunks[0], {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Background task completed.' }
  })
})

test('PiAcpSession: buffers out-of-turn custom messages until the next prompt exactly once', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })
  const agentMessageTexts = () =>
    conn.updates
      .map(update => update.update)
      .filter(update => update.sessionUpdate === 'agent_message_chunk')
      .map(update => (update as any).content.text)

  proc.emit({
    type: 'message_end',
    message: { role: 'custom', display: true, content: 'First idle message.' }
  })
  proc.emit({
    type: 'message_end',
    message: { role: 'custom', display: true, content: 'Second idle message.' }
  })
  await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(agentMessageTexts(), [])

  const firstPrompt = session.prompt('first prompt')
  proc.emit({ type: 'agent_settled' })
  proc.emit({
    type: 'message_end',
    message: { role: 'custom', display: true, content: 'After completion started.' }
  })
  assert.equal(await firstPrompt, 'end_turn')
  await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(agentMessageTexts(), ['First idle message.', 'Second idle message.'])

  const secondPrompt = session.prompt('second prompt')
  proc.emit({ type: 'agent_settled' })
  assert.equal(await secondPrompt, 'end_turn')
  await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(agentMessageTexts(), ['First idle message.', 'Second idle message.', 'After completion started.'])

  const thirdPrompt = session.prompt('third prompt')
  proc.emit({ type: 'agent_settled' })
  assert.equal(await thirdPrompt, 'end_turn')
  await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(agentMessageTexts(), ['First idle message.', 'Second idle message.', 'After completion started.'])
})

test('PiAcpSession: emits agent_thought_chunk for thinking_delta', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_delta', delta: 'thinking...' }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.equal(conn.updates[0]!.sessionId, 's1')
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'thinking...' }
  })
})

test('PiAcpSession: synchronizes session info and thinking configuration events without duplicate updates', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  proc.state = {
    isStreaming: false,
    thinkingLevel: 'high',
    model: { provider: 'test', id: 'model', reasoning: true }
  }

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'session_info_changed', name: 'Project session' })
  proc.emit({ type: 'session_info_changed', name: 'Project session' })
  proc.emit({ type: 'thinking_level_changed', level: 'high' })
  proc.emit({ type: 'thinking_level_changed', level: 'high' })
  await new Promise(r => setTimeout(r, 0))

  const infoUpdates = conn.updates
    .map(notification => notification.update)
    .filter(update => update.sessionUpdate === 'session_info_update')
  assert.equal(infoUpdates.length, 1)
  assert.equal(infoUpdates[0]?.title, 'Project session')
  assert.equal(typeof infoUpdates[0]?.updatedAt, 'string')

  const legacyModeUpdates = conn.updates
    .map(notification => notification.update)
    .filter(update => update.sessionUpdate === 'current_mode_update')
  assert.deepEqual(legacyModeUpdates, [], 'thinking levels are never published as legacy session modes')

  const configUpdates = conn.updates
    .map(notification => notification.update)
    .filter(update => update.sessionUpdate === 'config_option_update')
  assert.equal(configUpdates.length, 1)
  assert.deepEqual(
    configUpdates[0]?.configOptions.map(option => [option.id, option.currentValue]),
    [
      ['model', 'test/model'],
      ['thought_level', 'high']
    ]
  )

  proc.emit({ type: 'session_info_changed', name: undefined })
  proc.emit({ type: 'session_info_changed', name: undefined })
  proc.emit({ type: 'thinking_level_changed', level: 'high' })
  await new Promise(r => setTimeout(r, 0))

  const finalInfoUpdates = conn.updates
    .map(notification => notification.update)
    .filter(update => update.sessionUpdate === 'session_info_update')
  assert.equal(finalInfoUpdates.length, 2)
  assert.equal(finalInfoUpdates[1]?.title, null)
  assert.equal(
    conn.updates.filter(notification => notification.update.sessionUpdate === 'config_option_update').length,
    1
  )
})

test('PiAcpSession: coalesces thinking events produced by ACP configuration mutations', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  proc.state = {
    isStreaming: false,
    thinkingLevel: 'high',
    model: { provider: 'test', id: 'model', reasoning: true }
  }
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'thinking_level_changed', level: 'high' })
  await new Promise(r => setTimeout(r, 0))
  const initialConfigUpdate = conn.updates
    .map(notification => notification.update)
    .find(update => update.sessionUpdate === 'config_option_update')
  assert.ok(initialConfigUpdate)
  conn.updates.length = 0

  const lowConfigOptions = initialConfigUpdate.configOptions.map(option =>
    option.id === 'thought_level' && option.type === 'select' ? { ...option, currentValue: 'low' } : option
  )
  session.beginConfigurationMutation()
  proc.state = { ...proc.state, thinkingLevel: 'low' }
  proc.emit({ type: 'thinking_level_changed', level: 'low' })
  await session.sendSessionUpdate({
    sessionId: 's1',
    update: { sessionUpdate: 'config_option_update', configOptions: lowConfigOptions }
  })
  session.seedSessionConfiguration(lowConfigOptions)
  await session.endConfigurationMutation()

  assert.deepEqual(
    conn.updates.map(notification => notification.update.sessionUpdate),
    ['config_option_update']
  )
})

test('PiAcpSession: emits tool_call + tool_call_update + completes', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn),
    // This test locks in the negotiated terminal_output extension.
    supportsTerminalOutputMeta: true
  })

  proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'ls' } })
  proc.emit({
    type: 'tool_execution_update',
    toolCallId: 't1',
    partialResult: { content: [{ type: 'text', text: 'running' }] }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 't1',
    isError: false,
    result: { content: [{ type: 'text', text: 'done' }] }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 3)

  assert.equal(conn.updates[0]!.update.sessionUpdate, 'tool_call')
  assert.equal((conn.updates[0]!.update as any).toolCallId, 't1')
  assert.equal((conn.updates[0]!.update as any).title, 'ls')
  assert.equal((conn.updates[0]!.update as any).kind, 'execute')
  assert.equal((conn.updates[0]!.update as any).status, 'in_progress')
  assert.equal((conn.updates[0]!.update as any).locations, undefined)
  assert.deepEqual((conn.updates[0]!.update as any).content, [{ type: 'terminal', terminalId: 't1' }])
  assert.deepEqual((conn.updates[0]!.update as any)._meta, {
    terminal_info: { terminal_id: 't1', cwd: TEST_CWD }
  })
  assert.equal((conn.updates[0]!.update as any).rawInput, undefined)

  assert.equal(conn.updates[1]!.update.sessionUpdate, 'tool_call_update')
  assert.equal((conn.updates[1]!.update as any).toolCallId, 't1')
  assert.equal((conn.updates[1]!.update as any).status, undefined, 'unchanged status is omitted from tool_call_update')
  assert.equal((conn.updates[1]!.update as any).content, undefined)
  assert.deepEqual((conn.updates[1]!.update as any)._meta, {
    terminal_output: { terminal_id: 't1', data: 'running' }
  })
  assert.equal((conn.updates[1]!.update as any).rawOutput, undefined)

  assert.equal(conn.updates[2]!.update.sessionUpdate, 'tool_call_update')
  assert.equal((conn.updates[2]!.update as any).toolCallId, 't1')
  assert.equal((conn.updates[2]!.update as any).status, 'completed')
  assert.equal((conn.updates[2]!.update as any).content, undefined)
  assert.deepEqual((conn.updates[2]!.update as any)._meta, {
    terminal_output: { terminal_id: 't1', data: 'done' },
    terminal_exit: { terminal_id: 't1', exit_code: 0, signal: null }
  })
  assert.equal((conn.updates[2]!.update as any).rawOutput, undefined)
})

test('PiAcpSession: synthesizes starts before prompt-owned completion-only tool events', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    supportsTerminalOutputMeta: true
  })

  const prompt = session.prompt('run tools')
  proc.emit({ type: 'agent_start' })
  const readResult = { content: [{ type: 'text', text: 'file contents' }] }
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'missing-read-start',
    toolName: 'read',
    isError: false,
    result: readResult
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'missing-bash-start',
    toolName: 'bash',
    isError: false,
    result: { content: [{ type: 'text', text: 'done' }] }
  })
  proc.emit({ type: 'agent_settled' })

  assert.equal(await prompt, 'end_turn')
  await new Promise(r => setTimeout(r, 0))

  const updates = conn.updates
    .map(notification => notification.update)
    .filter(update => update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
  assert.deepEqual(updates, [
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'missing-read-start',
      name: 'read',
      title: 'read',
      kind: 'read',
      status: 'in_progress'
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'missing-read-start',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'file contents' } }],
      rawOutput: readResult
    },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'missing-bash-start',
      name: 'bash',
      title: 'bash',
      kind: 'execute',
      status: 'in_progress',
      content: [{ type: 'terminal', terminalId: 'missing-bash-start' }],
      _meta: { terminal_info: { terminal_id: 'missing-bash-start', cwd: TEST_CWD } }
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'missing-bash-start',
      status: 'completed',
      _meta: {
        terminal_output: { terminal_id: 'missing-bash-start', data: 'done' },
        terminal_exit: { terminal_id: 'missing-bash-start', exit_code: 0, signal: null }
      }
    }
  ])
})

test('PiAcpSession: synthesizes starts for progress-only tool events and keeps subagent partials hidden', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    supportsTerminalOutputMeta: true
  })

  const prompt = session.prompt('run tools')
  proc.emit({ type: 'agent_start' })
  proc.emit({
    type: 'tool_execution_update',
    toolCallId: 'missing-read-start',
    toolName: 'read',
    args: { path: 'notes.md' },
    partialResult: { content: [{ type: 'text', text: 'partial' }] }
  })
  proc.emit({
    type: 'tool_execution_update',
    toolCallId: 'missing-bash-start',
    toolName: 'bash',
    args: { command: 'ls' },
    partialResult: { content: [{ type: 'text', text: 'streaming' }] }
  })
  proc.emit({
    type: 'tool_execution_update',
    toolCallId: 'missing-subagent-start',
    toolName: 'subagent',
    args: { prompt: 'investigate' },
    partialResult: { content: [{ type: 'text', text: 'inner reasoning' }] }
  })
  proc.emit({ type: 'agent_settled' })

  assert.equal(await prompt, 'end_turn')
  await new Promise(r => setTimeout(r, 0))

  const updates = conn.updates
    .map(notification => notification.update)
    .filter(update => update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
  assert.deepEqual(updates, [
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'missing-read-start',
      name: 'read',
      title: 'read',
      kind: 'read',
      status: 'in_progress',
      rawInput: { path: 'notes.md' }
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'missing-read-start',
      content: [{ type: 'content', content: { type: 'text', text: 'partial' } }],
      rawOutput: { content: [{ type: 'text', text: 'partial' }] }
    },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'missing-bash-start',
      name: 'bash',
      title: 'ls',
      kind: 'execute',
      status: 'in_progress',
      content: [{ type: 'terminal', terminalId: 'missing-bash-start' }],
      _meta: { terminal_info: { terminal_id: 'missing-bash-start', cwd: TEST_CWD } }
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'missing-bash-start',
      _meta: { terminal_output: { terminal_id: 'missing-bash-start', data: 'streaming' } }
    },
    {
      // The subagent's own transcript stays hidden, but the card still exists.
      sessionUpdate: 'tool_call',
      toolCallId: 'missing-subagent-start',
      name: 'subagent',
      title: 'subagent',
      kind: 'other',
      status: 'in_progress',
      rawInput: { prompt: 'investigate' }
    },
    { sessionUpdate: 'tool_call_update', toolCallId: 'missing-read-start', status: 'failed' },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'missing-bash-start',
      status: 'failed',
      _meta: { terminal_exit: { terminal_id: 'missing-bash-start', exit_code: 1, signal: null } }
    },
    { sessionUpdate: 'tool_call_update', toolCallId: 'missing-subagent-start', status: 'failed' }
  ])
})

test('PiAcpSession: a duplicate tool_execution_end does not resurrect a completed tool call', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn)
  })

  const prompt = session.prompt('run tools')
  proc.emit({ type: 'agent_start' })
  const end = {
    type: 'tool_execution_end',
    toolCallId: 'call-1',
    toolName: 'read',
    isError: false,
    result: { content: [{ type: 'text', text: 'file contents' }] }
  }
  proc.emit({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'read', args: { path: 'notes.md' } })
  proc.emit(end)
  proc.emit(end)
  proc.emit({
    type: 'tool_execution_update',
    toolCallId: 'call-1',
    toolName: 'read',
    partialResult: { content: [{ type: 'text', text: 'late partial' }] }
  })
  proc.emit({ type: 'agent_settled' })

  assert.equal(await prompt, 'end_turn')
  await new Promise(r => setTimeout(r, 0))

  const kinds = conn.updates
    .map(notification => notification.update)
    .filter(update => update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
    .map(update => [update.sessionUpdate, (update as { status?: string }).status])
  assert.deepEqual(kinds, [
    ['tool_call', 'in_progress'],
    ['tool_call_update', 'completed']
  ])
})

test('PiAcpSession: bash output falls back to standard content without terminal_output negotiation', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'ls' } })
  proc.emit({
    type: 'tool_execution_update',
    toolCallId: 't1',
    partialResult: { content: [{ type: 'text', text: 'running' }] }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 't1',
    isError: false,
    result: { content: [{ type: 'text', text: 'running\ndone' }] }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 3)

  const start = conn.updates[0]!.update as any
  assert.equal(start.sessionUpdate, 'tool_call')
  assert.equal(start.kind, 'execute')
  assert.equal(start.content, undefined, 'no fabricated terminal reference for generic clients')
  assert.equal(start._meta, undefined)

  const progress = conn.updates[1]!.update as any
  assert.equal(progress.sessionUpdate, 'tool_call_update')
  assert.equal(progress.status, undefined, 'unchanged status is omitted from tool_call_update')
  assert.equal(progress._meta, undefined)
  assert.deepEqual(progress.content, [{ type: 'content', content: { type: 'text', text: '```console\nrunning\n```' } }])

  const end = conn.updates[2]!.update as any
  assert.equal(end.sessionUpdate, 'tool_call_update')
  assert.equal(end.status, 'completed')
  assert.equal(end._meta, undefined)
  assert.deepEqual(end.content, [
    { type: 'content', content: { type: 'text', text: '```console\nrunning\ndone\n```' } }
  ])
})

test('PiAcpSession: suppresses cumulative subagent progress snapshots but preserves start and completion', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const args = { agent: 'worker', task: 'Implement the fix' }
  proc.emit({ type: 'tool_execution_start', toolCallId: 'subagent-1', toolName: 'subagent', args })

  const messages: unknown[] = []
  for (let i = 0; i < 100; i += 1) {
    messages.push({ role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(64) }] })
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'subagent-1',
      partialResult: {
        content: [{ type: 'text', text: `(running ${i})` }],
        details: { mode: 'single', results: [{ messages: [...messages] }] }
      }
    })
  }

  const result = {
    content: [{ type: 'text', text: 'final report' }],
    details: { mode: 'single', results: [{ status: 'complete' }] }
  }
  proc.emit({ type: 'tool_execution_end', toolCallId: 'subagent-1', isError: false, result })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 2)
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'tool_call',
    toolCallId: 'subagent-1',
    name: 'subagent',
    title: 'subagent',
    kind: 'other',
    status: 'in_progress',
    rawInput: args
  })
  assert.deepEqual(conn.updates[1]!.update, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'subagent-1',
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'final report' } }],
    rawOutput: result
  })
})

test('PiAcpSession: suppresses streamed subagent argument deltas but preserves boundary input and status', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const toolCallId = 'subagent-stream'
  const finalInput = { agent: 'worker', task: 'A complete delegated task' }
  proc.emit({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'toolcall_start',
      toolCall: { id: toolCallId, name: 'subagent', partialArgs: '' }
    }
  })
  for (let i = 0; i < 50; i += 1) {
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_delta',
        toolCall: { id: toolCallId, name: 'subagent', partialArgs: `{"task":"${'x'.repeat(i)}` }
      }
    })
  }
  proc.emit({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'toolcall_end',
      toolCall: { id: toolCallId, name: 'subagent', arguments: finalInput }
    }
  })
  proc.emit({ type: 'tool_execution_start', toolCallId, toolName: 'subagent', args: finalInput })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId,
    isError: false,
    result: { content: [{ type: 'text', text: 'done' }] }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 4)
  assert.deepEqual(
    conn.updates.map(entry => [entry.update.sessionUpdate, (entry.update as any).status]),
    [
      ['tool_call', 'pending'],
      ['tool_call_update', undefined],
      ['tool_call_update', 'in_progress'],
      ['tool_call_update', 'completed']
    ]
  )
  assert.equal((conn.updates[0]!.update as any).rawInput, undefined)
  assert.deepEqual((conn.updates[1]!.update as any).rawInput, finalInput)
  assert.equal((conn.updates[2]!.update as any).rawInput, undefined, 'unchanged rawInput is omitted')
})

test('PiAcpSession: preserves tool-result image content in live tool_call_update', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'screenshot', args: {} })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 't1',
    isError: false,
    result: {
      content: [
        { type: 'text', text: 'captured' },
        { type: 'image', data: 'aWFtYXBuZw==', mimeType: 'image/png' }
      ]
    }
  })

  await new Promise(r => setTimeout(r, 0))

  const end = conn.updates.at(-1)!.update as any
  assert.equal(end.sessionUpdate, 'tool_call_update')
  assert.equal(end.status, 'completed')
  assert.deepEqual(end.content, [
    { type: 'content', content: { type: 'text', text: 'captured' } },
    { type: 'content', content: { type: 'image', data: 'aWFtYXBuZw==', mimeType: 'image/png' } }
  ])
})

test('PiAcpSession: preserves interleaved and image-only tool-result order in live updates', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'tool_execution_start', toolCallId: 't-mixed', toolName: 'screenshot', args: {} })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 't-mixed',
    isError: false,
    result: {
      content: [
        { type: 'image', data: 'aW1nMQ==', mimeType: 'image/png' },
        { type: 'text', text: 'between' },
        { type: 'image', data: 'aW1nMg==', mimeType: 'image/jpeg' }
      ]
    }
  })
  proc.emit({ type: 'tool_execution_start', toolCallId: 't-img-only', toolName: 'screenshot', args: {} })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 't-img-only',
    isError: false,
    result: { content: [{ type: 'image', data: 'b25seQ==', mimeType: 'image/png' }] }
  })

  await new Promise(r => setTimeout(r, 0))

  const updates = conn.updates.map(u => u.update as any)
  const mixed = updates.find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 't-mixed')
  assert.deepEqual(mixed.content, [
    { type: 'content', content: { type: 'image', data: 'aW1nMQ==', mimeType: 'image/png' } },
    { type: 'content', content: { type: 'text', text: 'between' } },
    { type: 'content', content: { type: 'image', data: 'aW1nMg==', mimeType: 'image/jpeg' } }
  ])

  const imageOnly = updates.find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 't-img-only')
  assert.deepEqual(
    imageOnly.content,
    [{ type: 'content', content: { type: 'image', data: 'b25seQ==', mimeType: 'image/png' } }],
    'an image-only result must not grow a JSON/base64 text block'
  )
})

test('PiAcpSession: emits custom-message image blocks in order during an active turn', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const prompt = session.prompt('test prompt')
  proc.emit({
    type: 'message_end',
    message: {
      role: 'custom',
      display: true,
      content: [
        { type: 'image', data: 'aW1nQQ==', mimeType: 'image/png' },
        { type: 'text', text: 'annotated' }
      ]
    }
  })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await prompt, 'end_turn')
  await new Promise(r => setTimeout(r, 0))

  const chunks = conn.updates
    .map(u => u.update as any)
    .filter(u => u.sessionUpdate === 'agent_message_chunk')
    .map(u => u.content)
  assert.deepEqual(chunks, [
    { type: 'image', data: 'aW1nQQ==', mimeType: 'image/png' },
    { type: 'text', text: 'annotated' }
  ])
})

test('PiAcpSession: flushes idle custom-message image blocks in order on the next prompt', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'message_end',
    message: {
      role: 'custom',
      display: true,
      content: [
        { type: 'text', text: 'result: ' },
        { type: 'image', data: 'aW1nQg==', mimeType: 'image/jpeg' }
      ]
    }
  })
  await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(
    conn.updates.map(u => (u.update as any).sessionUpdate).filter(kind => kind === 'agent_message_chunk'),
    [],
    'idle custom messages stay pending until a prompt turn'
  )

  const prompt = session.prompt('next prompt')
  proc.emit({ type: 'agent_settled' })
  assert.equal(await prompt, 'end_turn')
  await new Promise(r => setTimeout(r, 0))

  const chunks = conn.updates
    .map(u => u.update as any)
    .filter(u => u.sessionUpdate === 'agent_message_chunk')
    .map(u => u.content)
  assert.deepEqual(chunks, [
    { type: 'text', text: 'result: ' },
    { type: 'image', data: 'aW1nQg==', mimeType: 'image/jpeg' }
  ])
})

test('PiAcpSession: retains bash tool-result image blocks for generic clients', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'tool_execution_start', toolCallId: 'b1', toolName: 'bash', args: { command: 'render' } })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'b1',
    isError: false,
    result: {
      content: [{ type: 'image', data: 'YmFzaA==', mimeType: 'image/png' }],
      details: { stdout: 'rendered chart\n', exitCode: 0 }
    }
  })

  await new Promise(r => setTimeout(r, 0))

  const end = conn.updates.at(-1)!.update as any
  assert.equal(end.sessionUpdate, 'tool_call_update')
  assert.equal(end.status, 'completed')
  assert.equal(end._meta, undefined)
  assert.deepEqual(end.content, [
    { type: 'content', content: { type: 'text', text: '```console\nrendered chart\n```' } },
    { type: 'content', content: { type: 'image', data: 'YmFzaA==', mimeType: 'image/png' } }
  ])
})

test('PiAcpSession: retains bash tool-result image blocks alongside negotiated terminal metadata', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn),
    supportsTerminalOutputMeta: true
  })

  proc.emit({ type: 'tool_execution_start', toolCallId: 'b2', toolName: 'bash', args: { command: 'render' } })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'b2',
    isError: false,
    result: {
      content: [{ type: 'image', data: 'YmFzaA==', mimeType: 'image/png' }],
      details: { stdout: 'rendered chart\n', exitCode: 0 }
    }
  })

  await new Promise(r => setTimeout(r, 0))

  const end = conn.updates.at(-1)!.update as any
  assert.equal(end.sessionUpdate, 'tool_call_update')
  assert.equal(end.status, 'completed')
  assert.deepEqual(end._meta, {
    terminal_output: { terminal_id: 'b2', data: 'rendered chart\n' },
    terminal_exit: { terminal_id: 'b2', exit_code: 0, signal: null }
  })
  assert.deepEqual(end.content, [
    { type: 'terminal', terminalId: 'b2' },
    { type: 'content', content: { type: 'image', data: 'YmFzaA==', mimeType: 'image/png' } }
  ])
})

test('PiAcpSession: emits existing file locations for built-in and custom tools', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-file-location-'))
  mkdirSync(join(cwd, 'src', 'acp'), { recursive: true })
  writeFileSync(join(cwd, 'src', 'acp', 'session.ts'), 'export {}\n', 'utf8')
  const args = { path: 'src/acp/session.ts' }

  new PiAcpSession({
    sessionId: 's1',
    cwd,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'tool_execution_start', toolCallId: 'read', toolName: 'read', args })
  proc.emit({ type: 'tool_execution_start', toolCallId: 'custom', toolName: 'ctx_execute_file', args })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 2)
  assert.equal(conn.updates[0]!.update.sessionUpdate, 'tool_call')
  assert.deepEqual((conn.updates[0]!.update as any).locations, [{ path: join(cwd, 'src', 'acp', 'session.ts') }])
  assert.deepEqual((conn.updates[1]!.update as any).locations, [{ path: join(cwd, 'src', 'acp', 'session.ts') }])
})

test('PiAcpSession: omits directory tool locations', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-directory-location-'))

  new PiAcpSession({
    sessionId: 's1',
    cwd,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'ctx_index', args: { path: cwd } })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.equal((conn.updates[0]!.update as any).locations, undefined)
})

test('PiAcpSession: omits missing locations for non-write tools', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-missing-location-'))

  new PiAcpSession({
    sessionId: 's1',
    cwd,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 't1',
    toolName: 'read',
    args: { path: 'missing.txt' }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.equal((conn.updates[0]!.update as any).locations, undefined)
})

test(
  'PiAcpSession: follows symlinks only when they resolve to files',
  { skip: process.platform === 'win32' },
  async () => {
    const conn = new FakeAgentSideConnection()
    const proc = new FakePiRpcProcess()
    const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-symlink-location-'))
    const filePath = join(cwd, 'target.txt')
    const directoryPath = join(cwd, 'directory')
    const fileLink = join(cwd, 'file-link')
    const directoryLink = join(cwd, 'directory-link')
    const brokenLink = join(cwd, 'broken-link')

    writeFileSync(filePath, 'content', 'utf8')
    mkdirSync(directoryPath)
    symlinkSync(filePath, fileLink)
    symlinkSync(directoryPath, directoryLink)
    symlinkSync(join(cwd, 'missing-target'), brokenLink)

    new PiAcpSession({
      sessionId: 's1',
      cwd,
      proc: proc as any,
      conn: asAgentConn(conn)
    })

    proc.emit({ type: 'tool_execution_start', toolCallId: 'file', toolName: 'read', args: { path: fileLink } })
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'directory',
      toolName: 'read',
      args: { path: directoryLink }
    })
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'broken',
      toolName: 'read',
      args: { path: brokenLink }
    })

    await new Promise(r => setTimeout(r, 0))

    assert.equal(conn.updates.length, 3)
    assert.deepEqual((conn.updates[0]!.update as any).locations, [{ path: fileLink }])
    assert.equal((conn.updates[1]!.update as any).locations, undefined)
    assert.equal((conn.updates[2]!.update as any).locations, undefined)
  }
)

test('PiAcpSession: handles extension select via ACP permission request', async () => {
  const conn = new FakeAgentSideConnection()
  conn.nextPermissionResponse = { outcome: { outcome: 'selected', optionId: 'choice-1' } }
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'extension_ui_request',
    id: 'ui-1',
    method: 'select',
    title: 'Pick one',
    options: ['Alpha', 'Beta']
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.permissionRequests.length, 1)
  assert.deepEqual(conn.permissionRequests[0], {
    sessionId: 's1',
    toolCall: {
      toolCallId: 'pi-ui-ui-1',
      title: 'Pick one',
      kind: 'other',
      status: 'pending',
      rawInput: { method: 'select', title: 'Pick one', options: ['Alpha', 'Beta'] }
    },
    options: [
      { optionId: 'choice-0', name: 'Alpha', kind: 'allow_once' },
      { optionId: 'choice-1', name: 'Beta', kind: 'allow_once' }
    ]
  })
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'ui-1', value: 'Beta' }])
})

test('PiAcpSession: handles extension confirm via ACP permission request', async () => {
  const conn = new FakeAgentSideConnection()
  conn.nextPermissionResponse = { outcome: { outcome: 'selected', optionId: 'no' } }
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'extension_ui_request',
    id: 'ui-2',
    method: 'confirm',
    title: 'Clear session?',
    message: 'All messages will be lost.'
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.permissionRequests.length, 1)
  assert.deepEqual((conn.permissionRequests[0] as any).options, [
    { optionId: 'yes', name: 'Yes', kind: 'allow_once' },
    { optionId: 'no', name: 'No', kind: 'reject_once' }
  ])
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'ui-2', confirmed: false }])
})

test('PiAcpSession: sends cancelled response when ACP confirm is cancelled', async () => {
  const conn = new FakeAgentSideConnection()
  conn.nextPermissionResponse = { outcome: { outcome: 'cancelled' } }
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'extension_ui_request', id: 'ui-5', method: 'confirm', title: 'Continue?' })

  await new Promise(r => setTimeout(r, 0))

  assert.deepEqual(proc.extensionUiResponses, [{ id: 'ui-5', cancelled: true }])
})

test('PiAcpSession: cancels input and editor silently when elicitation was not negotiated', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'extension_ui_request', id: 'ui-3', method: 'input', title: 'Enter name' })
  proc.emit({ type: 'extension_ui_request', id: 'ui-4', method: 'editor', title: 'Edit text' })

  await new Promise(r => setTimeout(r, 0))

  assert.deepEqual(proc.extensionUiResponses, [
    { id: 'ui-3', cancelled: true },
    { id: 'ui-4', cancelled: true }
  ])
  assert.equal(conn.updates.length, 0)
})

test('PiAcpSession: emits agent_message_chunk for auto_retry_start with attempt/maxAttempts and rounded delay', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'auto_retry_start', attempt: 2, maxAttempts: 5, delayMs: 2400 })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Retrying (attempt 2/5, waiting 2s)...' }
  })
})

test('PiAcpSession: formats a positive sub-second auto_retry_start delay as waiting 1s', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 1 })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Retrying (attempt 1/3, waiting 1s)...' }
  })
})

test('PiAcpSession: falls back to a generic retry message when auto_retry_start fields are missing or malformed', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'auto_retry_start', attempt: 'oops', maxAttempts: null, delayMs: 'bad' } as any)

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Retrying...' }
  })
})

test('PiAcpSession: omits raw errorMessage content from surfaced auto_retry_start status text', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'auto_retry_start',
    attempt: 1,
    maxAttempts: 4,
    delayMs: 1500,
    errorMessage: 'provider overloaded: 529'
  } as any)

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.equal(conn.updates[0]!.update.sessionUpdate, 'agent_message_chunk')
  assert.equal((conn.updates[0]!.update as any).content.text, 'Retrying (attempt 1/4, waiting 2s)...')
  assert.equal((conn.updates[0]!.update as any).content.text.includes('provider overloaded'), false)
})

test('PiAcpSession: emits agent_message_chunk for auto_retry_end', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'auto_retry_end' } as any)

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.deepEqual(conn.updates[0]!.update, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Retry finished, resuming.' }
  })
})

test('PiAcpSession: preserves ordering when auto_retry_start is interleaved with text_delta events', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'before ' } })
  proc.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 2, delayMs: 2000 } as any)
  proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'after' } })

  await new Promise(r => setTimeout(r, 0))

  assert.deepEqual(
    conn.updates.map(u => u.update),
    [
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'before ' } },
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Retrying (attempt 1/2, waiting 2s)...' }
      },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after' } }
    ]
  )
})

test('PiAcpSession: emits missing write locations at stream boundaries but not deltas', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-streamed-location-'))
  const filePath = join(cwd, 'new.txt')
  const toolCall = {
    id: 't1',
    name: 'write',
    arguments: { path: filePath, content: 'hello' }
  }

  new PiAcpSession({
    sessionId: 's1',
    cwd,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'toolcall_start', toolCall: { id: toolCall.id, name: toolCall.name } }
  })
  proc.emit({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'toolcall_delta',
      toolCall: { id: toolCall.id, name: toolCall.name, arguments: { path: filePath, content: 'he' } }
    }
  })
  proc.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'toolcall_end', toolCall }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 3)
  assert.equal(conn.updates[0]!.update.sessionUpdate, 'tool_call')
  assert.equal((conn.updates[0]!.update as any).locations, undefined)
  assert.equal(conn.updates[1]!.update.sessionUpdate, 'tool_call_update')
  assert.equal((conn.updates[1]!.update as any).locations, undefined)
  assert.deepEqual((conn.updates[1]!.update as any).rawInput, { path: filePath, content: 'he' })
  assert.equal(conn.updates[2]!.update.sessionUpdate, 'tool_call_update')
  assert.deepEqual((conn.updates[2]!.update as any).locations, [{ path: filePath }])
})

test('PiAcpSession: emits edit tool line when oldText matches uniquely', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-lines-'))
  const filePath = join(cwd, 'a.txt')

  mkdirSync(cwd, { recursive: true })
  writeFileSync(filePath, 'one\ntwo\nneedle\nthree\n', 'utf8')

  new PiAcpSession({
    sessionId: 's1',
    cwd,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 't1',
    toolName: 'edit',
    args: { path: 'a.txt', oldText: 'needle' }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.equal(conn.updates[0]!.update.sessionUpdate, 'tool_call')
  assert.deepEqual((conn.updates[0]!.update as any).locations, [{ path: filePath, line: 3 }])
})

test('PiAcpSession: emits edit tool line from edits array when oldText matches uniquely', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-lines-edits-'))
  const filePath = join(cwd, 'a.txt')

  mkdirSync(cwd, { recursive: true })
  writeFileSync(filePath, 'one\ntwo\nneedle\nthree\n', 'utf8')

  new PiAcpSession({
    sessionId: 's1',
    cwd,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 't1',
    toolName: 'edit',
    args: { path: 'a.txt', edits: [{ oldText: 'needle', newText: 'replacement' }] }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.equal(conn.updates[0]!.update.sessionUpdate, 'tool_call')
  assert.deepEqual((conn.updates[0]!.update as any).locations, [{ path: filePath, line: 3 }])
})

test('PiAcpSession: emits edit tool line from stringified edits array', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-lines-edits-string-'))
  const filePath = join(cwd, 'a.txt')

  mkdirSync(cwd, { recursive: true })
  writeFileSync(filePath, 'one\ntwo\nneedle\nthree\n', 'utf8')

  new PiAcpSession({
    sessionId: 's1',
    cwd,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 't1',
    toolName: 'edit',
    args: { path: 'a.txt', edits: JSON.stringify([{ oldText: 'needle', newText: 'replacement' }]) }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.equal(conn.updates[0]!.update.sessionUpdate, 'tool_call')
  assert.deepEqual((conn.updates[0]!.update as any).locations, [{ path: filePath, line: 3 }])
})

test('PiAcpSession: omits edit tool line when oldText matches multiple times', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-lines-dup-'))
  const filePath = join(cwd, 'a.txt')

  mkdirSync(cwd, { recursive: true })
  writeFileSync(filePath, 'one\nneedle\ntwo\nneedle\n', 'utf8')

  new PiAcpSession({
    sessionId: 's1',
    cwd,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 't2',
    toolName: 'edit',
    args: { path: 'a.txt', oldText: 'needle' }
  })

  await new Promise(r => setTimeout(r, 0))

  assert.equal(conn.updates.length, 1)
  assert.equal(conn.updates[0]!.update.sessionUpdate, 'tool_call')
  assert.deepEqual((conn.updates[0]!.update as any).locations, [{ path: filePath }])
})

test('PiAcpSession: prompt resolves end_turn only at agent_settled, not agent_end', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const p = session.prompt('hello')
  let resolved = false
  void p.then(() => {
    resolved = true
  })

  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'turn_end' })
  proc.emit({ type: 'agent_end' })

  // `agent_end` is only a low-level run boundary; pi may continue with
  // retries/compaction/queued continuations. The ACP prompt must stay open.
  await new Promise(r => setTimeout(r, 0))
  assert.equal(resolved, false)

  proc.emit({ type: 'agent_settled' })
  const reason = await p
  assert.equal(reason, 'end_turn')
})

for (const source of ['stream', 'execution', 'orphan-progress', 'orphan-end'] as const) {
  for (const toolName of ['read', 'bash', 'tool', undefined]) {
    test(`PiAcpSession: ${source} first report carries only a known canonical name (${String(toolName)})`, async () => {
      const conn = new FakeAgentSideConnection()
      const proc = new FakePiRpcProcess()
      const session = new PiAcpSession({
        sessionId: 'name',
        cwd: TEST_CWD,
        proc: proc as unknown as PiRpcProcess,
        conn: asAgentConn(conn)
      })
      try {
        const args = { command: 'echo hello' }
        if (source === 'stream') {
          proc.emit({
            type: 'message_update',
            assistantMessageEvent: { type: 'toolcall_start', id: 'named', toolName }
          })
          proc.emit({
            type: 'message_update',
            assistantMessageEvent: { type: 'toolcall_delta', id: 'named', toolName, argumentsDelta: '{}' }
          })
        } else {
          proc.emit({
            type:
              source === 'execution'
                ? 'tool_execution_start'
                : source === 'orphan-progress'
                  ? 'tool_execution_update'
                  : 'tool_execution_end',
            toolCallId: 'named',
            toolName,
            args,
            result: {},
            partialResult: {}
          })
        }
        await new Promise<void>(resolve => setImmediate(resolve))
        const start = conn.updates[0]!.update
        assert.equal(start.sessionUpdate, 'tool_call')
        if (start.sessionUpdate !== 'tool_call') throw new Error('missing initial tool report')
        assert.equal(start.name, toolName)
        assert.equal(start.title, toolName === 'bash' && source !== 'stream' ? 'echo hello' : (toolName ?? 'tool'))
        assert.equal(Object.hasOwn(start, 'name'), toolName !== undefined, 'unknown fallback must not invent a name')
        for (const { update } of conn.updates.slice(1))
          assert.equal('name' in update, false, 'updates do not redefine identity')
      } finally {
        session.dispose()
      }
    })
  }
}

test('PiAcpSession: cancel flips stopReason to cancelled', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const p = session.prompt('hello')
  await session.cancel()
  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'turn_end' })
  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })
  const reason = await p

  assert.equal(proc.abortCount, 1)
  assert.equal(reason, 'cancelled')
})

test('PiAcpSession: queues concurrent prompt and starts it only after agent_settled', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const first = session.prompt('one')
  const second = session.prompt('two')

  assert.equal(proc.prompts.length, 1)
  assert.equal(proc.prompts[0]!.message, 'one')

  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'turn_end' })
  proc.emit({ type: 'agent_end' })

  // The queued prompt must NOT start at the low-level agent_end boundary.
  await new Promise(r => setTimeout(r, 0))
  assert.equal(proc.prompts.length, 1)

  proc.emit({ type: 'agent_settled' })

  const r1 = await first
  assert.equal(r1, 'end_turn')

  assert.equal(proc.prompts.length, 2)
  assert.equal(proc.prompts[1]!.message, 'two')

  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'turn_end' })
  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })

  const r2 = await second
  assert.equal(r2, 'end_turn')
})

test('PiAcpSession: cancel clears queued prompts', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const first = session.prompt('one')
  const second = session.prompt('two')

  assert.equal(proc.prompts.length, 1)

  await session.cancel()
  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'turn_end' })
  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })

  const r1 = await first
  const r2 = await second

  assert.equal(r1, 'cancelled')
  assert.equal(r2, 'cancelled')
})

test('PiAcpSession: forwards non-adapter slash commands to pi unchanged', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const p = session.prompt('/hello world')
  assert.equal(proc.prompts.length, 1)
  assert.equal(proc.prompts[0]!.message, '/hello world')

  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'turn_end' })
  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })

  const reason = await p
  assert.equal(reason, 'end_turn')
})

test('PiAcpSession: omits only zero-length assistant chunks including extension notifications', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({ sessionId: 'empty', cwd: TEST_CWD, proc: proc as any, conn: asAgentConn(conn) })
  for (const delta of ['', 'hello', ' \n']) {
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } })
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta } })
    proc.emit({ type: 'extension_ui_request', id: `notify-${delta.length}`, method: 'notify', message: delta })
  }
  const preserved: SessionUpdate[] = [
    { sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'aW1n', mimeType: 'image/png' } },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'real-tool', content: [], status: 'completed' },
    { sessionUpdate: 'session_info_update', title: null },
    { sessionUpdate: 'config_option_update', configOptions: [] }
  ]
  for (const update of preserved) await session.sendSessionUpdate({ sessionId: 'empty', update })
  assert.deepEqual(
    conn.updates.map(notification => notification.update),
    [
      ...['hello', ' \n'].flatMap(text => [
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
      ]),
      ...preserved
    ]
  )
  assert.deepEqual(proc.extensionUiResponses, [])
})

test('PiAcpSession: extension error before successful prompt acknowledgment stays visible and ordered without an agent run', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  proc.state = { isStreaming: false }
  proc.beforePromptAccepted = () => {
    const record = decodePiRecord({
      type: 'extension_error',
      extensionPath: 'command:deploy',
      event: 'command',
      error: 'deployment failed'
    })
    assert.ok(record)
    proc.emit(record)
  }
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn)
  })
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  const deliver = conn.sessionUpdate.bind(conn)
  conn.sessionUpdate = async msg => {
    if (msg.update.sessionUpdate === 'agent_message_chunk') await gate
    await deliver(msg)
  }
  let settled = false
  const prompt = session.prompt('/deploy').then(result => {
    settled = true
    return result
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false)
  release()
  assert.equal(await prompt, 'end_turn', 'uncorrelated diagnostics do not reject the prompt RPC')
  assert.ok(
    conn.updates.some(
      ({ update }) =>
        update.sessionUpdate === 'agent_message_chunk' &&
        update.content.type === 'text' &&
        /command:deploy, command.*deployment failed/.test(update.content.text)
    )
  )
  session.dispose()
})

test('PiAcpSession: autonomous extension errors are deferred context, not attributed to a parked command', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  proc.state = { isStreaming: false }
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: TEST_CWD,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn)
  })
  proc.emit({ type: 'agent_start' })
  const command = session.runCommand(async () => 'done')
  proc.emit({ type: 'extension_error', extensionPath: 'background.ts', event: 'agent_end', error: 'background failed' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(conn.updates.length, 0)
  await session.cancel()
  assert.equal(await command, null)
  assert.equal(
    conn.updates.some(({ update }) => update.sessionUpdate === 'agent_message_chunk'),
    false
  )
  proc.emit({ type: 'agent_settled' })
  assert.equal(await session.prompt('next'), 'end_turn')
  const diagnostics = conn.updates.filter(
    ({ update }) =>
      update.sessionUpdate === 'agent_message_chunk' &&
      update.content.type === 'text' &&
      update.content.text.includes('background failed')
  )
  assert.equal(diagnostics.length, 1)
  assert.match(JSON.stringify(diagnostics), /Deferred pi extension error/)
  session.dispose()
})

test('PiAcpSession: write re-emits locations on tool_execution_end only when creating a previously missing file', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-write-refresh-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))

  // 1. Streamed + executed write creating a new text file: re-emits locations on completion alongside diff.
  {
    const conn = new FakeAgentSideConnection()
    const proc = new FakePiRpcProcess()
    const filePath = join(cwd, 'created.txt')
    const args = { path: 'created.txt', content: 'hello\n' }
    const session = new PiAcpSession({
      sessionId: 's1',
      cwd,
      proc: proc as unknown as PiRpcProcess,
      conn: asAgentConn(conn)
    })

    proc.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_start', toolCall: { id: 'w1', name: 'write' } }
    })
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_end', toolCall: { id: 'w1', name: 'write', arguments: args } }
    })
    proc.emit({ type: 'tool_execution_start', toolCallId: 'w1', toolName: 'write', args })
    await new Promise(r => setTimeout(r, 0))

    const preCreateLocationUpdate = conn.updates.find(
      u => u.update.sessionUpdate === 'tool_call_update' && u.update.locations !== undefined
    )?.update
    assert.equal(preCreateLocationUpdate?.sessionUpdate, 'tool_call_update')
    assert.deepEqual(preCreateLocationUpdate.locations, [{ path: filePath }])

    writeFileSync(filePath, 'hello\n', 'utf8')
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'w1',
      toolName: 'write',
      result: { content: [{ type: 'text', text: 'wrote created.txt' }] },
      isError: false
    })
    await new Promise(r => setTimeout(r, 0))

    const updates = conn.updates.map(u => u.update)
    const endUpdate = updates.at(-1)
    assert.equal(endUpdate?.sessionUpdate, 'tool_call_update')
    assert.equal(endUpdate.status, 'completed')
    assert.deepEqual(endUpdate.locations, [{ path: filePath }])
    assert.deepEqual(endUpdate.content, [{ type: 'diff', path: filePath, oldText: null, newText: 'hello\n' }])
    session.dispose()
  }

  // 2. New binary file (fileSnapshot returns undefined so no diff): still re-emits locations on completion.
  {
    const conn = new FakeAgentSideConnection()
    const proc = new FakePiRpcProcess()
    const binPath = join(cwd, 'created.bin')
    const args = { path: 'created.bin', content: '' }
    const session = new PiAcpSession({
      sessionId: 's1',
      cwd,
      proc: proc as unknown as PiRpcProcess,
      conn: asAgentConn(conn)
    })

    proc.emit({ type: 'tool_execution_start', toolCallId: 'w2', toolName: 'write', args })
    await new Promise(r => setTimeout(r, 0))

    const startUpdate = conn.updates.at(-1)?.update
    assert.equal(startUpdate?.sessionUpdate, 'tool_call')
    assert.deepEqual(startUpdate.locations, [{ path: binPath }])

    writeFileSync(binPath, Buffer.from([0x00, 0x01, 0x02, 0xff]))
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'w2',
      toolName: 'write',
      result: { content: [{ type: 'text', text: 'wrote created.bin' }] },
      isError: false
    })
    await new Promise(r => setTimeout(r, 0))

    const endUpdate = conn.updates.at(-1)?.update
    assert.equal(endUpdate?.sessionUpdate, 'tool_call_update')
    assert.equal(endUpdate.status, 'completed')
    assert.deepEqual(endUpdate.locations, [{ path: binPath }])
    session.dispose()
  }

  // 3. Error on write (isError: true): does NOT re-emit locations even if file exists on disk.
  {
    const conn = new FakeAgentSideConnection()
    const proc = new FakePiRpcProcess()
    const errPath = join(cwd, 'errored.txt')
    const args = { path: 'errored.txt', content: 'partial' }
    const session = new PiAcpSession({
      sessionId: 's1',
      cwd,
      proc: proc as unknown as PiRpcProcess,
      conn: asAgentConn(conn)
    })

    proc.emit({ type: 'tool_execution_start', toolCallId: 'w3', toolName: 'write', args })
    writeFileSync(errPath, 'partial', 'utf8')
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'w3',
      toolName: 'write',
      result: { content: [{ type: 'text', text: 'write failed' }] },
      isError: true
    })
    await new Promise(r => setTimeout(r, 0))

    const endUpdate = conn.updates.at(-1)?.update
    assert.equal(endUpdate?.sessionUpdate, 'tool_call_update')
    assert.equal(endUpdate.status, 'failed')
    assert.equal(endUpdate.locations, undefined)
    session.dispose()
  }

  // 4. Overwriting an already-existing file: does NOT re-emit unchanged locations.
  {
    const conn = new FakeAgentSideConnection()
    const proc = new FakePiRpcProcess()
    const existingPath = join(cwd, 'existing.txt')
    writeFileSync(existingPath, 'before\n', 'utf8')
    const args = { path: 'existing.txt', content: 'after\n' }
    const session = new PiAcpSession({
      sessionId: 's1',
      cwd,
      proc: proc as unknown as PiRpcProcess,
      conn: asAgentConn(conn)
    })

    proc.emit({ type: 'tool_execution_start', toolCallId: 'w4', toolName: 'write', args })
    writeFileSync(existingPath, 'after\n', 'utf8')
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'w4',
      toolName: 'write',
      result: { content: [{ type: 'text', text: 'overwrote existing.txt' }] },
      isError: false
    })
    await new Promise(r => setTimeout(r, 0))

    const endUpdate = conn.updates.at(-1)?.update
    assert.equal(endUpdate?.sessionUpdate, 'tool_call_update')
    assert.equal(endUpdate.status, 'completed')
    assert.equal(endUpdate.locations, undefined)
    session.dispose()
  }

  // 5. Missing file still absent after write completes: does NOT re-emit locations.
  {
    const conn = new FakeAgentSideConnection()
    const proc = new FakePiRpcProcess()
    const args = { path: 'never-created.txt', content: 'nope' }
    const session = new PiAcpSession({
      sessionId: 's1',
      cwd,
      proc: proc as unknown as PiRpcProcess,
      conn: asAgentConn(conn)
    })

    proc.emit({ type: 'tool_execution_start', toolCallId: 'w5', toolName: 'write', args })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'w5',
      toolName: 'write',
      result: { content: [{ type: 'text', text: 'noop' }] },
      isError: false
    })
    await new Promise(r => setTimeout(r, 0))

    const endUpdate = conn.updates.at(-1)?.update
    assert.equal(endUpdate?.sessionUpdate, 'tool_call_update')
    assert.equal(endUpdate.status, 'completed')
    assert.equal(endUpdate.locations, undefined)
    session.dispose()
  }

  // 6. Unavailable pre-snapshot (pre-existing binary file): does NOT re-emit locations on completion.
  {
    const conn = new FakeAgentSideConnection()
    const proc = new FakePiRpcProcess()
    const existingBinPath = join(cwd, 'existing.bin')
    writeFileSync(existingBinPath, Buffer.from([0x00, 0x01, 0x02]))
    const args = { path: 'existing.bin', content: 'text' }
    const session = new PiAcpSession({
      sessionId: 's1',
      cwd,
      proc: proc as unknown as PiRpcProcess,
      conn: asAgentConn(conn)
    })

    proc.emit({ type: 'tool_execution_start', toolCallId: 'w6', toolName: 'write', args })
    writeFileSync(existingBinPath, 'text', 'utf8')
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'w6',
      toolName: 'write',
      result: { content: [{ type: 'text', text: 'overwrote existing.bin' }] },
      isError: false
    })
    await new Promise(r => setTimeout(r, 0))

    const startUpdate = conn.updates[0]?.update
    assert.equal(startUpdate?.sessionUpdate, 'tool_call')
    assert.deepEqual(startUpdate.locations, [{ path: existingBinPath }])

    const endUpdate = conn.updates.at(-1)?.update
    assert.equal(endUpdate?.sessionUpdate, 'tool_call_update')
    assert.equal(endUpdate.status, 'completed')
    assert.equal(endUpdate.locations, undefined)
    session.dispose()
  }

  // 7. Missing path becomes a directory at completion: does NOT re-emit locations.
  {
    const conn = new FakeAgentSideConnection()
    const proc = new FakePiRpcProcess()
    const dirPath = join(cwd, 'became-dir')
    const args = { path: 'became-dir', content: 'nope' }
    const session = new PiAcpSession({
      sessionId: 's1',
      cwd,
      proc: proc as unknown as PiRpcProcess,
      conn: asAgentConn(conn)
    })

    proc.emit({ type: 'tool_execution_start', toolCallId: 'w7', toolName: 'write', args })
    mkdirSync(dirPath)
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'w7',
      toolName: 'write',
      result: { content: [{ type: 'text', text: 'done' }] },
      isError: false
    })
    await new Promise(r => setTimeout(r, 0))

    const endUpdate = conn.updates.at(-1)?.update
    assert.equal(endUpdate?.sessionUpdate, 'tool_call_update')
    assert.equal(endUpdate.status, 'completed')
    assert.equal(endUpdate.locations, undefined)
    session.dispose()
  }
})

test('PiAcpSession: read emits offset as 1-based location line on streamed, executed, and synthesized tool calls', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-read-offset-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const filePath = join(cwd, 'guide.md')
  writeFileSync(filePath, 'l1\nl2\nl3\nl4\n', 'utf8')

  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn)
  })

  // Streamed read call
  proc.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'toolcall_start', toolCall: { id: 'r-stream', name: 'read' } }
  })
  proc.emit({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'toolcall_end',
      toolCall: { id: 'r-stream', name: 'read', arguments: { path: 'guide.md', offset: 3, limit: 2 } }
    }
  })

  // Direct execution-start read call
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'r-exec',
    toolName: 'read',
    args: { path: 'guide.md', offset: 4 }
  })

  // Synthesized starts via orphan tool_execution_update and tool_execution_end
  proc.emit({
    type: 'tool_execution_update',
    toolCallId: 'r-orphan-update',
    toolName: 'read',
    args: { path: 'guide.md', offset: 2 },
    partialResult: { content: [{ type: 'text', text: 'l2\n' }] }
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'r-orphan-end',
    toolName: 'read',
    args: { path: 'guide.md', offset: 3 },
    result: { content: [{ type: 'text', text: 'l3\n' }] },
    isError: false
  })
  await new Promise(r => setTimeout(r, 0))

  const streamedEnd = conn.updates.find(
    u => u.update.sessionUpdate === 'tool_call_update' && u.update.toolCallId === 'r-stream'
  )?.update
  assert.equal(streamedEnd?.sessionUpdate, 'tool_call_update')
  assert.deepEqual(streamedEnd.locations, [{ path: filePath, line: 3 }])

  const execStart = conn.updates.find(
    u => u.update.sessionUpdate === 'tool_call' && u.update.toolCallId === 'r-exec'
  )?.update
  assert.equal(execStart?.sessionUpdate, 'tool_call')
  assert.deepEqual(execStart.locations, [{ path: filePath, line: 4 }])

  const orphanUpdateStart = conn.updates.find(
    u => u.update.sessionUpdate === 'tool_call' && u.update.toolCallId === 'r-orphan-update'
  )?.update
  assert.equal(orphanUpdateStart?.sessionUpdate, 'tool_call')
  assert.deepEqual(orphanUpdateStart.locations, [{ path: filePath, line: 2 }])

  const orphanEndStart = conn.updates.find(
    u => u.update.sessionUpdate === 'tool_call' && u.update.toolCallId === 'r-orphan-end'
  )?.update
  assert.equal(orphanEndStart?.sessionUpdate, 'tool_call')
  assert.deepEqual(orphanEndStart.locations, [{ path: filePath, line: 3 }])
  session.dispose()
})

test('PiAcpSession: resolves ~/ and file:// paths for read locations and edit snapshots/diffs', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pi-acp-home-loc-'))
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-cwd-loc-'))
  const savedHome = process.env.HOME
  const savedUserProfile = process.env.USERPROFILE
  process.env.HOME = home
  process.env.USERPROFILE = home
  t.after(() => {
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    if (savedUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedUserProfile
    rmSync(home, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  })

  const homeFile = join(home, 'notes.txt')
  writeFileSync(homeFile, 'alpha\nbeta\ngamma\n', 'utf8')
  const urlFile = join(cwd, 'target file.txt')
  writeFileSync(urlFile, 'line1\nold-value\nline3\n', 'utf8')
  const fileUrl = pathToFileURL(urlFile).href

  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn)
  })

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'r-tilde',
    toolName: 'read',
    args: { path: '~/notes.txt', offset: 2 }
  })

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'e-url',
    toolName: 'edit',
    args: { path: fileUrl, oldText: 'old-value', newText: 'new-value' }
  })
  writeFileSync(urlFile, 'line1\nnew-value\nline3\n', 'utf8')
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 'e-url',
    toolName: 'edit',
    result: { content: [{ type: 'text', text: 'edited' }] },
    isError: false
  })
  await new Promise(r => setTimeout(r, 0))

  const readUpdate = conn.updates.find(
    u => u.update.sessionUpdate === 'tool_call' && u.update.toolCallId === 'r-tilde'
  )?.update
  assert.equal(readUpdate?.sessionUpdate, 'tool_call')
  assert.deepEqual(readUpdate.locations, [{ path: homeFile, line: 2 }])

  const editStart = conn.updates.find(
    u => u.update.sessionUpdate === 'tool_call' && u.update.toolCallId === 'e-url'
  )?.update
  assert.equal(editStart?.sessionUpdate, 'tool_call')
  assert.deepEqual(editStart.locations, [{ path: urlFile, line: 2 }])

  const editEnd = conn.updates.find(
    u => u.update.sessionUpdate === 'tool_call_update' && u.update.toolCallId === 'e-url'
  )?.update
  assert.equal(editEnd?.sessionUpdate, 'tool_call_update')
  assert.deepEqual(editEnd.content, [
    {
      type: 'diff',
      path: urlFile,
      oldText: 'line1\nold-value\nline3\n',
      newText: 'line1\nnew-value\nline3\n'
    }
  ])
  session.dispose()
})
