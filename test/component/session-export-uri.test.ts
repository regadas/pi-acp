import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiAcpSession } from '../../src/acp/session.js'
import type { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

test('PiAcpAgent: /export emits a percent-encoded file URI for paths with special characters', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp export ü-'))
  const sessionFile = join(dir, 'session.jsonl')
  writeFileSync(sessionFile, JSON.stringify({ type: 'session', id: 's1' }) + '\n', 'utf8')
  const exportedPath = join(dir, 'pi session export.html')

  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  proc.state = { isStreaming: false, sessionFile, messageCount: 3 }
  ;(proc as any).exportHtml = async (outputPath?: string) => {
    assert.ok(outputPath?.endsWith('.html'))
    return { path: exportedPath }
  }

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: dir,
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const agent = new PiAcpAgent(asAgentConn(conn))
  ;(agent as any).sessions = {
    maybeGet: (id: string) => (id === 's1' ? session : undefined),
    close: () => {}
  }

  const result = await agent.prompt({ sessionId: 's1', prompt: [{ type: 'text', text: '/export' }] } as any)
  assert.equal(result.stopReason, 'end_turn')

  const link = conn.updates
    .map(u => (u as any).update)
    .find(u => u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'resource_link')
  assert.ok(link, 'expected a resource_link chunk')
  assert.equal(link.content.uri, pathToFileURL(exportedPath).href)
  assert.match(link.content.uri, /^file:\/\/\//)
  assert.ok(link.content.uri.includes('pi%20session%20export.html'), 'spaces must be percent-encoded')
})

test(
  'PiAcpAgent: /export preserves symlink + .. cwd physically and emits a URI to the exact physical file',
  { skip: process.platform === 'win32' },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-acp-export-symlink-'))
    const workspace = join(root, 'workspace')
    const other = join(root, 'other')
    const nested = join(other, 'nested')
    const third = join(root, 'third')
    const thirdNested = join(third, 'nested')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(nested, { recursive: true })
    mkdirSync(thirdNested, { recursive: true })
    const linkPath = join(workspace, 'link')
    symlinkSync(nested, linkPath, 'dir')

    const rawCwd = `${linkPath}/..`
    const sessionFile = join(root, 'session.jsonl')
    writeFileSync(sessionFile, JSON.stringify({ type: 'session', id: 's1' }) + '\n', 'utf8')

    const conn = new FakeAgentSideConnection()
    const proc = new FakePiRpcProcess()
    proc.state = { isStreaming: false, sessionFile, messageCount: 2 }
    let observedOutputPath: string | undefined
    ;(proc as unknown as { exportHtml: (outputPath?: string) => Promise<{ path: string }> }).exportHtml = async (
      outputPath?: string
    ) => {
      assert.ok(outputPath, 'expected outputPath to be provided')
      observedOutputPath = outputPath
      writeFileSync(outputPath, '<html>exported</html>', 'utf8')
      // Retarget the symlink after writing to prove /export resolved the physical directory
      // before calling exportHtml rather than re-resolving the symlink after the RPC.
      unlinkSync(linkPath)
      symlinkSync(thirdNested, linkPath, 'dir')
      return { path: outputPath }
    }

    const session = new PiAcpSession({
      sessionId: 's1',
      cwd: rawCwd,
      proc: proc as unknown as PiRpcProcess,
      conn: asAgentConn(conn)
    })

    const agent = new PiAcpAgent(asAgentConn(conn))
    ;(
      agent as unknown as {
        sessions: { maybeGet: (id: string) => PiAcpSession | undefined; close: () => void }
      }
    ).sessions = {
      maybeGet: (id: string) => (id === 's1' ? session : undefined),
      close: () => {}
    }

    try {
      const result = await agent.prompt({ sessionId: 's1', prompt: [{ type: 'text', text: '/export' }] })
      assert.equal(result.stopReason, 'end_turn')

      const expectedPhysical = realpathSync(join(other, 'pi-session-s1.html'))
      assert.equal(observedOutputPath, expectedPhysical, 'outputPath passed to exportHtml must already be in "other"')
      assert.equal(existsSync(expectedPhysical), true, 'exported file must exist in physical "other" dir')
      assert.equal(
        existsSync(join(workspace, 'pi-session-s1.html')),
        false,
        'lexically collapsed "workspace" dir must not receive the exported file'
      )
      assert.equal(
        existsSync(join(third, 'pi-session-s1.html')),
        false,
        'retargeted "third" dir must not receive the exported file'
      )

      const link = conn.updates
        .map(u => u.update)
        .find(u => u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'resource_link')
      assert.ok(link && link.sessionUpdate === 'agent_message_chunk' && link.content.type === 'resource_link')
      assert.equal(fileURLToPath(link.content.uri), expectedPhysical)
    } finally {
      session.dispose()
    }
  }
)

test(
  'PiAcpAgent: /export rejects non-directory symlink predecessor before .. with ENOTDIR',
  { skip: process.platform === 'win32' },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-acp-export-enotdir-'))
    const workspace = join(root, 'workspace')
    const other = join(root, 'other')
    const nested = join(other, 'nested')
    const regularFile = join(other, 'file')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(nested, { recursive: true })
    writeFileSync(regularFile, 'not a directory', 'utf8')
    const linkPath = join(workspace, 'link')
    symlinkSync(nested, linkPath, 'dir')

    const rawCwd = `${linkPath}/..`
    const sessionFile = join(root, 'session.jsonl')
    writeFileSync(sessionFile, JSON.stringify({ type: 'session', id: 's1' }) + '\n', 'utf8')

    const conn = new FakeAgentSideConnection()
    const proc = new FakePiRpcProcess()
    proc.state = { isStreaming: false, sessionFile, messageCount: 2 }
    let exportHtmlCalls = 0
    ;(proc as unknown as { exportHtml: (outputPath?: string) => Promise<{ path: string }> }).exportHtml = async () => {
      exportHtmlCalls++
      throw new Error('exportHtml should not be called')
    }

    const session = new PiAcpSession({
      sessionId: 's1',
      cwd: rawCwd,
      proc: proc as unknown as PiRpcProcess,
      conn: asAgentConn(conn)
    })

    const agent = new PiAcpAgent(asAgentConn(conn))
    ;(
      agent as unknown as {
        sessions: { maybeGet: (id: string) => PiAcpSession | undefined; close: () => void }
      }
    ).sessions = {
      maybeGet: (id: string) => (id === 's1' ? session : undefined),
      close: () => {}
    }

    // Retarget link to a regular file before /export so `workspace/link/..` traverses a non-directory.
    unlinkSync(linkPath)
    symlinkSync(regularFile, linkPath)

    try {
      const result = await agent.prompt({ sessionId: 's1', prompt: [{ type: 'text', text: '/export' }] })
      assert.equal(result.stopReason, 'end_turn')
      assert.equal(exportHtmlCalls, 0, 'exportHtml must not be called when cwd fails ENOTDIR')

      const message = conn.updates
        .map(u => u.update)
        .find(u => u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text')
      assert.ok(message && message.sessionUpdate === 'agent_message_chunk' && message.content.type === 'text')
      assert.match(message.content.text, /^Export failed:.*ENOTDIR/)
      assert.equal(existsSync(join(other, 'pi-session-s1.html')), false, 'no file must be written in other')
      assert.equal(existsSync(join(workspace, 'pi-session-s1.html')), false, 'no file must be written in workspace')
    } finally {
      session.dispose()
    }
  }
)
