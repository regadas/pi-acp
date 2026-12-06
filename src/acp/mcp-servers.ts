import { RequestError } from '@agentclientprotocol/sdk/unstable'
import type { ClientMcpNameValue, ClientMcpServerSpec, PiMcpServerEntry } from '../pi-rpc/client-mcp-servers.js'
import { isPlatformAbsolutePath } from './session-cwd.js'

export const MAX_CLIENT_MCP_SERVERS = 64
export const MAX_CLIENT_MCP_SERVERS_BYTES = 256 * 1024

const MAX_SERVER_NAME_LENGTH = 128
const MAX_ACP_SERVER_ID_LENGTH = 256
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/
const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const ENV_EXPANSION_PATTERN = /\$(?:\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*|[$!])/
const HEADER_OR_LINE_BREAK_PATTERN = /[\r\n\0]/

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export type AcpMcpServerAdapter = (server: {
  type: 'acp'
  name: string
  serverId: string
}) => Promise<{ url: string; headers: ReadonlyArray<{ name: string; value: string }> }>

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasUnsafePiExpansion(value: string): boolean {
  return value.startsWith('!') || ENV_EXPANSION_PATTERN.test(value)
}

function normalizeHttpHeaders(raw: unknown, serverName: string): ClientMcpNameValue[] {
  if (raw == null) return []
  if (!Array.isArray(raw)) {
    throw RequestError.invalidParams({ name: serverName }, `mcpServers["${serverName}"].headers must be an array`)
  }
  const seen = new Set<string>()
  const headers: ClientMcpNameValue[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!isPlainObject(item) || typeof item.name !== 'string' || typeof item.value !== 'string') {
      throw RequestError.invalidParams(
        { name: serverName, index: i },
        `mcpServers["${serverName}"].headers[${i}] must be a { name, value } string pair`
      )
    }
    if (!HTTP_HEADER_NAME_PATTERN.test(item.name)) {
      throw RequestError.invalidParams(
        { name: serverName, header: item.name },
        `mcpServers["${serverName}"].headers[${i}] has an invalid HTTP header name`
      )
    }
    const lower = item.name.toLowerCase()
    if (lower === '__proto__') {
      throw RequestError.invalidParams(
        { name: serverName, header: item.name },
        `mcpServers["${serverName}"].headers[${i}] has a forbidden HTTP header name`
      )
    }
    if (lower === 'mcp-session-id' || lower === 'mcp-protocol-version') {
      throw RequestError.invalidParams(
        { name: serverName, header: item.name },
        `mcpServers["${serverName}"].headers[${i}] must not set transport-owned header "${item.name}"`
      )
    }
    if (HEADER_OR_LINE_BREAK_PATTERN.test(item.value)) {
      throw RequestError.invalidParams(
        { name: serverName, header: item.name },
        `mcpServers["${serverName}"].headers[${i}] value must not contain CR, LF, or NUL bytes`
      )
    }
    if (hasUnsafePiExpansion(item.value)) {
      throw RequestError.invalidParams(
        { name: serverName, header: item.name },
        `mcpServers["${serverName}"].headers[${i}] value must not start with "!" or contain shell/env expansion syntax`
      )
    }
    if (seen.has(lower)) {
      throw RequestError.invalidParams(
        { name: serverName, header: item.name },
        `mcpServers["${serverName}"] contains duplicate HTTP header "${item.name}"`
      )
    }
    seen.add(lower)
    headers.push({ name: item.name, value: item.value })
  }
  return headers
}

function normalizeStdioArgs(raw: unknown, serverName: string): string[] {
  if (raw == null) return []
  if (!Array.isArray(raw)) {
    throw RequestError.invalidParams({ name: serverName }, `mcpServers["${serverName}"].args must be an array`)
  }
  const args: string[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (typeof item !== 'string' || item.includes('\0')) {
      throw RequestError.invalidParams(
        { name: serverName, index: i },
        `mcpServers["${serverName}"].args[${i}] must be a string without NUL bytes`
      )
    }
    args.push(item)
  }
  return args
}

