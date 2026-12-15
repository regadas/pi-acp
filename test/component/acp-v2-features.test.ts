import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import {
  FakePiRpcProcess,
  FakeSessionStore,
  connectV2,
  createTempDir,
  fakeState,
  initializeV2,
  stubPiSpawn,
  waitFor,
  withStubbedSpawn,
  withTempStore,
  withTimeout
} from '../helpers/v2-harness.js'

// A pi-subagents `subagent-async` widget snapshot event, the same wire shape
// the v1 unit suite drives (see test/unit/subagent-updates.test.ts).
const SUBAGENT_WIDGET_PREFIX = 'PI_SUBAGENT_ASYNC_JSON:'
let subagentWidgetId = 0
const subagentWidget = (runs: unknown[]) => ({
  type: 'extension_ui_request',
  id: `subagent-widget-${subagentWidgetId++}`,
  method: 'setWidget',
  widgetKey: 'subagent-async',
  widgetLines: [
    `${SUBAGENT_WIDGET_PREFIX}${JSON.stringify({
      kind: 'pi-subagents.async-status-snapshot',
      version: 1,
      generatedAt: 1,
      omitted: { runs: runs.length, children: 0, byteLimitExceeded: false },
      runs
    })}`
  ]
})
const subagentNode = (spec: { id: string; label?: string; state?: string }) => ({
  kind: 'subagent',
  state: 'running',
  label: spec.label ?? spec.id,
  ...spec
})

// The fields of a v2 subagent_update the stable v2 union models as an
// unknown variant; reading them needs the field cast this suite uses elsewhere.
type SubagentUpdateFields = {
  sessionId?: string
  title?: string
  description?: string
  state?: { state: string; stopReason?: string }
}

test('v2 announces pi-subagents children as baseline subagent sessions', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-subagents', sessionFile))
  const { conn, updates, received } = connectV2()
  try {
    // No client capability is negotiated: v2 subagents are baseline, so the
    // v2 initialize opts the engine in on its own.
    await initializeV2(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: cwd })

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-subagents',
      prompt: [{ type: 'text', text: 'run the crew' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')
    proc.emit({ type: 'agent_start' })

    // Before the first snapshot, nothing subagent-related is on the wire.
    await waitFor(() => received('state_update').length > 0, 'running snapshot')
    assert.equal(received('subagent_update').length, 0, 'no subagent_update before the first snapshot')
    assert.equal(received('session_message').length, 0, 'no session_message before the first snapshot')

    // First snapshot: three running children.
    proc.emit(
      subagentWidget([
        subagentNode({ id: 'run-1', label: 'Research' }),
        subagentNode({ id: 'run-2', label: 'Review' }),
        subagentNode({ id: 'run-3', label: 'Draft' })
      ])
    )
    await waitFor(() => received('subagent_update').length === 3, 'three child announcements')
    await waitFor(() => received('session_message').length === 3, 'three session_messages')

    // v2-shaped announcements: the engine's fields pass through unchanged.
    assert.deepEqual(received('subagent_update')[0]!.update, {
      sessionUpdate: 'subagent_update',
      sessionId: 'run-1',
      title: 'Research',
      description: 'subagent',
      capabilities: {},
      state: { state: 'running' },
      _meta: {
        piSubagents: { kind: 'subagent', parentId: null, omitted: { runs: 3, children: 0, byteLimitExceeded: false } }
      }
    })

    // The announcements ride the immediate parent session (the notification's
    // sessionId), never the child's own id a regression would route them by.
    const messages = received('session_message')
    for (const notification of [...received('subagent_update'), ...messages]) {
      assert.equal(notification.sessionId, 'v2-subagents', 'announcements ride the parent session')
    }

    // Exactly one session_message per child, each following its announcement.
    assert.equal(messages.length, 3, 'exactly one session_message per child')
    for (const child of ['run-1', 'run-2', 'run-3']) {
      const message = messages.find(m => (m.update as { recipientSessionId?: string }).recipientSessionId === child)
      assert.ok(message, `session_message for ${child}`)
      const announcement = updates.findIndex(
        update =>
          update.update.sessionUpdate === 'subagent_update' &&
          (update.update as SubagentUpdateFields).sessionId === child
      )
      assert.ok(announcement >= 0, `${child} was announced`)
      assert.ok(updates.indexOf(message!) > announcement, `${child}: the announcement precedes its session_message`)
      assert.equal((message!.update as { senderSessionId?: string }).senderSessionId, 'v2-subagents')
      assert.deepEqual((message!.update as { content?: unknown[] }).content, [
        { type: 'text', text: child === 'run-1' ? 'Research' : child === 'run-2' ? 'Review' : 'Draft' }
      ])
    }
    const messageIds = messages.map(message => (message.update as { messageId: string }).messageId)
    assert.equal(new Set(messageIds).size, 3, 'message ids are unique')

    // Second snapshot: run-1 completes, run-3 disappears, run-2 keeps running.
    proc.emit(
      subagentWidget([
        subagentNode({ id: 'run-1', label: 'Research', state: 'complete' }),
        subagentNode({ id: 'run-2', label: 'Review' })
      ])
    )
    const stateOf = (child: string): { state: string; stopReason?: string } | undefined => {
      const last = received('subagent_update')
        .filter(update => (update.update as SubagentUpdateFields).sessionId === child)
        .at(-1)
      return (last?.update as SubagentUpdateFields | undefined)?.state
    }
    await waitFor(() => stateOf('run-1')?.state === 'idle', 'run-1 idle')
    assert.equal(stateOf('run-1')?.stopReason, 'end_turn', 'running → complete maps to idle/end_turn')
    await waitFor(() => stateOf('run-3')?.state === 'unknown', "run-3's disappearance unknown")
    assert.deepEqual(stateOf('run-3'), { state: 'unknown' }, 'the disappearance unknowns, never idles')

    // Settling the turn flushes the still-running child to unknown.
    proc.emit({ type: 'agent_settled' })
    const response = await withTimeout(prompt, 'prompt')
    assert.equal(typeof response.messageId, 'string')
    await waitFor(() => stateOf('run-2')?.state === 'unknown', 'settle flush unknowns the running child')
    // The engine drains its update queue (the child flush included) before
    // resolving the turn, and the v2 idle snapshot follows that resolution:
    // the running child's unknown precedes the parent's terminal idle.
    const flushedUnknown = received('subagent_update').find(
      notification =>
        (notification.update as SubagentUpdateFields).sessionId === 'run-2' &&
        (notification.update as SubagentUpdateFields).state?.state === 'unknown'
    )
    assert.ok(flushedUnknown, 'run-2 was flushed to unknown')
    const terminalIdle = received('state_update')
      .filter(notification => (notification.update as { state?: string }).state === 'idle')
      .at(-1)
    assert.ok(terminalIdle, 'the turn reported its terminal idle')
    assert.ok(
      updates.indexOf(flushedUnknown) < updates.indexOf(terminalIdle),
      "the running child's unknown precedes the parent's terminal idle"
    )
    assert.equal(
      (
        received('subagent_update')
          .filter(update => (update.update as SubagentUpdateFields).sessionId === 'run-1')
          .at(-1)!.update as SubagentUpdateFields
      ).state?.state,
      'idle',
      'the completed child keeps its idle state'
    )
    assert.equal(received('session_message').length, 3, 'no second session_message within the turn')
  } finally {
    conn.close()
  }
})

