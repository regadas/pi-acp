import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { RequestError, type SystemPrompt } from '@agentclientprotocol/sdk/unstable'
import {
  clientSystemPromptsEqual,
  parseClientSystemPromptEnv,
  type ClientSystemPrompt
} from '../../src/pi-rpc/client-system-prompt.js'
import {
  MAX_CLIENT_SYSTEM_PROMPT_ENV_BYTES,
  MAX_CLIENT_SYSTEM_PROMPT_ENV_BYTES_WIN32,
  SYSTEM_PROMPT_CAPABILITY,
  maxClientSystemPromptEnvBytes,
  normalizeClientSystemPrompt
} from '../../src/acp/system-prompt.js'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { SessionStore } from '../../src/acp/session-store.js'
import { SessionManager } from '../../src/acp/session-manager.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

const isInvalidParams = (err: unknown): boolean => err instanceof RequestError && err.code === -32602

test('normalizeClientSystemPrompt: handles absent, valid single/multi-block append & override', () => {
  assert.equal(normalizeClientSystemPrompt(undefined), undefined)
  assert.equal(normalizeClientSystemPrompt(null), undefined)

  assert.deepEqual(
    normalizeClientSystemPrompt({
      mode: 'append',
      content: [{ type: 'text', text: 'Prefer concise answers.' }]
    }),
    { mode: 'append', text: 'Prefer concise answers.' }
  )

  assert.deepEqual(
    normalizeClientSystemPrompt({
      mode: 'override',
      content: [
        { type: 'text', text: 'You are a reviewer.' },
        { type: 'text', text: 'Flag only concrete bugs.' }
      ]
    }),
    { mode: 'override', text: 'You are a reviewer.\n\nFlag only concrete bugs.' }
  )
})

test('normalizeClientSystemPrompt: rejects invalid shapes, modes, empty content, and non-text blocks with -32602', () => {
  for (const invalid of [
    'plain string',
    123,
    [],
    { mode: 'replace', content: [{ type: 'text', text: 'hi' }] },
    { mode: '', content: [{ type: 'text', text: 'hi' }] },
    { mode: 'append' },
    { mode: 'append', content: 'not-array' },
    { mode: 'append', content: [] },
    { mode: 'override', content: [] },
    { mode: 'append', content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }] },
    {
      mode: 'append',
      content: [
        { type: 'text', text: 'ok' },
        { type: 'resource_link', uri: 'file:///a', name: 'a' }
      ]
    },
    { mode: 'append', content: [{ type: 'text', text: 42 }] },
    { mode: 'append', content: [null] },
    { mode: 'append', content: [{ type: 'text', text: 'x'.repeat(MAX_CLIENT_SYSTEM_PROMPT_ENV_BYTES + 1) }] }
  ]) {
    assert.throws(
      () => normalizeClientSystemPrompt(invalid as unknown as SystemPrompt),
      isInvalidParams,
      `expected -32602 for ${JSON.stringify(invalid)}`
    )
  }

  // Windows cmd.exe env cap is tighter (8,000 bytes).
  assert.equal(maxClientSystemPromptEnvBytes('win32'), MAX_CLIENT_SYSTEM_PROMPT_ENV_BYTES_WIN32)
  assert.throws(
    () =>
      normalizeClientSystemPrompt(
        { mode: 'append', content: [{ type: 'text', text: 'x'.repeat(MAX_CLIENT_SYSTEM_PROMPT_ENV_BYTES_WIN32) }] },
        maxClientSystemPromptEnvBytes('win32')
      ),
    isInvalidParams,
    'expected -32602 above Windows cmd.exe env cap'
  )
})

test('parseClientSystemPromptEnv: strict JSON parse returns undefined on absent or malformed input', () => {
  assert.equal(parseClientSystemPromptEnv(undefined), undefined)
  assert.equal(parseClientSystemPromptEnv(''), undefined)
  assert.equal(parseClientSystemPromptEnv('{not json'), undefined)
  assert.equal(parseClientSystemPromptEnv('null'), undefined)
  assert.equal(parseClientSystemPromptEnv('[]'), undefined)
  assert.equal(parseClientSystemPromptEnv(JSON.stringify({ mode: 'other', text: 'x' })), undefined)
  assert.equal(parseClientSystemPromptEnv(JSON.stringify({ mode: 'append', text: 123 })), undefined)

  assert.deepEqual(parseClientSystemPromptEnv(JSON.stringify({ mode: 'append', text: 'extra', ignored: true })), {
    mode: 'append',
    text: 'extra'
  })
  assert.deepEqual(parseClientSystemPromptEnv(JSON.stringify({ mode: 'override', text: '' })), {
    mode: 'override',
    text: ''
  })
})

