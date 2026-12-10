import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpAgent } from '../../src/acp/agent.js'
import type { SessionManager } from '../../src/acp/session-manager.js'
import { PiAcpSession } from '../../src/acp/session.js'
import {
  FakeAgentSideConnection,
  FakePiRpcProcess,
  FakeSessionManager,
  asAgentConn,
  lastAgentMessageText
} from '../helpers/fakes.js'

function makeSession(conn: FakeAgentSideConnection, proc: FakePiRpcProcess): PiAcpSession {
  return new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    proc: proc as any,
    conn: asAgentConn(conn)
  })
}

function makeAgent(conn: FakeAgentSideConnection, proc: FakePiRpcProcess): PiAcpAgent {
  const agent = new PiAcpAgent(asAgentConn(conn))
  ;(agent as unknown as { sessions: SessionManager }).sessions = new FakeSessionManager(
    makeSession(conn, proc)
  ).asSessionManager()
  return agent
}

test('PiAcpAgent: /steering reports current steeringMode', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess() as any
  proc.getState = async () => ({ steeringMode: 'all' })

  const agent = makeAgent(conn, proc)

  const res = await agent.prompt({
    sessionId: 's1',
    prompt: [{ type: 'text', text: '/steering' }]
  } as any)

  assert.equal(res.stopReason, 'end_turn')
  assert.match(lastAgentMessageText(conn), /Steering mode: all/)
})

test('PiAcpAgent: /steering sets steering mode', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess() as any
  let setTo: string | null = null
  proc.getState = async () => ({ steeringMode: 'all' })
  proc.setSteeringMode = async (m: string) => {
    setTo = m
  }

  const agent = makeAgent(conn, proc)

  const res = await agent.prompt({
    sessionId: 's1',
    prompt: [{ type: 'text', text: '/steering one-at-a-time' }]
  } as any)

  assert.equal(res.stopReason, 'end_turn')
  assert.equal(setTo, 'one-at-a-time')
  assert.match(lastAgentMessageText(conn), /Steering mode set to: one-at-a-time/)
})

test('PiAcpAgent: /steering rejects invalid value', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess() as any
  let called = false
  proc.getState = async () => ({ steeringMode: 'all' })
  proc.setSteeringMode = async () => {
    called = true
  }

  const agent = makeAgent(conn, proc)

  const res = await agent.prompt({
    sessionId: 's1',
    prompt: [{ type: 'text', text: '/steering nope' }]
  } as any)

  assert.equal(res.stopReason, 'end_turn')
  assert.equal(called, false)
  assert.match(lastAgentMessageText(conn), /Usage: \/steering/)
})

test('PiAcpAgent: /follow-up reports current followUpMode', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess() as any
  proc.getState = async () => ({ followUpMode: 'one-at-a-time' })

  const agent = makeAgent(conn, proc)

  const res = await agent.prompt({
    sessionId: 's1',
    prompt: [{ type: 'text', text: '/follow-up' }]
  } as any)

  assert.equal(res.stopReason, 'end_turn')
  assert.match(lastAgentMessageText(conn), /Follow-up mode: one-at-a-time/)
})

test('PiAcpAgent: /follow-up sets follow-up mode', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess() as any
  let setTo: string | null = null
  proc.getState = async () => ({ followUpMode: 'one-at-a-time' })
  proc.setFollowUpMode = async (m: string) => {
    setTo = m
  }

  const agent = makeAgent(conn, proc)

  const res = await agent.prompt({
    sessionId: 's1',
    prompt: [{ type: 'text', text: '/follow-up all' }]
  } as any)

  assert.equal(res.stopReason, 'end_turn')
  assert.equal(setTo, 'all')
  assert.match(lastAgentMessageText(conn), /Follow-up mode set to: all/)
})

test('PiAcpAgent: /follow-up rejects invalid value', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess() as any
  let called = false
  proc.getState = async () => ({ followUpMode: 'one-at-a-time' })
  proc.setFollowUpMode = async () => {
    called = true
  }

  const agent = makeAgent(conn, proc)

  const res = await agent.prompt({
    sessionId: 's1',
    prompt: [{ type: 'text', text: '/follow-up ???' }]
  } as any)

  assert.equal(res.stopReason, 'end_turn')
  assert.equal(called, false)
  assert.match(lastAgentMessageText(conn), /Usage: \/follow-up/)
})
