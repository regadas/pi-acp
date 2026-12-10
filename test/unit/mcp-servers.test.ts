import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  client,
  MCP_META_CLIENT_CAPABILITIES,
  MCP_META_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION,
  McpOverAcpProvider,
  methods,
  RequestError
} from '@agentclientprotocol/sdk/unstable'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import {
  PI_ACP_MCP_SERVERS_FILE_ENV,
  clientMcpServerSpecsEqual,
  consumeClientMcpServersFile,
  writeClientMcpServersFile,
  type ClientMcpServerSpec,
  type PiMcpServerEntry
} from '../../src/pi-rpc/client-mcp-servers.js'
import {
  MAX_CLIENT_MCP_SERVERS,
  MAX_CLIENT_MCP_SERVERS_BYTES,
  normalizeClientMcpServers,
  resolvePiMcpServers
} from '../../src/acp/mcp-servers.js'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { createPiAcpAgentApp } from '../../src/acp/app.js'
import { createPiAcpV2AgentApp } from '../../src/acp/v2/app.js'
import { SessionStore } from '../../src/acp/session-store.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { clearPiVersionCacheForTests } from '../../src/pi-rpc/version.js'
import { FakeAgentSideConnection, FakePiRpcProcess, acpStreamPair, asAgentConn } from '../helpers/fakes.js'

const isInvalidParams = (err: unknown): boolean => err instanceof RequestError && err.code === -32602

test('normalizeClientMcpServers: accepts absent/empty, v1/v2 stdio, http, and acp declarations', () => {
  assert.deepEqual(normalizeClientMcpServers(undefined), [])
  assert.deepEqual(normalizeClientMcpServers(null), [])
  assert.deepEqual(normalizeClientMcpServers([]), [])

  const specs = normalizeClientMcpServers([
    { name: 'v1-stdio', command: '/usr/bin/mcp', args: ['--stdio'], env: [{ name: 'FOO', value: 'bar' }] },
    { type: 'stdio', name: 'v2_stdio', command: '/usr/bin/mcp2', args: null, env: null },
    {
      type: 'http',
      name: 'docs',
      url: 'https://mcp.example.com/v1',
      headers: [{ name: 'Authorization', value: 'Bearer tok' }]
    },
    { type: 'http', name: 'null_headers', url: 'https://mcp.example.com/v2', headers: null },
    { type: 'acp', name: 'editor', serverId: 'srv-42' }
  ])

  assert.deepEqual(specs, [
    {
      type: 'stdio',
      name: 'v1-stdio',
      command: '/usr/bin/mcp',
      args: ['--stdio'],
      env: [{ name: 'FOO', value: 'bar' }]
    },
    { type: 'stdio', name: 'v2_stdio', command: '/usr/bin/mcp2', args: [], env: [] },
    {
      type: 'http',
      name: 'docs',
      url: 'https://mcp.example.com/v1',
      headers: [{ name: 'Authorization', value: 'Bearer tok' }]
    },
    { type: 'http', name: 'null_headers', url: 'https://mcp.example.com/v2', headers: [] },
    { type: 'acp', name: 'editor', serverId: 'srv-42' }
  ])
})