test('clientSystemPromptsEqual: compares optional mode and text', () => {
  assert.equal(clientSystemPromptsEqual(undefined, undefined), true)
  assert.equal(clientSystemPromptsEqual({ mode: 'append', text: 'a' }, undefined), false)
  assert.equal(clientSystemPromptsEqual(undefined, { mode: 'append', text: 'a' }), false)
  assert.equal(clientSystemPromptsEqual({ mode: 'append', text: 'a' }, { mode: 'append', text: 'a' }), true)
  assert.equal(clientSystemPromptsEqual({ mode: 'append', text: 'a' }, { mode: 'override', text: 'a' }), false)
  assert.equal(clientSystemPromptsEqual({ mode: 'append', text: 'a' }, { mode: 'append', text: 'b' }), false)
  assert.deepEqual(SYSTEM_PROMPT_CAPABILITY, { mode: { override: {} } })
})

type SpawnCall = { cwd: string; sessionPath?: string; systemPrompt?: ClientSystemPrompt }

function makeAgent(sessionId: string, sessionFile: string) {
  const conn = new FakeAgentSideConnection()
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-sp-agent-'))
  const store = new SessionStore(join(dir, 'session-map.json'))
  const spawnCalls: SpawnCall[] = []
  const spawnedProcs: FakePiRpcProcess[] = []
  const originalSpawn = PiRpcProcess.spawn

  const agent = new PiAcpAgent(asAgentConn(conn), store) as unknown as Record<string, unknown>
  agent.sessions = new SessionManager(store)
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: SpawnCall) => {
    spawnCalls.push(params)
    const proc = new FakePiRpcProcess()
    spawnedProcs.push(proc)
    proc.terminateOnDispose = true
    proc.state = {
      isStreaming: false,
      sessionId,
      sessionFile,
      thinkingLevel: 'medium',
      model: { provider: 'test', id: 'model', reasoning: true }
    }
    proc.availableThinkingLevels = ['off', 'low', 'medium', 'high']
    return proc
  }

  return {
    agent: agent as unknown as PiAcpAgent,
    store,
    spawnCalls,
    spawnedProcs,
    restoreSpawn: () => {
      ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
    }
  }
}

function seedSession(cwd: string, sessionId: string, sessionFile: string): string {
  mkdirSync(dirname(sessionFile), { recursive: true })
  writeFileSync(
    sessionFile,
    [
      JSON.stringify({ type: 'session', id: sessionId, cwd }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-10-16T00:00:00.000Z',
        message: { role: 'user', content: 'hi' }
      })
    ].join('\n') + '\n',
    'utf-8'
  )
  return sessionFile
}

