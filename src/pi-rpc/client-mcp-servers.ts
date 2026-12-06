import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isPlainObject } from './protocol.js'

/**
 * Private one-shot JSON file path passed to the pi child via env carrying
 * resolved client-provided MCP server configs. Secrets never travel in argv or
 * env values and the file is unlinked as soon as the adapter extension loads it.
 */
export const PI_ACP_MCP_SERVERS_FILE_ENV = 'PI_ACP_MCP_SERVERS_FILE'

const MAX_MCP_SERVERS_FILE_BYTES = 512 * 1024

export type PiMcpStdioServerConfig = {
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
}

export type PiMcpHttpServerConfig = {
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
  readonly protocol?: '2026-07-28'
}

export type PiMcpServerEntry = {
  readonly name: string
  readonly config: PiMcpStdioServerConfig | PiMcpHttpServerConfig
}

export type ClientMcpNameValue = {
  readonly name: string
  readonly value: string
}

export type ClientMcpStdioServerSpec = {
  readonly type: 'stdio'
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: readonly ClientMcpNameValue[]
}

export type ClientMcpHttpServerSpec = {
  readonly type: 'http'
  readonly name: string
  readonly url: string
  readonly headers: readonly ClientMcpNameValue[]
}

export type ClientMcpAcpServerSpec = {
  readonly type: 'acp'
  readonly name: string
  readonly serverId: string
}

/** Canonical normalized client MCP server list used for change detection on resume. */
export type ClientMcpServerSpec = ClientMcpStdioServerSpec | ClientMcpHttpServerSpec | ClientMcpAcpServerSpec

function nameValuesEqual(
  a: readonly ClientMcpNameValue[],
  b: readonly ClientMcpNameValue[],
  caseInsensitive = false
): boolean {
  if (a.length !== b.length) return false
  const map = new Map<string, string>()
  for (const item of a) {
    const key = caseInsensitive ? item.name.toLowerCase() : item.name
    if (map.has(key)) return false
    map.set(key, item.value)
  }
  const seen = new Set<string>()
  for (const item of b) {
    const key = caseInsensitive ? item.name.toLowerCase() : item.name
    if (seen.has(key) || !map.has(key) || map.get(key) !== item.value) return false
    seen.add(key)
  }
  return seen.size === map.size
}

function stringsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function clientMcpServerSpecEqual(x: ClientMcpServerSpec, y: ClientMcpServerSpec): boolean {
  if (x.type !== y.type || x.name !== y.name) return false
  if (x.type === 'stdio' && y.type === 'stdio') {
    return x.command === y.command && stringsEqual(x.args, y.args) && nameValuesEqual(x.env, y.env)
  }
  if (x.type === 'http' && y.type === 'http') {
    return x.url === y.url && nameValuesEqual(x.headers, y.headers, true)
  }
  if (x.type === 'acp' && y.type === 'acp') {
    return x.serverId === y.serverId
  }
  return false
}

export function clientMcpServerSpecsEqual(
  a?: readonly ClientMcpServerSpec[],
  b?: readonly ClientMcpServerSpec[]
): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return false
  const byName = new Map<string, ClientMcpServerSpec>()
  for (const spec of left) {
    if (byName.has(spec.name)) return false
    byName.set(spec.name, spec)
  }
  const seen = new Set<string>()
  for (const spec of right) {
    const match = byName.get(spec.name)
    if (!match || seen.has(spec.name) || !clientMcpServerSpecEqual(match, spec)) return false
    seen.add(spec.name)
  }
  return seen.size === byName.size
}

/**
 * Writes resolved MCP server configs into a private 0700 temp directory as a
 * 0600 JSON file and returns an idempotent cleanup callback.
 */
export function writeClientMcpServersFile(entries: readonly PiMcpServerEntry[]): {
  filePath: string
  cleanup: () => void
} {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-mcp-'))
  let cleaned = false
  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup; file may already have been unlinked on Pi load.
    }
  }
  try {
    if (process.platform !== 'win32') chmodSync(dir, 0o700)
    const filePath = join(dir, 'servers.json')
    writeFileSync(filePath, JSON.stringify(entries), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    return { filePath, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}

function parseStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isPlainObject(value)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) {
    if (k === '__proto__' || typeof v !== 'string') return undefined
    out[k] = v
  }
  return out
}