test('normalizeClientMcpServers: enforces transport, security, naming, count, and size validation rules', () => {
  assert.throws(() => normalizeClientMcpServers('not-an-array'), isInvalidParams)
  assert.throws(() => normalizeClientMcpServers({}), isInvalidParams)

  // SSE rejected explicitly with typed reason
  assert.throws(
    () => normalizeClientMcpServers([{ type: 'sse', name: 'legacy', url: 'https://mcp.example.com/sse', headers: [] }]),
    (err: unknown) => {
      assert.ok(isInvalidParams(err))
      const data = (err as RequestError).data as { reason?: string; name?: string } | undefined
      assert.equal(data?.reason, 'MCP_SSE_UNSUPPORTED')
      assert.equal(data?.name, 'legacy')
      return true
    }
  )

  const invalidCases: unknown[] = [
    [null],
    [{ name: '', command: '/bin/echo' }],
    [{ name: 'a'.repeat(129), command: '/bin/echo' }],
    [{ name: 'bad name', command: '/bin/echo' }],
    [
      { name: 'a-b', command: '/bin/echo' },
      { name: 'a_b', command: '/bin/echo' }
    ],
    [{ type: '_custom', name: 'ext' }],
    [{ name: 'missing-transport' }],
    [{ type: 'stdio', name: 'blank-cmd', command: '   ' }],
    [{ type: 'stdio', name: 'rel-cmd', command: 'npx' }],
    [{ type: 'stdio', name: 'dot-rel-cmd', command: './server' }],
    [{ type: 'stdio', name: 'drive-rel-cmd', command: 'C:relative\\mcp.exe' }],
    [{ type: 'stdio', name: 'tilde-cmd', command: '~/server' }],
    [{ type: 'stdio', name: 'lf-cmd', command: '/bin/echo\nwhoami' }],
    [{ type: 'stdio', name: 'nul-arg', command: '/bin/echo', args: ['ok\0bad'] }],
    [{ type: 'stdio', name: 'bad-env-name', command: '/bin/echo', env: [{ name: 'A=B', value: '1' }] }],
    [{ type: 'stdio', name: 'proto-env', command: '/bin/echo', env: [{ name: '__proto__', value: '1' }] }],
    [
      {
        type: 'stdio',
        name: 'dup-env',
        command: '/bin/echo',
        env: [
          { name: 'A', value: '1' },
          { name: 'A', value: '2' }
        ]
      }
    ],
    [{ type: 'stdio', name: 'shell-env', command: '/bin/echo', env: [{ name: 'K', value: '!id' }] }],
    [{ type: 'stdio', name: 'expand-env', command: '/bin/echo', env: [{ name: 'K', value: 'x-${HOME}' }] }],
    [{ type: 'stdio', name: 'bare-var-env', command: '/bin/echo', env: [{ name: 'K', value: 'prefix-$HOME' }] }],
    [{ type: 'stdio', name: 'dollar-dollar-env', command: '/bin/echo', env: [{ name: 'K', value: '$$' }] }],
    [{ type: 'stdio', name: 'dollar-bang-env', command: '/bin/echo', env: [{ name: 'K', value: '$!' }] }],
    [{ type: 'http', name: 'bad-url', url: 'not a url' }],
    [{ type: 'http', name: 'file-url', url: 'file:///etc/passwd' }],
    [{ type: 'http', name: 'crlf-url', url: 'https://mcp.example.com/\r\nX: 1' }],
    [{ type: 'http', name: 'bad-hdr', url: 'https://mcp.example.com', headers: [{ name: 'Bad Header', value: 'v' }] }],
    [{ type: 'http', name: 'crlf-hdr', url: 'https://mcp.example.com', headers: [{ name: 'X-A', value: 'a\r\nb' }] }],
    [
      {
        type: 'http',
        name: 'session-id-hdr',
        url: 'https://mcp.example.com',
        headers: [{ name: 'Mcp-Session-Id', value: 'sess-123' }]
      }
    ],
    [
      {
        type: 'http',
        name: 'proto-hdr',
        url: 'https://mcp.example.com',
        headers: [{ name: '__Proto__', value: 'pollute' }]
      }
    ],
    [
      {
        type: 'http',
        name: 'dup-hdr',
        url: 'https://mcp.example.com',
        headers: [
          { name: 'X-Auth', value: '1' },
          { name: 'x-auth', value: '2' }
        ]
      }
    ],
    [{ type: 'http', name: 'shell-hdr', url: 'https://mcp.example.com', headers: [{ name: 'X-A', value: '!uname' }] }],
    [
      {
        type: 'http',
        name: 'expand-hdr',
        url: 'https://mcp.example.com',
        headers: [{ name: 'X-A', value: '${SECRET}' }]
      }
    ],
    [
      {
        type: 'http',
        name: 'bare-var-hdr',
        url: 'https://mcp.example.com',
        headers: [{ name: 'Authorization', value: 'Bearer $TOKEN' }]
      }
    ],
    [
      {
        type: 'http',
        name: 'dollar-dollar-hdr',
        url: 'https://mcp.example.com',
        headers: [{ name: 'X-A', value: '$$' }]
      }
    ],
    [
      { type: 'http', name: 'dollar-bang-hdr', url: 'https://mcp.example.com', headers: [{ name: 'X-A', value: '$!' }] }
    ],
    [
      {
        type: 'http',
        name: 'proto-ver-hdr',
        url: 'https://mcp.example.com',
        headers: [{ name: 'MCP-Protocol-Version', value: '2025-03-26' }]
      }
    ],
    [{ type: 'acp', name: 'no-id' }],
    [{ type: 'acp', name: 'empty-id', serverId: '' }],
    [{ type: 'acp', name: 'long-id', serverId: 'x'.repeat(257) }],
    [{ type: 'acp', name: 'ctrl-id', serverId: 'srv\u0007' }]
  ]

  for (const payload of invalidCases) {
    assert.throws(
      () => normalizeClientMcpServers(payload),
      isInvalidParams,
      `expected -32602 for ${JSON.stringify(payload)}`
    )
  }

  // Embedded URL credentials rejected without leaking user/pass/URL in error message or data
  assert.throws(
    () =>
      normalizeClientMcpServers([
        { type: 'http', name: 'creds', url: 'https://alice:top-secret-pw@example.com/mcp', headers: [] }
      ]),
    (err: unknown) => {
      assert.ok(isInvalidParams(err))
      const rendered = `${(err as RequestError).message} ${JSON.stringify((err as RequestError).data)}`
      assert.ok(!rendered.includes('alice'), 'must not echo username')
      assert.ok(!rendered.includes('top-secret-pw'), 'must not echo password')
      assert.ok(!rendered.includes('example.com'), 'must not echo credentialed URL')
      return true
    }
  )

  // Server count cap (> 64)
  const tooMany = Array.from({ length: MAX_CLIENT_MCP_SERVERS + 1 }, (_, i) => ({
    type: 'stdio',
    name: `srv_${i}`,
    command: '/usr/bin/mcp'
  }))
  assert.throws(() => normalizeClientMcpServers(tooMany), isInvalidParams)

  // Serialized size cap (> 256 KiB)
  const oversized = [
    {
      type: 'stdio',
      name: 'huge',
      command: '/usr/bin/mcp',
      args: ['x'.repeat(MAX_CLIENT_MCP_SERVERS_BYTES)]
    }
  ]
  assert.throws(() => normalizeClientMcpServers(oversized), isInvalidParams)
})

test(
  'normalizeClientMcpServers: accepts Windows drive and UNC stdio commands on win32 and rejects drive-relative paths',
  { skip: process.platform !== 'win32' },
  () => {
    const specs = normalizeClientMcpServers([
      { type: 'stdio', name: 'win_drive', command: 'C:\\Tools\\mcp.exe', args: ['--stdio'] },
      { type: 'stdio', name: 'win_drive_slash', command: 'D:/Tools/mcp.cmd' },
      { type: 'stdio', name: 'win_unc', command: '\\\\fileserver\\share\\mcp.exe' }
    ])
    assert.deepEqual(specs, [
      { type: 'stdio', name: 'win_drive', command: 'C:\\Tools\\mcp.exe', args: ['--stdio'], env: [] },
      { type: 'stdio', name: 'win_drive_slash', command: 'D:/Tools/mcp.cmd', args: [], env: [] },
      { type: 'stdio', name: 'win_unc', command: '\\\\fileserver\\share\\mcp.exe', args: [], env: [] }
    ])
    assert.throws(
      () => normalizeClientMcpServers([{ type: 'stdio', name: 'drive_rel', command: 'C:relative\\mcp.exe' }]),
      isInvalidParams
    )
  }
)

