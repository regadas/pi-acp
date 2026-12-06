import test, { beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { RequestError } from '@agentclientprotocol/sdk/unstable'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { forkPiSessionFile, toForkRequestError } from '../../src/acp/session-fork.js'
import { defaultSessionDirectory, resolveSessionDirectory } from '../../src/acp/session-repository.js'
import { SessionStore } from '../../src/acp/session-store.js'
import { PiRpcProcess, PiRpcSpawnError } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

let oldAgentDir: string | undefined
let oldAcpDir: string | undefined
let tempRoot: string

beforeEach(() => {
  oldAgentDir = process.env.PI_CODING_AGENT_DIR
  oldAcpDir = process.env.PI_ACP_DIR
  tempRoot = mkdtempSync(join(tmpdir(), 'pi-acp-fork-'))
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, 'agent')
  process.env.PI_ACP_DIR = join(tempRoot, 'acp')
})

afterEach(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir
  if (oldAcpDir === undefined) delete process.env.PI_ACP_DIR
  else process.env.PI_ACP_DIR = oldAcpDir
  rmSync(tempRoot, { recursive: true, force: true })
})

function writeSessionJsonl(filePath: string, lines: string[], trailingNewline = true): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, lines.join('\n') + (trailingNewline ? '\n' : ''), 'utf8')
}

function sessionIdFromPath(sessionPath: string): string {
  return basename(sessionPath)
    .replace(/^[^_]+_/, '')
    .replace(/\.jsonl$/, '')
}

test('forkPiSessionFile: rewrites header, preserves entries verbatim, and leaves source untouched', async () => {
  const sourceCwd = join(tempRoot, 'src-cwd')
  const targetCwd = join(tempRoot, 'worktree-cwd')
  const targetDir = join(tempRoot, 'target-sessions')
  mkdirSync(sourceCwd, { recursive: true })
  mkdirSync(targetCwd, { recursive: true })

  const sourceFile = join(tempRoot, 'source.jsonl')
  const entry1 = JSON.stringify({
    type: 'message',
    id: 'm1',
    parentId: null,
    timestamp: '2026-01-01T00:00:01.000Z',
    message: { role: 'user', content: 'hello' }
  })
  const entry2 = JSON.stringify({
    type: 'message',
    id: 'm2',
    parentId: 'm1',
    timestamp: '2026-01-01T00:00:02.000Z',
    message: { role: 'assistant', content: [{ type: 'text', text: 'world' }] }
  })
  const sourceHeader = JSON.stringify({
    type: 'session',
    version: 3,
    id: 'src-session-1',
    timestamp: '2026-01-01T00:00:00.000Z',
    cwd: sourceCwd,
    extraField: 'keep-me'
  })
  writeSessionJsonl(sourceFile, [sourceHeader, entry1, entry2])
  // Pin an older mtime so any accidental write to sourceFile is unmistakable.
  const pinnedTime = new Date('2025-06-01T00:00:00.000Z')
  utimesSync(sourceFile, pinnedTime, pinnedTime)
  const beforeBytes = readFileSync(sourceFile)
  const beforeMtimeMs = statSync(sourceFile).mtimeMs

  const forked = await forkPiSessionFile({
    sourceSessionId: 'src-session-1',
    sourceFile,
    targetCwd,
    targetDir
  })

  assert.ok(forked.sessionId && forked.sessionId !== 'src-session-1')
  assert.equal(basename(forked.sessionFile).endsWith(`_${forked.sessionId}.jsonl`), true)
  assert.equal(existsSync(forked.sessionFile), true)

  const rawFork = readFileSync(forked.sessionFile, 'utf8')
  assert.equal(rawFork.endsWith('\n'), true)
  const lines = rawFork.slice(0, -1).split('\n')
  assert.equal(lines.length, 3)

  const forkedHeader = JSON.parse(lines[0]!) as Record<string, unknown>
  assert.equal(forkedHeader.type, 'session')
  assert.equal(forkedHeader.version, 3)
  assert.equal(forkedHeader.id, forked.sessionId)
  assert.notEqual(forkedHeader.timestamp, '2026-01-01T00:00:00.000Z')
  assert.equal(forkedHeader.cwd, targetCwd)
  assert.equal(forkedHeader.parentSession, sourceFile)
  assert.equal(forkedHeader.extraField, 'keep-me')
  assert.equal(lines[1], entry1)
  assert.equal(lines[2], entry2)

  // Source file bytes and mtime are untouched.
  assert.deepEqual(readFileSync(sourceFile), beforeBytes)
  assert.equal(statSync(sourceFile).mtimeMs, beforeMtimeMs)
})

test('forkPiSessionFile: drops incomplete trailing JSONL line and keeps complete trailing JSON line', async () => {
  const targetDir = join(tempRoot, 'target-sessions')
  const sourceFile = join(tempRoot, 'partial.jsonl')
  const header = JSON.stringify({ type: 'session', id: 'src-partial', cwd: tempRoot })
  const entry1 = JSON.stringify({ type: 'message', id: 'm1', message: { role: 'user', content: 'hi' } })
  writeFileSync(sourceFile, `${header}\r\n${entry1}\r\n{"type":"message","id":"truncated`, 'utf8')

  const forked = await forkPiSessionFile({
    sourceSessionId: 'src-partial',
    sourceFile,
    targetCwd: tempRoot,
    targetDir
  })
  const lines = readFileSync(forked.sessionFile, 'utf8').trimEnd().split('\n')
  assert.equal(lines.length, 2)
  assert.equal((JSON.parse(lines[0]!) as { version?: number }).version, 3)
  assert.equal(lines[1], entry1)

  const completeNoNl = join(tempRoot, 'complete-no-nl.jsonl')
  const entry2 = JSON.stringify({ type: 'message', id: 'm2', message: { role: 'assistant', content: 'ok' } })
  writeFileSync(completeNoNl, `${header}\n${entry1}\n${entry2}`, 'utf8')
  const forkedComplete = await forkPiSessionFile({
    sourceSessionId: 'src-partial',
    sourceFile: completeNoNl,
    targetCwd: tempRoot,
    targetDir
  })
  const rawComplete = readFileSync(forkedComplete.sessionFile, 'utf8')
  assert.equal(rawComplete.endsWith('\n'), true)
  const completeLines = rawComplete.trimEnd().split('\n')
  assert.equal(completeLines.length, 3)
  assert.equal(completeLines[2], entry2)
})