test('v2 streamed messages stay whole across subagent announcements', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-stream', sessionFile))
  const { conn, updates, received } = connectV2()
  try {
    await initializeV2(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: cwd })

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-stream',
      prompt: [{ type: 'text', text: 'stream across snapshots' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')
    proc.emit({ type: 'agent_start' })

    // One streamed message interrupted by a child's announcement: snapshots
    // re-emit while async children are live, and they must not split it.
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hello ' } })
    proc.emit(subagentWidget([subagentNode({ id: 'run-1', label: 'Research' })]))
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'world' } })
    proc.emit({ type: 'agent_settled' })

    const response = await withTimeout(prompt, 'prompt')
    assert.equal(typeof response.messageId, 'string')
    await waitFor(() => received('agent_message_chunk').length === 2, 'both text chunks')
    await waitFor(() => received('session_message').length === 1, 'the child announcement message')

    const chunks = received('agent_message_chunk')
    const chunkIds = chunks.map(chunk => (chunk.update as { messageId: string }).messageId)
    assert.equal(
      chunkIds[0],
      chunkIds[1],
      'both chunks share one messageId: the announcements did not split the message'
    )
    assert.deepEqual(
      chunks.map(chunk => (chunk.update as { content: { type: string; text: string } }).content),
      [
        { type: 'text', text: 'hello ' },
        { type: 'text', text: 'world' }
      ]
    )

    // Both subagent updates passed through on the wire, between the chunks.
    // (A second subagent_update — the settle flush's unknown — follows the
    // turn; the announcement is the first.)
    const announcement = received('subagent_update')[0]!
    const message = received('session_message')[0]!
    assert.equal((announcement.update as SubagentUpdateFields).sessionId, 'run-1')
    assert.equal((message.update as { recipientSessionId?: string }).recipientSessionId, 'run-1')
    assert.ok(
      updates.indexOf(chunks[0]!) < updates.indexOf(announcement) &&
        updates.indexOf(announcement) < updates.indexOf(message) &&
        updates.indexOf(message) < updates.indexOf(chunks[1]!),
      'the announcement interleaves the two chunks of one message'
    )
  } finally {
    conn.close()
  }
})

test('v2 set_config_option maps id values and rejects boolean values for select options', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-sess-config', sessionFile))
  proc.availableThinkingLevels = ['low', 'medium', 'high']
  const { conn, received } = connectV2()
  try {
    await initializeV2(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: cwd })

    const response = await withTimeout(
      conn.agent.request(v2.methods.agent.session.setConfigOption, {
        sessionId: 'v2-sess-config',
        configId: 'model',
        type: 'id',
        value: 'test/model'
      }),
      'set_config_option'
    )
    assert.deepEqual(proc.models, [{ provider: 'test', modelId: 'model' }])
    assert.equal(response.configOptions.find(option => option.configId === 'model')?.currentValue, 'test/model')
    await waitFor(() => received('config_option_update').length > 0, 'config_option_update')
    const update = received('config_option_update')[0]!.update as {
      configOptions: Array<{ configId: string }>
    }
    assert.ok(update.configOptions.some(option => option.configId === 'model'))

    // Select options like `model` still reject boolean values.
    await assert.rejects(
      () =>
        withTimeout(
          conn.agent.request(v2.methods.agent.session.setConfigOption, {
            sessionId: 'v2-sess-config',
            configId: 'model',
            type: 'boolean',
            value: true
          }),
          'boolean config value'
        ),
      (err: unknown) => {
        const error = err as { code?: number; message?: string }
        assert.equal(error.code, -32602)
        assert.match(String(error.message), /Expected string value for config option/)
        return true
      }
    )
  } finally {
    conn.close()
  }
})

test('v2 session/new bridges valid mcpServers and rejects invalid ones with -32602', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-sess-mcp', sessionFile))
  const { conn } = connectV2()
  try {
    await initializeV2(conn)
    await assert.rejects(
      () =>
        withTimeout(
          conn.agent.request(v2.methods.agent.session.new, {
            cwd: cwd,
            mcpServers: [{ type: 'stdio', name: 'bad name!', command: '/usr/bin/mcp', args: [] }]
          }),
          'invalid mcp session/new'
        ),
      (err: unknown) => (err as { code?: number }).code === -32602
    )
    assert.equal(proc.prompts.length, 0, 'no pi work may start for a rejected request')

    const created = await withTimeout(
      conn.agent.request(v2.methods.agent.session.new, {
        cwd: cwd,
        mcpServers: [{ type: 'stdio', name: 'github', command: '/usr/bin/github-mcp-server', args: [] }]
      }),
      'valid mcp session/new'
    )
    assert.equal(created.sessionId, 'v2-sess-mcp')
  } finally {
    conn.close()
  }
})

test('v2 edit tool updates translate the structured diff with a git patch', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-diff', sessionFile))
  const workspace = createTempDir(t, 'pi-acp-v2-diff-')
  const editedFile = join(workspace, 'file.txt')
  writeFileSync(editedFile, 'old line\n')
  const { conn, received } = connectV2()
  try {
    await initializeV2(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: cwd })

    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 't-edit',
      toolName: 'edit',
      args: { path: editedFile, edits: [{ oldText: 'old line', newText: 'new line' }] }
    })
    writeFileSync(editedFile, 'new line\n')
    proc.emit({ type: 'tool_execution_end', toolCallId: 't-edit', toolName: 'edit', result: 'edited', isError: false })

    await waitFor(
      () => received('tool_call_update').some(update => (update.update as { status?: string }).status === 'completed'),
      'completed edit tool call'
    )
    const completed = received('tool_call_update').find(
      update => (update.update as { status?: string }).status === 'completed'
    )
    const content = (completed!.update as { content?: unknown[] }).content
    assert.ok(content?.length, 'diff content preserved')
    const diff = content![0] as {
      type: string
      changes: Array<{ operation: string; path: string; fileType?: string }>
      patch?: { format: string; text: string }
    }
    assert.equal(diff.type, 'diff')
    assert.deepEqual(diff.changes, [{ operation: 'modify', path: editedFile, fileType: 'text' }])
    assert.equal(diff.patch?.format, 'git_patch')
    assert.match(diff.patch?.text ?? '', /^diff --git /m)
    assert.match(diff.patch?.text ?? '', /-old line/)
    assert.match(diff.patch?.text ?? '', /\+new line/)
    // The translated content is valid per the installed v2 schema guard.
    assert.ok(v2.ToolCallContent.isDiff(diff as v2.ToolCallContent))
  } finally {
    conn.close()
  }
})

test('v2 write tool completion refreshes locations for newly created files alongside git_patch diff', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-write-refresh', sessionFile))
  const workspace = createTempDir(t, 'pi-acp-v2-write-')
  const createdFile = join(workspace, 'created.txt')
  const { conn, received } = connectV2()
  try {
    await initializeV2(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd })

    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 't-write',
      toolName: 'write',
      args: { path: createdFile, content: 'fresh\n' }
    })
    await waitFor(
      () =>
        received('tool_call_update').some(update => (update.update as { status?: string }).status === 'in_progress'),
      'in_progress write tool call'
    )
    const started = received('tool_call_update').find(
      update => (update.update as { status?: string }).status === 'in_progress'
    )
    assert.deepEqual((started!.update as { locations?: unknown }).locations, [{ path: createdFile }])

    writeFileSync(createdFile, 'fresh\n')
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 't-write',
      toolName: 'write',
      result: 'wrote',
      isError: false
    })

    await waitFor(
      () => received('tool_call_update').some(update => (update.update as { status?: string }).status === 'completed'),
      'completed write tool call'
    )
    const completed = received('tool_call_update').find(
      update => (update.update as { status?: string }).status === 'completed'
    )
    assert.deepEqual((completed!.update as { locations?: unknown }).locations, [{ path: createdFile }])
    const content = (completed!.update as { content?: unknown[] }).content
    assert.ok(content?.length, 'diff content preserved')
    const diff = content![0] as {
      type: string
      changes: Array<{ operation: string; path: string; fileType?: string }>
    }
    assert.equal(diff.type, 'diff')
    assert.deepEqual(diff.changes, [{ operation: 'add', path: createdFile, fileType: 'text' }])
    assert.ok(v2.ToolCallContent.isDiff(diff as v2.ToolCallContent))
  } finally {
    conn.close()
  }
})