test('clientMcpServerSpecsEqual compares canonical specs order-independently for servers, stdio.env, and HTTP headers', () => {
  const a: ClientMcpServerSpec[] = [
    {
      type: 'stdio',
      name: 's',
      command: '/bin/mcp',
      args: ['a', 'b'],
      env: [
        { name: 'K1', value: '1' },
        { name: 'K2', value: '2' }
      ]
    },
    {
      type: 'http',
      name: 'h',
      url: 'https://example.com',
      headers: [
        { name: 'Authorization', value: 'Bearer tok' },
        { name: 'X-Custom', value: '2' }
      ]
    },
    { type: 'acp', name: 'e', serverId: 'id-1' }
  ]
  assert.equal(clientMcpServerSpecsEqual(undefined, []), true)
  assert.equal(clientMcpServerSpecsEqual(a, structuredClone(a)), true)
  assert.equal(
    clientMcpServerSpecsEqual(a, [
      { ...a[2]! },
      {
        type: 'http',
        name: 'h',
        url: 'https://example.com',
        headers: [
          { name: 'x-custom', value: '2' },
          { name: 'authorization', value: 'Bearer tok' }
        ]
      },
      {
        type: 'stdio',
        name: 's',
        command: '/bin/mcp',
        args: ['a', 'b'],
        env: [
          { name: 'K2', value: '2' },
          { name: 'K1', value: '1' }
        ]
      }
    ]),
    true,
    'reordered top-level servers, reordered stdio.env, and reordered/recased HTTP headers must compare equal'
  )
  assert.equal(
    clientMcpServerSpecsEqual(a, [
      {
        type: 'stdio',
        name: 's',
        command: '/bin/mcp',
        args: ['a', 'b'],
        env: [
          { name: 'k1', value: '1' },
          { name: 'K2', value: '2' }
        ]
      },
      { ...a[1]! },
      { ...a[2]! }
    ]),
    false,
    'stdio.env names remain case-sensitive'
  )
  assert.equal(
    clientMcpServerSpecsEqual(a, [
      { ...a[0]! },
      {
        type: 'http',
        name: 'h',
        url: 'https://example.com',
        headers: [
          { name: 'x-custom', value: '2' },
          { name: 'authorization', value: 'Bearer OTHER' }
        ]
      },
      { ...a[2]! }
    ]),
    false
  )
  assert.equal(
    clientMcpServerSpecsEqual(a, [{ ...a[0]! }, { ...a[1]! }, { type: 'acp', name: 'e', serverId: 'id-2' }]),
    false
  )
  assert.equal(clientMcpServerSpecsEqual(a, a.slice(0, 2)), false)
})

test('resolvePiMcpServers converts stdio, http, and acp specs and rejects acp without bridge', async () => {
  const specs = normalizeClientMcpServers([
    { type: 'stdio', name: 'local', command: '/usr/bin/mcp', args: ['--a'], env: [{ name: 'TOK', value: 'v' }] },
    { type: 'http', name: 'remote', url: 'https://mcp.example.com', headers: [{ name: 'X-Key', value: 'k' }] },
    { type: 'acp', name: 'editor', serverId: 'srv-1' }
  ])

  await assert.rejects(
    () => resolvePiMcpServers(specs),
    (err: unknown) => {
      assert.ok(isInvalidParams(err))
      assert.equal(((err as RequestError).data as { reason?: string })?.reason, 'MCP_ACP_UNSUPPORTED')
      return true
    }
  )

  const resolved = await resolvePiMcpServers(specs, async server => ({
    url: `http://127.0.0.1:41234/mcp-${server.serverId}`,
    headers: [{ name: 'Authorization', value: 'Bearer bridged-secret' }]
  }))

  assert.deepEqual(resolved, [
    { name: 'local', config: { command: '/usr/bin/mcp', args: ['--a'], env: { TOK: 'v' } } },
    { name: 'remote', config: { url: 'https://mcp.example.com', headers: { 'X-Key': 'k' } } },
    {
      name: 'editor',
      config: {
        url: 'http://127.0.0.1:41234/mcp-srv-1',
        headers: { Authorization: 'Bearer bridged-secret' },
        protocol: '2026-07-28'
      }
    }
  ])
})

test('writeClientMcpServersFile & consumeClientMcpServersFile enforce 0600 permissions, one-shot unlink, and strict parsing', () => {
  const entries: PiMcpServerEntry[] = [
    { name: 'remote', config: { url: 'https://mcp.example.com', headers: { Authorization: 'Bearer secret' } } }
  ]
  const written = writeClientMcpServersFile(entries)
  if (process.platform !== 'win32') {
    assert.equal(statSync(written.filePath).mode & 0o777, 0o600)
    assert.equal(statSync(dirname(written.filePath)).mode & 0o777, 0o700)
  }

  const env: NodeJS.ProcessEnv = { [PI_ACP_MCP_SERVERS_FILE_ENV]: written.filePath }
  const consumed = consumeClientMcpServersFile(env)
  assert.deepEqual(consumed, entries)
  assert.equal(env[PI_ACP_MCP_SERVERS_FILE_ENV], undefined)
  assert.equal(existsSync(written.filePath), false)
  assert.equal(existsSync(dirname(written.filePath)), false)

  // Idempotent cleanup after consumption
  written.cleanup()

  // Malformed file is still unlinked and returns []
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-mcp-bad-'))
  const badPath = join(dir, 'servers.json')
  writeFileSync(badPath, '{not json', { mode: 0o600 })
  assert.deepEqual(consumeClientMcpServersFile({ [PI_ACP_MCP_SERVERS_FILE_ENV]: badPath }), [])
  assert.equal(existsSync(badPath), false)
  assert.equal(existsSync(dir), false)

  // __proto__ keys in file payload are rejected and the file is unlinked
  const protoDir = mkdtempSync(join(tmpdir(), 'pi-acp-mcp-proto-'))
  const protoPath = join(protoDir, 'servers.json')
  writeFileSync(
    protoPath,
    '[{"name":"bad","config":{"url":"https://mcp.example.com","headers":{"__proto__":"polluted"}}}]',
    { mode: 0o600 }
  )
  assert.deepEqual(consumeClientMcpServersFile({ [PI_ACP_MCP_SERVERS_FILE_ENV]: protoPath }), [])
  assert.equal(existsSync(protoPath), false)
  assert.equal(existsSync(protoDir), false)

  // Symlink is ignored and not followed
  const symDir = mkdtempSync(join(tmpdir(), 'pi-acp-mcp-sym-'))
  const target = join(symDir, 'target.json')
  const link = join(symDir, 'link.json')
  writeFileSync(target, JSON.stringify(entries))
  let symlinkCreated = false
  try {
    symlinkSync(target, link)
    symlinkCreated = true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) throw err
  }
  try {
    if (symlinkCreated) {
      assert.deepEqual(consumeClientMcpServersFile({ [PI_ACP_MCP_SERVERS_FILE_ENV]: link }), [])
      assert.equal(existsSync(target), true)
    }
  } finally {
    rmSync(symDir, { recursive: true, force: true })
  }
})

