import test from 'node:test'
import assert from 'node:assert/strict'
import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import type { AcpSessionUpdate } from '../../src/acp/client.js'
import {
  isTransparentUpdate,
  toV2AvailableCommands,
  toV2ConfigOptions,
  toV2ForkSessionResponse,
  toV2InitializeResponse,
  toV2NewSessionResponse,
  toV2ResumeSessionResponse,
  toV2SessionUpdate,
  v1ForkSessionRequest,
  v1InitializeRequest,
  v1NewSessionRequest,
  v1RestoreSessionRequest,
  v1SetSessionConfigOptionRequest
} from '../../src/acp/v2/translate.js'

test('v1InitializeRequest: a v2 initialize forwards baseline subagents, plan, compaction, notices, and boolean config capabilities as opted in', () => {
  // Empty capabilities (and none at all): subagents, plan, compaction, notices,
  // and boolean config options are baseline v2, so the forwarded v1 request
  // opts the engine in on every v2 connection.
  for (const capabilities of [{} as const, undefined]) {
    assert.deepEqual(
      v1InitializeRequest({ protocolVersion: 2, info: { name: 'v2-client', version: '0.0.0' }, capabilities }),
      {
        protocolVersion: 1,
        clientInfo: { name: 'v2-client', version: '0.0.0' },
        clientCapabilities: {
          plan: {},
          session: { compaction: {}, notices: {}, configOptions: { boolean: {} } },
          subagents: {}
        }
      }
    )
  }

  // The forwarded elicitation survives alongside the baseline opt-ins.
  assert.deepEqual(
    v1InitializeRequest({
      protocolVersion: 2,
      info: { name: 'v2-client', version: '0.0.0' },
      capabilities: { elicitation: { form: {} } }
    }),
    {
      protocolVersion: 1,
      clientInfo: { name: 'v2-client', version: '0.0.0' },
      clientCapabilities: {
        elicitation: { form: {} },
        plan: {},
        session: { compaction: {}, notices: {}, configOptions: { boolean: {} } },
        subagents: {}
      }
    }
  )
})

test('toV2SessionUpdate: subagent_update and session_message pass through unchanged', () => {
  const updates: SessionUpdate[] = [
    {
      sessionUpdate: 'subagent_update',
      sessionId: 'child-1',
      title: 'Research',
      description: 'subagent · researcher',
      capabilities: {},
      state: { state: 'running' },
      _meta: {
        piSubagents: { kind: 'subagent', parentId: null, omitted: { runs: 1, children: 0, byteLimitExceeded: false } }
      }
    },
    {
      sessionUpdate: 'session_message',
      messageId: '6f9619ff-8b86-d011-b42d-00cf4fc964ff',
      senderSessionId: 'parent',
      recipientSessionId: 'child-1',
      content: [{ type: 'text', text: 'Research' }]
    }
  ]
  for (const update of updates) {
    assert.equal(toV2SessionUpdate(update, undefined), update)
  }
})

test('toV2AvailableCommands: tags commands with type: command and inputs with type: text', () => {
  const v1Commands = [
    { name: 'compact', description: 'Compact context', input: { hint: 'instructions' } },
    { name: 'clear', description: 'Clear session' }
  ]
  const expectedV2 = [
    {
      type: 'command',
      name: 'compact',
      description: 'Compact context',
      input: { type: 'text', hint: 'instructions' }
    },
    { type: 'command', name: 'clear', description: 'Clear session' }
  ]
  assert.deepEqual(toV2AvailableCommands(v1Commands), expectedV2)
  assert.deepEqual(
    toV2SessionUpdate({ sessionUpdate: 'available_commands_update', availableCommands: v1Commands }, undefined),
    { sessionUpdate: 'available_commands_update', availableCommands: expectedV2 }
  )
})