test('v2 session/set_title and strictly read-only session/status', async t => {
  const { agentDir, cwd } = withTempStore(t)
  const sessionsDir = join(agentDir, 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  const sessionFile = join(sessionsDir, 'v2-title-status.jsonl')
  writeFileSync(
    sessionFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'v2-ts-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: cwd
    }) + '\n'
  )

  let spawnCalls = 0
  const proc = new FakePiRpcProcess()
  proc.state = fakeState('v2-ts-1', sessionFile)
  proc.terminateOnDispose = true
  stubPiSpawn(t, async () => {
    spawnCalls += 1
    return proc
  })

  const { conn, received } = connectV2()
  try {
    await initializeV2(conn)

    // Unknown session: both set_title and status return -32002 without spawning.
    await assert.rejects(
      () =>
        withTimeout(conn.agent.request(v2.methods.agent.session.status, { sessionId: 'missing-id' }), 'status unknown'),
      (err: unknown) => (err as { code?: number }).code === -32002
    )
    await assert.rejects(
      () =>
        withTimeout(
          conn.agent.request(v2.methods.agent.session.setTitle, { sessionId: 'missing-id', title: 'Nope' }),
          'set_title unknown'
        ),
      (err: unknown) => (err as { code?: number }).code === -32002
    )
    assert.equal(spawnCalls, 0)

    // Saved on-disk session: status returns { status: 'saved' } (no state, no spawn).
    const savedStatus = await withTimeout(
      conn.agent.request(v2.methods.agent.session.status, { sessionId: 'v2-ts-1' }),
      'status saved'
    )
    assert.deepEqual(savedStatus, { status: 'saved' })
    assert.equal(spawnCalls, 0, 'session/status must never spawn pi')

    // Stored session rename via set_title persists without spawning and appears in session/list.
    const storedRename = await withTimeout(
      conn.agent.request(v2.methods.agent.session.setTitle, { sessionId: 'v2-ts-1', title: '  Stored Title  ' }),
      'set_title stored'
    )
    assert.deepEqual(storedRename, { title: 'Stored Title' })
    assert.equal(spawnCalls, 0, 'renaming a saved session must not spawn pi')
    const listed = await withTimeout(conn.agent.request(v2.methods.agent.session.list, { cwd: cwd }), 'list')
    assert.equal(listed.sessions.find(s => s.sessionId === 'v2-ts-1')?.title, 'Stored Title')

    // Invalid empty title returns -32602.
    await assert.rejects(
      () =>
        withTimeout(
          conn.agent.request(v2.methods.agent.session.setTitle, { sessionId: 'v2-ts-1', title: '   ' }),
          'set_title blank'
        ),
      (err: unknown) => (err as { code?: number }).code === -32602
    )

    // Open session (idle): status reports open + idle.
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: cwd }), 'session/new')
    const openIdle = await withTimeout(
      conn.agent.request(v2.methods.agent.session.status, { sessionId: 'v2-ts-1' }),
      'status open idle'
    )
    assert.deepEqual(openIdle, { status: 'open', state: { state: 'idle' } })

    // Live rename emits session_info_update and updates title.
    const liveRename = await withTimeout(
      conn.agent.request(v2.methods.agent.session.setTitle, { sessionId: 'v2-ts-1', title: 'Live Title' }),
      'set_title live'
    )
    assert.deepEqual(liveRename, { title: 'Live Title' })
    await waitFor(
      () => received('session_info_update').some(u => (u.update as { title?: string }).title === 'Live Title'),
      'session_info_update for live rename'
    )

    // Open session (running): status reports open + running while prompt is in flight.
    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-ts-1',
      prompt: [{ type: 'text', text: 'working' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatched')
    const openRunning = await withTimeout(
      conn.agent.request(v2.methods.agent.session.status, { sessionId: 'v2-ts-1' }),
      'status open running'
    )
    assert.deepEqual(openRunning, { status: 'open', state: { state: 'running' } })

    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(prompt, 'prompt settle')

    const backToIdle = await withTimeout(
      conn.agent.request(v2.methods.agent.session.status, { sessionId: 'v2-ts-1' }),
      'status back to idle'
    )
    assert.deepEqual(backToIdle, { status: 'open', state: { state: 'idle' } })

    await withTimeout(conn.agent.request(v2.methods.agent.session.close, { sessionId: 'v2-ts-1' }), 'close')
    const afterClose = await withTimeout(
      conn.agent.request(v2.methods.agent.session.status, { sessionId: 'v2-ts-1' }),
      'status after close'
    )
    assert.deepEqual(afterClose, { status: 'saved' })
  } finally {
    conn.close()
  }
})

test('v2 availableCommands: setup responses return pi + builtin commands without duplicate immediate update, and healthy getCommands errors fall back to builtins', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-cmds-1', sessionFile))
  ;(proc as unknown as { getCommands: () => Promise<unknown> }).getCommands = async () => ({
    commands: [{ name: 'initial-cmd', description: 'Initial command', source: 'prompt', location: 'project' }]
  })

  const { conn, received } = connectV2(
    undefined,
    new FakeSessionStore({
      sessionId: 'v2-cmds-1',
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })
  )
  try {
    await initializeV2(conn)

    const created = await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: cwd }), 'session/new')
    assert.ok(created.availableCommands?.some(cmd => cmd.type === 'command' && cmd.name === 'initial-cmd'))
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(received('available_commands_update').length, 0, 'no duplicate immediate notification on session/new')

    // When the session is still healthy and open, a non-fatal getCommands failure falls back to builtins.
    ;(proc as unknown as { getCommands: () => Promise<unknown> }).getCommands = async () => {
      throw new Error('unsupported command')
    }
    const resumed = await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, { sessionId: 'v2-cmds-1', cwd: cwd }),
      'session/resume'
    )
    assert.ok(resumed.availableCommands?.some(cmd => cmd.type === 'command' && cmd.name === 'compact'))
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(
      received('available_commands_update').length,
      0,
      'no duplicate immediate notification on session/resume'
    )
  } finally {
    conn.close()
  }
})

test('v2 bash display terminals: live streaming, CRLF, truncation replacement, images, exitStatus, and replay replacement', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-bash-1', sessionFile))
  proc.terminateOnDispose = true
  const { conn, updates, received } = connectV2(
    undefined,
    new FakeSessionStore({
      sessionId: 'v2-bash-1',
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })
  )

  try {
    await initializeV2(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: cwd }), 'session/new')

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-bash-1',
      prompt: [{ type: 'text', text: 'run bash' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')
    proc.emit({ type: 'agent_start' })

    // Live bash: initial terminal_update precedes tool_call_update, chunks stream CRLF base64,
    // truncation gap falls back to authoritative terminal_update.output, and images attach cleanly.
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'b1',
      toolName: 'bash',
      args: { command: 'printf "a\\r\\nb\\r\\n"' }
    })
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'b1',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: 'a\r\n' }] }
    })
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'b1',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: 'a\r\nb\r\n' }] }
    })
    // Simulate a truncation gap (window jumped past previous lines).
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'b1',
      toolName: 'bash',
      partialResult: {
        content: [{ type: 'text', text: 'line50\r\nline51' }],
        details: {
          truncation: {
            truncated: true,
            totalLines: 51,
            totalBytes: 5000,
            outputLines: 2,
            content: 'line50\r\nline51'
          }
        }
      }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'b1',
      toolName: 'bash',
      result: {
        content: [
          { type: 'text', text: 'line50\r\nline51\n[truncated]' },
          { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }
        ],
        details: {
          exitCode: 0,
          truncation: {
            truncated: true,
            totalLines: 51,
            totalBytes: 5000,
            outputLines: 2,
            content: 'line50\r\nline51'
          }
        }
      },
      isError: false
    })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(prompt, 'bash prompt')

    const termUpdates = received('terminal_update').map(u => u.update as v2.TerminalUpdate)
    const termChunks = received('terminal_output_chunk').map(u => u.update as v2.TerminalOutputChunk)
    const toolUpdates = received('tool_call_update').map(u => u.update as v2.ToolCallUpdate)

    // Initial terminal_update precedes the first tool_call_update referencing b1.
    const firstTermIdx = updates.findIndex(u => u.update.sessionUpdate === 'terminal_update')
    const firstToolIdx = updates.findIndex(u => u.update.sessionUpdate === 'tool_call_update')
    assert.ok(firstTermIdx >= 0 && firstToolIdx > firstTermIdx, 'initial terminal_update precedes tool_call_update')

    assert.equal(termUpdates[0]?.capabilities, undefined, 'capabilities.cancel must not be advertised')
    assert.deepEqual(termUpdates[0], {
      sessionUpdate: 'terminal_update',
      terminalId: 'b1',
      command: 'printf "a\\r\\nb\\r\\n"',
      cwd: cwd
    })

    // Clean incremental chunks preserve CRLF verbatim.
    assert.deepEqual(
      termChunks.map(c => Buffer.from(c.data, 'base64').toString('utf8')),
      ['a\r\n', 'b\r\n', '\n[truncated]']
    )

    // Truncation gap emitted an authoritative replacement terminal_update.output.
    const replacement = termUpdates.find(u => u.output != null)
    assert.ok(replacement, 'truncation gap falls back to authoritative terminal_update.output')
    assert.equal(Buffer.from(replacement!.output!.data, 'base64').toString('utf8'), 'line50\r\nline51')

    // Completion emitted exitStatus without leaking v1 _meta.
    const exited = termUpdates.find(u => u.exitStatus != null)
    assert.deepEqual(exited?.exitStatus, { exitCode: 0 })
    assert.ok(
      toolUpdates.every(u => u._meta == null),
      'v1 _meta.terminal_* never leaks onto v2 tool_call_update'
    )

    // Initial tool_call carries terminal reference; final tool_call_update preserves image without duplicating text.
    assert.deepEqual(toolUpdates[0]?.content, [{ type: 'terminal', terminalId: 'b1' }])
    const finalTool = toolUpdates.at(-1)
    assert.equal(finalTool?.status, 'completed')
    assert.deepEqual(finalTool?.content, [
      { type: 'terminal', terminalId: 'b1' },
      { type: 'content', content: { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' } }
    ])

    // Replay of bash history emits authoritative terminal_update (no terminal_output_chunk).
    updates.length = 0
    proc.entrySnapshot = {
      entries: [
        {
          id: 'e1',
          parentId: null,
          timestamp: '',
          type: 'message',
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'rb1', name: 'bash', arguments: { command: 'echo replay' } }]
          }
        },
        {
          id: 'e2',
          parentId: 'e1',
          timestamp: '',
          type: 'message',
          message: {
            role: 'toolResult',
            toolCallId: 'rb1',
            toolName: 'bash',
            content: [{ type: 'text', text: 'replayed\r\n' }],
            details: { exitCode: 0 },
            isError: false
          }
        }
      ],
      leafId: 'e2'
    }
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 'v2-bash-1',
        cwd: cwd,
        replayFrom: { type: 'start' }
      }),
      'replay bash'
    )
    assert.equal(received('terminal_output_chunk').length, 0, 'replay never emits terminal_output_chunk')
    const replayedTerms = received('terminal_update').map(u => u.update as v2.TerminalUpdate)
    assert.equal(replayedTerms.length, 2)
    assert.deepEqual(replayedTerms[0], {
      sessionUpdate: 'terminal_update',
      terminalId: 'rb1',
      command: 'echo replay',
      cwd: cwd
    })
    assert.deepEqual(replayedTerms[1], {
      sessionUpdate: 'terminal_update',
      terminalId: 'rb1',
      output: { data: Buffer.from('replayed\r\n', 'utf8').toString('base64') },
      exitStatus: { exitCode: 0 }
    })
    assert.equal(received('replay_complete').length, 1)
  } finally {
    conn.close()
  }
})

