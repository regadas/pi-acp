import { realpath, stat } from 'node:fs/promises'
import { dirname, parse, sep } from 'node:path'

/**
 * Append path segments without lexical normalization. A lexical `join`
 * collapses a trailing `..` before the OS resolves symlinks, so a base like
 * `/work/link/..` (which points at the physical directory it resolves to,
 * not the one the collapsed text names) would read or write in the wrong
 * location; keeping the raw segments lets stat/open resolve the same
 * physical file the unmodified path does. The separator is the native one
 * so supported Windows paths spell like a plain `join`.
 */
export function appendPathSegments(base: string, ...segments: string[]): string {
  const trailing = process.platform === 'win32' ? /[\\/]$/ : /\/$/
  let path = base
  for (const segment of segments) {
    path = trailing.test(path) ? path + segment : path + sep + segment
  }
  return path
}

/**
 * Resolve a raw path physically without lexically collapsing `..` across
 * symlinks beforehand. Walks POSIX paths on `/` and Windows paths on `[\\/]`.
 */
export async function resolvePhysicalPath(rawPath: string): Promise<string> {
  const isWin32 = process.platform === 'win32'
  const parentPattern = isWin32 ? /(?:^|[\\/])\.\.(?:[\\/]|$)/ : /(?:^|\/)\.\.(?:\/|$)/
  if (!parentPattern.test(rawPath)) return realpath(rawPath)
  const { root } = parse(rawPath)
  let current = root || '.'
  const separatorPattern = isWin32 ? /[\\/]+/ : /\/+/
  for (const segment of rawPath.slice(root.length).split(separatorPattern)) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      const resolved = await realpath(current)
      const info = await stat(resolved)
      if (!info.isDirectory()) {
        const err = new Error(`ENOTDIR: not a directory, stat '${current}'`) as NodeJS.ErrnoException
        err.code = 'ENOTDIR'
        throw err
      }
      current = dirname(resolved)
    } else {
      current = appendPathSegments(current, segment)
    }
  }
  return realpath(current)
}