function normalizeStdioEnv(raw: unknown, serverName: string): ClientMcpNameValue[] {
  if (raw == null) return []
  if (!Array.isArray(raw)) {
    throw RequestError.invalidParams({ name: serverName }, `mcpServers["${serverName}"].env must be an array`)
  }
  const seen = new Set<string>()
  const env: ClientMcpNameValue[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!isPlainObject(item) || typeof item.name !== 'string' || typeof item.value !== 'string') {
      throw RequestError.invalidParams(
        { name: serverName, index: i },
        `mcpServers["${serverName}"].env[${i}] must be a { name, value } string pair`
      )
    }
    if (!item.name || /[=\r\n\0]/.test(item.name)) {
      throw RequestError.invalidParams(
        { name: serverName, env: item.name },
        `mcpServers["${serverName}"].env[${i}] has an invalid environment variable name`
      )
    }
    if (item.name === '__proto__') {
      throw RequestError.invalidParams(
        { name: serverName, env: item.name },
        `mcpServers["${serverName}"].env[${i}] has a forbidden environment variable name`
      )
    }
    if (item.value.includes('\0')) {
      throw RequestError.invalidParams(
        { name: serverName, env: item.name },
        `mcpServers["${serverName}"].env[${i}] value must not contain NUL bytes`
      )
    }
    if (hasUnsafePiExpansion(item.value)) {
      throw RequestError.invalidParams(
        { name: serverName, env: item.name },
        `mcpServers["${serverName}"].env[${i}] value must not start with "!" or contain shell/env expansion syntax`
      )
    }
    if (seen.has(item.name)) {
      throw RequestError.invalidParams(
        { name: serverName, env: item.name },
        `mcpServers["${serverName}"] contains duplicate environment variable "${item.name}"`
      )
    }
    seen.add(item.name)
    env.push({ name: item.name, value: item.value })
  }
  return env
}

/**
 * Synchronously validates and normalizes client-supplied `mcpServers` before
 * any filesystem lookup, bridge call, or live-session teardown.
 */
export function normalizeClientMcpServers(raw: unknown): ClientMcpServerSpec[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw RequestError.invalidParams({}, 'mcpServers must be an array')
  }
  if (raw.length === 0) return []
  if (raw.length > MAX_CLIENT_MCP_SERVERS) {
    throw RequestError.invalidParams(
      { max: MAX_CLIENT_MCP_SERVERS },
      `mcpServers exceeds maximum of ${MAX_CLIENT_MCP_SERVERS} servers`
    )
  }

  let serialized: string
  try {
    serialized = JSON.stringify(raw)
  } catch {
    throw RequestError.invalidParams({}, 'mcpServers must be JSON-serializable')
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_CLIENT_MCP_SERVERS_BYTES) {
    throw RequestError.invalidParams(
      { maxBytes: MAX_CLIENT_MCP_SERVERS_BYTES },
      `mcpServers exceeds maximum serialized size of ${MAX_CLIENT_MCP_SERVERS_BYTES} bytes`
    )
  }

  const seenNormalizedNames = new Set<string>()
  const specs: ClientMcpServerSpec[] = []

  for (let index = 0; index < raw.length; index++) {
    const entry = raw[index]
    if (!isPlainObject(entry)) {
      throw RequestError.invalidParams({ index }, `mcpServers[${index}] must be an object`)
    }

    const name = entry.name
    if (typeof name !== 'string' || !name || name.length > MAX_SERVER_NAME_LENGTH || !SERVER_NAME_PATTERN.test(name)) {
      throw RequestError.invalidParams(
        { index },
        `mcpServers[${index}].name must be a non-empty string matching /^[A-Za-z0-9_-]+$/ (max ${MAX_SERVER_NAME_LENGTH} chars)`
      )
    }

    // Pi normalizes `-` to `_` when registering MCP servers; reject collisions up front.
    const normalizedName = name.replace(/-/g, '_')
    if (seenNormalizedNames.has(normalizedName)) {
      throw RequestError.invalidParams(
        { name, normalizedName },
        `Duplicate MCP server name "${name}" (conflicts with normalized name "${normalizedName}")`
      )
    }
    seenNormalizedNames.add(normalizedName)

    const type = entry.type
    if (type === 'sse') {
      throw RequestError.invalidParams(
        { reason: 'MCP_SSE_UNSUPPORTED', name },
        'SSE MCP transport is not supported; use streamable HTTP, stdio, or ACP transport.'
      )
    }

    if (type === 'http') {
      const url = entry.url
      if (typeof url !== 'string' || !url || HEADER_OR_LINE_BREAK_PATTERN.test(url)) {
        throw RequestError.invalidParams({ name }, `mcpServers["${name}"].url must be a valid http(s) URL`)
      }
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        throw RequestError.invalidParams({ name }, `mcpServers["${name}"].url must be a valid http(s) URL`)
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw RequestError.invalidParams(
          { name, protocol: parsed.protocol },
          `mcpServers["${name}"].url must use http: or https: protocol`
        )
      }
      if (parsed.username || parsed.password) {
        throw RequestError.invalidParams({ name }, `mcpServers["${name}"].url must not contain embedded credentials`)
      }
      const headers = normalizeHttpHeaders(entry.headers, name)
      specs.push({ type: 'http', name, url, headers })
      continue
    }

    if (type === 'acp') {
      const serverId = entry.serverId
      if (
        typeof serverId !== 'string' ||
        !serverId ||
        serverId.length > MAX_ACP_SERVER_ID_LENGTH ||
        hasControlChar(serverId)
      ) {
        throw RequestError.invalidParams(
          { name },
          `mcpServers["${name}"].serverId must be a non-empty string without control characters (max ${MAX_ACP_SERVER_ID_LENGTH} chars)`
        )
      }
      specs.push({ type: 'acp', name, serverId })
      continue
    }

    if (type === 'stdio' || (type === undefined && typeof entry.command === 'string')) {
      const command = entry.command
      if (typeof command !== 'string' || !command.trim() || HEADER_OR_LINE_BREAK_PATTERN.test(command)) {
        throw RequestError.invalidParams(
          { name },
          `mcpServers["${name}"].command must be a non-empty string without CR, LF, or NUL bytes`
        )
      }
      if (!isPlatformAbsolutePath(command)) {
        throw RequestError.invalidParams({ name }, `mcpServers["${name}"].command must be an absolute path`)
      }
      const args = normalizeStdioArgs(entry.args, name)
      const env = normalizeStdioEnv(entry.env, name)
      specs.push({ type: 'stdio', name, command, args, env })
      continue
    }

    throw RequestError.invalidParams(
      { name, ...(type !== undefined ? { type } : {}) },
      `Unsupported MCP server transport for "${name}": ${typeof type === 'string' ? type : 'missing transport configuration'}`
    )
  }

  return specs
}