test('v2 subagent cwd passthrough and ToolCallContent::Session on subagent tool completion', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-sub-links', sessionFile))
  const { conn, received } = connectV2()
  try {
    await initializeV2(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: cwd }), 'session/new')

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-sub-links',
      prompt: [{ type: 'text', text: 'delegate' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')
    proc.emit({ type: 'agent_start' })
    proc.emit(
      subagentWidget([
        { ...subagentNode({ id: 'child-abs', label: 'Worker' }), cwd: cwd },
        { ...subagentNode({ id: 'child-rel', label: 'Rel' }), cwd: 'relative/dir' }
      ])
    )
    proc.emit({ type: 'tool_execution_start', toolCallId: 'sub-call-1', toolName: 'subagent', args: { task: 'work' } })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'sub-call-1',
      toolName: 'subagent',
      result: {
        content: [{ type: 'text', text: 'Dispatched worker' }],
        details: { asyncId: 'child-abs' }
      },
      isError: false
    })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(prompt, 'prompt settle')

    const subUpdates = received('subagent_update').map(u => u.update as v2.SubagentUpdate)
    assert.equal(subUpdates.find(u => u.sessionId === 'child-abs' && u.title === 'Worker')?.cwd, cwd)
    assert.equal('cwd' in (subUpdates.find(u => u.sessionId === 'child-rel' && u.title === 'Rel') ?? {}), false)

    const toolEnd = received('tool_call_update')
      .map(u => u.update as v2.ToolCallUpdate)
      .find(u => u.toolCallId === 'sub-call-1' && u.status === 'completed')
    assert.deepEqual(toolEnd?.content, [
      { type: 'content', content: { type: 'text', text: 'Dispatched worker' } },
      { type: 'session', sessionId: 'child-abs' }
    ])
  } finally {
    conn.close()
  }
})

test('v2 bash display terminals: aborted live bash and unclosed replayed bash emit empty exitStatus and failed status without v1 terminal_exit meta', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  // 1. Live v2 bash tool call interrupted by process termination (terminalizeToolCalls).
  {
    const sessionId = 'v2-bash-abort-live'
    const proc = withStubbedSpawn(t, fakeState(sessionId, sessionFile))
    proc.terminateOnDispose = true
    const { conn, received } = connectV2()
    try {
      await initializeV2(conn)
      await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: cwd }), 'session/new')

      const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: 'run long bash' }]
      })
      await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')
      proc.emit({ type: 'agent_start' })
      proc.emit({
        type: 'tool_execution_start',
        toolCallId: 'b-abort',
        toolName: 'bash',
        args: { command: 'sleep 60' }
      })
      await waitFor(
        () => received('tool_call_update').some(u => (u.update as v2.ToolCallUpdate).toolCallId === 'b-abort'),
        'live bash tool_call_update emitted'
      )

      proc.emitTermination({ reason: 'exit', code: 137, signal: 'SIGKILL', expected: false })
      const response = await withTimeout(prompt, 'terminated bash prompt')
      assert.equal(typeof response.messageId, 'string')
      await waitFor(
        () =>
          received('state_update').some(u => (u.update as { state?: string; stopReason?: string }).state === 'idle'),
        'terminated turn reported idle error state'
      )

      const terms = received('terminal_update').map(u => u.update as v2.TerminalUpdate)
      const exitTerm = terms.find(t => t.terminalId === 'b-abort' && t.exitStatus !== undefined)
      assert.deepEqual(exitTerm, {
        sessionUpdate: 'terminal_update',
        terminalId: 'b-abort',
        exitStatus: {}
      })

      const toolUpdates = received('tool_call_update')
        .map(u => u.update as v2.ToolCallUpdate & { _meta?: Record<string, unknown> })
        .filter(u => u.toolCallId === 'b-abort')
      const failedUpdate = toolUpdates.find(u => u.status === 'failed')
      assert.ok(failedUpdate, 'aborted live bash must emit tool_call_update with status failed')
      for (const update of toolUpdates) {
        assert.equal(update._meta?.terminal_exit, undefined, 'v2 live bash must not emit v1 _meta.terminal_exit')
      }
    } finally {
      conn.close()
    }
  }

  // 2. Unclosed bash toolCall at the end of replayed v2 history (openToolCalls).
  {
    const sessionId = 'v2-bash-unclosed-replay'
    const proc = withStubbedSpawn(t, fakeState(sessionId, sessionFile))
    proc.terminateOnDispose = true
    proc.entrySnapshot = {
      entries: [
        {
          id: 'e1',
          parentId: null,
          timestamp: '',
          type: 'message',
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'rb-open', name: 'bash', arguments: { command: 'sleep 60' } }]
          }
        }
      ],
      leafId: 'e1'
    }

    const { conn, updates, received } = connectV2(
      undefined,
      new FakeSessionStore({
        sessionId,
        cwd: cwd,
        sessionFile: sessionFile,
        updatedAt: new Date().toISOString()
      })
    )
    try {
      await initializeV2(conn)
      await withTimeout(
        conn.agent.request(v2.methods.agent.session.resume, {
          sessionId,
          cwd: cwd,
          replayFrom: { type: 'start' }
        }),
        'replay unclosed bash'
      )

      const terms = received('terminal_update').map(u => u.update as v2.TerminalUpdate)
      const exitTerm = terms.find(t => t.terminalId === 'rb-open' && t.exitStatus !== undefined)
      assert.deepEqual(exitTerm, {
        sessionUpdate: 'terminal_update',
        terminalId: 'rb-open',
        exitStatus: {}
      })

      const toolUpdates = received('tool_call_update')
        .map(u => u.update as v2.ToolCallUpdate & { _meta?: Record<string, unknown> })
        .filter(u => u.toolCallId === 'rb-open')
      const failedUpdate = toolUpdates.find(u => u.status === 'failed')
      assert.ok(failedUpdate, 'unclosed replayed bash must emit tool_call_update with status failed')
      assert.deepEqual(failedUpdate.content, [
        { type: 'terminal', terminalId: 'rb-open' },
        {
          type: 'content',
          content: {
            type: 'text',
            text: 'No result was recorded for this tool call; the session ended before it completed.'
          }
        }
      ])
      for (const update of toolUpdates) {
        assert.equal(update._meta?.terminal_exit, undefined, 'v2 replayed bash must not emit v1 _meta.terminal_exit')
      }

      const exitIdx = updates.findIndex(
        u =>
          u.update.sessionUpdate === 'terminal_update' &&
          (u.update as v2.TerminalUpdate).terminalId === 'rb-open' &&
          (u.update as v2.TerminalUpdate).exitStatus !== undefined
      )
      const failedIdx = updates.findIndex(
        u =>
          u.update.sessionUpdate === 'tool_call_update' &&
          (u.update as v2.ToolCallUpdate).toolCallId === 'rb-open' &&
          (u.update as v2.ToolCallUpdate).status === 'failed'
      )
      const completeIdx = updates.findIndex(u => u.update.sessionUpdate === 'replay_complete')
      assert.ok(exitIdx >= 0 && failedIdx > exitIdx && completeIdx > failedIdx)
    } finally {
      conn.close()
    }
  }
})