test('forkPiSessionFile: handles header-only source, rejects corrupt headers, ID mismatch, non-regular files, and preserves symlink/.. targetDir', async () => {
  const targetDir = join(tempRoot, 'target-sessions')
  const headerOnly = join(tempRoot, 'header-only.jsonl')
  writeFileSync(headerOnly, JSON.stringify({ type: 'session', version: 2, id: 'only-header', cwd: tempRoot }), 'utf8')

  const forked = await forkPiSessionFile({
    sourceSessionId: 'only-header',
    sourceFile: headerOnly,
    targetCwd: tempRoot,
    targetDir
  })
  const lines = readFileSync(forked.sessionFile, 'utf8').trimEnd().split('\n')
  assert.equal(lines.length, 1)
  assert.equal((JSON.parse(lines[0]!) as { version?: number }).version, 2)

  // Header ID mismatch -> sessionNotFound (-32002)
  await assert.rejects(
    () =>
      forkPiSessionFile({
        sourceSessionId: 'expected-other-id',
        sourceFile: headerOnly,
        targetCwd: tempRoot,
        targetDir
      }),
    (err: unknown) => (err as RequestError).code === -32002
  )

  // Corrupt / empty headers -> internalError (-32603)
  for (const [name, content] of [
    ['empty', ''],
    ['invalid-json', '{not json\n'],
    ['wrong-type', JSON.stringify({ type: 'message', id: 'x', cwd: tempRoot }) + '\n'],
    ['empty-id', JSON.stringify({ type: 'session', id: '   ', cwd: tempRoot }) + '\n'],
    ['missing-cwd', JSON.stringify({ type: 'session', id: 'x' }) + '\n']
  ] as const) {
    const badFile = join(tempRoot, `bad-${name}.jsonl`)
    writeFileSync(badFile, content, 'utf8')
    await assert.rejects(
      () => forkPiSessionFile({ sourceSessionId: 'x', sourceFile: badFile, targetCwd: tempRoot, targetDir }),
      (err: unknown) => (err as RequestError).code === -32603 && !(err as Error).message.includes(tempRoot),
      `expected internalError without host path for ${name}`
    )
  }

  // Missing source without allowEmptySource -> sessionNotFound (-32002)
  const missingSource = join(tempRoot, 'missing-source.jsonl')
  await assert.rejects(
    () => forkPiSessionFile({ sourceSessionId: 'missing', sourceFile: missingSource, targetCwd: tempRoot, targetDir }),
    (err: unknown) => (err as RequestError).code === -32002
  )

  // Non-regular file: directory -> internalError (-32603) without leaking path
  const dirAsFile = join(tempRoot, 'dir-as-source')
  mkdirSync(dirAsFile, { recursive: true })
  await assert.rejects(
    () => forkPiSessionFile({ sourceSessionId: 'dir', sourceFile: dirAsFile, targetCwd: tempRoot, targetDir }),
    (err: unknown) => (err as RequestError).code === -32603 && !(err as Error).message.includes(tempRoot)
  )

  // Non-regular file: FIFO on POSIX -> internalError (-32603) without blocking or leaking path
  if (process.platform !== 'win32') {
    const fifoPath = join(tempRoot, 'source.fifo')
    execFileSync('mkfifo', [fifoPath])
    await assert.rejects(
      () => forkPiSessionFile({ sourceSessionId: 'fifo', sourceFile: fifoPath, targetCwd: tempRoot, targetDir }),
      (err: unknown) => (err as RequestError).code === -32603 && !(err as Error).message.includes(tempRoot)
    )
  }

  // Physical path preservation for symlink/.. targetDir (must NOT collapse lexically).
  const physicalParent = join(tempRoot, 'physical-parent')
  const physicalChild = join(physicalParent, 'child')
  const logicalParent = join(tempRoot, 'logical-parent')
  mkdirSync(physicalChild, { recursive: true })
  mkdirSync(logicalParent, { recursive: true })
  const linkPath = join(logicalParent, 'link')
  symlinkSync(physicalChild, linkPath)
  const symlinkParentTarget = `${linkPath}/..`

  const forkedPhysical = await forkPiSessionFile({
    sourceSessionId: 'only-header',
    sourceFile: headerOnly,
    targetCwd: tempRoot,
    targetDir: symlinkParentTarget
  })
  const forkName = basename(forkedPhysical.sessionFile)
  assert.equal(existsSync(join(physicalParent, forkName)), true, 'fork written to physical symlink/.. directory')
  assert.equal(existsSync(join(logicalParent, forkName)), false, 'fork not written to lexically collapsed directory')
  assert.equal(
    forkedPhysical.sessionFile,
    realpathSync(join(physicalParent, forkName)),
    'fork returns physical path after rename'
  )

  // Unterminated trailing record exceeding 16 MiB fails explicitly instead of truncating.
  const hugeTail = join(tempRoot, 'huge-tail.jsonl')
  const headerBytes = Buffer.from(JSON.stringify({ type: 'session', id: 'huge-tail', cwd: tempRoot }) + '\n', 'utf8')
  const oversizedTail = Buffer.alloc(16 * 1024 * 1024 + 16, 0x61) // 'a' without newline
  writeFileSync(hugeTail, Buffer.concat([headerBytes, oversizedTail]))
  await assert.rejects(
    () => forkPiSessionFile({ sourceSessionId: 'huge-tail', sourceFile: hugeTail, targetCwd: tempRoot, targetDir }),
    (err: unknown) =>
      (err as RequestError).code === -32603 &&
      (err as Error).message.includes('maximum validated size') &&
      !(err as Error).message.includes(tempRoot)
  )
})

