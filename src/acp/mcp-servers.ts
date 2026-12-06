import { RequestError } from '@agentclientprotocol/sdk/unstable'
import type { ClientMcpNameValue, ClientMcpServerSpec, PiMcpServerEntry } from '../pi-rpc/client-mcp-servers.js'
import { isPlainObject } from '../pi-rpc/protocol.js'
import { hasControlChar } from './paths.js'
import { isPlatformAbsolutePath } from './session-cwd.js'

export const MAX_CLIENT_MCP_SERVERS = 64
export const MAX_CLIENT_MCP_SERVERS_BYTES = 256 * 1024

const MAX_SERVER_NAME_LENGTH = 128
const MAX_ACP_SERVER_ID_LENGTH = 256
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/
const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const ENV_EXPANSION_PATTERN = /\$(?:\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*|[$!])/
const HEADER_OR_LINE_BREAK_PATTERN = /[\r\n\0]/

export type AcpMcpServerAdapter = (server: {
  type: 'acp'
  name: string
  serverId: string
}) => Promise<{ url: string; headers: ReadonlyArray<{ name: string; value: string }> }>

function hasUnsafePiExpansion(value: string): boolean {
  return value.startsWith('!') || ENV_EXPANSION_PATTERN.test(value)
}

type NameValueRule = {
  readonly field: 'headers' | 'env'
  readonly dataKey: 'header' | 'env'
  readonly label: 'HTTP header' | 'environment variable'
  readonly caseInsensitive: boolean
  readonly validateName: (name: string, key: string) => string | undefined
  readonly validateValue: (value: string) => string | undefined
}

const HTTP_HEADER_RULE: NameValueRule = {
  field: 'headers',
  dataKey: 'header',
  label: 'HTTP header',
  caseInsensitive: true,
  validateName: (name, lower) => {
    if (!HTTP_HEADER_NAME_PATTERN.test(name)) return 'has an invalid HTTP header name'
    if (lower === '__proto__') return 'has a forbidden HTTP header name'
    if (lower === 'mcp-session-id' || lower === 'mcp-protocol-version') {
      return `must not set transport-owned header "${name}"`
    }
    return undefined
  },
  validateValue: value =>
    HEADER_OR_LINE_BREAK_PATTERN.test(value) ? 'value must not contain CR, LF, or NUL bytes' : undefined
}

const STDIO_ENV_RULE: NameValueRule = {
  field: 'env',
  dataKey: 'env',
  label: 'environment variable',
  caseInsensitive: false,
  validateName: name => {
    if (!name || /[=\r\n\0]/.test(name)) return 'has an invalid environment variable name'
    if (name === '__proto__') return 'has a forbidden environment variable name'
    return undefined
  },
  validateValue: value => (value.includes('\0') ? 'value must not contain NUL bytes' : undefined)
}

function normalizeNameValuePairs(raw: unknown, serverName: string, rule: NameValueRule): ClientMcpNameValue[] {
  if (raw == null) return []
  if (!Array.isArray(raw)) {
    throw RequestError.invalidParams({ name: serverName }, `mcpServers["${serverName}"].${rule.field} must be an array`)
  }
  const seen = new Set<string>()
  const pairs: ClientMcpNameValue[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!isPlainObject(item) || typeof item.name !== 'string' || typeof item.value !== 'string') {
      throw RequestError.invalidParams(
        { name: serverName, index: i },
        `mcpServers["${serverName}"].${rule.field}[${i}] must be a { name, value } string pair`
      )
    }
    const key = rule.caseInsensitive ? item.name.toLowerCase() : item.name
    const errorDetail =
      rule.validateName(item.name, key) ??
      rule.validateValue(item.value) ??
      (hasUnsafePiExpansion(item.value)
        ? 'value must not start with "!" or contain shell/env expansion syntax'
        : undefined)
    if (errorDetail) {
      throw RequestError.invalidParams(
        { name: serverName, [rule.dataKey]: item.name },
        `mcpServers["${serverName}"].${rule.field}[${i}] ${errorDetail}`
      )
    }
    if (seen.has(key)) {
      throw RequestError.invalidParams(
        { name: serverName, [rule.dataKey]: item.name },
        `mcpServers["${serverName}"] contains duplicate ${rule.label} "${item.name}"`
      )
    }
    seen.add(key)
    pairs.push({ name: item.name, value: item.value })
  }
  return pairs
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
      const headers = normalizeNameValuePairs(entry.headers, name, HTTP_HEADER_RULE)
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
      const env = normalizeNameValuePairs(entry.env, name, STDIO_ENV_RULE)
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