test('v2 bash display terminals: unnamed toolcall_start later revealed as bash still emits initial terminal_update, terminal content, output, and exitStatus', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const sessionId = 'v2-bash-unnamed-start'
  const proc = withStubbedSpawn(t, fakeState(sessionId, sessionFile))
  proc.terminateOnDispose = true
  const { conn, updates, received } = connectV2()
  try {
    await initializeV2(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: cwd }), 'session/new')

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'run unnamed bash' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')

    proc.emit({ type: 'agent_start' })
    // Unnamed toolcall_start with id only (no toolName yet): marks currentToolCalls as 'pending' without bashToolCallIds.
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_start',
        contentIndex: 0,
        id: 'b-unnamed'
      }
    })
    // Later toolcall_end reveals toolName: 'bash' and command arguments.
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 0,
        id: 'b-unnamed',
        toolName: 'bash',
        toolCall: {
          id: 'b-unnamed',
          name: 'bash',
          arguments: { command: 'echo hi' }
        }
      }
    })
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'b-unnamed',
      toolName: 'bash',
      args: { command: 'echo hi' }
    })
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'b-unnamed',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: 'hi\n' }] }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'b-unnamed',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'hi\n' }], details: { exitCode: 0 } },
      isError: false
    })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(prompt, 'unnamed bash prompt')

    const termUpdates = received('terminal_update')
      .map(u => u.update as v2.TerminalUpdate)
      .filter(u => u.terminalId === 'b-unnamed')
    assert.deepEqual(termUpdates[0], {
      sessionUpdate: 'terminal_update',
      terminalId: 'b-unnamed',
      command: 'echo hi',
      cwd: cwd
    })

    const toolUpdates = received('tool_call_update')
      .map(u => u.update as v2.ToolCallUpdate & { _meta?: Record<string, unknown> })
      .filter(u => u.toolCallId === 'b-unnamed')
    const terminalRefUpdate = toolUpdates.find(u =>
      u.content?.some(c => c.type === 'terminal' && c.terminalId === 'b-unnamed')
    )
    assert.ok(terminalRefUpdate, 'bash reveal must attach { type: "terminal", terminalId } on tool_call_update')
    assert.deepEqual(terminalRefUpdate.content, [{ type: 'terminal', terminalId: 'b-unnamed' }])
    for (const u of toolUpdates) {
      assert.equal(u._meta?.terminal_info, undefined, 'v2 must not emit v1 _meta.terminal_info')
    }

    const firstTermIdx = updates.findIndex(
      u => u.update.sessionUpdate === 'terminal_update' && (u.update as v2.TerminalUpdate).terminalId === 'b-unnamed'
    )
    const terminalRefIdx = updates.findIndex(
      u =>
        u.update.sessionUpdate === 'tool_call_update' &&
        (u.update as v2.ToolCallUpdate).toolCallId === 'b-unnamed' &&
        (u.update as v2.ToolCallUpdate).content?.some(c => c.type === 'terminal' && c.terminalId === 'b-unnamed')
    )
    assert.ok(firstTermIdx >= 0 && terminalRefIdx > firstTermIdx, 'initial terminal_update precedes terminal ref')

    const chunks = received('terminal_output_chunk')
      .map(u => u.update as v2.TerminalOutputChunk)
      .filter(c => c.terminalId === 'b-unnamed')
    assert.deepEqual(
      chunks.map(c => Buffer.from(c.data, 'base64').toString('utf8')),
      ['hi\n']
    )

    const exitUpdate = termUpdates.find(u => u.exitStatus !== undefined)
    assert.deepEqual(exitUpdate, {
      sessionUpdate: 'terminal_update',
      terminalId: 'b-unnamed',
      exitStatus: { exitCode: 0 }
    })
  } finally {
    conn.close()
  }
})

test('v2 bash display terminals: unnamed toolcall_start followed directly by tool_execution_end promotes card to display terminal with output and exitStatus', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const sessionId = 'v2-bash-fallback-end'
  const proc = withStubbedSpawn(t, fakeState(sessionId, sessionFile))
  proc.terminateOnDispose = true
  const { conn, updates, received } = connectV2()
  try {
    await initializeV2(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: cwd }), 'session/new')

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'run fallback end bash' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')

    proc.emit({ type: 'agent_start' })
    // Unnamed toolcall_start creates a pending non-bash card.
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_start',
        contentIndex: 0,
        id: 'b-end-only'
      }
    })
    // Directly followed by tool_execution_end revealing bash (no toolcall_end / tool_execution_start).
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'b-end-only',
      toolName: 'bash',
      args: { command: 'echo fallback' },
      result: { content: [{ type: 'text', text: 'fallback\n' }], details: { exitCode: 0 } },
      isError: false
    })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(prompt, 'fallback end bash prompt')

    const termUpdates = received('terminal_update')
      .map(u => u.update as v2.TerminalUpdate)
      .filter(u => u.terminalId === 'b-end-only')
    assert.deepEqual(termUpdates[0], {
      sessionUpdate: 'terminal_update',
      terminalId: 'b-end-only',
      command: 'echo fallback',
      cwd: cwd
    })

    const toolUpdates = received('tool_call_update')
      .map(u => u.update as v2.ToolCallUpdate & { _meta?: Record<string, unknown> })
      .filter(u => u.toolCallId === 'b-end-only')
    const terminalRefUpdate = toolUpdates.find(u =>
      u.content?.some(c => c.type === 'terminal' && c.terminalId === 'b-end-only')
    )
    assert.ok(
      terminalRefUpdate,
      'fallback bash reveal must attach { type: "terminal", terminalId } on tool_call_update'
    )
    assert.deepEqual(terminalRefUpdate.content, [{ type: 'terminal', terminalId: 'b-end-only' }])
    assert.ok(
      toolUpdates.some(u => u.status === 'completed'),
      'fallback bash tool_call_update completes'
    )
    for (const u of toolUpdates) {
      assert.equal(u._meta?.terminal_info, undefined, 'v2 must not emit v1 _meta.terminal_info')
      assert.equal(u._meta?.terminal_exit, undefined, 'v2 must not emit v1 _meta.terminal_exit')
    }

    const firstTermIdx = updates.findIndex(
      u => u.update.sessionUpdate === 'terminal_update' && (u.update as v2.TerminalUpdate).terminalId === 'b-end-only'
    )
    const terminalRefIdx = updates.findIndex(
      u =>
        u.update.sessionUpdate === 'tool_call_update' &&
        (u.update as v2.ToolCallUpdate).toolCallId === 'b-end-only' &&
        (u.update as v2.ToolCallUpdate).content?.some(c => c.type === 'terminal' && c.terminalId === 'b-end-only')
    )
    assert.ok(firstTermIdx >= 0 && terminalRefIdx > firstTermIdx, 'initial terminal_update precedes terminal ref')

    const chunks = received('terminal_output_chunk')
      .map(u => u.update as v2.TerminalOutputChunk)
      .filter(c => c.terminalId === 'b-end-only')
    assert.deepEqual(
      chunks.map(c => Buffer.from(c.data, 'base64').toString('utf8')),
      ['fallback\n']
    )

    const exitUpdate = termUpdates.find(u => u.exitStatus !== undefined)
    assert.deepEqual(exitUpdate, {
      sessionUpdate: 'terminal_update',
      terminalId: 'b-end-only',
      exitStatus: { exitCode: 0 }
    })
  } finally {
    conn.close()
  }
})

