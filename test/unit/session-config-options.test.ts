import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, asAgentConn, fakeSessionConfigSync } from '../helpers/fakes.js'

// Isolated workspace: repository-local .pi settings/commands must not leak in.
const TEST_CWD = mkdtempSync(join(tmpdir(), 'pi-acp-config-options-'))

class FakeSessions {
  constructor(private readonly session: any) {}

  async create() {
    return this.session
  }

  maybeGet(sessionId: string) {
    if (sessionId !== this.session.sessionId) return undefined
    return this.session
  }

  get(sessionId: string) {
    if (sessionId !== this.session.sessionId) {
      throw new Error(`Unknown sessionId: ${sessionId}`)
    }
    return this.session
  }
}

test('PiAcpAgent: newSession returns configOptions for model and thinking selectors', async () => {
  try {
    const conn = new FakeAgentSideConnection()
    const session = {
      sessionId: 's1',
      cwd: TEST_CWD,
      ...fakeSessionConfigSync(conn),
      proc: {
        async getAvailableModels() {
          return {
            models: [
              { provider: 'test', id: 'alpha', name: 'Alpha' },
              { provider: 'test', id: 'beta', name: 'Beta' }
            ]
          }
        },
        async getState() {
          return {
            thinkingLevel: 'high',
            model: { provider: 'test', id: 'beta', reasoning: true, thinkingLevelMap: { xhigh: 'xhigh' } }
          }
        }
      }
    }

    const agent = new PiAcpAgent(asAgentConn(conn))
    ;(agent as any).sessions = new FakeSessions(session) as any
    // Local seam: swallow deferred notifications instead of patching timers.
    ;(agent as any).scheduleDeferred = () => {}

    const result = await agent.newSession({ cwd: TEST_CWD, mcpServers: [] } as any)
    assert.deepEqual(result._meta, { piAcp: { startupInfo: null } })
    assert.deepEqual(conn.updates, [], 'setup emits no unsolicited assistant inventory')

    // Model and thinking state are exposed only through standard
    // configOptions; the legacy custom root `models` field and the legacy
    // session-mode representation of thinking levels are both gone.
    assert.equal('models' in (result as any), false)
    assert.equal('modes' in (result as any), false)
    assert.deepEqual(result.configOptions, [
      {
        type: 'select',
        id: 'model',
        category: 'model',
        name: 'Model',
        description: 'Select the model for this session',
        currentValue: 'test/beta',
        options: [
          { value: 'test/alpha', name: 'test/Alpha', description: null },
          { value: 'test/beta', name: 'test/Beta', description: null }
        ]
      },
      {
        type: 'select',
        id: 'thought_level',
        category: 'thought_level',
        name: 'Thinking',
        description: 'Set the reasoning effort for this session',
        currentValue: 'high',
        options: [
          { value: 'off', name: 'Thinking: off', description: null },
          { value: 'minimal', name: 'Thinking: minimal', description: null },
          { value: 'low', name: 'Thinking: low', description: null },
          { value: 'medium', name: 'Thinking: medium', description: null },
          { value: 'high', name: 'Thinking: high', description: null },
          { value: 'xhigh', name: 'Thinking: xhigh', description: null }
        ]
      }
    ])
  } finally {
    // no global state to restore
  }
})

test('PiAcpAgent: setSessionConfigOption maps model changes to pi and emits config_option_update', async () => {
  const conn = new FakeAgentSideConnection()
  const state = {
    thinkingLevel: 'medium',
    model: { provider: 'test', id: 'alpha', reasoning: true }
  }
  const setModelCalls: Array<{ provider: string; modelId: string }> = []

  const session = {
    sessionId: 's1',
    cwd: TEST_CWD,
    ...fakeSessionConfigSync(conn),
    proc: {
      async getAvailableModels() {
        return {
          models: [
            { provider: 'test', id: 'alpha', name: 'Alpha' },
            { provider: 'test', id: 'beta', name: 'Beta' }
          ]
        }
      },
      async getState() {
        return state
      },
      async setModel(provider: string, modelId: string) {
        setModelCalls.push({ provider, modelId })
        state.model = { provider, id: modelId, reasoning: true }
      }
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn))
  ;(agent as any).sessions = new FakeSessions(session) as any

  const result = await agent.setSessionConfigOption({
    sessionId: 's1',
    configId: 'model',
    value: 'test/beta'
  } as any)

  assert.deepEqual(setModelCalls, [{ provider: 'test', modelId: 'beta' }])
  assert.equal(result.configOptions.find(option => option.id === 'model')?.currentValue, 'test/beta')
  assert.deepEqual(conn.updates, [
    {
      sessionId: 's1',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: result.configOptions
      }
    }
  ])
})