test('toV2SessionUpdate & isTransparentUpdate: compaction_update, compaction_summary_chunk, and notice pass through transparently', () => {
  const updates: SessionUpdate[] = [
    {
      sessionUpdate: 'compaction_update',
      compactionId: 'compaction-1',
      status: 'in_progress'
    },
    {
      sessionUpdate: 'compaction_summary_chunk',
      compactionId: 'compaction-1',
      content: { type: 'text', text: 'Summary of earlier context.' }
    },
    {
      sessionUpdate: 'compaction_update',
      compactionId: 'compaction-1',
      status: 'completed'
    },
    {
      sessionUpdate: 'notice',
      severity: 'warning',
      title: 'Retrying request',
      description: 'Retrying (attempt 1/3, waiting 2s)...'
    }
  ]

  for (const update of updates) {
    assert.equal(isTransparentUpdate(update), true, `${update.sessionUpdate} must not split streamed messages`)
    assert.equal(toV2SessionUpdate(update, undefined), update)
  }
})

test('toV2SessionUpdate & isTransparentUpdate: terminal_update and terminal_output_chunk pass through transparently', () => {
  const updates: AcpSessionUpdate[] = [
    {
      sessionUpdate: 'terminal_update',
      terminalId: 't1',
      command: 'echo hi',
      cwd: '/tmp'
    },
    {
      sessionUpdate: 'terminal_output_chunk',
      terminalId: 't1',
      data: Buffer.from('hi\r\n', 'utf8').toString('base64')
    },
    {
      sessionUpdate: 'terminal_update',
      terminalId: 't1',
      exitStatus: { exitCode: 0 }
    }
  ]

  for (const update of updates) {
    assert.equal(isTransparentUpdate(update), true, `${update.sessionUpdate} must not split streamed messages`)
    assert.equal(toV2SessionUpdate(update, undefined), update)
  }
})

test('toV2SessionUpdate: ToolCallContent::Session passes through cleanly on tool_call_update', () => {
  const translated = toV2SessionUpdate(
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'sub-1',
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: 'Started async subagent' } },
        { type: 'session', sessionId: 'async-42' }
      ]
    },
    undefined
  )
  assert.deepEqual(translated, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'sub-1',
    status: 'completed',
    content: [
      { type: 'content', content: { type: 'text', text: 'Started async subagent' } },
      { type: 'session', sessionId: 'async-42' }
    ]
  })
})

test('toV2InitializeResponse advertises title and status capabilities, and setup responses carry availableCommands', () => {
  const init = toV2InitializeResponse({
    protocolVersion: 1,
    agentInfo: { name: 'pi-acp', title: 'pi ACP adapter', version: '0.1.0' }
  })
  assert.deepEqual(init.capabilities?.session, {
    prompt: { image: {}, embeddedContext: {} },
    mcp: { stdio: {}, http: {}, acp: {} },
    delete: {},
    fork: {},
    additionalDirectories: {},
    systemPrompt: { mode: { override: {} } },
    title: {},
    status: {}
  })

  const commands = [{ name: 'compact', description: 'Compact context', input: { hint: 'instructions' } }]
  const created = toV2NewSessionResponse({ sessionId: 's1' }, commands)
  assert.deepEqual(created.availableCommands, [
    { type: 'command', name: 'compact', description: 'Compact context', input: { type: 'text', hint: 'instructions' } }
  ])
  const resumed = toV2ResumeSessionResponse({}, commands)
  assert.deepEqual(resumed.availableCommands, created.availableCommands)
  const forked = toV2ForkSessionResponse({ sessionId: 's2' }, commands)
  assert.equal(forked.sessionId, 's2')
  assert.deepEqual(forked.availableCommands, created.availableCommands)
  assert.equal(toV2NewSessionResponse({ sessionId: 's1' }, []).availableCommands, undefined)
  assert.equal(toV2ForkSessionResponse({ sessionId: 's2' }, []).availableCommands, undefined)
})