test('v2 boolean autocompact config option is baseline, toggles via session/set_config_option, and syncs with /autocompact', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  let state = {
    ...fakeState('v2-autocompact', sessionFile),
    autoCompactionEnabled: true
  }
  const proc = withStubbedSpawn(t, state)
  proc.terminateOnDispose = true
  proc.getState = async () => state
  const setCalls: boolean[] = []
  ;(proc as unknown as { setAutoCompaction: (enabled: boolean) => Promise<void> }).setAutoCompaction =
    async enabled => {
      setCalls.push(enabled)
      state = { ...state, autoCompactionEnabled: enabled }
    }

  const { conn, received } = connectV2()
  try {
    await initializeV2(conn)
    const created = await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: cwd }), 'new')
    const autoOpt = created.configOptions?.find(o => o.configId === 'autocompact')
    assert.deepEqual(autoOpt, {
      type: 'boolean',
      configId: 'autocompact',
      name: 'Auto-compaction',
      description: 'Automatically compact context when nearly full (persists to Pi settings)',
      currentValue: true
    })

    const updated = await withTimeout(
      conn.agent.request(v2.methods.agent.session.setConfigOption, {
        sessionId: 'v2-autocompact',
        configId: 'autocompact',
        type: 'boolean',
        value: false
      }),
      'set autocompact false'
    )
    assert.deepEqual(setCalls, [false])
    assert.equal(updated.configOptions.find(o => o.configId === 'autocompact')?.currentValue, false)

    // /autocompact on updates Pi and emits a matching config_option_update.
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.prompt, {
        sessionId: 'v2-autocompact',
        prompt: [{ type: 'text', text: '/autocompact on' }]
      }),
      '/autocompact on'
    )
    assert.deepEqual(setCalls, [false, true])
    const configUpdates = received('config_option_update').map(u => (u.update as v2.ConfigOptionUpdate).configOptions)
    assert.ok(
      configUpdates.some(opts => opts.some(o => o.configId === 'autocompact' && o.currentValue === true)),
      '/autocompact must sync the boolean config option back to the client'
    )

    // Overlapping ACP set_config_option(false) and /autocompact on: hold ACP
    // inside emitConfigOptionsUpdate (after verifying false, before seeding)
    // while /autocompact on writes true and has its post-command sync deferred.
    // endConfigurationMutation must reconcile so the client ends with Pi's
    // final value (true), never a stale false.
    let publishEntered!: () => void
    let releasePublish!: () => void
    const publishStarted = new Promise<void>(resolve => {
      publishEntered = resolve
    })
    const publishGate = new Promise<void>(resolve => {
      releasePublish = resolve
    })
    const origGetAvailableModels = proc.getAvailableModels.bind(proc)
    let holdPublishOnce = true
    proc.getAvailableModels = async () => {
      if (holdPublishOnce) {
        holdPublishOnce = false
        publishEntered()
        await publishGate
      }
      return origGetAvailableModels()
    }

    const acpSet = conn.agent.request(v2.methods.agent.session.setConfigOption, {
      sessionId: 'v2-autocompact',
      configId: 'autocompact',
      type: 'boolean',
      value: false
    })
    await withTimeout(publishStarted, 'ACP config publication started')

    const slashCmd = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-autocompact',
      prompt: [{ type: 'text', text: '/autocompact on' }]
    })
    await withTimeout(slashCmd, 'slash /autocompact on completed during ACP mutation')
    assert.equal(state.autoCompactionEnabled, true)

    releasePublish()
    const acpSetRes = await withTimeout(acpSet, 'ACP set false')
    assert.deepEqual(setCalls, [false, true, false, true])
    assert.equal(state.autoCompactionEnabled, true)

    assert.equal(
      acpSetRes.configOptions.find(o => o.configId === 'autocompact')?.currentValue,
      true,
      'set_config_option response must carry the reconciled snapshot after endConfigurationMutation'
    )
    const allConfigUpdates = received('config_option_update').map(
      u => (u.update as v2.ConfigOptionUpdate).configOptions
    )
    const lastPublished = allConfigUpdates[allConfigUpdates.length - 1]
    assert.equal(
      lastPublished?.find(o => o.configId === 'autocompact')?.currentValue,
      true,
      'last config_option_update must match Pi final state after overlapping ACP and /autocompact writes'
    )
  } finally {
    conn.close()
  }
})

test('v2: replaying session/resume does not deadlock with overlapping ACP config requests and /autocompact', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  let state = {
    ...fakeState('v2-config-load-deadlock', sessionFile),
    autoCompactionEnabled: true
  }
  const proc = withStubbedSpawn(t, state)
  proc.terminateOnDispose = true
  proc.getState = async () => state
  proc.entrySnapshot = {
    entries: [{ id: 'u1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'hi' } }],
    leafId: 'u1'
  }

  let req1Entered!: () => void
  const req1Started = new Promise<void>(resolve => {
    req1Entered = resolve
  })
  const req1NeverResolves = new Promise<void>(() => {})
  let holdFirst = true
  ;(proc as unknown as { setAutoCompaction: (enabled: boolean) => Promise<void> }).setAutoCompaction =
    async enabled => {
      if (holdFirst) {
        holdFirst = false
        req1Entered()
        await proc.pendingRequest(req1NeverResolves)
      }
      state = { ...state, autoCompactionEnabled: enabled }
    }

  const store = new FakeSessionStore({
    sessionId: 'v2-config-load-deadlock',
    cwd: cwd,
    sessionFile: sessionFile,
    updatedAt: new Date().toISOString()
  })

  const { conn, received } = connectV2(undefined, store)
  try {
    await initializeV2(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: cwd }), 'new')

    // ACP config request #1 is held inside Pi RPC.
    const req1 = conn.agent.request(v2.methods.agent.session.setConfigOption, {
      sessionId: 'v2-config-load-deadlock',
      configId: 'autocompact',
      type: 'boolean',
      value: false
    })
    await withTimeout(req1Started, 'config request #1 entered Pi RPC')

    // ACP config request #2 queues behind #1 on agent config mutation queue.
    const req2 = conn.agent.request(v2.methods.agent.session.setConfigOption, {
      sessionId: 'v2-config-load-deadlock',
      configId: 'autocompact',
      type: 'boolean',
      value: false
    })

    // /autocompact on overlaps with the held ACP config request.
    const slashCmd = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-config-load-deadlock',
      prompt: [{ type: 'text', text: '/autocompact on' }]
    })
    await new Promise(resolve => setImmediate(resolve))

    // Replaying session/resume tears down the live session while #2 waits for
    // activeLoads: replay must complete and #2 must settle on the restored session.
    const resumePromise = conn.agent.request(v2.methods.agent.session.resume, {
      sessionId: 'v2-config-load-deadlock',
      cwd: cwd,
      replayFrom: { type: 'start' }
    })

    const [req1Outcome, slashRes, resumeRes, req2Res] = await Promise.all([
      withTimeout(
        req1.then(
          value => ({ status: 'fulfilled' as const, value }),
          reason => ({ status: 'rejected' as const, reason })
        ),
        'config request #1 settled'
      ),
      withTimeout(slashCmd, '/autocompact settled'),
      withTimeout(resumePromise, 'replaying session/resume completed'),
      withTimeout(req2, 'config request #2 settled')
    ])

    assert.equal(req1Outcome.status, 'rejected', 'disposed child rejects held config request #1')
    assert.equal(typeof slashRes.messageId, 'string', '/autocompact settles cleanly')
    assert.ok(resumeRes, 'replaying session/resume completed without deadlocking')
    assert.ok(
      received('user_message').some(u => (u.update as { messageId?: string }).messageId === 'replay:u1'),
      'replayed history delivered'
    )
    assert.equal(
      req2Res.configOptions.find(o => o.configId === 'autocompact')?.currentValue,
      false,
      'queued config request #2 completed on the restored session'
    )
  } finally {
    conn.close()
  }
})