/**
 * Synchronous preflight ensuring `type: "acp"` entries fail with `-32602`
 * before any lookup or live-session teardown when no ACP bridge is wired.
 */
export function assertAcpMcpBridgeAvailable(
  specs: readonly ClientMcpServerSpec[],
  adaptAcpServer?: AcpMcpServerAdapter
): void {
  if (adaptAcpServer) return
  const acpServer = specs.find(spec => spec.type === 'acp')
  if (!acpServer) return
  throw RequestError.invalidParams(
    { reason: 'MCP_ACP_UNSUPPORTED', name: acpServer.name },
    'MCP-over-ACP transport requires an active ACP connection bridge.'
  )
}

/**
 * Converts normalized client MCP server specs into Pi `registerMcpServer`
 * entries, bridging `type: "acp"` servers onto loopback MCP 2026-07-28 HTTP.
 */
export async function resolvePiMcpServers(
  specs: readonly ClientMcpServerSpec[],
  adaptAcpServer?: AcpMcpServerAdapter
): Promise<PiMcpServerEntry[]> {
  if (specs.length === 0) return []
  assertAcpMcpBridgeAvailable(specs, adaptAcpServer)

  return Promise.all(
    specs.map(async (spec): Promise<PiMcpServerEntry> => {
      if (spec.type === 'stdio') {
        const env = spec.env.length > 0 ? Object.fromEntries(spec.env.map(item => [item.name, item.value])) : undefined
        return {
          name: spec.name,
          config: {
            command: spec.command,
            ...(spec.args.length > 0 ? { args: [...spec.args] } : {}),
            ...(env !== undefined ? { env } : {})
          }
        }
      }

      if (spec.type === 'http') {
        const headers =
          spec.headers.length > 0 ? Object.fromEntries(spec.headers.map(item => [item.name, item.value])) : undefined
        return {
          name: spec.name,
          config: {
            url: spec.url,
            ...(headers !== undefined ? { headers } : {})
          }
        }
      }

      let adapted: { url: string; headers: ReadonlyArray<{ name: string; value: string }> }
      try {
        adapted = await adaptAcpServer!({ type: 'acp', name: spec.name, serverId: spec.serverId })
      } catch (error) {
        if (error instanceof RequestError) throw error
        throw RequestError.internalError(
          { name: spec.name },
          `Failed to bridge ACP MCP server "${spec.name}": ${error instanceof Error ? error.message : String(error)}`
        )
      }
      const headers =
        adapted.headers.length > 0
          ? Object.fromEntries(adapted.headers.map(item => [item.name, item.value]))
          : undefined
      return {
        name: spec.name,
        config: {
          url: adapted.url,
          ...(headers !== undefined ? { headers } : {}),
          protocol: '2026-07-28'
        }
      }
    })
  )
}
