import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import type { SessionManager } from '../../src/acp/session-manager.js'
import {
  FakeAgentSideConnection,
  FakePiRpcProcess,
  FakeSessionManager,
  FakeSessionStore,
  asAgentConn,
  createTempDir,
  fakeSessionConfigSync,
  stubPiSpawn
} from '../helpers/fakes.js'

test('PiAcpAgent: prompt auto-restores a missing session from SessionStore', async t => {
  const conn = new FakeAgentSideConnection()
  const promptCalls: Array<{ message: string; images: unknown[] }> = []
  const spawnCalls: unknown[] = []

  const sessions = new FakeSessionManager({
    createSession: (sessionId, params) => ({
      sessionId,
      cwd: params.cwd as string,
      proc: params.proc,
      async prompt(message: string, images: unknown[]) {
        promptCalls.push({ message, images })
        return 'end_turn'
      },
      async cancel() {},
      wasCancelRequested() {
        return false
      }
    })
  })

  stubPiSpawn(t, async params => {
    spawnCalls.push(params)
    const proc = new FakePiRpcProcess()
    // Restore validation requires pi to report the requested session.
    proc.state = {
      isStreaming: false,
      sessionId: 'stored-session',
      sessionFile: '/tmp/store-project/session.jsonl'
    }
    return proc
  })

  const store = new FakeSessionStore({
    sessionId: 'stored-session',
    cwd: '/tmp/store-project',
    sessionFile: '/tmp/store-project/session.jsonl',
    updatedAt: new Date().toISOString()
  })
  const agent = new PiAcpAgent(asAgentConn(conn), store.asSessionStore())
  ;(agent as unknown as { sessions: SessionManager }).sessions = sessions.asSessionManager()

  const result = await agent.prompt({
    sessionId: 'stored-session',
    prompt: [{ type: 'text', text: 'hello again' }]
  } as any)

  assert.equal(result.stopReason, 'end_turn')
  assert.deepEqual(spawnCalls, [
    {
      cwd: '/tmp/store-project',
      sessionPath: '/tmp/store-project/session.jsonl',
      piCommand: process.env.PI_ACP_PI_COMMAND
    }
  ])
  assert.deepEqual(promptCalls, [{ message: 'hello again', images: [] }])
  assert.deepEqual(store.upserts, [
    {
      sessionId: 'stored-session',
      cwd: '/tmp/store-project',
      sessionFile: '/tmp/store-project/session.jsonl',
      additionalDirectories: []
    }
  ])
})

test('PiAcpAgent: setSessionConfigOption auto-restores via pi session discovery when SessionStore misses', async t => {
  const conn = new FakeAgentSideConnection()
  const root = createTempDir(t, 'pi-acp-restore-fallback-')
  const sessionsDir = join(root, 'sessions', '--tmp--fallback-project--')
  const sessionFile = join(sessionsDir, '0000_restore_fallback.jsonl')
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR

  mkdirSync(sessionsDir, { recursive: true })
  writeFileSync(
    sessionFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'fallback-session',
      timestamp: '2026-06-16T00:00:00.000Z',
      cwd: '/tmp/fallback-project'
    }) + '\n',
    'utf-8'
  )

  process.env.PI_CODING_AGENT_DIR = root
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir
  })

  const setModelCalls: Array<{ provider: string; modelId: string }> = []
  const spawnCalls: unknown[] = []
  const state = {
    thinkingLevel: 'medium',
    model: { provider: 'test', id: 'alpha' },
    // Restore validation requires pi to report the requested session.
    sessionId: 'fallback-session',
    sessionFile
  }

  const sessions = new FakeSessionManager({
    createSession: (sessionId, params) => ({
      sessionId,
      cwd: params.cwd as string,
      proc: params.proc,
      ...fakeSessionConfigSync(conn)
    })
  })

  stubPiSpawn(t, async params => {
    spawnCalls.push(params)
    const proc = new FakePiRpcProcess()
    proc.getAvailableModels = async () => ({
      models: [
        { provider: 'test', id: 'alpha', name: 'Alpha' },
        { provider: 'test', id: 'beta', name: 'Beta' }
      ]
    })
    proc.getState = async () => state
    proc.setModel = async (provider: string, modelId: string) => {
      setModelCalls.push({ provider, modelId })
      state.model = { provider, id: modelId }
    }
    return proc
  })

  const store = new FakeSessionStore()
  const agent = new PiAcpAgent(asAgentConn(conn), store.asSessionStore())
  ;(agent as unknown as { sessions: SessionManager }).sessions = sessions.asSessionManager()

  const result = await agent.setSessionConfigOption({
    sessionId: 'fallback-session',
    configId: 'model',
    value: 'test/beta'
  } as any)

  assert.deepEqual(spawnCalls, [
    {
      cwd: '/tmp/fallback-project',
      sessionPath: sessionFile,
      piCommand: process.env.PI_ACP_PI_COMMAND
    }
  ])
  assert.deepEqual(setModelCalls, [{ provider: 'test', modelId: 'beta' }])
  assert.equal(result.configOptions.find(option => option.id === 'model')?.currentValue, 'test/beta')
  assert.deepEqual(store.upserts, [
    {
      sessionId: 'fallback-session',
      cwd: '/tmp/fallback-project',
      sessionFile
    },
    {
      sessionId: 'fallback-session',
      cwd: '/tmp/fallback-project',
      sessionFile,
      additionalDirectories: []
    }
  ])
  assert.deepEqual(conn.updates, [
    {
      sessionId: 'fallback-session',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: result.configOptions
      }
    }
  ])
})