test('v2: cancelling /compact while an ACP set_config_option is in flight disposes Pi instead of hanging', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const state = {
    ...fakeState('v2-cancel-compact-during-config', sessionFile),
    autoCompactionEnabled: true
  }
  const proc = withStubbedSpawn(t, state)
  proc.terminateOnDispose = true
  proc.getState = async () => state

  let acpWriteEntered!: () => void
  const acpWriteStarted = new Promise<void>(resolve => {
    acpWriteEntered = resolve
  })
  const neverResolves = new Promise<void>(() => {})
  ;(proc as unknown as { setAutoCompaction: (enabled: boolean) => Promise<void> }).setAutoCompaction = async () => {
    acpWriteEntered()
    await proc.pendingRequest(neverResolves)
  }

  let compactEntered!: () => void
  const compactStarted = new Promise<void>(resolve => {
    compactEntered = resolve
  })
  ;(proc as unknown as { compact: () => Promise<unknown> }).compact = async () => {
    compactEntered()
    return await proc.pendingRequest(neverResolves)
  }

  const { conn, received } = connectV2()
  try {
    await initializeV2(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: cwd }), 'new')

    const acpSet = conn.agent
      .request(v2.methods.agent.session.setConfigOption, {
        sessionId: 'v2-cancel-compact-during-config',
        configId: 'autocompact',
        type: 'boolean',
        value: false
      })
      .then(
        value => ({ status: 'fulfilled' as const, value }),
        reason => ({ status: 'rejected' as const, reason })
      )
    await withTimeout(acpWriteStarted, 'ACP setAutoCompaction entered')

    const compactCmd = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-cancel-compact-during-config',
      prompt: [{ type: 'text', text: '/compact' }]
    })
    await withTimeout(compactStarted, '/compact entered Pi RPC')
    assert.equal(proc.hasPendingRequests(), true)

    await conn.agent.notify(v2.methods.agent.session.cancel, { sessionId: 'v2-cancel-compact-during-config' })

    const [compactRes, acpOutcome] = await Promise.all([
      withTimeout(compactCmd, '/compact cancelled'),
      withTimeout(acpSet, 'in-flight ACP config RPC settled after disposal')
    ])
    assert.equal(typeof compactRes.messageId, 'string')
    assert.equal(acpOutcome.status, 'rejected')
    assert.equal(proc.disposeCount, 1, 'cancelling /compact during an ACP config RPC must dispose Pi')
    assert.equal(proc.disposed, true)
    const cancelledIdle = received('state_update').find(
      update =>
        (update.update as { state?: string; stopReason?: string }).state === 'idle' &&
        (update.update as { stopReason?: string }).stopReason === 'cancelled'
    )
    assert.ok(cancelledIdle, '/compact reports cancelled idle state')
  } finally {
    conn.close()
  }
})

test('v2: overlapping /autocompact and ACP set_config_option converge to Pi final state on failure and success', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  let state = {
    ...fakeState('v2-reverse-overlap', sessionFile),
    autoCompactionEnabled: true
  }
  const proc = withStubbedSpawn(t, state)
  proc.terminateOnDispose = true
  proc.getState = async () => state

  const { conn, received } = connectV2()
  try {
    await initializeV2(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: cwd }), 'new')

    // Case 1: /autocompact off writes false and enters its post-command sync
    // probe; an overlapping ACP set_config_option(model: nonexistent) bumps
    // configurationEpoch (invalidating that probe) and then fails -32602
    // without seeding. endConfigurationMutation must trigger a full sync so
    // the client still receives config_option_update(autocompact: false).
    let syncProbeEntered!: () => void
    let releaseSyncProbe!: () => void
    const syncProbeStarted = new Promise<void>(resolve => {
      syncProbeEntered = resolve
    })
    const syncProbeGate = new Promise<void>(resolve => {
      releaseSyncProbe = resolve
    })
    const origGetAvailableModels = proc.getAvailableModels.bind(proc)
    let holdSyncProbe = false
    proc.getAvailableModels = async () => {
      if (holdSyncProbe) {
        holdSyncProbe = false
        syncProbeEntered()
        await syncProbeGate
      }
      return origGetAvailableModels()
    }
    ;(proc as unknown as { setAutoCompaction: (enabled: boolean) => Promise<void> }).setAutoCompaction =
      async enabled => {
        state = { ...state, autoCompactionEnabled: enabled }
        if (enabled === false) holdSyncProbe = true
      }

    const updatesBeforeCase1 = received('config_option_update').length
    const slashOff = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-reverse-overlap',
      prompt: [{ type: 'text', text: '/autocompact off' }]
    })
    await withTimeout(syncProbeStarted, '/autocompact off post-command sync probe started')

    const failingAcpOutcome = conn.agent
      .request(v2.methods.agent.session.setConfigOption, {
        sessionId: 'v2-reverse-overlap',
        configId: 'model',
        type: 'id',
        value: 'nonexistent-model'
      })
      .then(
        value => ({ status: 'fulfilled' as const, value }),
        reason => ({ status: 'rejected' as const, reason })
      )
    await new Promise(resolve => setImmediate(resolve))

    releaseSyncProbe()
    const [slashOffRes, badModelRes] = await Promise.all([
      withTimeout(slashOff, '/autocompact off completed'),
      withTimeout(failingAcpOutcome, 'failing unknown model set_config_option')
    ])
    assert.equal(typeof slashOffRes.messageId, 'string')
    assert.equal(badModelRes.status, 'rejected', 'unknown model set_config_option must reject')
    assert.equal((badModelRes.reason as { code?: number })?.code, -32602)

    const case1Updates = received('config_option_update')
      .slice(updatesBeforeCase1)
      .map(u => (u.update as v2.ConfigOptionUpdate).configOptions)
    const lastCase1 = case1Updates[case1Updates.length - 1]
    assert.equal(
      lastCase1?.find(o => o.configId === 'autocompact')?.currentValue,
      false,
      'client must converge to autocompact: false even when an overlapping ACP set_config_option fails -32602'
    )

    // Case 2: /autocompact on held in setAutoCompaction(true), overlapped by a
    // succeeding ACP set_config_option(autocompact = false). After both settle,
    // the final config_option_update on the wire must match Pi's final state.
    let slashOnEntered!: () => void
    let releaseSlashOn!: () => void
    const slashOnStarted = new Promise<void>(resolve => {
      slashOnEntered = resolve
    })
    const slashOnGate = new Promise<void>(resolve => {
      releaseSlashOn = resolve
    })
    let holdSlashOn = true
    ;(proc as unknown as { setAutoCompaction: (enabled: boolean) => Promise<void> }).setAutoCompaction =
      async enabled => {
        if (holdSlashOn && enabled === true) {
          holdSlashOn = false
          slashOnEntered()
          await slashOnGate
        }
        state = { ...state, autoCompactionEnabled: enabled }
      }

    const slashOn = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-reverse-overlap',
      prompt: [{ type: 'text', text: '/autocompact on' }]
    })
    await withTimeout(slashOnStarted, '/autocompact on entered setAutoCompaction')

    const acpSetFalse = conn.agent.request(v2.methods.agent.session.setConfigOption, {
      sessionId: 'v2-reverse-overlap',
      configId: 'autocompact',
      type: 'boolean',
      value: false
    })
    const acpFalseRes = await withTimeout(acpSetFalse, 'ACP set_config_option(false) completed')
    assert.equal(acpFalseRes.configOptions.find(o => o.configId === 'autocompact')?.currentValue, false)

    releaseSlashOn()
    const slashOnRes = await withTimeout(slashOn, '/autocompact on completed')
    assert.equal(typeof slashOnRes.messageId, 'string')
    assert.equal(state.autoCompactionEnabled, true)

    const allUpdates = received('config_option_update').map(u => (u.update as v2.ConfigOptionUpdate).configOptions)
    const lastUpdate = allUpdates[allUpdates.length - 1]
    assert.equal(
      lastUpdate?.find(o => o.configId === 'autocompact')?.currentValue,
      state.autoCompactionEnabled,
      'final config_option_update on the wire must match Pi final state'
    )
  } finally {
    conn.close()
  }
})