test('PiAcpAgent.forkSession: forks live and stored sessions, supports new cwd, preserves and mirrors explicit title, and leaves live source untouched', async () => {
  const sourceCwd = join(tempRoot, 'workspace-main')
  const worktreeCwd = join(tempRoot, 'workspace-worktree')
  mkdirSync(sourceCwd, { recursive: true })
  mkdirSync(worktreeCwd, { recursive: true })

  const sourceSessionId = 'live-source-1'
  const sourceFile = join(resolveSessionDirectory(sourceCwd).path, '2026-01-01T00-00-00-000Z_live-source-1.jsonl')
  const historyEntry = JSON.stringify({
    type: 'message',
    id: 'u1',
    parentId: null,
    timestamp: '2026-01-01T00:00:01.000Z',
    message: { role: 'user', content: 'from main branch' }
  })
  writeSessionJsonl(sourceFile, [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: sourceSessionId,
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: sourceCwd
    }),
    historyEntry
  ])

  const spawnCalls: Array<{ cwd: string; sessionPath?: string; systemPrompt?: unknown }> = []
  const spawnedProcs: FakePiRpcProcess[] = []
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: {
    cwd: string
    sessionPath?: string
    systemPrompt?: unknown
  }) => {
    spawnCalls.push(params)
    const proc = new FakePiRpcProcess()
    proc.terminateOnDispose = true
    proc.state = {
      sessionId: params.sessionPath ? sessionIdFromPath(params.sessionPath) : sourceSessionId,
      sessionFile: params.sessionPath ?? sourceFile,
      model: { provider: 'test', id: 'alpha', reasoning: true },
      thinkingLevel: 'medium'
    }
    spawnedProcs.push(proc)
    return proc
  }

  const store = new SessionStore()
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), store)
  try {
    await agent.initialize({ protocolVersion: 1 })

    // Create live source session and set an explicit ACP title on it.
    const created = await agent.newSession({ cwd: sourceCwd, mcpServers: [] })
    assert.equal(created.sessionId, sourceSessionId)
    await agent.setSessionTitle({ sessionId: sourceSessionId, title: 'Main Branch Investigation' })

    // Fork the live session into a different worktree cwd.
    const forkedLive = await agent.forkSession({
      sessionId: sourceSessionId,
      cwd: worktreeCwd,
      mcpServers: [],
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'Worktree instructions' }] }
    })

    assert.ok(forkedLive.sessionId && forkedLive.sessionId !== sourceSessionId)
    assert.ok(forkedLive.configOptions?.some(option => option.id === 'model'))

    // Live source process is completely untouched.
    assert.equal(spawnedProcs[0]!.disposeCount, 0)
    assert.equal(agent.hasLiveSession(sourceSessionId), true)
    assert.equal(agent.hasLiveSession(forkedLive.sessionId), true)

    // Fork spawned on a brand-new JSONL file in worktreeCwd's session dir with copied history, title, and Pi set_session_name mirror.
    assert.equal(spawnCalls.length, 2)
    assert.equal(spawnCalls[1]!.cwd, worktreeCwd)
    assert.ok(spawnCalls[1]!.sessionPath && spawnCalls[1]!.sessionPath !== sourceFile)
    assert.deepEqual(spawnCalls[1]!.systemPrompt, { mode: 'append', text: 'Worktree instructions' })

    const forkFileLines = readFileSync(spawnCalls[1]!.sessionPath!, 'utf8').trimEnd().split('\n')
    assert.equal(forkFileLines.length, 2)
    assert.equal((JSON.parse(forkFileLines[0]!) as { cwd: string }).cwd, worktreeCwd)
    assert.equal((JSON.parse(forkFileLines[0]!) as { parentSession: string }).parentSession, sourceFile)
    assert.equal(forkFileLines[1], historyEntry)
    assert.equal(store.get(forkedLive.sessionId)?.explicitTitle, 'Main Branch Investigation')
    assert.deepEqual(spawnedProcs[1]!.sessionNames, ['Main Branch Investigation'])

    // Close the source session, then fork the stored (closed) session.
    await agent.closeSession({ sessionId: sourceSessionId })
    assert.equal(agent.hasLiveSession(sourceSessionId), false)

    const forkedStored = await agent.forkSession({
      sessionId: sourceSessionId,
      cwd: sourceCwd,
      mcpServers: []
    })
    assert.ok(forkedStored.sessionId !== sourceSessionId && forkedStored.sessionId !== forkedLive.sessionId)
    assert.equal(agent.hasLiveSession(sourceSessionId), false, 'forking a closed session does not reopen the source')
    assert.equal(agent.hasLiveSession(forkedStored.sessionId), true)
    assert.equal(store.get(forkedStored.sessionId)?.explicitTitle, 'Main Branch Investigation')
    assert.deepEqual(spawnedProcs[2]!.sessionNames, ['Main Branch Investigation'])
  } finally {
    await agent.disposeAndWait(500)
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('PiAcpAgent.forkSession: forks brand-new live sessions with absent or 0-byte sessionFile', async () => {
  const cwd = join(tempRoot, 'workspace-new')
  mkdirSync(cwd, { recursive: true })

  const absentSourceId = 'brand-new-absent'
  const absentSourceFile = join(resolveSessionDirectory(cwd).path, `2026-01-01T00-00-00-000Z_${absentSourceId}.jsonl`)
  const zeroSourceId = 'brand-new-zero'
  const zeroSourceFile = join(resolveSessionDirectory(cwd).path, `2026-01-01T00-00-00-000Z_${zeroSourceId}.jsonl`)
  mkdirSync(resolveSessionDirectory(cwd).path, { recursive: true })
  writeFileSync(zeroSourceFile, '', 'utf8')

  let newCall = 0
  const spawnedPaths: Array<string | undefined> = []
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: { sessionPath?: string }) => {
    spawnedPaths.push(params.sessionPath)
    const proc = new FakePiRpcProcess()
    proc.terminateOnDispose = true
    if (params.sessionPath) {
      proc.state = {
        sessionId: sessionIdFromPath(params.sessionPath),
        sessionFile: params.sessionPath,
        model: { provider: 'test', id: 'alpha', reasoning: true },
        thinkingLevel: 'medium'
      }
    } else {
      newCall += 1
      proc.state = {
        sessionId: newCall === 1 ? absentSourceId : zeroSourceId,
        sessionFile: newCall === 1 ? absentSourceFile : zeroSourceFile,
        model: { provider: 'test', id: 'alpha', reasoning: true },
        thinkingLevel: 'medium'
      }
    }
    return proc
  }

  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), new SessionStore())
  try {
    await agent.initialize({ protocolVersion: 1 })

    // Brand-new live session whose JSONL file does not exist on disk yet.
    const s1 = await agent.newSession({ cwd, mcpServers: [] })
    assert.equal(s1.sessionId, absentSourceId)
    assert.equal(existsSync(absentSourceFile), false)

    const fork1 = await agent.forkSession({ sessionId: absentSourceId, cwd, mcpServers: [] })
    assert.ok(fork1.sessionId && fork1.sessionId !== absentSourceId)
    const fork1Path = spawnedPaths[1]!
    assert.equal(existsSync(fork1Path), true)
    const fork1Header = JSON.parse(readFileSync(fork1Path, 'utf8').trimEnd()) as Record<string, unknown>
    assert.equal(fork1Header.type, 'session')
    assert.equal(fork1Header.version, 3)
    assert.equal(fork1Header.id, fork1.sessionId)
    assert.equal(fork1Header.cwd, cwd)
    assert.equal(fork1Header.parentSession, absentSourceFile)

    // Brand-new live session whose JSONL file exists at 0 bytes.
    const s2 = await agent.newSession({ cwd, mcpServers: [] })
    assert.equal(s2.sessionId, zeroSourceId)

    const fork2 = await agent.forkSession({ sessionId: zeroSourceId, cwd, mcpServers: [] })
    assert.ok(fork2.sessionId && fork2.sessionId !== zeroSourceId)
    const fork2Path = spawnedPaths[3]!
    const fork2Header = JSON.parse(readFileSync(fork2Path, 'utf8').trimEnd()) as Record<string, unknown>
    assert.equal(fork2Header.id, fork2.sessionId)
    assert.equal(fork2Header.parentSession, zeroSourceFile)

    // Direct helper test: allowEmptySource with no sourceFile omits parentSession.
    const noSourceFileFork = await forkPiSessionFile({
      sourceSessionId: 'ephemeral',
      allowEmptySource: true,
      targetCwd: cwd,
      targetDir: join(tempRoot, 'no-source-dir')
    })
    const noSrcHeader = JSON.parse(readFileSync(noSourceFileFork.sessionFile, 'utf8').trimEnd()) as Record<
      string,
      unknown
    >
    assert.equal(noSrcHeader.id, noSourceFileFork.sessionId)
    assert.equal('parentSession' in noSrcHeader, false)
  } finally {
    await agent.disposeAndWait(500)
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('PiAcpAgent.forkSession: validates cursorId, sessionId, mcpServers, systemPrompt, and unknown source', async () => {
  const cwd = join(tempRoot, 'workspace')
  mkdirSync(cwd, { recursive: true })

  let spawnCount = 0
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async () => {
    spawnCount += 1
    throw new Error('should not spawn on validation/not-found errors')
  }

  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), new SessionStore())
  try {
    await agent.initialize({ protocolVersion: 1 })

    // cursorId rejected with -32602
    await assert.rejects(
      () => agent.forkSession({ sessionId: 'any', cwd, cursorId: 'cursor-1', mcpServers: [] }),
      (err: unknown) => (err as RequestError).code === -32602
    )

    // empty sessionId rejected with -32602
    await assert.rejects(
      () => agent.forkSession({ sessionId: '', cwd, mcpServers: [] }),
      (err: unknown) => (err as RequestError).code === -32602
    )

    // invalid/unsupported mcpServers rejected with -32602
    await assert.rejects(
      () =>
        agent.forkSession({
          sessionId: 'any',
          cwd,
          mcpServers: [{ type: 'sse', name: 'srv', url: 'https://mcp.example.com/sse', headers: [] }]
        }),
      (err: unknown) => (err as RequestError).code === -32602
    )

    // invalid systemPrompt rejected with -32602
    await assert.rejects(
      () =>
        agent.forkSession({
          sessionId: 'any',
          cwd,
          mcpServers: [],
          systemPrompt: { mode: 'invalid' as 'append', content: [{ type: 'text', text: 'x' }] }
        }),
      (err: unknown) => (err as RequestError).code === -32602
    )

    // unknown source session rejected with -32002
    await assert.rejects(
      () => agent.forkSession({ sessionId: 'does-not-exist', cwd, mcpServers: [] }),
      (err: unknown) => (err as RequestError).code === -32002
    )

    assert.equal(spawnCount, 0)
  } finally {
    await agent.disposeAndWait(500)
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('PiAcpAgent.forkSession: post-spawn failure cleans up forked file and leaves source untouched', async () => {
  const cwd = join(tempRoot, 'workspace')
  mkdirSync(cwd, { recursive: true })

  const sourceId = 'source-keep'
  const sourceFile = join(resolveSessionDirectory(cwd).path, '2026-01-01T00-00-00-000Z_source-keep.jsonl')
  writeSessionJsonl(sourceFile, [
    JSON.stringify({ type: 'session', version: 3, id: sourceId, timestamp: '2026-01-01T00:00:00.000Z', cwd })
  ])
  const beforeSource = readFileSync(sourceFile, 'utf8')

  const store = new SessionStore()
  store.upsert({ sessionId: sourceId, cwd, sessionFile: sourceFile })

  let forkedPath: string | undefined
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: { sessionPath?: string }) => {
    forkedPath = params.sessionPath
    const proc = new FakePiRpcProcess()
    proc.terminateOnDispose = true
    proc.state = {
      sessionId: sessionIdFromPath(params.sessionPath!),
      sessionFile: params.sessionPath!,
      model: { provider: 'test', id: 'alpha', reasoning: true },
      thinkingLevel: 'medium'
    }
    // Return no models so finalizeNewSession fails with authRequired after spawn.
    proc.getAvailableModels = async () => ({ models: [] })
    return proc
  }

  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), store)
  try {
    await agent.initialize({ protocolVersion: 1 })

    await assert.rejects(
      () => agent.forkSession({ sessionId: sourceId, cwd, mcpServers: [] }),
      (err: unknown) => (err as RequestError).code === -32000
    )

    assert.ok(forkedPath, 'fork file was created before spawn')
    assert.equal(existsSync(forkedPath!), false, 'failed fork cleans up the forked JSONL file')
    assert.equal(existsSync(sourceFile), true, 'source JSONL file remains intact')
    assert.equal(readFileSync(sourceFile, 'utf8'), beforeSource)
    assert.equal(store.get(sourceId)?.sessionFile, sourceFile)
  } finally {
    await agent.disposeAndWait(500)
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('PiAcpAgent.forkSession: rejects get_state sessionId/sessionFile mismatch, unlinks only after child exit, and leaves source untouched', async () => {
  const cwd = join(tempRoot, 'workspace-mismatch')
  mkdirSync(cwd, { recursive: true })

  const sourceId = 'source-mismatch'
  const sourceFile = join(resolveSessionDirectory(cwd).path, `2026-01-01T00-00-00-000Z_${sourceId}.jsonl`)
  writeSessionJsonl(sourceFile, [
    JSON.stringify({ type: 'session', version: 3, id: sourceId, timestamp: '2026-01-01T00:00:00.000Z', cwd })
  ])
  const beforeSource = readFileSync(sourceFile, 'utf8')

  const store = new SessionStore()
  store.upsert({ sessionId: sourceId, cwd, sessionFile: sourceFile })

  const originalSpawn = PiRpcProcess.spawn
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), store)
  try {
    await agent.initialize({ protocolVersion: 1 })

    // Case 1: Pi reports the wrong sessionId; verify unlink waits for child termination.
    let forkedPath1: string | undefined
    let proc1: FakePiRpcProcess | undefined
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: { sessionPath?: string }) => {
      forkedPath1 = params.sessionPath
      proc1 = new FakePiRpcProcess()
      proc1.terminateOnDispose = false
      proc1.state = {
        sessionId: sourceId, // Wrong: echoed source instead of fork ID
        sessionFile: params.sessionPath!
      }
      return proc1
    }

    const forkPromise = agent.forkSession({ sessionId: sourceId, cwd, mcpServers: [] })
    // Wait until dispose() has been called on the mismatched child.
    while (!proc1 || proc1.disposeCount === 0) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.equal(
      existsSync(forkedPath1!),
      true,
      'fork file stays until child terminates so late append cannot recreate'
    )
    proc1.emitTermination({ reason: 'exit', code: 0, signal: null, expected: true })

    await assert.rejects(
      () => forkPromise,
      (err: unknown) => (err as RequestError).code === -32603 && !(err as Error).message.includes(tempRoot)
    )
    assert.equal(existsSync(forkedPath1!), false, 'fork file unlinked once child exits')
    assert.equal(readFileSync(sourceFile, 'utf8'), beforeSource)

    // Case 2: Pi reports matching sessionId but wrong sessionFile.
    let forkedPath2: string | undefined
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: { sessionPath?: string }) => {
      forkedPath2 = params.sessionPath
      const proc = new FakePiRpcProcess()
      proc.terminateOnDispose = true
      proc.state = {
        sessionId: sessionIdFromPath(params.sessionPath!),
        sessionFile: sourceFile
      }
      return proc
    }

    await assert.rejects(
      () => agent.forkSession({ sessionId: sourceId, cwd, mcpServers: [] }),
      (err: unknown) => (err as RequestError).code === -32603
    )
    assert.ok(forkedPath2)
    assert.equal(existsSync(forkedPath2!), false)
    assert.equal(existsSync(sourceFile), true)
    assert.equal(readFileSync(sourceFile, 'utf8'), beforeSource)
    assert.equal(store.get(sourceId)?.sessionFile, sourceFile)

    // Case 3: Pi reports matching sessionId with missing or blank sessionFile.
    for (const badFile of [undefined, '', '   '] as const) {
      let forkedPath3: string | undefined
      ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: { sessionPath?: string }) => {
        forkedPath3 = params.sessionPath
        const proc = new FakePiRpcProcess()
        proc.terminateOnDispose = true
        proc.state = {
          sessionId: sessionIdFromPath(params.sessionPath!),
          ...(badFile !== undefined ? { sessionFile: badFile } : {})
        }
        return proc
      }

      await assert.rejects(
        () => agent.forkSession({ sessionId: sourceId, cwd, mcpServers: [] }),
        (err: unknown) => (err as RequestError).code === -32603
      )
      assert.ok(forkedPath3)
      assert.equal(existsSync(forkedPath3!), false)
    }
  } finally {
    await agent.disposeAndWait(500)
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('PiAcpAgent.forkSession: concurrent session/delete(source) waits for active fork, rolls back fork, and cleanly deletes source', async () => {
  const cwd = join(tempRoot, 'workspace-race')
  mkdirSync(cwd, { recursive: true })

  const sourceId = 'source-race'
  const sourceFile = join(resolveSessionDirectory(cwd).path, `2026-01-01T00-00-00-000Z_${sourceId}.jsonl`)
  writeSessionJsonl(sourceFile, [
    JSON.stringify({ type: 'session', version: 3, id: sourceId, timestamp: '2026-01-01T00:00:00.000Z', cwd })
  ])

  const store = new SessionStore()
  store.upsert({ sessionId: sourceId, cwd, sessionFile: sourceFile })

  let releaseSpawn!: () => void
  let spawnEntered!: () => void
  const spawnGate = new Promise<void>(resolve => {
    releaseSpawn = resolve
  })
  const enteredSpawn = new Promise<void>(resolve => {
    spawnEntered = resolve
  })

  let forkedPath: string | undefined
  let forkedId: string | undefined
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: { sessionPath?: string }) => {
    forkedPath = params.sessionPath
    forkedId = sessionIdFromPath(params.sessionPath!)
    spawnEntered()
    await spawnGate
    const proc = new FakePiRpcProcess()
    proc.terminateOnDispose = true
    proc.state = {
      sessionId: forkedId,
      sessionFile: forkedPath!,
      model: { provider: 'test', id: 'alpha', reasoning: true },
      thinkingLevel: 'medium'
    }
    return proc
  }

  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), store)
  try {
    await agent.initialize({ protocolVersion: 1 })

    const forkPromise = agent.forkSession({ sessionId: sourceId, cwd, mcpServers: [] })
    await enteredSpawn

    // Start deleting the source while the fork is mid-spawn.
    let deleteSettled = false
    const deletePromise = agent.deleteSession({ sessionId: sourceId }).then(res => {
      deleteSettled = true
      return res
    })

    // Give delete a turn to reach the activeForkSources barrier.
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(deleteSettled, false, 'delete waits for in-flight fork before unlinking source')
    assert.equal(existsSync(sourceFile), true, 'source file is not unlinked while fork is still active')

    // Unblock spawn; fork detects concurrent delete, rolls back, and delete completes.
    releaseSpawn()

    await assert.rejects(
      () => forkPromise,
      (err: unknown) => (err as RequestError).code === -32800 || (err as RequestError).code === -32002
    )
    await deletePromise

    assert.equal(deleteSettled, true)
    assert.equal(existsSync(sourceFile), false, 'source file is unlinked after fork drains')
    assert.ok(forkedPath)
    assert.equal(existsSync(forkedPath!), false, 'rolled-back fork file is unlinked')
    assert.equal(store.get(forkedId!), null, 'rolled-back fork is not left in store')
    assert.equal(agent.hasLiveSession(forkedId!), false)
  } finally {
    await agent.disposeAndWait(500)
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('PiAcpAgent.forkSession: lifecycle round-trip fork -> list -> close -> load/resume -> delete', async () => {
  const cwd = join(tempRoot, 'workspace-lifecycle')
  mkdirSync(cwd, { recursive: true })

  const sourceId = 'source-lifecycle'
  const sourceFile = join(resolveSessionDirectory(cwd).path, `2026-01-01T00-00-00-000Z_${sourceId}.jsonl`)
  const userEntry = {
    type: 'message',
    id: 'm1',
    parentId: null,
    timestamp: '2026-01-01T00:00:01.000Z',
    message: { role: 'user', content: 'remember this history' }
  }
  writeSessionJsonl(sourceFile, [
    JSON.stringify({ type: 'session', version: 3, id: sourceId, timestamp: '2026-01-01T00:00:00.000Z', cwd }),
    JSON.stringify(userEntry)
  ])

  const store = new SessionStore()
  store.upsert({ sessionId: sourceId, cwd, sessionFile: sourceFile })

  const spawnCalls: Array<{ cwd: string; sessionPath?: string; systemPrompt?: unknown }> = []
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: {
    cwd: string
    sessionPath?: string
    systemPrompt?: unknown
  }) => {
    spawnCalls.push(params)
    const proc = new FakePiRpcProcess()
    proc.terminateOnDispose = true
    proc.state = {
      sessionId: sessionIdFromPath(params.sessionPath!),
      sessionFile: params.sessionPath!,
      model: { provider: 'test', id: 'alpha', reasoning: true },
      thinkingLevel: 'medium'
    }
    proc.entrySnapshot = { entries: [userEntry], leafId: 'm1' }
    return proc
  }

  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn), store)
  try {
    await agent.initialize({ protocolVersion: 1 })

    // 1. Fork with a custom systemPrompt.
    const forked = await agent.forkSession({
      sessionId: sourceId,
      cwd,
      mcpServers: [],
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'Fork prompt' }] }
    })
    assert.deepEqual(spawnCalls[0]!.systemPrompt, { mode: 'append', text: 'Fork prompt' })
    const forkFile = spawnCalls[0]!.sessionPath!

    // 2. List includes both source and forked session.
    const listed = await agent.listSessions({ cwd })
    const listedIds = new Set(listed.sessions.map(s => s.sessionId))
    assert.equal(listedIds.has(sourceId), true)
    assert.equal(listedIds.has(forked.sessionId), true)

    // 3. Close the fork.
    await agent.closeSession({ sessionId: forked.sessionId })
    assert.equal(agent.hasLiveSession(forked.sessionId), false)

    // 4. Load replays history and applies a new systemPrompt.
    conn.updates.length = 0
    await agent.loadSession({
      sessionId: forked.sessionId,
      cwd,
      mcpServers: [],
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'Loaded prompt' }] }
    })
    assert.deepEqual(spawnCalls[1]!.systemPrompt, { mode: 'append', text: 'Loaded prompt' })
    assert.ok(
      conn.updates.some(
        u =>
          u.sessionId === forked.sessionId &&
          u.update.sessionUpdate === 'user_message_chunk' &&
          u.update.content.type === 'text' &&
          u.update.content.text === 'remember this history'
      ),
      'session/load replays forked history'
    )

    // 5. Resume with omitted systemPrompt clears the previous systemPrompt by respawning.
    await agent.resumeSession({ sessionId: forked.sessionId, cwd, mcpServers: [] })
    assert.equal(spawnCalls.length, 3)
    assert.equal(spawnCalls[2]!.systemPrompt, undefined)

    // 6. Delete removes only the fork and keeps source intact.
    await agent.deleteSession({ sessionId: forked.sessionId })
    assert.equal(existsSync(forkFile), false)
    assert.equal(existsSync(sourceFile), true)
    const listedAfterDelete = await agent.listSessions({ cwd })
    assert.equal(
      listedAfterDelete.sessions.some(s => s.sessionId === forked.sessionId),
      false
    )
    assert.equal(
      listedAfterDelete.sessions.some(s => s.sessionId === sourceId),
      true
    )
  } finally {
    await agent.disposeAndWait(500)
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test(
  'PiAcpAgent.forkSession: mapped FIFO rejected cleanly without hanging or leaking host paths',
  { skip: process.platform === 'win32' },
  async () => {
    const cwd = join(tempRoot, 'workspace-fifo')
    mkdirSync(cwd, { recursive: true })
    const fifoPath = join(tempRoot, 'mapped-source.fifo')
    execFileSync('mkfifo', [fifoPath])

    const store = new SessionStore()
    store.upsert({ sessionId: 'fifo-src', cwd, sessionFile: fifoPath })

    let spawnCount = 0
    const originalSpawn = PiRpcProcess.spawn
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async () => {
      spawnCount += 1
      throw new Error('must not spawn when mapped source is a FIFO')
    }

    const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), store)
    try {
      await agent.initialize({ protocolVersion: 1 })
      await assert.rejects(
        () => agent.forkSession({ sessionId: 'fifo-src', cwd, mcpServers: [] }),
        (err: unknown) =>
          (err as RequestError).code === -32603 &&
          !(err as Error).message.includes(tempRoot) &&
          !(err as Error).message.includes('mapped-source.fifo')
      )
      assert.equal(spawnCount, 0)
    } finally {
      await agent.disposeAndWait(500)
      ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
    }
  }
)

