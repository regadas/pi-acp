import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Storage owned by the ACP adapter.
 *
 * We intentionally keep this separate from pi's own ~/.pi/agent/* directory.
 * PI_ACP_DIR overrides the location (mirrors pi's PI_CODING_AGENT_DIR).
 */
export function getPiAcpDir(): string {
  return process.env.PI_ACP_DIR ? resolve(process.env.PI_ACP_DIR) : join(homedir(), '.pi', 'pi-acp')
}

export function getPiAcpSessionMapPath(): string {
  return join(getPiAcpDir(), 'session-map.json')
}

export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/**
 * Validates that a wire string is an absolute POSIX (`/…`) or Windows drive
 * (`C:\…`, `C:/…`) or UNC (`\\host\share…`) path with no ASCII control chars.
 */
export function isWireAbsolutePath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || hasControlChar(value)) return false
  if (value.startsWith('/')) return true
  if (/^[A-Za-z]:[\\/]/.test(value)) return true
  if (/^\\\\[^\\/]+[\\/][^\\/]+/.test(value)) return true
  return false
}
