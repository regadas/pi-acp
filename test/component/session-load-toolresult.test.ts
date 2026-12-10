import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PiAcpAgent } from '../../src/acp/agent.js'
import {
  FakeAgentSideConnection,
  FakePiRpcProcess,
  FakeSessionStore,
  asAgentConn,
  stubPiSpawn
} from '../helpers/fakes.js'
import { PiAcpSession } from '../../src/acp/session.js'
import { replaySessionHistory } from '../../src/acp/history-replay.js'
import type { PiRpcProcess } from '../../src/pi-rpc/process.js'

// Isolated workspace: repository-local .pi settings/commands must not leak in.
const TEST_CWD = mkdtempSync(join(tmpdir(), 'pi-acp-load-toolresult-cwd-'))
after(() => rmSync(TEST_CWD, { recursive: true, force: true }))

function makeStore() {
  return new FakeSessionStore({
    sessionId: 's1',
    cwd: TEST_CWD,
    sessionFile: '/tmp/s.jsonl',
    updatedAt: new Date().toISOString()
  }).asSessionStore()
}

test('replaySessionHistory reports canonical first names for assistant, orphan and shell records without inventing unknown names', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const messages = [
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'read', name: 'read', arguments: {} },
        { type: 'toolCall', id: 'bash', name: 'bash', arguments: { command: 'echo hello' } },
        { type: 'toolCall', id: 'unknown', arguments: {} },
        { type: 'toolCall', id: 'literal-tool', name: 'tool', arguments: {} }
      ]
    },
    { role: 'toolResult', toolCallId: 'orphan-read', toolName: 'read', content: [] },
    { role: 'toolResult', toolCallId: 'orphan-bash', toolName: 'bash', args: { command: 'pwd' }, content: [] },
    { role: 'toolResult', toolCallId: 'orphan-unknown', content: [] },
    { role: 'bashExecution', command: 'ls', output: '', exitCode: 0 }
  ]
  proc.entrySnapshot = {
    entries: messages.map((message, i) => ({
      type: 'message',
      id: `e${i}`,
      parentId: i ? `e${i - 1}` : null,
      message
    })),
    leafId: 'e4'
  }
  const session = new PiAcpSession({
    sessionId: 'replay',
    cwd: TEST_CWD,
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn)
  })
  try {
    await replaySessionHistory({
      session,
      cwd: TEST_CWD,
      supportsTerminalOutputMeta: false,
      assertActive() {},
      sendUpdate: update => session.sendSessionUpdate(update)
    })
    const starts = conn.updates.map(n => n.update).filter(u => u.sessionUpdate === 'tool_call')
    assert.deepEqual(
      starts.map(u => [u.toolCallId, u.name, u.title]),
      [
        ['read', 'read', 'read'],
        ['bash', 'bash', 'echo hello'],
        ['unknown', undefined, 'tool'],
        ['literal-tool', 'tool', 'tool'],
        ['orphan-read', 'read', 'read'],
        ['orphan-bash', 'bash', 'pwd'],
        ['orphan-unknown', undefined, 'tool'],
        ['pi-bash-e4', 'bash', 'ls']
      ]
    )
    assert.ok(starts.filter(u => u.toolCallId.includes('unknown')).every(u => !Object.hasOwn(u, 'name')))
    assert.ok(
      conn.updates
        .filter(n => n.update.sessionUpdate === 'tool_call_update')
        .every(n => !Object.hasOwn(n.update, 'name'))
    )
  } finally {
    session.dispose()
  }
})

const bashResultSnapshot = {
  entries: [
    {
      type: 'message',
      id: 'e1',
      parentId: null,
      timestamp: '2026-02-11T00:00:01.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'call_1',
        toolName: 'bash',
        args: { command: 'echo hello' },
        content: [{ type: 'text', text: 'hello from bash' }],
        isError: false
      }
    }
  ],
  leafId: 'e1'
}

function mockSpawn(snapshot: { entries: unknown[]; leafId: string | null }) {
  return async () => {
    const proc = new FakePiRpcProcess()
    proc.terminateOnDispose = true
    proc.entrySnapshot = snapshot
    proc.getAvailableModels = async () => ({ models: [] })
    // Restore validation requires pi to report the requested session.
    proc.state = { thinkingLevel: 'medium', sessionId: 's1', sessionFile: '/tmp/s.jsonl' }
    return proc
  }
}

