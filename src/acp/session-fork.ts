import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, realpath, rename, stat, unlink, type FileHandle } from 'node:fs/promises'
import { dirname, parse } from 'node:path'
import { RequestError } from '@agentclientprotocol/sdk/unstable'
import { appendPathSegments } from '../pi-rpc/raw-path.js'
import { SessionStoreCorruptError } from './session-store.js'

async function resolvePhysicalPath(rawPath: string): Promise<string> {
  if (!/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawPath)) return realpath(rawPath)
  const { root } = parse(rawPath)
  let current = root || '.'
  for (const segment of rawPath.slice(root.length).split(/[\\/]+/)) {
    if (!segment || segment === '.') continue
    current = segment === '..' ? dirname(await realpath(current)) : appendPathSegments(current, segment)
  }
  return realpath(current)
}

export async function unlinkIfPresent(filePath: string): Promise<boolean> {
  try {
    await unlink(filePath)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

const MAX_HEADER_BYTES = 1024 * 1024
const HEADER_CHUNK_BYTES = 4096
const COPY_CHUNK_BYTES = 64 * 1024
const MAX_TAIL_BYTES = 16 * 1024 * 1024

export function toForkRequestError(error: unknown, fallbackMessage = 'Failed to fork session'): RequestError {
  if (error instanceof RequestError) return error
  if (error instanceof SessionStoreCorruptError) {
    return RequestError.internalError({}, 'Session store is corrupted')
  }
  const code =
    typeof (error as NodeJS.ErrnoException)?.code === 'string' ? (error as NodeJS.ErrnoException).code : undefined
  if (code === 'ENOTREG') {
    return RequestError.internalError({ code }, 'Source session file is not a regular file')
  }
  if (code === 'EMALFORMED') {
    return RequestError.internalError({}, 'Source session file header is malformed')
  }
  return RequestError.internalError(code ? { code } : {}, fallbackMessage)
}

function stripTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

function parseSessionHeader(line: string, sourceSessionId: string): Record<string, unknown> {
  const normalized = stripTrailingCr(line)
  if (!normalized.trim()) {
    throw RequestError.internalError({}, 'Source session file is empty or missing header')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(normalized)
  } catch {
    throw RequestError.internalError({}, 'Source session file header is not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw RequestError.internalError({}, 'Source session file header must be a JSON object')
  }
  const header = parsed as Record<string, unknown>
  if (header.type !== 'session' || typeof header.id !== 'string' || !header.id.trim()) {
    throw RequestError.internalError({}, 'Source session file header is missing required session type or id')
  }
  if (header.id !== sourceSessionId) {
    throw RequestError.sessionNotFound(sourceSessionId)
  }
  return header
}

async function readBoundedHeader(src: FileHandle, size: number): Promise<{ line: string; headerEnd: number }> {
  const chunks: Buffer[] = []
  let offset = 0
  const limit = Math.min(size, MAX_HEADER_BYTES)

  while (offset < limit) {
    const chunkSize = Math.min(HEADER_CHUNK_BYTES, limit - offset)
    const buf = Buffer.allocUnsafe(chunkSize)
    const { bytesRead } = await src.read(buf, 0, chunkSize, offset)
    if (bytesRead === 0) break
    const view = buf.subarray(0, bytesRead)
    const nl = view.indexOf(0x0a)
    if (nl >= 0) {
      chunks.push(view.subarray(0, nl))
      return {
        line: (chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)).toString('utf8'),
        headerEnd: offset + nl + 1
      }
    }
    chunks.push(view)
    offset += bytesRead
  }

  if (offset < size) {
    throw RequestError.internalError({}, 'Source session file header exceeds maximum size')
  }
  return {
    line: (chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, offset)).toString('utf8'),
    headerEnd: offset
  }
}

async function readExact(src: FileHandle, buf: Buffer, position: number, length: number): Promise<void> {
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await src.read(buf, offset, length - offset, position + offset)
    if (bytesRead === 0) {
      throw RequestError.internalError({}, 'Source session file changed while forking')
    }
    offset += bytesRead
  }
}