test('PiAcpAgent lifecycle: newSession, resumeSession reuse/replace, loadSession, forkSession, lazy restore, close/delete/dispose, zero disk persistence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-mcp-lifecycle-'))
  const cwd = join(root, 'workspace')
  const sessionDir = join(root, 'sessions')
  const storePath = join(root, 'store.json')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(sessionDir, { recursive: true })

  const spawned: Array<{ proc: FakePiRpcProcess; mcpServers?: readonly PiMcpServerEntry[] }> = []
  let bridgeCalls = 0
  let seq = 0
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: {
    sessionPath?: string
    mcpServers?: readonly PiMcpServerEntry[]
    resolveMcpServers?: () => Promise<readonly PiMcpServerEntry[]>
  }) => {
    seq += 1
    const mcpServers = params.resolveMcpServers ? await params.resolveMcpServers() : params.mcpServers
    const proc = new FakePiRpcProcess()
    proc.terminateOnDispose = true
    const sessionId = params.sessionPath ? 'sess-mcp' : `sess-new-${seq}`
    const sessionFile = params.sessionPath ?? join(sessionDir, `${sessionId}.jsonl`)
    if (!existsSync(sessionFile)) {
      writeFileSync(
        sessionFile,
        JSON.stringify({
          type: 'session',
          version: 3,
          id: sessionId,
          timestamp: '2026-01-01T00:00:00.000Z',
          cwd
        }) + '\n'
      )
    }
    proc.state = {
      sessionId,
      sessionFile,
      model: { provider: 'test', id: 'model', name: 'model', reasoning: false },
      thinkingLevel: 'off'
    }
    spawned.push({ proc, mcpServers })
    return proc
  }

  const store = new SessionStore(storePath)
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), store, {
    adaptAcpMcpServer: async server => {
      bridgeCalls += 1
      return {
        url: `http://127.0.0.1:45000/mcp-${server.serverId}`,
        headers: [{ name: 'Authorization', value: `Bearer tok-${bridgeCalls}` }]
      }
    }
  })

  try {
    await agent.initialize({ protocolVersion: 1 })
    const acpServer = { type: 'acp' as const, name: 'editor', serverId: 'srv-1' }
    const stdioServer = {
      name: 'local',
      command: '/usr/bin/mcp',
      args: ['--a'],
      env: [
        { name: 'SECRET', value: 's1' },
        { name: 'MODE', value: 'fast' }
      ]
    }
    const stdioServerReorderedEnv = {
      ...stdioServer,
      env: [
        { name: 'MODE', value: 'fast' },
        { name: 'SECRET', value: 's1' }
      ]
    }

    // 1. newSession bridges and passes mcpServers, never persists them in SessionStore
    const created = await agent.newSession({ cwd, mcpServers: [acpServer, stdioServer] })
    const sessionId = created.sessionId
    assert.equal(spawned.length, 1)
    assert.equal(bridgeCalls, 1)
    assert.equal(spawned[0]!.mcpServers?.length, 2)
    assert.equal((spawned[0]!.mcpServers![0]!.config as { protocol?: string }).protocol, '2026-07-28')

    // Store record on disk must contain zero MCP secrets/config
    const storedRecord = store.get(sessionId)
    assert.ok(storedRecord)
    const storeSerialized = JSON.stringify(storedRecord)
    assert.ok(!storeSerialized.includes('s1'))
    assert.ok(!storeSerialized.includes('srv-1'))
    assert.ok(!storeSerialized.includes('tok-1'))

    // 2. resumeSession with equal mcpServers (including reordered servers & reordered stdio.env) reuses live child
    await agent.resumeSession({ sessionId, cwd, mcpServers: [stdioServerReorderedEnv, acpServer] })
    assert.equal(spawned.length, 1, 'reordered mcpServers and stdio.env must reuse live child')
    assert.equal(bridgeCalls, 1, 'reordered equal acp server must not re-bridge on live reuse')

    // 3. resumeSession with changed mcpServers replaces the child
    const httpServer = {
      type: 'http' as const,
      name: 'docs',
      url: 'https://mcp.example.com',
      headers: [{ name: 'Authorization', value: 'Bearer h1' }]
    }
    // Overwrite state identity for restore matching on next spawn
    const prevSpawn = (
      PiRpcProcess as unknown as {
        spawn: (params: {
          sessionPath?: string
          mcpServers?: readonly PiMcpServerEntry[]
          resolveMcpServers?: () => Promise<readonly PiMcpServerEntry[]>
        }) => Promise<FakePiRpcProcess>
      }
    ).spawn
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: {
      sessionPath?: string
      mcpServers?: readonly PiMcpServerEntry[]
      resolveMcpServers?: () => Promise<readonly PiMcpServerEntry[]>
    }) => {
      const proc = await prevSpawn(params)
      const stored = store.get(sessionId)!
      proc.state = { ...proc.state, sessionId, sessionFile: stored.sessionFile }
      return proc
    }

    await agent.resumeSession({ sessionId, cwd, mcpServers: [acpServer, httpServer] })
    assert.equal(spawned.length, 2, 'changed mcpServers must replace live child')
    assert.equal(bridgeCalls, 2)
    assert.deepEqual(
      spawned[1]!.mcpServers?.map(s => s.name),
      ['editor', 'docs']
    )

    // 4. Lazy restore (prompt after crash/termination) preserves open-session mcpServers and re-bridges acp
    spawned[1]!.proc.emitTermination({ expected: false, code: 1 })
    const promptPromise = agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'hello' }] })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(spawned.length, 3, 'lazy restore must respawn after crash')
    assert.equal(bridgeCalls, 3, 'lazy restore must re-bridge open-session acp server')
    assert.deepEqual(
      spawned[2]!.mcpServers?.map(s => s.name),
      ['editor', 'docs']
    )
    spawned[2]!.proc.emit({ type: 'agent_start' })
    spawned[2]!.proc.emit({ type: 'agent_settled' })
    await promptPromise

    // 5. loadSession replaces child with requested mcpServers (empty clears them)
    await agent.loadSession({ sessionId, cwd, mcpServers: [] })
    assert.equal(spawned.length, 4)
    assert.equal(spawned[3]!.mcpServers, undefined, 'empty mcpServers on loadSession clears servers')

    // 6. loadSession with servers, then closeSession clears in-memory servers so lazy prompt has none
    await agent.loadSession({ sessionId, cwd, mcpServers: [httpServer] })
    assert.equal(spawned.length, 5)
    assert.deepEqual(
      spawned[4]!.mcpServers?.map(s => s.name),
      ['docs']
    )
    await agent.closeSession({ sessionId })

    const postClosePrompt = agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'after close' }] })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(spawned.length, 6)
    assert.equal(spawned[5]!.mcpServers, undefined, 'closeSession must clear in-memory mcpServers')
    spawned[5]!.proc.emit({ type: 'agent_start' })
    spawned[5]!.proc.emit({ type: 'agent_settled' })
    await postClosePrompt

    // 7. forkSession passes requested mcpServers to forked child
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: {
      sessionPath?: string
      mcpServers?: readonly PiMcpServerEntry[]
      resolveMcpServers?: () => Promise<readonly PiMcpServerEntry[]>
    }) => {
      const mcpServers = params.resolveMcpServers ? await params.resolveMcpServers() : params.mcpServers
      const proc = new FakePiRpcProcess()
      proc.terminateOnDispose = true
      const header = JSON.parse(readFileSync(params.sessionPath!, 'utf8').split('\n')[0]!) as { id: string }
      proc.state = {
        sessionId: header.id,
        sessionFile: params.sessionPath!,
        model: { provider: 'test', id: 'model', name: 'model', reasoning: false },
        thinkingLevel: 'off'
      }
      spawned.push({ proc, mcpServers })
      return proc
    }
    const forked = await agent.forkSession({ sessionId, cwd, mcpServers: [stdioServer] })
    assert.ok(forked.sessionId)
    assert.deepEqual(
      spawned.at(-1)!.mcpServers?.map(s => s.name),
      ['local']
    )
  } finally {
    await agent.disposeAndWait(500)
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
    rmSync(root, { recursive: true, force: true })
  }
})