test('PiAcpAgent: v1 session/new, session/resume, session/load handle systemPrompt without persisting to the adapter session map', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-sp-lifecycle-'))
  const sessionId = 'sp-lifecycle-session'
  const sessionFile = seedSession(cwd, sessionId, join(cwd, 'sessions', `${sessionId}.jsonl`))
  const harness = makeAgent(sessionId, sessionFile)
  t.after(() => {
    harness.restoreSpawn()
    harness.agent.dispose()
  })

  const appendA: SystemPrompt = { mode: 'append', content: [{ type: 'text', text: 'Prompt A' }] }
  const overrideB: SystemPrompt = { mode: 'override', content: [{ type: 'text', text: 'Prompt B' }] }

  await harness.agent.newSession({ cwd, mcpServers: [], systemPrompt: appendA })
  assert.deepEqual(harness.spawnCalls[0]?.systemPrompt, { mode: 'append', text: 'Prompt A' })
  assert.equal('systemPrompt' in (harness.store.get(sessionId) ?? {}), false, 'systemPrompt is never persisted')

  // Lazy config mutation and prompt reuse the live child without restarting it.
  await harness.agent.setSessionConfigOption({ sessionId, configId: 'thought_level', value: 'high' })
  await harness.agent.prompt({ sessionId, prompt: [{ type: 'text', text: '/steering' }] })
  assert.equal(harness.spawnCalls.length, 1, 'lazy config/prompt restores must not restart the live child')
  assert.equal(harness.spawnedProcs[0]!.disposeCount, 0)

  // Resume with equal systemPrompt reuses the live child.
  await harness.agent.resumeSession({ sessionId, cwd, mcpServers: [], systemPrompt: appendA })
  assert.equal(harness.spawnCalls.length, 1, 'identical systemPrompt reuses the live child')
  assert.equal(harness.spawnedProcs[0]!.disposeCount, 0)

  // Invalid systemPrompt on resume/load fails synchronously BEFORE tearing down the live child.
  await assert.rejects(
    () =>
      harness.agent.resumeSession({
        sessionId,
        cwd,
        mcpServers: [],
        systemPrompt: { mode: 'bogus', content: [{ type: 'text', text: 'x' }] }
      }),
    isInvalidParams
  )
  await assert.rejects(
    () =>
      harness.agent.loadSession({
        sessionId,
        cwd,
        mcpServers: [],
        systemPrompt: { mode: 'append', content: [] }
      }),
    isInvalidParams
  )
  assert.equal(harness.spawnedProcs[0]!.disposeCount, 0, 'invalid systemPrompt must not tear down the live child')
  assert.equal(harness.spawnCalls.length, 1)

  // Resume with changed systemPrompt replaces the live child via fenced teardown.
  await harness.agent.resumeSession({ sessionId, cwd, mcpServers: [], systemPrompt: overrideB })
  assert.equal(harness.spawnCalls.length, 2)
  assert.equal(harness.spawnedProcs[0]!.disposeCount, 1)
  assert.deepEqual(harness.spawnCalls[1]?.systemPrompt, { mode: 'override', text: 'Prompt B' })

  // Resume with omitted systemPrompt clears it and replaces the live child.
  await harness.agent.resumeSession({ sessionId, cwd, mcpServers: [] })
  assert.equal(harness.spawnCalls.length, 3)
  assert.equal(harness.spawnedProcs[1]!.disposeCount, 1)
  assert.equal(harness.spawnCalls[2]?.systemPrompt, undefined)

  // Load with explicit systemPrompt spawns with it.
  await harness.agent.loadSession({ sessionId, cwd, mcpServers: [], systemPrompt: appendA })
  assert.equal(harness.spawnCalls.length, 4)
  assert.deepEqual(harness.spawnCalls[3]?.systemPrompt, { mode: 'append', text: 'Prompt A' })

  // If the open session's Pi subprocess crashes/quarantines and is evicted, a
  // lazy restore via prompt() preserves the open session's systemPrompt until close.
  harness.spawnedProcs[3]!.emitTermination({ code: 1, signal: null, expected: false, stderrTail: 'crash' })
  await harness.agent.prompt({ sessionId, prompt: [{ type: 'text', text: '/steering' }] })
  assert.equal(harness.spawnCalls.length, 5)
  assert.deepEqual(
    harness.spawnCalls[4]?.systemPrompt,
    { mode: 'append', text: 'Prompt A' },
    'lazy restore after unexpected child exit preserves the open session systemPrompt'
  )

  // Explicit close clears the in-memory session systemPrompt so a later bare prompt restores without it.
  await harness.agent.closeSession({ sessionId })
  await harness.agent.prompt({ sessionId, prompt: [{ type: 'text', text: '/steering' }] })
  assert.equal(harness.spawnCalls.length, 6)
  assert.equal(harness.spawnCalls[5]?.systemPrompt, undefined, 'closeSession clears the open session systemPrompt')

  // Same-tick resume with systemPrompt + closeSession must leave no leaked prompt after close resolves.
  const sameTickResume = harness.agent.resumeSession({ sessionId, cwd, mcpServers: [], systemPrompt: overrideB })
  const sameTickClose = harness.agent.closeSession({ sessionId })
  await Promise.allSettled([sameTickResume, sameTickClose])
  const spawnsBeforeBareAfterRace = harness.spawnCalls.length
  await harness.agent.prompt({ sessionId, prompt: [{ type: 'text', text: '/steering' }] })
  assert.equal(harness.spawnCalls.length, spawnsBeforeBareAfterRace + 1)
  assert.equal(
    harness.spawnCalls[spawnsBeforeBareAfterRace]?.systemPrompt,
    undefined,
    'same-tick resume + close must not leave systemPrompt cached for a subsequent bare prompt'
  )

  // A loadSession whose store.upsert fails must not leave its systemPrompt cached for a subsequent bare prompt.
  const origUpsert = harness.store.upsert.bind(harness.store)
  let failUpsertOnce = true
  harness.store.upsert = record => {
    if (failUpsertOnce) {
      failUpsertOnce = false
      throw new Error('simulated store upsert failure')
    }
    return origUpsert(record)
  }
  await assert.rejects(
    () => harness.agent.loadSession({ sessionId, cwd, mcpServers: [], systemPrompt: overrideB }),
    /simulated store upsert failure/
  )
  const spawnsBeforeBareAfterFail = harness.spawnCalls.length
  await harness.agent.prompt({ sessionId, prompt: [{ type: 'text', text: '/steering' }] })
  assert.equal(harness.spawnCalls.length, spawnsBeforeBareAfterFail + 1)
  assert.equal(
    harness.spawnCalls[spawnsBeforeBareAfterFail]?.systemPrompt,
    undefined,
    'failed loadSession store.upsert must not leak systemPrompt into the next lazy restore'
  )
})