async function computeSafeBodyEnd(
  src: FileHandle,
  headerEnd: number,
  size: number
): Promise<{ safeEnd: number; needsTrailingNewline: boolean }> {
  if (size <= headerEnd) return { safeEnd: headerEnd, needsTrailingNewline: false }

  const lastByte = Buffer.allocUnsafe(1)
  await readExact(src, lastByte, size - 1, 1)
  if (lastByte[0] === 0x0a) {
    return { safeEnd: size, needsTrailingNewline: false }
  }

  // Scan backwards in fixed 64 KiB chunks to isolate the trailing unterminated line.
  const scanBuf = Buffer.allocUnsafe(COPY_CHUNK_BYTES)
  let lastNewline = -1
  let pos = size
  while (pos > headerEnd) {
    const start = Math.max(headerEnd, pos - scanBuf.length)
    const len = pos - start
    await readExact(src, scanBuf, start, len)
    const idx = scanBuf.subarray(0, len).lastIndexOf(0x0a)
    if (idx >= 0) {
      lastNewline = start + idx
      break
    }
    pos = start
    if (size - pos > MAX_TAIL_BYTES) {
      throw RequestError.internalError({}, 'Source session trailing record exceeds maximum validated size')
    }
  }

  const tailStart = lastNewline >= 0 ? lastNewline + 1 : headerEnd
  const tailLen = size - tailStart
  if (tailLen <= 0) {
    return { safeEnd: tailStart, needsTrailingNewline: false }
  }
  if (tailLen > MAX_TAIL_BYTES) {
    throw RequestError.internalError({}, 'Source session trailing record exceeds maximum validated size')
  }

  const tailBuf = Buffer.allocUnsafe(tailLen)
  await readExact(src, tailBuf, tailStart, tailLen)
  const tail = stripTrailingCr(tailBuf.toString('utf8'))
  if (!tail.trim()) return { safeEnd: tailStart, needsTrailingNewline: false }

  try {
    JSON.parse(tail)
    return { safeEnd: size, needsTrailingNewline: true }
  } catch {
    // Drop an incomplete mid-append trailing write from a live source Pi process.
    return { safeEnd: tailStart, needsTrailingNewline: false }
  }
}

async function writeAll(dst: FileHandle, data: Buffer): Promise<void> {
  let offset = 0
  while (offset < data.length) {
    const { bytesWritten } = await dst.write(data, offset, data.length - offset)
    if (bytesWritten <= 0) throw new Error('Short write while writing forked session file')
    offset += bytesWritten
  }
}