async function exerciseMcpOverAcpBridge(protocol: 'v1' | 'v2') {
  const root = mkdtempSync(join(tmpdir(), `pi-acp-mcp-over-acp-${protocol}-`))
  const cwd = join(root, 'workspace')
  const sessionDir = join(root, 'sessions')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(sessionDir, { recursive: true })

  let capturedEntries: readonly PiMcpServerEntry[] | undefined
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: {
    mcpServers?: readonly PiMcpServerEntry[]
    resolveMcpServers?: () => Promise<readonly PiMcpServerEntry[]>
  }) => {
    capturedEntries = params.resolveMcpServers ? await params.resolveMcpServers() : params.mcpServers
    const proc = new FakePiRpcProcess()
    proc.terminateOnDispose = true
    const sessionId = `sess-${protocol}-acp-mcp`
    const sessionFile = join(sessionDir, `${sessionId}.jsonl`)
    writeFileSync(
      sessionFile,
      JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-01-01T00:00:00.000Z', cwd }) + '\n'
    )
    proc.state = {
      sessionId,
      sessionFile,
      model: { provider: 'test', id: 'model', name: 'model', reasoning: false },
      thinkingLevel: 'off'
    }
    return proc
  }

  const provider = new McpOverAcpProvider()
  const [agentSide, clientSide] = acpStreamPair()
  const store = new SessionStore(join(root, 'store.json'))

  let closeClient!: () => void
  try {
    let serverDeclaration: { type: 'acp'; name: string; serverId: string }

    if (protocol === 'v1') {
      const agentConn = createPiAcpAgentApp({ store }).connect(agentSide)
      const conn = client({ name: 'test-v1-client' })
        .onRequest(methods.client.mcp.message, provider.handleRequest)
        .connect(clientSide)
      closeClient = () => {
        conn.close()
        agentConn.close()
      }
      await conn.agent.request(methods.agent.initialize, { protocolVersion: 1 })
      const reg = provider.registerServer(conn.agent, {
        name: 'editor_tools',
        handler: async op => {
          if (op.method === 'tools/call') {
            await op.notify('notifications/progress', { progressToken: 'p1', progress: 1, total: 1 })
            return { result: { content: [{ type: 'text', text: `called:${String(op.params?.name)}` }] } }
          }
          return { result: { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] } }
        }
      })
      serverDeclaration = reg.declaration
      await conn.agent.request(methods.agent.session.new, { cwd, mcpServers: [serverDeclaration] })
    } else {
      const agentConn = createPiAcpV2AgentApp({ store }).connect(agentSide as unknown as v2.Stream)
      const conn = v2
        .client({ name: 'test-v2-client' })
        .onNotification(v2.methods.client.session.update, () => {})
        .onRequest(v2.methods.client.mcp.message, provider.handleRequest)
        .connect(clientSide as unknown as v2.Stream)
      closeClient = () => {
        conn.close()
        agentConn.close()
      }
      await conn.agent.request(v2.methods.agent.initialize, {
        protocolVersion: 2,
        info: { name: 'test-v2-client', version: '0.0.0' }
      })
      const reg = provider.registerServer(conn.agent, {
        name: 'editor_tools',
        handler: async op => {
          if (op.method === 'tools/call') {
            await op.notify('notifications/progress', { progressToken: 'p1', progress: 1, total: 1 })
            return { result: { content: [{ type: 'text', text: `called:${String(op.params?.name)}` }] } }
          }
          return { result: { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] } }
        }
      })
      serverDeclaration = reg.declaration
      await conn.agent.request(v2.methods.agent.session.new, { cwd, mcpServers: [serverDeclaration] })
    }

    assert.equal(capturedEntries?.length, 1)
    const entry = capturedEntries![0]!
    assert.equal(entry.name, 'editor_tools')
    const cfg = entry.config as { url: string; headers?: Record<string, string>; protocol?: string }
    assert.equal(cfg.protocol, '2026-07-28')
    assert.match(cfg.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp-/)
    assert.match(cfg.headers?.Authorization ?? '', /^Bearer /)

    // Unauthorized request is rejected with 401
    const unauth = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
        'mcp-method': 'tools/list'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {
          _meta: {
            [MCP_META_PROTOCOL_VERSION]: MCP_PROTOCOL_VERSION,
            [MCP_META_CLIENT_CAPABILITIES]: {}
          }
        }
      })
    })
    assert.equal(unauth.status, 401)

    // Authorized tools/list returns JSON-RPC result via ACP mcp/message
    const listRes = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        authorization: cfg.headers!.Authorization!,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
        'mcp-method': 'tools/list'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {
          _meta: {
            [MCP_META_PROTOCOL_VERSION]: MCP_PROTOCOL_VERSION,
            [MCP_META_CLIENT_CAPABILITIES]: {}
          }
        }
      })
    })
    assert.equal(listRes.status, 200)
    const listJson = (await listRes.json()) as { result?: { tools?: Array<{ name: string }> } }
    assert.equal(listJson.result?.tools?.[0]?.name, 'ping')

    // Authorized tools/call streams progress notification via caller.handleNotification over SSE + final result
    const callRes = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        authorization: cfg.headers!.Authorization!,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'ping'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'ping',
          arguments: {},
          _meta: {
            [MCP_META_PROTOCOL_VERSION]: MCP_PROTOCOL_VERSION,
            [MCP_META_CLIENT_CAPABILITIES]: {}
          }
        }
      })
    })
    assert.equal(callRes.status, 200)
    const sseText = await callRes.text()
    assert.match(sseText, /notifications\/progress/)
    assert.match(sseText, /called:ping/)

    // Closing the ACP connection shuts down the loopback HTTP listener
    closeClient()
    await new Promise(resolve => setTimeout(resolve, 30))
    await assert.rejects(() => fetch(cfg.url, { method: 'POST' }))
  } finally {
    closeClient?.()
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
    rmSync(root, { recursive: true, force: true })
  }
}

