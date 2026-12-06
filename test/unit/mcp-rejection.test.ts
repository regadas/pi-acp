import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'

const STDIO_SERVER = { name: 'github', command: '/usr/local/bin/github-mcp-server', args: ['stdio'], env: [] }
const HTTP_SERVER = {
  type: 'http' as const,
  name: 'docs',
  url: 'https://mcp.example.com/v1',
  headers: [{ name: 'Authorization', value: 'Bearer token-123' }]
}
const ACP_SERVER = { type: 'acp' as const, name: 'editor-tools', serverId: 'srv-1' }
const SSE_SERVER = { type: 'sse' as const, name: 'legacy', url: 'https://mcp.example.com/sse', headers: [] }

function isSseRejection(e: unknown): boolean {
  const err = e as { code?: number; message?: string; data?: { reason?: string; name?: string } }
  assert.equal(err?.code, -32602)
  assert.equal(err?.data?.reason, 'MCP_SSE_UNSUPPORTED')
  assert.equal(err?.data?.name, 'legacy')
  assert.match(String(err?.message), /SSE MCP transport is not supported/)
  return true
}

function isInvalidParams(e: unknown): boolean {
  return (e as { code?: number })?.code === -32602
}

test('PiAcpAgent: newSession/loadSession/resumeSession/forkSession reject SSE mcpServers before any side effects', async () => {
  const createCalls: unknown[] = []
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  ;(agent as any).sessions = {
    async create(params: unknown) {
      createCalls.push(params)
      throw new Error('unreachable')
    }
  }

  await assert.rejects(agent.newSession({ cwd: process.cwd(), mcpServers: [SSE_SERVER] } as any), isSseRejection)
  await assert.rejects(
    agent.loadSession({ sessionId: 'does-not-exist', cwd: process.cwd(), mcpServers: [SSE_SERVER] } as any),
    isSseRejection
  )
  await assert.rejects(
    agent.resumeSession({ sessionId: 'does-not-exist', cwd: process.cwd(), mcpServers: [SSE_SERVER] } as any),
    isSseRejection
  )
  await assert.rejects(
    agent.forkSession({ sessionId: 'does-not-exist', cwd: process.cwd(), mcpServers: [SSE_SERVER] } as any),
    isSseRejection
  )
  assert.equal(createCalls.length, 0, 'no pi subprocess may be spawned for a rejected request')
})

test('PiAcpAgent: rejects invalid names, duplicate normalized names, shell/env expansion, and bad URLs/headers with -32602', async () => {
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  const invalidPayloads: unknown[] = [
    [{ name: 'bad name!', command: '/usr/local/bin/echo', args: [], env: [] }],
    [{ name: 'relative-cmd', command: 'npx', args: [], env: [] }],
    [{ name: 'dot-relative-cmd', command: './server', args: [], env: [] }],
    [{ name: 'tilde-cmd', command: '~/server', args: [], env: [] }],
    [
      { name: 'my-server', command: '/usr/local/bin/echo', args: [], env: [] },
      { name: 'my_server', command: '/usr/local/bin/echo', args: [], env: [] }
    ],
    [{ name: 'shell', command: '/usr/local/bin/echo', args: [], env: [{ name: 'TOKEN', value: '!cat /etc/passwd' }] }],
    [{ name: 'expand', command: '/usr/local/bin/echo', args: [], env: [{ name: 'TOKEN', value: '${SECRET_KEY}' }] }],
    [{ name: 'bare-var', command: '/usr/local/bin/echo', args: [], env: [{ name: 'TOKEN', value: '$SECRET_KEY' }] }],
    [{ name: 'dollar-dollar', command: '/usr/local/bin/echo', args: [], env: [{ name: 'TOKEN', value: '$$' }] }],
    [{ name: 'dollar-bang', command: '/usr/local/bin/echo', args: [], env: [{ name: 'TOKEN', value: '$!' }] }],
    [{ name: 'proto-env', command: '/usr/local/bin/echo', args: [], env: [{ name: '__proto__', value: 'x' }] }],
    [
      {
        type: 'http',
        name: 'bad-header-shell',
        url: 'https://mcp.example.com',
        headers: [{ name: 'Authorization', value: '!whoami' }]
      }
    ],
    [
      {
        type: 'http',
        name: 'bad-header-env',
        url: 'https://mcp.example.com',
        headers: [{ name: 'Authorization', value: 'Bearer ${API_TOKEN}' }]
      }
    ],
    [
      {
        type: 'http',
        name: 'bad-header-bare-var',
        url: 'https://mcp.example.com',
        headers: [{ name: 'Authorization', value: 'Bearer $API_TOKEN' }]
      }
    ],
    [
      {
        type: 'http',
        name: 'bad-header-session-id',
        url: 'https://mcp.example.com',
        headers: [{ name: 'Mcp-Session-Id', value: 'abc' }]
      }
    ],
    [
      {
        type: 'http',
        name: 'bad-header-proto',
        url: 'https://mcp.example.com',
        headers: [{ name: '__PROTO__', value: 'x' }]
      }
    ],
    [{ type: 'http', name: 'bad-proto', url: 'file:///etc/passwd', headers: [] }],
    [{ type: 'http', name: 'creds-url', url: 'https://user:pass@mcp.example.com/v1', headers: [] }],
    [
      {
        type: 'http',
        name: 'dup-header',
        url: 'https://mcp.example.com',
        headers: [
          { name: 'X-Token', value: 'a' },
          { name: 'x-token', value: 'b' }
        ]
      }
    ]
  ]

  for (const mcpServers of invalidPayloads) {
    await assert.rejects(
      agent.newSession({ cwd: process.cwd(), mcpServers } as any),
      isInvalidParams,
      `expected -32602 for ${JSON.stringify(mcpServers)}`
    )
  }
})

test('PiAcpAgent: valid stdio, http, acp, and empty mcpServers pass validation and reach session creation', async () => {
  const sentinel = new Error('validation passed')
  const captured: unknown[] = []
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()), undefined, {
    adaptAcpMcpServer: async server => ({
      url: `http://127.0.0.1:43210/mcp-${server.serverId}`,
      headers: [{ name: 'Authorization', value: 'Bearer bridged-token' }]
    })
  })
  ;(agent as any).sessions = {
    async create(params: unknown) {
      captured.push(params)
      throw sentinel
    }
  }

  for (const mcpServers of [[], [STDIO_SERVER], [HTTP_SERVER], [ACP_SERVER]]) {
    await assert.rejects(agent.newSession({ cwd: process.cwd(), mcpServers } as any), error => error === sentinel)
  }
  assert.equal(captured.length, 4)
})