test('v2: failed set_config_option on a lazily-restored session emits no unsolicited config_option_update, and concurrent resume does not suppress interrupted-sync recovery', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  // 1. Lazily-restored session hitting -32602 must emit zero config_option_update.
  {
    const state = {
      ...fakeState('v2-lazy-invalid-cfg', sessionFile),
      autoCompactionEnabled: undefined as unknown
    }
    const proc = withStubbedSpawn(t, state)
    proc.terminateOnDispose = true
    const store = new FakeSessionStore({
      sessionId: 'v2-lazy-invalid-cfg',
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })

    const { conn, received } = connectV2(undefined, store)
    try {
      await initializeV2(conn)
      await assert.rejects(
        () =>
          withTimeout(
            conn.agent.request(v2.methods.agent.session.setConfigOption, {
              sessionId: 'v2-lazy-invalid-cfg',
              configId: 'autocompact',
              type: 'boolean',
              value: false
            }),
            'invalid autocompact on unseeded restored session'
          ),
        (err: unknown) => (err as { code?: number }).code === -32602
      )
      assert.equal(
        received('config_option_update').length,
        0,
        'an isolated -32602 failure on a lazily-restored session must not emit config_option_update'
      )
    } finally {
      conn.close()
    }
  }

  // 2. Concurrent non-replay resume seeding during a failing mutation does not suppress recovery of an interrupted sync.
  {
    let state = {
      ...fakeState('v2-resume-during-fail', sessionFile),
      autoCompactionEnabled: true
    }
    const proc = withStubbedSpawn(t, state)
    proc.terminateOnDispose = true
    const store = new FakeSessionStore({
      sessionId: 'v2-resume-during-fail',
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })

    let releaseSyncModels!: () => void
    let syncModelsStarted!: () => void
    const syncModelsStartedPromise = new Promise<void>(resolve => {
      syncModelsStarted = resolve
    })
    const syncModelsGate = new Promise<void>(resolve => {
      releaseSyncModels = resolve
    })
    let holdSyncModels = false
    const origGetModels = proc.getAvailableModels.bind(proc)
    proc.getAvailableModels = async () => {
      if (holdSyncModels) {
        holdSyncModels = false
        syncModelsStarted()
        await syncModelsGate
      }
      return origGetModels()
    }

    let releaseWrite!: () => void
    let writeEntered!: () => void
    const writeEnteredPromise = new Promise<void>(resolve => {
      writeEntered = resolve
    })
    const writeGate = new Promise<void>(resolve => {
      releaseWrite = resolve
    })
    let failNextPostWriteState = false
    let holdAcpWrite = false
    const origGetState = proc.getState.bind(proc)
    proc.getState = async () => {
      if (failNextPostWriteState) {
        failNextPostWriteState = false
        throw new Error('post-write get_state failed')
      }
      return state
    }
    void origGetState
    ;(proc as unknown as { setAutoCompaction: (enabled: boolean) => Promise<void> }).setAutoCompaction =
      async enabled => {
        if (holdAcpWrite) {
          holdAcpWrite = false
          writeEntered()
          await writeGate
          state = { ...state, autoCompactionEnabled: enabled }
          failNextPostWriteState = true
          return
        }
        state = { ...state, autoCompactionEnabled: enabled }
      }

    const { conn, received } = connectV2(undefined, store)
    try {
      await initializeV2(conn)
      await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: cwd }), 'new')

      // Start /autocompact off and pause its post-command syncSessionConfiguration so inFlightConfigSyncs === 1.
      holdSyncModels = true
      const slashOff = conn.agent.request(v2.methods.agent.session.prompt, {
        sessionId: 'v2-resume-during-fail',
        prompt: [{ type: 'text', text: '/autocompact off' }]
      })
      await withTimeout(syncModelsStartedPromise, 'slash post-command sync parked')

      // Start an ACP mutation that interrupts the in-flight sync, pauses in setAutoCompaction,
      // and will fail post-write verification after applying `true`.
      holdAcpWrite = true
      const acpFail = conn.agent.request(v2.methods.agent.session.setConfigOption, {
        sessionId: 'v2-resume-during-fail',
        configId: 'autocompact',
        type: 'boolean',
        value: true
      })
      await withTimeout(writeEnteredPromise, 'ACP setAutoCompaction entered')

      // Non-replay resume calls seedSessionConfiguration while ACP mutation is active.
      await withTimeout(
        conn.agent.request(v2.methods.agent.session.resume, {
          sessionId: 'v2-resume-during-fail',
          cwd: cwd
        }),
        'concurrent non-replay resume'
      )

      // Release both: ACP fails verification (-32603) after mutating Pi to true;
      // endConfigurationMutation must still run recovery sync because THIS mutation did not publish.
      releaseSyncModels()
      releaseWrite()
      await assert.rejects(
        () => withTimeout(acpFail, 'failing ACP mutation'),
        (err: unknown) => (err as { code?: number }).code === -32603
      )
      await withTimeout(slashOff, 'slash /autocompact off')

      const allUpdates = received('config_option_update').map(u => (u.update as v2.ConfigOptionUpdate).configOptions)
      const lastUpdate = allUpdates[allUpdates.length - 1]
      assert.equal(
        lastUpdate?.find(o => o.configId === 'autocompact')?.currentValue,
        true,
        'concurrent resume seeding must not suppress interrupted-sync recovery on a failed mutation'
      )
    } finally {
      conn.close()
    }
  }
})

test('v2 session/new and session/resume forward systemPrompt, reject invalid before teardown, and replace live child on change', async t => {
  const { cwd } = withTempStore(t)
  const sessionId = 'v2-system-prompt'
  const sessionFile = join(createTempDir(t, 'pi-acp-v2-sp-'), `${sessionId}.jsonl`)
  writeFileSync(
    sessionFile,
    [
      JSON.stringify({ type: 'session', id: sessionId, cwd: cwd }),
      JSON.stringify({
        type: 'message',
        id: 'u1',
        timestamp: '2026-10-16T00:00:00.000Z',
        message: { role: 'user', content: 'hello' }
      })
    ].join('\n') + '\n'
  )

  const spawnCalls: Array<{ systemPrompt?: { mode: string; text: string } }> = []
  const spawnedProcs: FakePiRpcProcess[] = []
  stubPiSpawn(t, async params => {
    spawnCalls.push(params)
    const proc = new FakePiRpcProcess()
    proc.terminateOnDispose = true
    proc.state = {
      sessionId,
      sessionFile,
      model: { provider: 'test', id: 'model' },
      thinkingLevel: 'medium'
    }
    proc.entrySnapshot = {
      entries: [
        { id: 'u1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'hello' } }
      ],
      leafId: 'u1'
    }
    spawnedProcs.push(proc)
    return proc
  })

  const { conn, received } = connectV2()
  try {
    await withTimeout(
      conn.agent.request(v2.methods.agent.initialize, {
        protocolVersion: 2,
        info: { name: 'pi-acp-v2-tests', version: '0.0.0' }
      }),
      'initialize'
    )

    const appendPrompt: v2.SystemPrompt = { mode: 'append', content: [{ type: 'text', text: 'Be terse.' }] }
    const overridePrompt: v2.SystemPrompt = { mode: 'override', content: [{ type: 'text', text: 'Custom system.' }] }

    // session/new forwards systemPrompt to the spawned child.
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.new, { cwd: cwd, systemPrompt: appendPrompt }),
      'v2 session/new'
    )
    assert.deepEqual(spawnCalls[0]?.systemPrompt, { mode: 'append', text: 'Be terse.' })

    // session/resume with the same systemPrompt reuses the live child.
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd: cwd,
        systemPrompt: appendPrompt
      }),
      'v2 session/resume same'
    )
    assert.equal(spawnCalls.length, 1)
    assert.equal(spawnedProcs[0]!.disposeCount, 0)

    // Invalid systemPrompt rejects with -32602 without tearing down the live child.
    await assert.rejects(
      () =>
        withTimeout(
          conn.agent.request(v2.methods.agent.session.resume, {
            sessionId,
            cwd: cwd,
            systemPrompt: { mode: 'unsupported', content: [{ type: 'text', text: 'nope' }] }
          }),
          'v2 session/resume invalid mode'
        ),
      (err: unknown) => (err as { code?: number }).code === -32602
    )
    assert.equal(spawnedProcs[0]!.disposeCount, 0, 'invalid systemPrompt must not tear down the live child')

    // session/resume with a different systemPrompt replaces the live child.
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd: cwd,
        systemPrompt: overridePrompt
      }),
      'v2 session/resume changed'
    )
    assert.equal(spawnCalls.length, 2)
    assert.equal(spawnedProcs[0]!.disposeCount, 1)
    assert.deepEqual(spawnCalls[1]?.systemPrompt, { mode: 'override', text: 'Custom system.' })

    // session/resume with replayFrom: start forwards systemPrompt to loadSession and completes replay.
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd: cwd,
        replayFrom: { type: 'start' },
        systemPrompt: appendPrompt
      }),
      'v2 session/resume replay'
    )
    assert.equal(spawnCalls.length, 3)
    assert.deepEqual(spawnCalls[2]?.systemPrompt, { mode: 'append', text: 'Be terse.' })
    assert.equal(received('replay_complete').length, 1)
  } finally {
    conn.close()
  }
})