test('MCP-over-ACP end-to-end on ACP v1: bridges mcp/message + notifications and closes listener on disconnect', async () => {
  await exerciseMcpOverAcpBridge('v1')
})

test('MCP-over-ACP end-to-end on ACP v2: bridges mcp/message + notifications and closes listener on disconnect', async () => {
  await exerciseMcpOverAcpBridge('v2')
})

test('resumeSession failure cleanup: evicts newly replaced child & clears mcpServers without touching reused or newer child', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-mcp-resume-fail-'))
  const cwd = join(root, 'workspace')
  const sessionDir = join(root, 'sessions')
  const storePath = join(root, 'store.json')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(sessionDir, { recursive: true })

  const sessionId = 'sess-resume-fail'
  const sessionFile = join(sessionDir, `${sessionId}.jsonl`)
  writeFileSync(
    sessionFile,
    JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-01-01T00:00:00.000Z', cwd }) + '\n'
  )

  const spawned: Array<{ proc: FakePiRpcProcess; mcpServers?: readonly PiMcpServerEntry[] }> = []
  let nextConfigureHook: ((proc: FakePiRpcProcess) => void) | undefined
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: {
    mcpServers?: readonly PiMcpServerEntry[]
    resolveMcpServers?: () => Promise<readonly PiMcpServerEntry[]>
  }) => {
    const mcpServers = params.resolveMcpServers ? await params.resolveMcpServers() : params.mcpServers
    const proc = new FakePiRpcProcess()
    proc.terminateOnDispose = true
    proc.state = {
      sessionId,
      sessionFile,
      model: { provider: 'test', id: 'model', name: 'model', reasoning: false },
      thinkingLevel: 'off'
    }
    const hook = nextConfigureHook
    nextConfigureHook = undefined
    hook?.(proc)
    spawned.push({ proc, mcpServers })
    return proc
  }

  const store = new SessionStore(storePath)
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), store)

  const serverA = {
    type: 'http' as const,
    name: 'srv_a',
    url: 'https://a.example.com/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer A' }]
  }
  const serverB = {
    type: 'http' as const,
    name: 'srv_b',
    url: 'https://b.example.com/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer B' }]
  }
  const serverC = {
    type: 'http' as const,
    name: 'srv_c',
    url: 'https://c.example.com/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer C' }]
  }

  try {
    await agent.initialize({ protocolVersion: 1 })

    // 1. Start live session with serverA
    await agent.newSession({ cwd, mcpServers: [serverA] })
    assert.equal(spawned.length, 1)
    assert.equal(agent.hasLiveSession(sessionId), true)

    // 2. Reused live child (equal mcpServers): transient getAvailableModels failure keeps live child & mcpServers intact
    const origGetModels0 = spawned[0]!.proc.getAvailableModels.bind(spawned[0]!.proc)
    spawned[0]!.proc.getAvailableModels = async () => {
      throw new Error('transient models error on reused child')
    }
    await assert.rejects(
      () => agent.resumeSession({ sessionId, cwd, mcpServers: [serverA] }),
      /transient models error on reused child/
    )
    spawned[0]!.proc.getAvailableModels = origGetModels0
    assert.equal(spawned.length, 1, 'reused child must not respawn')
    assert.equal(spawned[0]!.proc.disposeCount, 0, 'reused live child must not be evicted on transient setup error')
    assert.equal(agent.hasLiveSession(sessionId), true)

    // 3. Replaced child (changed mcpServers -> serverB): post-restore failure evicts newly spawned child & clears mcpServers
    nextConfigureHook = proc => {
      proc.getAvailableModels = async () => {
        throw new Error('models probe failed on replaced child')
      }
    }
    await assert.rejects(
      () => agent.resumeSession({ sessionId, cwd, mcpServers: [serverB] }),
      /models probe failed on replaced child/
    )
    assert.equal(spawned.length, 2)
    assert.equal(spawned[1]!.proc.disposeCount, 1, 'failed replaced child must be evicted and disposed')
    assert.equal(agent.hasLiveSession(sessionId), false, 'failed replaced child must not remain live')

    // Subsequent lazy restore (prompt) must NOT resurrect serverB from the failed replacement
    const promptAfterFail = agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'check cleared' }] })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(spawned.length, 3)
    assert.equal(spawned[2]!.mcpServers, undefined, 'failed replacement mcpServers must be cleared')
    spawned[2]!.proc.emit({ type: 'agent_start' })
    spawned[2]!.proc.emit({ type: 'agent_settled' })
    await promptAfterFail

    // 4. Newer replacement child beats a failing replacement child: failing resume must NOT evict the newer child or clear its mcpServers
    let releaseFailingModels!: () => void
    let failingModelsStarted!: () => void
    const failingModelsGate = new Promise<void>(resolve => {
      releaseFailingModels = resolve
    })
    const failingModelsEntered = new Promise<void>(resolve => {
      failingModelsStarted = resolve
    })
    nextConfigureHook = proc => {
      proc.getAvailableModels = async () => {
        failingModelsStarted()
        await failingModelsGate
        throw new Error('stale replacement failed late')
      }
    }
    const failingResume = agent.resumeSession({ sessionId, cwd, mcpServers: [serverB] })
    await failingModelsEntered
    assert.equal(spawned.length, 4)

    // While failingResume is parked on getAvailableModels for spawned[3], a newer resume replaces it with serverC (spawned[4])
    await agent.resumeSession({ sessionId, cwd, mcpServers: [serverC] })
    assert.equal(spawned.length, 5)
    assert.deepEqual(
      spawned[4]!.mcpServers?.map(s => s.name),
      ['srv_c']
    )

    // Now let the older failingResume reject; it must NOT touch spawned[4] or serverC
    releaseFailingModels()
    await assert.rejects(() => failingResume, /stale replacement failed late/)
    assert.equal(spawned[4]!.proc.disposeCount, 0, 'newer replacement child must remain alive')
    assert.equal(agent.hasLiveSession(sessionId), true)

    // Verify serverC is still recorded for lazy restore after crash
    spawned[4]!.proc.emitTermination({ expected: false, code: 1 })
    const promptAfterNewer = agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'after crash' }] })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(spawned.length, 6)
    assert.deepEqual(
      spawned[5]!.mcpServers?.map(s => s.name),
      ['srv_c'],
      'newer replacement child mcpServers must remain intact'
    )
    spawned[5]!.proc.emit({ type: 'agent_start' })
    spawned[5]!.proc.emit({ type: 'agent_settled' })
    await promptAfterNewer

    // Two identical concurrent resumeSession calls joining one in-flight restore:
    // if the joining caller fails post-restore setup after the owner succeeds,
    // it must NOT evict the owner's live session.
    await agent.closeSession({ sessionId })
    let releaseRestoreSpawn!: () => void
    let enteredRestoreSpawn!: () => void
    const restoreSpawnGate = new Promise<void>(resolve => {
      releaseRestoreSpawn = resolve
    })
    const enteredRestoreSpawnPromise = new Promise<void>(resolve => {
      enteredRestoreSpawn = resolve
    })
    const baseSpawn = (PiRpcProcess as unknown as { spawn: (...args: unknown[]) => Promise<FakePiRpcProcess> }).spawn
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: unknown) => {
      enteredRestoreSpawn()
      await restoreSpawnGate
      return baseSpawn(params)
    }
    const ownerResume = agent.resumeSession({ sessionId, cwd, mcpServers: [serverA] })
    await enteredRestoreSpawnPromise
    const joinerResume = agent.resumeSession(
      { sessionId, cwd, mcpServers: [serverA] },
      {
        onAvailableCommands: () => {
          throw new Error('joiner setup failed')
        }
      }
    )
    releaseRestoreSpawn()

    await ownerResume
    await assert.rejects(() => joinerResume, /joiner setup failed/)
    assert.equal(agent.hasLiveSession(sessionId), true, 'joiner failure must not evict owner live session')
    assert.equal(spawned.at(-1)!.proc.disposeCount, 0)
  } finally {
    await agent.disposeAndWait(500)
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
    rmSync(root, { recursive: true, force: true })
  }
})