test(
  'PiAcpAgent.forkSession: symlink/.. custom sessionDir passes physical sessionFile to Pi and passes get_state verification',
  { skip: process.platform === 'win32' },
  async () => {
    const sourceCwd = join(tempRoot, 'src-symlink')
    const targetCwd = join(tempRoot, 'target-symlink')
    const physicalParent = join(tempRoot, 'physical-sessions')
    const physicalChild = join(physicalParent, 'nested')
    const logicalParent = join(tempRoot, 'logical-sessions')
    mkdirSync(sourceCwd, { recursive: true })
    mkdirSync(join(targetCwd, '.pi'), { recursive: true })
    mkdirSync(physicalChild, { recursive: true })
    mkdirSync(logicalParent, { recursive: true })
    const linkPath = join(logicalParent, 'link')
    symlinkSync(physicalChild, linkPath)
    writeFileSync(join(targetCwd, '.pi', 'settings.json'), JSON.stringify({ sessionDir: `${linkPath}/..` }), 'utf8')

    const sourceId = 'src-symlink-id'
    const sourceFile = join(defaultSessionDirectory(sourceCwd), `2026-01-01T00-00-00-000Z_${sourceId}.jsonl`)
    writeSessionJsonl(sourceFile, [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: sourceId,
        timestamp: '2026-01-01T00:00:00.000Z',
        cwd: sourceCwd
      })
    ])

    const store = new SessionStore()
    store.upsert({ sessionId: sourceId, cwd: sourceCwd, sessionFile: sourceFile })

    let spawnedSessionPath: string | undefined
    const originalSpawn = PiRpcProcess.spawn
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: { sessionPath?: string }) => {
      spawnedSessionPath = params.sessionPath
      const proc = new FakePiRpcProcess()
      proc.terminateOnDispose = true
      proc.state = {
        sessionId: sessionIdFromPath(params.sessionPath!),
        sessionFile: params.sessionPath!,
        model: { provider: 'test', id: 'alpha', reasoning: true },
        thinkingLevel: 'medium'
      }
      return proc
    }

    const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), store)
    try {
      await agent.initialize({ protocolVersion: 1 })
      const forked = await agent.forkSession({ sessionId: sourceId, cwd: targetCwd, mcpServers: [] })

      assert.ok(spawnedSessionPath)
      assert.equal(spawnedSessionPath!.includes('..'), false, 'Pi receives physical session path without symlink/..')
      assert.equal(spawnedSessionPath, realpathSync(join(physicalParent, basename(spawnedSessionPath!))))
      assert.equal(existsSync(join(physicalParent, basename(spawnedSessionPath!))), true)
      assert.equal(existsSync(join(logicalParent, basename(spawnedSessionPath!))), false)
      assert.equal(store.get(forked.sessionId)?.sessionFile, spawnedSessionPath)
    } finally {
      await agent.disposeAndWait(500)
      ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
    }
  }
)