function parsePiMcpServerEntry(raw: unknown): PiMcpServerEntry | undefined {
  if (!isPlainObject(raw)) return undefined
  if (typeof raw.name !== 'string' || !raw.name) return undefined
  if (!isPlainObject(raw.config)) return undefined
  const cfg = raw.config
  const hasCommand = cfg.command !== undefined
  const hasUrl = cfg.url !== undefined
  if (hasCommand === hasUrl) return undefined

  if (hasCommand) {
    if (typeof cfg.command !== 'string' || !cfg.command) return undefined
    let args: string[] | undefined
    if (cfg.args !== undefined) {
      if (!Array.isArray(cfg.args) || !cfg.args.every(item => typeof item === 'string')) return undefined
      args = [...cfg.args]
    }
    let env: Record<string, string> | undefined
    if (cfg.env !== undefined) {
      env = parseStringRecord(cfg.env)
      if (!env) return undefined
    }
    return {
      name: raw.name,
      config: {
        command: cfg.command,
        ...(args !== undefined ? { args } : {}),
        ...(env !== undefined ? { env } : {})
      }
    }
  }

  if (typeof cfg.url !== 'string' || !cfg.url) return undefined
  let headers: Record<string, string> | undefined
  if (cfg.headers !== undefined) {
    headers = parseStringRecord(cfg.headers)
    if (!headers) return undefined
  }
  let protocol: '2026-07-28' | undefined
  if (cfg.protocol !== undefined) {
    if (cfg.protocol !== '2026-07-28') return undefined
    protocol = cfg.protocol
  }
  return {
    name: raw.name,
    config: {
      url: cfg.url,
      ...(headers !== undefined ? { headers } : {}),
      ...(protocol !== undefined ? { protocol } : {})
    }
  }
}

export function parsePiMcpServerEntries(raw: unknown): PiMcpServerEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const entries: PiMcpServerEntry[] = []
  for (const item of raw) {
    const entry = parsePiMcpServerEntry(item)
    if (!entry) return undefined
    entries.push(entry)
  }
  return entries
}

/**
 * One-shot consumer invoked by the Pi adapter extension at startup: reads and
 * validates the config file, scrubs the env variable, and unlinks the file and
 * its private parent directory in `finally` so bearer tokens/secrets do not
 * linger on disk.
 */
export function consumeClientMcpServersFile(env: NodeJS.ProcessEnv = process.env): PiMcpServerEntry[] {
  const rawPath = env[PI_ACP_MCP_SERVERS_FILE_ENV]
  delete env[PI_ACP_MCP_SERVERS_FILE_ENV]
  if (typeof rawPath !== 'string' || !rawPath.trim()) return []

  const filePath = rawPath.trim()
  let fd: number | undefined
  let shouldUnlink = false
  try {
    const noFollow = constants.O_NOFOLLOW ?? 0
    const preStat = noFollow === 0 ? lstatSync(filePath) : undefined
    if (preStat && !preStat.isFile()) return []

    // Single-open with O_NOFOLLOW avoids lstat -> readFile TOCTOU on POSIX; on
    // platforms without O_NOFOLLOW (Windows), preStat + dev/ino verification rejects symlinks.
    fd = openSync(filePath, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0))
    const st = fstatSync(fd)
    if (!st.isFile()) return []
    if (preStat && (st.dev !== preStat.dev || st.ino !== preStat.ino)) return []
    shouldUnlink = true
    if (st.size > MAX_MCP_SERVERS_FILE_BYTES) return []

    const text = readFileSync(fd, 'utf8')
    if (Buffer.byteLength(text, 'utf8') > MAX_MCP_SERVERS_FILE_BYTES) return []

    return parsePiMcpServerEntries(JSON.parse(text)) ?? []
  } catch {
    return []
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Already closed.
      }
    }
    if (shouldUnlink) {
      try {
        unlinkSync(filePath)
      } catch {
        // Already removed or inaccessible.
      }
      try {
        rmdirSync(dirname(filePath))
      } catch {
        // Only removes an empty private temp dir.
      }
    }
  }
}