test(
  'PiAcpAgent.newSession & forkSession: Pi < 1.8.0 rejects type: "acp" with UNSUPPORTED_PI_VERSION without starting a bridge',
  { skip: process.platform === 'win32' },
  async () => {
    clearPiVersionCacheForTests()
    const root = mkdtempSync(join(tmpdir(), 'pi-acp-mcp-old-pi-'))
    const cwd = join(root, 'workspace')
    const sessionDir = join(root, 'sessions')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(sessionDir, { recursive: true })

    const fakePi = join(root, 'pi-1-7-0')
    writeFileSync(fakePi, '#!/bin/sh\nif [ "$1" = "--version" ]; then printf "1.7.0\\n"; exit 0; fi\nexit 1\n', 'utf8')
    chmodSync(fakePi, 0o755)

    const sourceId = 'src-old-pi'
    const sourceFile = join(sessionDir, `2026-01-01T00-00-00-000Z_${sourceId}.jsonl`)
    writeFileSync(
      sourceFile,
      JSON.stringify({
        type: 'session',
        version: 3,
        id: sourceId,
        timestamp: '2026-01-01T00:00:00.000Z',
        cwd
      }) + '\n',
      'utf8'
    )

    const previousPiCommand = process.env.PI_ACP_PI_COMMAND
    const previousSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR
    process.env.PI_ACP_PI_COMMAND = fakePi
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir

    let bridgeCalls = 0
    const store = new SessionStore(join(root, 'store.json'))
    store.upsert({ sessionId: sourceId, cwd, sessionFile: sourceFile })

    const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), store, {
      adaptAcpMcpServer: async () => {
        bridgeCalls += 1
        return { url: 'http://127.0.0.1:49999/mcp', headers: [] }
      }
    })

    const acpServer = { type: 'acp' as const, name: 'editor', serverId: 'srv-1' }
    const assertUnsupportedVersion = (err: unknown): boolean => {
      assert.ok(err instanceof RequestError)
      assert.equal(err.code, -32603)
      assert.deepEqual(err.data, { code: 'UNSUPPORTED_PI_VERSION' })
      assert.match(err.message, /1\.8\.0/)
      return true
    }

    try {
      await agent.initialize({ protocolVersion: 1 })
      await assert.rejects(() => agent.newSession({ cwd, mcpServers: [acpServer] }), assertUnsupportedVersion)
      await assert.rejects(
        () => agent.forkSession({ sessionId: sourceId, cwd, mcpServers: [acpServer] }),
        assertUnsupportedVersion
      )
      await assert.rejects(
        () => agent.loadSession({ sessionId: sourceId, cwd, mcpServers: [acpServer] }),
        assertUnsupportedVersion
      )
      await assert.rejects(
        () => agent.resumeSession({ sessionId: sourceId, cwd, mcpServers: [acpServer] }),
        assertUnsupportedVersion
      )
      assert.equal(bridgeCalls, 0, 'MCP-over-ACP bridge must never start when Pi < 1.8.0')
    } finally {
      await agent.disposeAndWait(500)
      if (previousPiCommand === undefined) delete process.env.PI_ACP_PI_COMMAND
      else process.env.PI_ACP_PI_COMMAND = previousPiCommand
      if (previousSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
      else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessionDir
      rmSync(root, { recursive: true, force: true })
    }
  }
)