test('PiAcpAgent.forkSession: malformed closed mapped source returns -32603 (not -32002), while missing or mismatched ID returns -32002', async () => {
  const cwd = join(tempRoot, 'workspace-malformed')
  mkdirSync(cwd, { recursive: true })

  const store = new SessionStore()
  const badCases: Array<[string, string]> = [
    ['closed-empty', ''],
    ['closed-bad-json', '{broken json\n'],
    ['closed-wrong-type', JSON.stringify({ type: 'message', id: 'closed-wrong-type', cwd }) + '\n']
  ]
  for (const [id, content] of badCases) {
    const file = join(tempRoot, `${id}.jsonl`)
    writeFileSync(file, content, 'utf8')
    store.upsert({ sessionId: id, cwd, sessionFile: file })
  }

  const missingFile = join(tempRoot, 'does-not-exist.jsonl')
  store.upsert({ sessionId: 'closed-missing', cwd, sessionFile: missingFile })

  const wrongIdFile = join(tempRoot, 'other-valid.jsonl')
  writeSessionJsonl(wrongIdFile, [
    JSON.stringify({ type: 'session', version: 3, id: 'some-other-id', timestamp: '2026-01-01T00:00:00.000Z', cwd })
  ])
  store.upsert({ sessionId: 'closed-wrong-id', cwd, sessionFile: wrongIdFile })

  let spawnCount = 0
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async () => {
    spawnCount += 1
    throw new Error('must not spawn on malformed or missing source')
  }

  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), store)
  try {
    await agent.initialize({ protocolVersion: 1 })
    for (const [id] of badCases) {
      await assert.rejects(
        () => agent.forkSession({ sessionId: id, cwd, mcpServers: [] }),
        (err: unknown) => (err as RequestError).code === -32603 && !(err as Error).message.includes(tempRoot),
        `expected -32603 without host path for ${id}`
      )
    }

    await assert.rejects(
      () => agent.forkSession({ sessionId: 'closed-missing', cwd, mcpServers: [] }),
      (err: unknown) => (err as RequestError).code === -32002
    )
    await assert.rejects(
      () => agent.forkSession({ sessionId: 'closed-wrong-id', cwd, mcpServers: [] }),
      (err: unknown) => (err as RequestError).code === -32002
    )
    assert.equal(spawnCount, 0)
  } finally {
    await agent.disposeAndWait(500)
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('PiAcpAgent.forkSession: discovers cross-cwd unmapped source in default session tree when target and launch cwds use custom sessionDirs', async () => {
  const sourceCwd = join(tempRoot, 'origin-cwd')
  const targetCwd = join(tempRoot, 'target-custom-cwd')
  const targetCustomDir = join(tempRoot, 'target-custom-sessions')
  const globalCustomDir = join(tempRoot, 'global-custom-sessions')
  mkdirSync(sourceCwd, { recursive: true })
  mkdirSync(join(targetCwd, '.pi'), { recursive: true })
  mkdirSync(process.env.PI_CODING_AGENT_DIR!, { recursive: true })

  // Both target cwd (project setting) and launch cwd (global setting) configure custom sessionDirs.
  writeFileSync(
    join(process.env.PI_CODING_AGENT_DIR!, 'settings.json'),
    JSON.stringify({ sessionDir: globalCustomDir }),
    'utf8'
  )
  writeFileSync(join(targetCwd, '.pi', 'settings.json'), JSON.stringify({ sessionDir: targetCustomDir }), 'utf8')

  // Unmapped source lives in Pi's default sessions tree under a different cwd.
  const sourceId = 'unmapped-default-tree'
  const sourceFile = join(defaultSessionDirectory(sourceCwd), `2026-01-01T00-00-00-000Z_${sourceId}.jsonl`)
  const entry = JSON.stringify({
    type: 'message',
    id: 'm1',
    parentId: null,
    timestamp: '2026-01-01T00:00:01.000Z',
    message: { role: 'user', content: 'from default tree' }
  })
  writeSessionJsonl(sourceFile, [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: sourceId,
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: sourceCwd
    }),
    entry
  ])

  let spawnedPath: string | undefined
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: { sessionPath?: string }) => {
    spawnedPath = params.sessionPath
    const proc = new FakePiRpcProcess()
    proc.terminateOnDispose = true
    proc.state = {
      sessionId: sessionIdFromPath(params.sessionPath!),
      sessionFile: params.sessionPath!,
      model: { provider: 'test', id: 'alpha', reasoning: true },
      thinkingLevel: 'medium'
    }
    return proc
  }

  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), new SessionStore())
  try {
    await agent.initialize({ protocolVersion: 1 })
    const forked = await agent.forkSession({ sessionId: sourceId, cwd: targetCwd, mcpServers: [] })
    assert.ok(forked.sessionId && forked.sessionId !== sourceId)
    assert.ok(spawnedPath && spawnedPath.startsWith(realpathSync(targetCustomDir)))
    const lines = readFileSync(spawnedPath!, 'utf8').trimEnd().split('\n')
    assert.equal(lines.length, 2)
    assert.equal(lines[1], entry)

    // Deleting the unmapped default-tree source must also unlink its file.
    await agent.deleteSession({ sessionId: sourceId })
    assert.equal(existsSync(sourceFile), false)
  } finally {
    await agent.disposeAndWait(500)
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('PiAcpAgent.forkSession: opening fork stays invisible to listSessions, hasStoredSession, and prompt during startup and deferred rollback without leaking SessionStore entries', async () => {
  const cwd = join(tempRoot, 'workspace-fence')
  mkdirSync(cwd, { recursive: true })

  const sourceId = 'source-fence'
  const sourceFile = join(resolveSessionDirectory(cwd).path, `2026-01-01T00-00-00-000Z_${sourceId}.jsonl`)
  writeSessionJsonl(sourceFile, [
    JSON.stringify({ type: 'session', version: 3, id: sourceId, timestamp: '2026-01-01T00:00:00.000Z', cwd })
  ])

  const store = new SessionStore()
  store.upsert({ sessionId: sourceId, cwd, sessionFile: sourceFile })

  let releaseSpawn!: () => void
  let spawnEntered!: () => void
  const spawnGate = new Promise<void>(resolve => {
    releaseSpawn = resolve
  })
  const enteredSpawn = new Promise<void>(resolve => {
    spawnEntered = resolve
  })

  let releaseModels!: () => void
  let modelsEntered!: () => void
  const modelsGate = new Promise<void>(resolve => {
    releaseModels = resolve
  })
  const enteredModels = new Promise<void>(resolve => {
    modelsEntered = resolve
  })

  let forkedId: string | undefined
  let forkedPath: string | undefined
  let forkedProc: FakePiRpcProcess | undefined
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: { sessionPath?: string }) => {
    forkedPath = params.sessionPath
    forkedId = sessionIdFromPath(params.sessionPath!)
    spawnEntered()
    await spawnGate
    const proc = new FakePiRpcProcess()
    proc.terminateOnDispose = false
    proc.state = {
      sessionId: forkedId,
      sessionFile: forkedPath!,
      model: { provider: 'test', id: 'alpha', reasoning: true },
      thinkingLevel: 'medium'
    }
    proc.getAvailableModels = async () => {
      modelsEntered()
      await modelsGate
      // Trigger finalizeNewSession rollback (authRequired) while child refuses immediate exit.
      return { models: [] }
    }
    forkedProc = proc
    return proc
  }

  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), store)
  ;(agent as unknown as { replacementTerminationTimeoutMs: number }).replacementTerminationTimeoutMs = 30
  try {
    await agent.initialize({ protocolVersion: 1 })

    const forkPromise = agent.forkSession({ sessionId: sourceId, cwd, mcpServers: [] })
    await enteredSpawn

    // Phase 1: During spawn (file already published on disk, not yet in SessionStore).
    assert.ok(forkedId && forkedPath)
    assert.equal(existsSync(forkedPath!), true)
    assert.equal(agent.hasLiveSession(forkedId!), false)
    assert.equal(await agent.hasStoredSession(forkedId!), false)
    const listedDuringSpawn = await agent.listSessions({ cwd })
    assert.equal(
      listedDuringSpawn.sessions.some(s => s.sessionId === forkedId),
      false
    )
    assert.equal(store.get(forkedId!), null, 'listSessions must not upsert opening fork into SessionStore')
    await assert.rejects(
      () => agent.prompt({ sessionId: forkedId!, prompt: [{ type: 'text', text: 'early' }] }),
      (err: unknown) => (err as RequestError).code === -32002
    )

    // Phase 2: During finalizeNewSession (after openForked registered session and upserted store).
    releaseSpawn()
    await enteredModels
    assert.equal(agent.hasLiveSession(forkedId!), false)
    assert.equal(await agent.hasStoredSession(forkedId!), false)
    const listedDuringFinalize = await agent.listSessions({ cwd })
    assert.equal(
      listedDuringFinalize.sessions.some(s => s.sessionId === forkedId),
      false
    )
    await assert.rejects(
      () => agent.prompt({ sessionId: forkedId!, prompt: [{ type: 'text', text: 'during finalize' }] }),
      (err: unknown) => (err as RequestError).code === -32002
    )

    // Phase 3: Rollback fails to exit within replacementTerminationTimeoutMs -> deferred unlink pending.
    releaseModels()
    await assert.rejects(
      () => forkPromise,
      (err: unknown) => (err as RequestError).code === -32000
    )

    // File is still on disk awaiting child exit, yet the fork must remain completely invisible and not re-mapped.
    assert.equal(existsSync(forkedPath!), true, 'deferred unlink waits for child exit')
    assert.equal(agent.hasLiveSession(forkedId!), false)
    assert.equal(await agent.hasStoredSession(forkedId!), false)
    const listedDuringDeferred = await agent.listSessions({ cwd })
    assert.equal(
      listedDuringDeferred.sessions.some(s => s.sessionId === forkedId),
      false
    )
    assert.equal(store.get(forkedId!), null, 'no leaked SessionStore record during deferred rollback')
    await assert.rejects(
      () => agent.prompt({ sessionId: forkedId!, prompt: [{ type: 'text', text: 'during deferred rollback' }] }),
      (err: unknown) => (err as RequestError).code === -32002
    )

    // Once the child exits, deferred unlink removes the file and releases the fence.
    forkedProc!.emitTermination({ reason: 'exit', code: 0, signal: null, expected: true })
    await agent.disposeAndWait(500)
    assert.equal(existsSync(forkedPath!), false, 'deferred unlink removed fork file after exit')
    assert.equal(store.get(forkedId!), null)
  } finally {
    await agent.disposeAndWait(500)
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('PiAcpAgent.forkSession & toForkRequestError: preserves PiRpcSpawnError messages and codes', async () => {
  const spawnErr = new PiRpcSpawnError('Unsupported pi version 1.7.0; requires pi >= 1.8.0.', {
    code: 'UNSUPPORTED_PI_VERSION'
  })
  const mapped = toForkRequestError(spawnErr)
  assert.equal(mapped.code, -32603)
  assert.match(mapped.message, /Unsupported pi version 1\.7\.0; requires pi >= 1\.8\.0\./)
  assert.deepEqual(mapped.data, { code: 'UNSUPPORTED_PI_VERSION' })

  const noCodeErr = toForkRequestError(new PiRpcSpawnError('Could not start pi (command: pi).'))
  assert.equal(noCodeErr.code, -32603)
  assert.match(noCodeErr.message, /Could not start pi \(command: pi\)\./)
  assert.deepEqual(noCodeErr.data, {})

  const cwd = join(tempRoot, 'workspace-spawn-err')
  mkdirSync(cwd, { recursive: true })
  const sourceId = 'source-spawn-err'
  const sourceFile = join(resolveSessionDirectory(cwd).path, `2026-01-01T00-00-00-000Z_${sourceId}.jsonl`)
  writeSessionJsonl(sourceFile, [
    JSON.stringify({ type: 'session', version: 3, id: sourceId, timestamp: '2026-01-01T00:00:00.000Z', cwd })
  ])

  const store = new SessionStore()
  store.upsert({ sessionId: sourceId, cwd, sessionFile: sourceFile })

  let forkedPath: string | undefined
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: { sessionPath?: string }) => {
    forkedPath = params.sessionPath
    throw spawnErr
  }

  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), store)
  try {
    await agent.initialize({ protocolVersion: 1 })
    await assert.rejects(
      () => agent.forkSession({ sessionId: sourceId, cwd, mcpServers: [] }),
      (err: unknown) => {
        const reqErr = err as RequestError
        assert.equal(reqErr.code, -32603)
        assert.match(reqErr.message, /Unsupported pi version 1\.7\.0; requires pi >= 1\.8\.0\./)
        assert.deepEqual(reqErr.data, { code: 'UNSUPPORTED_PI_VERSION' })
        return true
      }
    )
    assert.ok(forkedPath)
    assert.equal(existsSync(forkedPath!), false, 'fork file is cleaned up on spawn error')
  } finally {
    await agent.disposeAndWait(500)
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})