test('v2 config option translation handles boolean options and boolean set_config_option requests', () => {
  assert.deepEqual(
    toV2ConfigOptions([
      {
        type: 'boolean',
        id: 'autocompact',
        name: 'Auto-compaction',
        description: 'Automatically compact context',
        currentValue: true
      }
    ]),
    [
      {
        type: 'boolean',
        configId: 'autocompact',
        name: 'Auto-compaction',
        description: 'Automatically compact context',
        currentValue: true
      }
    ]
  )

  assert.deepEqual(
    v1SetSessionConfigOptionRequest({
      sessionId: 's1',
      configId: 'autocompact',
      type: 'boolean',
      value: false
    }),
    {
      sessionId: 's1',
      configId: 'autocompact',
      type: 'boolean',
      value: false
    }
  )

  assert.throws(
    () =>
      v1SetSessionConfigOptionRequest({
        sessionId: 's1',
        configId: 'autocompact',
        type: '_custom',
        value: 123
      }),
    (err: unknown) => (err as { code?: number }).code === -32602
  )
})

test('v1NewSessionRequest and v1RestoreSessionRequest forward systemPrompt when provided', () => {
  const prompt = { mode: 'override' as const, content: [{ type: 'text' as const, text: 'Be brief.' }] }

  assert.deepEqual(v1NewSessionRequest({ cwd: '/tmp', systemPrompt: prompt }), {
    cwd: '/tmp',
    mcpServers: [],
    systemPrompt: prompt
  })
  assert.deepEqual(v1NewSessionRequest({ cwd: '/tmp', systemPrompt: null }), {
    cwd: '/tmp',
    mcpServers: []
  })

  assert.deepEqual(v1RestoreSessionRequest({ sessionId: 's1', cwd: '/tmp', systemPrompt: prompt }), {
    method: 'resume',
    request: { sessionId: 's1', cwd: '/tmp', mcpServers: [], systemPrompt: prompt }
  })
  assert.deepEqual(
    v1RestoreSessionRequest({
      sessionId: 's1',
      cwd: '/tmp',
      replayFrom: { type: 'start' },
      systemPrompt: prompt
    }),
    {
      method: 'load',
      request: { sessionId: 's1', cwd: '/tmp', mcpServers: [], systemPrompt: prompt }
    }
  )
  assert.deepEqual(v1RestoreSessionRequest({ sessionId: 's1', cwd: '/tmp', systemPrompt: null }), {
    method: 'resume',
    request: { sessionId: 's1', cwd: '/tmp', mcpServers: [] }
  })
})

test('v1ForkSessionRequest forwards sessionId, cwd, optional cursorId, additionalDirectories, mcpServers, systemPrompt, and _meta', () => {
  const prompt = { mode: 'append' as const, content: [{ type: 'text' as const, text: 'Extra context.' }] }

  assert.deepEqual(
    v1ForkSessionRequest({
      sessionId: 'src-1',
      cwd: '/tmp/worktree',
      cursorId: 'cur-1',
      additionalDirectories: ['/tmp/extra'],
      systemPrompt: prompt,
      _meta: { traceId: 'abc' }
    }),
    {
      sessionId: 'src-1',
      cwd: '/tmp/worktree',
      cursorId: 'cur-1',
      additionalDirectories: ['/tmp/extra'],
      mcpServers: [],
      systemPrompt: prompt,
      _meta: { traceId: 'abc' }
    }
  )

  assert.deepEqual(v1ForkSessionRequest({ sessionId: 'src-1', cwd: '/tmp', cursorId: null, systemPrompt: null }), {
    sessionId: 'src-1',
    cwd: '/tmp',
    mcpServers: []
  })

  const mcpServers = [
    { type: 'stdio' as const, name: 'local', command: '/usr/bin/mcp', args: ['--flag'] },
    { type: 'http' as const, name: 'remote', url: 'https://mcp.example.com', headers: [] },
    { type: 'acp' as const, name: 'editor', serverId: 'srv-1' }
  ]
  assert.deepEqual(v1NewSessionRequest({ cwd: '/tmp', mcpServers }).mcpServers, mcpServers)
  assert.deepEqual(v1RestoreSessionRequest({ sessionId: 's1', cwd: '/tmp', mcpServers }).request.mcpServers, mcpServers)
  assert.deepEqual(v1ForkSessionRequest({ sessionId: 's1', cwd: '/tmp', mcpServers }).mcpServers, mcpServers)
})