async function writeForkedFile(
  targetDir: string,
  sessionId: string,
  timestamp: string,
  forkHeader: Record<string, unknown>,
  body?: { src: FileHandle; start: number; end: number; needsTrailingNewline: boolean }
): Promise<{ sessionId: string; sessionFile: string }> {
  try {
    await mkdir(targetDir, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw toForkRequestError(error, 'Failed to prepare target session directory')
  }

  // Keep raw targetDir segments (avoiding lexical path.join collapse of symlink/..)
  // and write to a non-.jsonl temp file until atomic rename publishes the fork.
  const tmpFile = appendPathSegments(targetDir, `.pi-acp-fork-${sessionId}.tmp`)
  const sessionFile = appendPathSegments(targetDir, `${timestamp.replace(/[:.]/g, '-')}_${sessionId}.jsonl`)

  let dst: FileHandle | undefined
  let renamed = false
  try {
    dst = await open(tmpFile, 'wx', 0o600)
    await writeAll(dst, Buffer.from(JSON.stringify(forkHeader) + '\n', 'utf8'))

    if (body && body.end > body.start) {
      const copyBuf = Buffer.allocUnsafe(COPY_CHUNK_BYTES)
      let offset = body.start
      while (offset < body.end) {
        const toRead = Math.min(copyBuf.length, body.end - offset)
        const { bytesRead } = await body.src.read(copyBuf, 0, toRead, offset)
        if (bytesRead === 0) {
          throw RequestError.internalError({}, 'Source session file changed while forking')
        }
        await writeAll(dst, copyBuf.subarray(0, bytesRead))
        offset += bytesRead
      }
      if (body.needsTrailingNewline) {
        await writeAll(dst, Buffer.from('\n', 'utf8'))
      }
    }

    const writtenStat = await dst.stat()
    await dst.close()
    dst = undefined

    await rename(tmpFile, sessionFile)
    renamed = true

    const physicalFile = await resolvePhysicalPath(sessionFile)
    const physicalStat = await stat(physicalFile)
    if (physicalStat.dev !== writtenStat.dev || physicalStat.ino !== writtenStat.ino) {
      throw RequestError.internalError({}, 'Forked session file identity mismatch after publish')
    }
    return { sessionId, sessionFile: physicalFile }
  } catch (error) {
    if (dst) await dst.close().catch(() => {})
    if (renamed) await unlink(sessionFile).catch(() => {})
    else await unlink(tmpFile).catch(() => {})
    throw toForkRequestError(error, 'Failed to write forked session file')
  }
}

/**
 * Create a new Pi session JSONL file forked from `sourceFile` without ever
 * opening `sourceFile` for writing or coordinating with a live source writer.
 */
export async function forkPiSessionFile(params: {
  sourceSessionId: string
  sourceFile?: string
  allowEmptySource?: boolean
  targetCwd: string
  targetDir: string
  sessionId?: string
}): Promise<{ sessionId: string; sessionFile: string }> {
  const sessionId = params.sessionId ?? randomUUID()
  const timestamp = new Date().toISOString()

  if (!params.sourceFile) {
    if (!params.allowEmptySource) {
      throw RequestError.sessionNotFound(params.sourceSessionId)
    }
    return writeForkedFile(params.targetDir, sessionId, timestamp, {
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp,
      cwd: params.targetCwd
    })
  }

  let src: FileHandle
  try {
    // O_NONBLOCK prevents hanging on FIFOs before the regular-file check below.
    src = await open(params.sourceFile, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      if (params.allowEmptySource) {
        return writeForkedFile(params.targetDir, sessionId, timestamp, {
          type: 'session',
          version: 3,
          id: sessionId,
          timestamp,
          cwd: params.targetCwd,
          parentSession: params.sourceFile
        })
      }
      throw RequestError.sessionNotFound(params.sourceSessionId)
    }
    if (code === 'EISDIR') {
      throw RequestError.internalError({}, 'Source session file is not a regular file')
    }
    throw toForkRequestError(error, 'Failed to read source session file')
  }

  try {
    let size: number
    try {
      const fileStat = await src.stat()
      if (!fileStat.isFile()) {
        throw RequestError.internalError({}, 'Source session file is not a regular file')
      }
      size = fileStat.size
    } catch (error) {
      throw toForkRequestError(error, 'Failed to read source session file')
    }

    if (size === 0) {
      if (params.allowEmptySource) {
        return await writeForkedFile(params.targetDir, sessionId, timestamp, {
          type: 'session',
          version: 3,
          id: sessionId,
          timestamp,
          cwd: params.targetCwd,
          parentSession: params.sourceFile
        })
      }
      throw RequestError.internalError({}, 'Source session file is empty or missing header')
    }

    let headerLine: string
    let headerEnd: number
    let safeEnd: number
    let needsTrailingNewline: boolean
    try {
      const headerRead = await readBoundedHeader(src, size)
      headerLine = headerRead.line
      headerEnd = headerRead.headerEnd
      const bodyBounds = await computeSafeBodyEnd(src, headerEnd, size)
      safeEnd = bodyBounds.safeEnd
      needsTrailingNewline = bodyBounds.needsTrailingNewline
    } catch (error) {
      throw toForkRequestError(error, 'Failed to read source session file')
    }

    const header = parseSessionHeader(headerLine, params.sourceSessionId)
    const forkHeader = {
      ...header,
      type: 'session',
      version: typeof header.version === 'number' ? header.version : 3,
      id: sessionId,
      timestamp,
      cwd: params.targetCwd,
      parentSession: params.sourceFile
    }

    return await writeForkedFile(params.targetDir, sessionId, timestamp, forkHeader, {
      src,
      start: headerEnd,
      end: safeEnd,
      needsTrailingNewline
    })
  } finally {
    await src.close().catch(() => {})
  }
}