test('PiAcpAgent: setSessionConfigOption maps thought level changes to pi and emits sync updates', async () => {
  const conn = new FakeAgentSideConnection()
  const state = {
    thinkingLevel: 'medium',
    model: { provider: 'test', id: 'alpha', reasoning: true, thinkingLevelMap: { xhigh: 'xhigh' } }
  }
  const thinkingLevels: string[] = []

  const session = {
    sessionId: 's1',
    cwd: TEST_CWD,
    ...fakeSessionConfigSync(conn),
    proc: {
      async getAvailableModels() {
        return {
          models: [{ provider: 'test', id: 'alpha', name: 'Alpha' }]
        }
      },
      async getState() {
        return state
      },
      async setThinkingLevel(level: string) {
        thinkingLevels.push(level)
        state.thinkingLevel = level
      }
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn))
  ;(agent as any).sessions = new FakeSessions(session) as any

  const result = await agent.setSessionConfigOption({
    sessionId: 's1',
    configId: 'thought_level',
    value: 'xhigh'
  } as any)

  assert.deepEqual(thinkingLevels, ['xhigh'])
  assert.equal(result.configOptions.find(option => option.id === 'thought_level')?.currentValue, 'xhigh')
  assert.deepEqual(conn.updates, [
    {
      sessionId: 's1',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: result.configOptions
      }
    }
  ])
})

test('PiAcpAgent: setSessionConfigOption rejects thinking levels the current model does not support', async () => {
  const conn = new FakeAgentSideConnection()
  const thinkingLevels: string[] = []
  const session = {
    sessionId: 's1',
    cwd: TEST_CWD,
    ...fakeSessionConfigSync(conn),
    proc: {
      async getAvailableModels() {
        return { models: [{ provider: 'test', id: 'alpha', name: 'Alpha' }] }
      },
      async getState() {
        return {
          thinkingLevel: 'medium',
          model: { provider: 'test', id: 'alpha', reasoning: true, thinkingLevelMap: { xhigh: 'xhigh' } }
        }
      },
      async setThinkingLevel(level: string) {
        thinkingLevels.push(level)
      }
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn))
  ;(agent as any).sessions = new FakeSessions(session) as any

  await assert.rejects(
    () => agent.setSessionConfigOption({ sessionId: 's1', configId: 'thought_level', value: 'max' } as any),
    (e: any) => {
      assert.equal(e?.code, -32602)
      assert.match(String(e?.message), /not supported by the current model/)
      return true
    }
  )
  assert.deepEqual(thinkingLevels, [], 'unsupported levels must be rejected before reaching pi')
})

test('PiAcpAgent: setSessionConfigOption accepts max on a Kimi-like max-only model', async () => {
  const conn = new FakeAgentSideConnection()
  const thinkingLevels: string[] = []
  const state = {
    thinkingLevel: 'max',
    model: {
      provider: 'kimi',
      id: 'k3',
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: 'max' }
    }
  }
  const session = {
    sessionId: 's1',
    cwd: TEST_CWD,
    ...fakeSessionConfigSync(conn),
    proc: {
      async getAvailableModels() {
        return { models: [{ provider: 'kimi', id: 'k3', name: 'K3' }] }
      },
      async getState() {
        return state
      },
      async setThinkingLevel(level: string) {
        thinkingLevels.push(level)
      }
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn))
  ;(agent as any).sessions = new FakeSessions(session) as any

  const result = await agent.setSessionConfigOption({ sessionId: 's1', configId: 'thought_level', value: 'max' } as any)

  assert.deepEqual(thinkingLevels, ['max'])
  const thought = result.configOptions.find(option => option.id === 'thought_level')
  assert.equal(thought?.currentValue, 'max')
  assert.deepEqual(
    (thought as any)?.options.map((o: any) => o.value),
    ['max'],
    'only the model-supported levels are advertised'
  )
})

test('PiAcpAgent: model switch refreshes advertised thinking levels for the new model', async () => {
  const conn = new FakeAgentSideConnection()
  const state: any = {
    thinkingLevel: 'high',
    model: { provider: 'test', id: 'plain', reasoning: true }
  }
  const session = {
    sessionId: 's1',
    cwd: TEST_CWD,
    ...fakeSessionConfigSync(conn),
    proc: {
      async getAvailableModels() {
        return {
          models: [
            { provider: 'test', id: 'plain', name: 'Plain' },
            { provider: 'test', id: 'deep', name: 'Deep' }
          ]
        }
      },
      async getState() {
        return state
      },
      async setModel(provider: string, modelId: string) {
        state.model = {
          provider,
          id: modelId,
          reasoning: true,
          thinkingLevelMap: { xhigh: 'xhigh', max: 'max' }
        }
      }
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn))
  ;(agent as any).sessions = new FakeSessions(session) as any

  const result = await agent.setSessionConfigOption({ sessionId: 's1', configId: 'model', value: 'test/deep' } as any)
  const thought = result.configOptions.find(option => option.id === 'thought_level')
  assert.deepEqual(
    (thought as any)?.options.map((o: any) => o.value),
    ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    'config refresh after a model change includes the new model levels (incl. max)'
  )
})