test('forkSession: deleting source while MCP bridge resolver is paused prevents spawning a Pi child', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-fork-mcp-delete-race-'))
  const cwd = join(root, 'workspace')
  const sessionDir = join(root, 'sessions')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(sessionDir, { recursive: true })

  const sourceId = 'source-delete-during-mcp-resolve'
  const sourceFile = join(sessionDir, `2026-01-01T00-00-00-000Z_${sourceId}.jsonl`)
  writeFileSync(
    sourceFile,
    JSON.stringify({ type: 'session', version: 3, id: sourceId, timestamp: '2026-01-01T00:00:00.000Z', cwd }) + '\n'
  )

  let releaseBridge!: () => void
  let bridgeEntered!: () => void
  const bridgeGate = new Promise<void>(resolve => {
    releaseBridge = resolve
  })
  const enteredBridge = new Promise<void>(resolve => {
    bridgeEntered = resolve
  })

  let childLaunchCount = 0
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: {
    resolveMcpServers?: () => Promise<readonly PiMcpServerEntry[]>
  }) => {
    await params.resolveMcpServers?.()
    childLaunchCount += 1
    throw new Error('Pi child must never launch after source deletion during MCP resolution')
  }

  const store = new SessionStore(join(root, 'store.json'))
  store.upsert({ sessionId: sourceId, cwd, sessionFile: sourceFile })

  const previousSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir

  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), store, {
    adaptAcpMcpServer: async () => {
      bridgeEntered()
      await bridgeGate
      return { url: 'http://127.0.0.1:49999/mcp', headers: [] }
    }
  })

  try {
    await agent.initialize({ protocolVersion: 1 })
    const forkPromise = agent.forkSession({
      sessionId: sourceId,
      cwd,
      mcpServers: [{ type: 'acp', name: 'editor', serverId: 'srv-1' }]
    })
    await enteredBridge

    // Start deleting the source while the fork's MCP resolver is paused;
    // release the resolver so the post-resolve source check aborts before child launch.
    const deletePromise = agent.deleteSession({ sessionId: sourceId })
    await new Promise(resolve => setTimeout(resolve, 10))
    releaseBridge()

    await assert.rejects(
      () => forkPromise,
      (err: unknown) => err instanceof RequestError && (err.code === -32800 || err.code === -32002)
    )
    await deletePromise
    assert.equal(childLaunchCount, 0, 'cancelled fork must never spawn a Pi child after source deletion')
    assert.equal(existsSync(sourceFile), false, 'source session file must be deleted cleanly')
  } finally {
    await agent.disposeAndWait(500)
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
    if (previousSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessionDir
    rmSync(root, { recursive: true, force: true })
  }
})