for (const name of ['generic-client', 'zed', undefined]) {
  test(`PiAcpAgent: loadSession replays negotiated terminal metadata regardless of client name ${name ?? '(absent)'}`, async t => {
    stubPiSpawn(t, mockSpawn(bashResultSnapshot))

    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn), makeStore())

    await agent.initialize({
      protocolVersion: 1,
      ...(name ? { clientInfo: { name, version: '1' } } : {}),
      clientCapabilities: { _meta: { terminal_output: true } }
    })
    const loaded = await agent.loadSession({ sessionId: 's1', cwd: TEST_CWD, mcpServers: [] })
    assert.deepEqual(loaded._meta, { piAcp: { startupInfo: null } })

    const updates = conn.updates.map(u => u.update)

    const toolCall = updates.find(u => u.sessionUpdate === 'tool_call')
    assert.ok(toolCall)
    assert.equal(toolCall.name, 'bash')
    assert.equal(toolCall.toolCallId, 'call_1')
    assert.equal(toolCall.title, 'echo hello')
    assert.equal(toolCall.kind, 'execute')
    assert.equal(toolCall.status, 'in_progress')
    assert.deepEqual(toolCall.content, [{ type: 'terminal', terminalId: 'call_1' }])
    assert.deepEqual(toolCall._meta, { terminal_info: { terminal_id: 'call_1', cwd: TEST_CWD } })
    assert.equal(toolCall.rawOutput, undefined)

    const toolCallUpdate = updates.find(u => u?.sessionUpdate === 'tool_call_update')
    assert.ok(toolCallUpdate)
    assert.equal(toolCallUpdate.toolCallId, 'call_1')
    assert.equal(toolCallUpdate.status, 'completed')
    assert.deepEqual(toolCallUpdate._meta, {
      terminal_output: { terminal_id: 'call_1', data: 'hello from bash' },
      terminal_exit: { terminal_id: 'call_1', exit_code: 0, signal: null }
    })
    assert.equal(toolCallUpdate.rawOutput, undefined)
  })

  test(`PiAcpAgent: loadSession uses standard content without negotiation regardless of client name ${name ?? '(absent)'}`, async t => {
    stubPiSpawn(t, mockSpawn(bashResultSnapshot))

    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn), makeStore())

    await agent.initialize({
      protocolVersion: 1,
      ...(name ? { clientInfo: { name, version: '1' } } : {}),
      clientCapabilities: {}
    })
    await agent.loadSession({ sessionId: 's1', cwd: TEST_CWD, mcpServers: [] })

    const updates = conn.updates.map(u => (u as any).update)

    const toolCall = updates.find(u => u?.sessionUpdate === 'tool_call')
    assert.ok(toolCall)
    assert.equal(toolCall.kind, 'execute')
    assert.equal(toolCall.status, 'in_progress')
    assert.equal(toolCall.content, undefined, 'no fabricated terminal reference for generic clients')
    assert.equal(toolCall._meta, undefined)

    const toolCallUpdate = updates.find(u => u?.sessionUpdate === 'tool_call_update')
    assert.ok(toolCallUpdate)
    assert.equal(toolCallUpdate.status, 'completed')
    assert.equal(toolCallUpdate._meta, undefined, 'no terminal_* metadata for generic clients')
    assert.deepEqual(toolCallUpdate.content, [
      { type: 'content', content: { type: 'text', text: '```console\nhello from bash\n```' } }
    ])
  })
}

const bashImageResultSnapshot = {
  entries: [
    {
      type: 'message',
      id: 'e1',
      parentId: null,
      timestamp: '2026-02-11T00:00:01.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'call_img',
        toolName: 'bash',
        args: { command: 'render' },
        content: [{ type: 'image', data: 'YmFzaA==', mimeType: 'image/png' }],
        details: { stdout: 'rendered chart\n', exitCode: 0 },
        isError: false
      }
    }
  ],
  leafId: 'e1'
}

test('PiAcpAgent: loadSession retains bash image blocks alongside negotiated terminal metadata', async t => {
  stubPiSpawn(t, mockSpawn(bashImageResultSnapshot))

  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn), makeStore())

  await agent.initialize({
    protocolVersion: 1,
    clientCapabilities: { _meta: { terminal_output: true } }
  } as any)
  await agent.loadSession({ sessionId: 's1', cwd: TEST_CWD, mcpServers: [] })

  const updates = conn.updates.map(u => (u as any).update)
  const end = updates.find(u => u?.sessionUpdate === 'tool_call_update' && u.toolCallId === 'call_img')
  assert.ok(end)
  assert.equal(end.status, 'completed')
  assert.deepEqual(end._meta, {
    terminal_output: { terminal_id: 'call_img', data: 'rendered chart\n' },
    terminal_exit: { terminal_id: 'call_img', exit_code: 0, signal: null }
  })
  assert.deepEqual(end.content, [
    { type: 'terminal', terminalId: 'call_img' },
    { type: 'content', content: { type: 'image', data: 'YmFzaA==', mimeType: 'image/png' } }
  ])
})

test('PiAcpAgent: loadSession retains bash image blocks as standard content for generic clients', async t => {
  stubPiSpawn(t, mockSpawn(bashImageResultSnapshot))

  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn), makeStore())

  await agent.initialize({ protocolVersion: 1, clientCapabilities: {} } as any)
  await agent.loadSession({ sessionId: 's1', cwd: TEST_CWD, mcpServers: [] })

  const updates = conn.updates.map(u => (u as any).update)
  const end = updates.find(u => u?.sessionUpdate === 'tool_call_update' && u.toolCallId === 'call_img')
  assert.ok(end)
  assert.equal(end.status, 'completed')
  assert.equal(end._meta, undefined)
  assert.deepEqual(end.content, [
    { type: 'content', content: { type: 'text', text: '```console\nrendered chart\n```' } },
    { type: 'content', content: { type: 'image', data: 'YmFzaA==', mimeType: 'image/png' } }
  ])
})

test('PiAcpAgent: loadSession keeps failed replayed tools monotonic (never completed then failed)', async t => {
  const failedSnapshot = {
    entries: [
      {
        type: 'message',
        id: 'e1',
        parentId: null,
        timestamp: '2026-02-11T00:00:01.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'call_err',
          toolName: 'read',
          content: [{ type: 'text', text: 'no such file' }],
          isError: true
        }
      }
    ],
    leafId: 'e1'
  }

  stubPiSpawn(t, mockSpawn(failedSnapshot))

  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn), makeStore())

  await agent.initialize({ protocolVersion: 1, clientCapabilities: {} } as any)
  await agent.loadSession({ sessionId: 's1', cwd: TEST_CWD, mcpServers: [] })

  const statuses = conn.updates
    .map(u => (u as any).update)
    .filter(u => u?.toolCallId === 'call_err')
    .map(u => u.status)
  assert.deepEqual(statuses, ['in_progress', 'failed'])
})