test('PiAcpAgent: boolean autocompact config option requires capability negotiation on v1, verifies writes, and rejects wrong types', async () => {
  const makeFixture = () => {
    const conn = new FakeAgentSideConnection()
    const state = {
      thinkingLevel: 'off',
      autoCompactionEnabled: true as unknown,
      model: { provider: 'test', id: 'plain', reasoning: false }
    }
    const calls: boolean[] = []
    let applyToggle = true
    const session = {
      sessionId: 's1',
      cwd: TEST_CWD,
      ...fakeSessionConfigSync(conn),
      proc: {
        async getAvailableModels() {
          return { models: [{ provider: 'test', id: 'plain', name: 'Plain' }] }
        },
        async getState() {
          return state
        },
        async setAutoCompaction(enabled: boolean) {
          calls.push(enabled)
          if (applyToggle) state.autoCompactionEnabled = enabled
        }
      }
    }
    const agent = new PiAcpAgent(asAgentConn(conn))
    ;(agent as any).sessions = new FakeSessions(session) as any
    ;(agent as any).scheduleDeferred = () => {}
    return {
      conn,
      state,
      calls,
      agent,
      setApplyToggle: (v: boolean) => {
        applyToggle = v
      }
    }
  }

  // Without clientCapabilities.session.configOptions.boolean, autocompact is omitted and rejected.
  {
    const { agent } = makeFixture()
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} } as any)
    const created = await agent.newSession({ cwd: TEST_CWD, mcpServers: [] } as any)
    assert.equal(
      created.configOptions?.some(o => o.id === 'autocompact'),
      false,
      'unnegotiated v1 client must not receive boolean autocompact option'
    )
    await assert.rejects(
      () =>
        agent.setSessionConfigOption({
          sessionId: 's1',
          configId: 'autocompact',
          type: 'boolean',
          value: false
        } as any),
      (err: unknown) => (err as { code?: number }).code === -32602
    )
  }

  // With clientCapabilities.session.configOptions.boolean: {}, autocompact is advertised and writable.
  {
    const { conn, state, calls, agent, setApplyToggle } = makeFixture()
    await agent.initialize({
      protocolVersion: 1,
      clientCapabilities: { session: { configOptions: { boolean: {} } } }
    } as any)

    const created = await agent.newSession({ cwd: TEST_CWD, mcpServers: [] } as any)
    const autoOpt = created.configOptions?.find(o => o.id === 'autocompact')
    assert.deepEqual(autoOpt, {
      type: 'boolean',
      id: 'autocompact',
      name: 'Auto-compaction',
      description: 'Automatically compact context when nearly full (persists to Pi settings)',
      currentValue: true
    })

    const updated = await agent.setSessionConfigOption({
      sessionId: 's1',
      configId: 'autocompact',
      type: 'boolean',
      value: false
    } as any)
    assert.deepEqual(calls, [false])
    assert.equal(updated.configOptions.find(o => o.id === 'autocompact')?.currentValue, false)
    assert.equal(
      conn.updates.some(
        u =>
          u.update.sessionUpdate === 'config_option_update' &&
          u.update.configOptions.some(o => o.id === 'autocompact' && o.currentValue === false)
      ),
      true,
      'emits config_option_update with updated autocompact value'
    )

    // Non-boolean value rejected with Invalid params.
    await assert.rejects(
      () => agent.setSessionConfigOption({ sessionId: 's1', configId: 'autocompact', value: 'false' } as any),
      (err: unknown) => (err as { code?: number }).code === -32602
    )

    // Fails closed if Pi does not reflect the new autoCompactionEnabled state.
    setApplyToggle(false)
    await assert.rejects(
      () =>
        agent.setSessionConfigOption({
          sessionId: 's1',
          configId: 'autocompact',
          type: 'boolean',
          value: true
        } as any),
      (err: unknown) => (err as { code?: number }).code === -32603
    )

    // Non-boolean autoCompactionEnabled in Pi state omits the option instead of fabricating a value,
    // and rejects writes with -32602 without calling setAutoCompaction.
    state.autoCompactionEnabled = undefined
    const callsBeforeOmitted = calls.length
    const omitted = await agent.newSession({ cwd: TEST_CWD, mcpServers: [] } as any)
    assert.equal(
      omitted.configOptions?.some(o => o.id === 'autocompact'),
      false,
      'omits autocompact when Pi state does not report a boolean'
    )
    await assert.rejects(
      () =>
        agent.setSessionConfigOption({
          sessionId: 's1',
          configId: 'autocompact',
          type: 'boolean',
          value: false
        } as any),
      (err: unknown) => (err as { code?: number }).code === -32602
    )
    assert.equal(calls.length, callsBeforeOmitted, 'unadvertised autocompact must not call setAutoCompaction')
  }
})