test('PiAcpAgent: restore discovery receives the request cwd', async t => {
  const conn = new FakeAgentSideConnection()
  const requestedCwd = '/tmp/requested-project'
  const sessionFile = '/tmp/requested-project/custom/s.jsonl'
  const observedCwds: Array<string | undefined> = []
  const sessions = new FakeSessionManager({
    createSession: (sessionId, params) => ({
      sessionId,
      cwd: params.cwd as string,
      proc: params.proc
    })
  })
  stubPiSpawn(t, async () => {
    const proc = new FakePiRpcProcess()
    proc.state = { sessionId: 'requested-session', sessionFile }
    return proc
  })

  const agent = new PiAcpAgent(asAgentConn(conn), new FakeSessionStore().asSessionStore()) as any
  agent.repository = {
    async find(sessionId: string, cwd?: string) {
      observedCwds.push(cwd)
      return { sessionId, cwd: requestedCwd, sessionFile, title: null, updatedAt: null }
    }
  }
  agent.sessions = sessions.asSessionManager()

  const restored = await agent.restoreSession('requested-session', { cwd: requestedCwd })
  assert.equal(restored.cwd, requestedCwd)
  assert.deepEqual(observedCwds, [requestedCwd])
})

test('PiAcpAgent: active and in-flight restores still validate a request cwd', async () => {
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection())) as any
  const recorded = { sessionId: 'cwd-session', cwd: '/tmp/recorded', proc: {} }
  const sessions = new FakeSessionManager({ session: recorded, createSession: () => recorded })
  agent.sessions = sessions.asSessionManager()

  await assert.rejects(() => agent.restoreSession('cwd-session', { cwd: '/tmp/wrong' }), /does not match/i)

  sessions.remove('cwd-session')
  agent.control('cwd-session').restoring = Promise.resolve(recorded)
  await assert.rejects(() => agent.restoreSession('cwd-session', { cwd: '/tmp/wrong' }), /does not match/i)
})

test('PiAcpAgent: many stale cancels leave no epochs and spawn no restore process', async t => {
  const conn = new FakeAgentSideConnection()
  const spawnCalls: unknown[] = []

  stubPiSpawn(t, async params => {
    spawnCalls.push(params)
    return new FakePiRpcProcess()
  })

  const agent = new PiAcpAgent(asAgentConn(conn))
  ;(agent as unknown as { sessions: SessionManager }).sessions = new FakeSessionManager({
    createSession: () => {
      throw new Error('cancel should not restore a missing session')
    }
  }).asSessionManager()

  for (let i = 0; i < 1_000; i++) await agent.cancel({ sessionId: `stale-${i}` } as any)

  assert.equal((agent as any).sessionControls.size, 0)
  assert.deepEqual(spawnCalls, [])
  assert.deepEqual(conn.updates, [])
})
