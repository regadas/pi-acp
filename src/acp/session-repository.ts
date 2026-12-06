import { constants, createReadStream, existsSync, type Stats } from 'node:fs'
import { open, readdir, stat, unlink, type FileHandle } from 'node:fs/promises'
import { join, isAbsolute, resolve } from 'node:path'
import { homedir } from 'node:os'
import { appendPathSegments } from '../pi-rpc/raw-path.js'
import { isPlainObject } from '../pi-rpc/protocol.js'
import { getAgentDir, getGlobalPiSettings, getMergedPiSettings } from './pi-settings.js'
import { directoriesAlias, directoryKey, type DirectoryKey } from './session-cwd.js'
import { SessionStore, boundedAll, type StoredSession } from './session-store.js'

export type SessionRecord = {
  sessionId: string
  cwd: string
  title: string | null
  updatedAt: string | null
  sessionFile: string
  /** Additional workspace roots known from the adapter mapping; absent means none. */
  additionalDirectories?: readonly string[]
}

const HEADER_LIMIT = 1024 * 1024
const HEADER_CHUNK_SIZE = 4096
const METADATA_RECORD_LIMIT = 1024 * 1024
// ponytail: cap each history scan at 8 MiB; add an on-disk metadata index if exact deep-history titles matter.
const METADATA_FILE_LIMIT = 8 * 1024 * 1024
const TITLE_LIMIT = 80
const LOOKUP_CONCURRENCY = 16
// Insertion-order bound: long-running adapters must not retain scan metadata
// for every session file they ever listed.
const MAX_METADATA_SCANS = 256
const RESOURCE_EXHAUSTION_CODES = new Set(['EMFILE', 'ENFILE', 'ENOMEM'])

function rethrowResourceExhaustion(error: unknown): void {
  if (RESOURCE_EXHAUSTION_CODES.has((error as NodeJS.ErrnoException).code ?? '')) throw error
}

function expandDirectory(value: string, cwd: string): string {
  const expanded =
    value === '~'
      ? homedir()
      : value.startsWith('~/') || value.startsWith('~\\')
        ? join(homedir(), value.slice(2))
        : value
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded)
}

export function defaultSessionDirectory(cwd: string, agentDir = getAgentDir()): string {
  const encoded = resolve(cwd)
    .replace(/^[/\\]+/, '')
    .replace(/[/\\:]/g, '-')
  return join(agentDir, 'sessions', `--${encoded}--`)
}

export function resolveSessionDirectory(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  agentDir = getAgentDir(),
  settings?: Record<string, unknown>
): { path: string; custom: boolean } {
  const fromEnv = env.PI_CODING_AGENT_SESSION_DIR?.trim()
  if (fromEnv) return { path: expandDirectory(fromEnv, cwd), custom: true }
  const configured = (settings ?? getMergedPiSettings(cwd)).sessionDir
  if (typeof configured === 'string' && configured.trim()) {
    return { path: expandDirectory(configured.trim(), cwd), custom: true }
  }
  return { path: defaultSessionDirectory(cwd, agentDir), custom: false }
}

export type BoundedHeaderLine = { status: 'oversized' } | { status: 'ok'; line: string; headerEnd: number }

export type ParsedSessionHeader = Record<string, unknown> & {
  type: 'session'
  id: string
  cwd: string
}

export type SessionHeaderParseResult =
  | { ok: true; header: ParsedSessionHeader }
  | { ok: false; reason: 'empty' | 'invalid-json' | 'not-object' | 'invalid-fields' }

/**
 * Reads the first LF-delimited JSONL header line from an open regular file,
 * capping the scan at 1 MiB and returning the byte offset where the body begins.
 */
export async function readBoundedSessionHeader(
  handle: FileHandle,
  maxBytes = HEADER_LIMIT
): Promise<BoundedHeaderLine> {
  const chunks: Buffer[] = []
  let offset = 0
  const limit = Math.min(maxBytes, HEADER_LIMIT)

  while (offset < limit) {
    const chunkSize = Math.min(HEADER_CHUNK_SIZE, limit - offset)
    const buffer = Buffer.allocUnsafe(chunkSize)
    const { bytesRead } = await handle.read(buffer, 0, chunkSize, offset)
    if (bytesRead === 0) break
    const view = buffer.subarray(0, bytesRead)
    const newline = view.indexOf(0x0a)
    if (newline >= 0) {
      chunks.push(view.subarray(0, newline))
      return {
        status: 'ok',
        line: (chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)).toString('utf8'),
        headerEnd: offset + newline + 1
      }
    }
    chunks.push(view)
    offset += bytesRead
  }

  if (offset >= HEADER_LIMIT) return { status: 'oversized' }
  return {
    status: 'ok',
    line: (chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, offset)).toString('utf8'),
    headerEnd: offset
  }
}

export function parseValidatedSessionHeader(line: string): SessionHeaderParseResult {
  const trimmed = line.trim()
  if (!trimmed) return { ok: false, reason: 'empty' }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, reason: 'invalid-json' }
  }
  if (!isPlainObject(parsed)) return { ok: false, reason: 'not-object' }
  if (
    parsed.type !== 'session' ||
    typeof parsed.id !== 'string' ||
    !parsed.id.trim() ||
    typeof parsed.cwd !== 'string' ||
    !parsed.cwd
  ) {
    return { ok: false, reason: 'invalid-fields' }
  }
  return { ok: true, header: parsed as ParsedSessionHeader }
}

type HeaderReadResult = { status: 'missing' } | BoundedHeaderLine

function headerError(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException
  error.code = code
  return error
}

async function readHeaderLine(path: string): Promise<HeaderReadResult> {
  let handle
  try {
    // O_NONBLOCK prevents hanging on FIFOs before the regular-file check below.
    handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    const fileStat = await handle.stat()
    if (!fileStat.isFile()) {
      throw headerError('ENOTREG', 'Session file is not a regular file')
    }
    return await readBoundedSessionHeader(handle)
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return { status: 'missing' }
    throw error
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function validatedHeader(
  path: string,
  requestedId?: string,
  strictRead = false,
  strictMalformed = false
): Promise<{ sessionId: string; cwd: string } | null> {
  let result: HeaderReadResult
  try {
    result = await readHeaderLine(path)
  } catch (error) {
    rethrowResourceExhaustion(error)
    if (strictRead) throw error
    return null
  }
  if (result.status === 'missing') return null
  if (result.status === 'oversized') {
    if (strictMalformed) throw headerError('EMALFORMED', 'Session file header exceeds maximum size')
    return null
  }
  const parsed = parseValidatedSessionHeader(result.line)
  if (!parsed.ok) {
    if (strictMalformed) throw headerError('EMALFORMED', 'Session file header is malformed')
    return null
  }
  if (requestedId !== undefined && parsed.header.id !== requestedId) return null
  return { sessionId: parsed.header.id, cwd: parsed.header.cwd }
}

function userMessageTitle(value: Record<string, unknown>): string | null {
  const message = value.message as { role?: unknown; content?: unknown } | undefined
  if (value.type !== 'message' || message?.role !== 'user') return null
  if (typeof message.content === 'string') return message.content.slice(0, TITLE_LIMIT)
  if (!Array.isArray(message.content)) return null
  const block = message.content.find(item => (item as { type?: unknown }).type === 'text') as
    { text?: unknown } | undefined
  return typeof block?.text === 'string' ? block.text.slice(0, TITLE_LIMIT) : null
}

type MetadataScanState = { truncated: boolean }

type MetadataScan = { title: string | null; updatedAt: string | null; truncated: boolean }

async function* boundedRecords(path: string, state: MetadataScanState): AsyncGenerator<string> {
  // Read one byte past the limit so an exact full window is distinguishable from EOF.
  const input = createReadStream(path, { start: 0, end: METADATA_FILE_LIMIT })
  let remaining = METADATA_FILE_LIMIT
  let chunks: Buffer[] = []
  let length = 0
  let oversized = false

  const append = (chunk: Buffer) => {
    if (oversized || chunk.length === 0) return
    if (length + chunk.length > METADATA_RECORD_LIMIT) {
      chunks = []
      length = 0
      oversized = true
      return
    }
    chunks.push(chunk)
    length += chunk.length
  }

  const take = (): string | null => {
    if (oversized) return null
    if (!length) return ''
    const record = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length)
    const end = record.at(-1) === 0x0d ? record.length - 1 : record.length
    return record.subarray(0, end).toString('utf8')
  }

  for await (const raw of input) {
    let chunk = raw as Buffer
    if (chunk.length > remaining) {
      chunk = chunk.subarray(0, remaining)
      state.truncated = true
    }
    remaining -= chunk.length

    let start = 0
    let newline = chunk.indexOf(0x0a)
    while (newline >= 0) {
      append(chunk.subarray(start, newline))
      const record = take()
      if (record !== null) yield record
      chunks = []
      length = 0
      oversized = false
      start = newline + 1
      newline = chunk.indexOf(0x0a, start)
    }
    append(chunk.subarray(start))
    if (state.truncated) break
  }

  if (!state.truncated && chunks.length && !oversized) yield take()!
}

async function scanMetadata(path: string): Promise<MetadataScan | null> {
  let explicitTitle: string | null = null
  let firstUserTitle: string | null = null
  let latestMessageTimestamp: number | null = null
  let anyTimestamp: number | null = null
  const state: MetadataScanState = { truncated: false }
  try {
    for await (const line of boundedRecords(path, state)) {
      try {
        const value = JSON.parse(line) as Record<string, unknown>
        if (value.type === 'session_info') {
          // Pi's latest session_info name wins, and an empty name explicitly
          // clears the title (getSessionName: name?.trim() || undefined), so
          // the scan falls back to the first user message.
          const name = typeof value.name === 'string' ? value.name.trim() : ''
          explicitTitle = name ? name.slice(0, TITLE_LIMIT) : null
        }
        firstUserTitle ??= userMessageTitle(value)
        if (typeof value.timestamp === 'string') {
          const timestamp = Date.parse(value.timestamp)
          if (Number.isFinite(timestamp)) {
            anyTimestamp = timestamp
            if (value.type === 'message') latestMessageTimestamp = timestamp
          }
        }
      } catch {
        // Ignore malformed records without losing metadata later in the file.
      }
    }
  } catch (error) {
    rethrowResourceExhaustion(error)
    return null
  }
  const timestamp = latestMessageTimestamp ?? anyTimestamp
  return {
    title: explicitTitle ?? firstUserTitle,
    updatedAt: timestamp === null || state.truncated ? null : new Date(timestamp).toISOString(),
    truncated: state.truncated
  }
}

function isNewer(candidate: SessionRecord, previous: SessionRecord): boolean {
  const timestampOrder = (candidate.updatedAt ?? '').localeCompare(previous.updatedAt ?? '')
  return timestampOrder > 0 || (timestampOrder === 0 && candidate.sessionFile.localeCompare(previous.sessionFile) > 0)
}

async function project(
  path: string,
  requestedId: string | undefined,
  knownHeader: { sessionId: string; cwd: string } | undefined,
  strictRead: boolean,
  scan: (path: string) => Promise<MetadataScan | null>
): Promise<SessionRecord | null> {
  const header = knownHeader ?? (await validatedHeader(path, requestedId, strictRead))
  if (!header) return null
  const metadata = await scan(path)
  let mtime: Date | null = null
  if (!metadata?.updatedAt || metadata.truncated) {
    try {
      mtime = (await stat(path)).mtime
    } catch (error) {
      rethrowResourceExhaustion(error)
      return null
    }
  }
  const title = metadata?.title ?? null
  const updatedAt = metadata?.updatedAt ?? mtime?.toISOString() ?? null
  return { ...header, title, updatedAt, sessionFile: path }
}

function sessionDiscoveryRoot(cwd: string, env: NodeJS.ProcessEnv, agentDir: string): string {
  const resolved = resolveSessionDirectory(cwd, env, agentDir)
  return resolved.custom ? resolved.path : join(agentDir, 'sessions')
}

function addStoredDiscoveryRoot(
  roots: Set<string>,
  stored: StoredSession,
  env: NodeJS.ProcessEnv,
  agentDir: string,
  configuredRoot = sessionDiscoveryRoot(stored.cwd, env, agentDir)
): void {
  // Only configured roots are ever scanned: adding the mapped file's parent
  // directory once walked a whole project tree. The mapped file itself is
  // still projected directly, so an unusable mapping only fails its own
  // bounded header read.
  roots.add(configuredRoot)
}

async function jsonlFiles(root: string, skipArtifacts = false): Promise<string[]> {
  const files: string[] = []
  const pending = [root]
  while (pending.length) {
    const dir = pending.pop()!
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      rethrowResourceExhaustion(error)
      continue
    }
    for (const entry of entries) {
      const path = appendPathSegments(dir, entry.name)
      if (entry.isDirectory()) {
        if (!skipArtifacts || entry.name !== 'subagent-artifacts') pending.push(path)
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(path)
    }
  }
  return files
}

/** One authority for discovery, validated adapter records, and safe deletion. */
export class SessionRepository {
  constructor(
    readonly store = new SessionStore(),
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly agentDir = getAgentDir(),
    private readonly isIgnored: (sessionId: string) => boolean = () => false
  ) {}

  // Scan results keyed by stat identity (size + mtimeMs): an unchanged file
  // must not be re-read (up to 8 MiB) on every list/find call.
  private readonly metadataScans = new Map<string, { size: number; mtimeMs: number; scan: MetadataScan }>()

  private readonly scanMetadataCached = async (path: string): Promise<MetadataScan | null> => {
    let identity: Stats
    try {
      identity = await stat(path)
    } catch (error) {
      rethrowResourceExhaustion(error)
      return scanMetadata(path)
    }
    const cached = this.metadataScans.get(path)
    if (cached && cached.size === identity.size && cached.mtimeMs === identity.mtimeMs) return cached.scan
    const scan = await scanMetadata(path)
    // Only successful scans are memoized: a transient read failure must be
    // retried on the next call instead of pinning null until the file changes.
    if (scan) {
      this.metadataScans.set(path, { size: identity.size, mtimeMs: identity.mtimeMs, scan })
      while (this.metadataScans.size > MAX_METADATA_SCANS)
        this.metadataScans.delete(this.metadataScans.keys().next().value!)
    }
    return scan
  }

  upsert(entry: {
    sessionId: string
    cwd: string
    sessionFile: string
    additionalDirectories?: readonly string[]
    explicitTitle?: string | null
    preserveUpdatedAt?: boolean
  }): void {
    this.store.upsert(entry)
  }

  upsertExplicitTitle(entry: {
    sessionId: string
    cwd: string
    sessionFile: string
    explicitTitle: string
  }): string | undefined {
    return this.store.upsert({
      sessionId: entry.sessionId,
      cwd: entry.cwd,
      sessionFile: entry.sessionFile,
      explicitTitle: entry.explicitTitle,
      preserveUpdatedAt: true
    })
  }

  tombstone(sessionId: string): void {
    this.store.delete(sessionId)
  }

  stored(sessionId: string): StoredSession | null {
    return this.store.get(sessionId)
  }

  private async matchingRecords(
    sessionId: string,
    cwd?: string,
    strictRead = false,
    includeDefaultRoot = false
  ): Promise<SessionRecord[]> {
    const stored = this.store.get(sessionId)
    const paths = new Set<string>()
    const roots = new Set<string>()
    if (stored) {
      paths.add(stored.sessionFile)
      addStoredDiscoveryRoot(roots, stored, this.env, this.agentDir)
    }
    if (cwd || !stored) roots.add(sessionDiscoveryRoot(cwd ?? process.cwd(), this.env, this.agentDir))
    if (includeDefaultRoot) roots.add(join(this.agentDir, 'sessions'))
    for (const root of roots) for (const file of await jsonlFiles(root)) paths.add(file)

    const files = [...paths]
    const records: SessionRecord[] = []
    for (const candidate of await boundedAll(files, LOOKUP_CONCURRENCY, path =>
      project(path, sessionId, undefined, strictRead, this.scanMetadataCached)
    )) {
      if (candidate) records.push(candidate)
    }
    return records
  }

  async find(sessionId: string, cwd?: string): Promise<SessionRecord | null> {
    if (this.isIgnored(sessionId)) return null
    const stored = this.store.get(sessionId)
    // Custom stores are test/embedder seams; the production SessionStore is
    // always validated against the exact JSONL header before use.
    if (stored && !(this.store instanceof SessionStore)) {
      return { ...stored, title: stored.explicitTitle ?? null, updatedAt: stored.updatedAt ?? null }
    }
    if (stored) {
      const header = await validatedHeader(stored.sessionFile, sessionId)
      if (header) {
        if (this.isIgnored(sessionId)) return null
        if (stored.cwd !== header.cwd) {
          this.store.upsert({ sessionId: header.sessionId, cwd: header.cwd, sessionFile: stored.sessionFile })
        }
        return {
          ...header,
          title: stored.explicitTitle ?? null,
          updatedAt: stored.updatedAt,
          sessionFile: stored.sessionFile,
          additionalDirectories: stored.additionalDirectories ?? []
        }
      }
    }

    let newest: SessionRecord | null = null
    for (const candidate of await this.matchingRecords(sessionId, cwd)) {
      if (!newest || isNewer(candidate, newest)) newest = candidate
    }
    if (!newest || this.isIgnored(sessionId)) return null
    this.store.upsert({ sessionId: newest.sessionId, cwd: newest.cwd, sessionFile: newest.sessionFile })
    // Discovery (re)established the mapping; the roots and explicit title
    // recorded for this session identity survive the refresh.
    const refreshed = this.store.get(newest.sessionId)
    return {
      ...newest,
      title: refreshed?.explicitTitle ?? newest.title,
      additionalDirectories: refreshed?.additionalDirectories ?? []
    }
  }

  /**
   * Pure read-only lookup for `session/status` and pre-commit checks: uses the
   * same validated header/root discovery as `find`/`list` without ever calling
   * `store.upsert` or `store.delete`. Genuine store corruption or mapped-file
   * I/O errors propagate instead of degrading silently.
   */
  async findReadOnly(
    sessionId: string,
    cwd?: string,
    opts?: { strictMalformedMapped?: boolean; includeDefaultRoot?: boolean }
  ): Promise<SessionRecord | null> {
    if (this.isIgnored(sessionId)) return null
    const stored = this.store.get(sessionId)
    if (stored && !(this.store instanceof SessionStore)) {
      return { ...stored, title: stored.explicitTitle ?? null, updatedAt: stored.updatedAt ?? null }
    }
    if (stored) {
      const header = await validatedHeader(stored.sessionFile, sessionId, true, opts?.strictMalformedMapped ?? false)
      if (header) {
        if (this.isIgnored(sessionId)) return null
        return {
          ...header,
          title: stored.explicitTitle ?? null,
          updatedAt: stored.updatedAt,
          sessionFile: stored.sessionFile,
          additionalDirectories: stored.additionalDirectories ?? []
        }
      }
    }

    let newest: SessionRecord | null = null
    for (const candidate of await this.matchingRecords(sessionId, cwd, false, opts?.includeDefaultRoot ?? false)) {
      if (!newest || isNewer(candidate, newest)) newest = candidate
    }
    if (!newest || this.isIgnored(sessionId)) return null
    return {
      ...newest,
      title: stored?.explicitTitle ?? newest.title,
      additionalDirectories: stored?.additionalDirectories ?? []
    }
  }

  async list(cwd?: string): Promise<SessionRecord[]> {
    const defaultRoot = join(this.agentDir, 'sessions')
    const customRoots = new Set<string>()
    const cwdRoots = new Map<string, string>()
    let globalSettings: Record<string, unknown> | undefined
    const discoveryRoot = (rawCwd: string): string => {
      const cached = cwdRoots.get(rawCwd)
      if (cached !== undefined) return cached
      const settings = this.env.PI_CODING_AGENT_SESSION_DIR?.trim()
        ? undefined
        : getMergedPiSettings(rawCwd, (globalSettings ??= getGlobalPiSettings()))
      const directory = resolveSessionDirectory(rawCwd, this.env, this.agentDir, settings)
      const root = directory.custom ? directory.path : defaultRoot
      if (directory.custom) customRoots.add(root)
      cwdRoots.set(rawCwd, root)
      return root
    }
    const comparedCwds = new Map<string, DirectoryKey>()
    const comparisonKey = (rawCwd: string): DirectoryKey => {
      let key = comparedCwds.get(rawCwd)
      if (key === undefined) {
        key = directoryKey(rawCwd)
        comparedCwds.set(rawCwd, key)
      }
      return key
    }
    // Existing cwds are identified by stat dev/ino (Bun's realpathSync.native
    // lexically collapses symlink/.. and would widen the listing scope);
    // deleted cwds fall back to resolved-path comparison.
    const inScope = (rawCwd: string): boolean => !cwd || directoriesAlias(comparisonKey(rawCwd), comparisonKey(cwd))
    const paths = new Set<string>()
    const mappedSessions = new Map<string, StoredSession>()
    const roots = new Set([discoveryRoot(cwd ?? process.cwd())])
    for (const stored of await this.store.list()) {
      if (this.isIgnored(stored.sessionId)) continue
      paths.add(stored.sessionFile)
      mappedSessions.set(stored.sessionId, stored)
      addStoredDiscoveryRoot(roots, stored, this.env, this.agentDir, discoveryRoot(stored.cwd))
    }
    for (const root of roots) {
      for (const file of await jsonlFiles(root, root === defaultRoot && !customRoots.has(root))) paths.add(file)
    }
    // Filter identities, not records: a mapped foreign duplicate (or the newest
    // foreign duplicate without a mapping) must not expose an older local copy.
    // Header validation and projection run in bounded-concurrent batches; the
    // result maps are then filled in the original order so every later
    // sequential decision sees the exact state the sequential loop produced.
    const pathList = [...paths]
    const validatedHeaders = await boundedAll(pathList, LOOKUP_CONCURRENCY, path => validatedHeader(path))
    const headers = new Map<string, { sessionId: string; cwd: string }>()
    const scopedIds = new Set<string>()
    for (const [index, path] of pathList.entries()) {
      const header = validatedHeaders[index]!
      if (!header || this.isIgnored(header.sessionId)) continue
      headers.set(path, header)
      if (inScope(header.cwd)) scopedIds.add(header.sessionId)
    }
    const byId = new Map<string, SessionRecord>()
    const attemptedMappedPaths = new Set<string>()
    const mappedList = [...mappedSessions]
    const mappedOutcomes = await boundedAll(mappedList, LOOKUP_CONCURRENCY, async ([sessionId, stored]) => {
      const path = stored.sessionFile
      const header = headers.get(path)
      if (!header || header.sessionId !== sessionId || !scopedIds.has(sessionId)) return null
      return project(path, undefined, header, false, this.scanMetadataCached).then(record => ({
        sessionId,
        path,
        record
      }))
    })
    for (const outcome of mappedOutcomes) {
      if (!outcome) continue
      attemptedMappedPaths.add(outcome.path)
      if (outcome.record) byId.set(outcome.sessionId, outcome.record)
    }
    const headerList = [...headers]
    const candidates = await boundedAll(headerList, LOOKUP_CONCURRENCY, async ([path, header]) => {
      if (!scopedIds.has(header.sessionId) || attemptedMappedPaths.has(path)) return null
      const previous = byId.get(header.sessionId)
      if (previous && previous.sessionFile === mappedSessions.get(header.sessionId)?.sessionFile) return null
      return project(path, undefined, header, false, this.scanMetadataCached)
    })
    for (const record of candidates) {
      if (!record) continue
      const previous = byId.get(record.sessionId)
      if (!previous || isNewer(record, previous)) byId.set(record.sessionId, record)
    }
    for (const [sessionId, record] of byId) {
      if (this.isIgnored(sessionId)) {
        byId.delete(sessionId)
        continue
      }
      let selected = record
      let mapped = mappedSessions.get(sessionId)
      let stored = this.store.get(sessionId)
      // Discovery can yield while another operation establishes a canonical owner.
      while (stored && (stored.sessionFile !== mapped?.sessionFile || stored.cwd !== mapped?.cwd)) {
        mapped = stored
        selected = (await project(stored.sessionFile, sessionId, undefined, false, this.scanMetadataCached)) ?? selected
        stored = this.store.get(sessionId)
      }
      if (!existsSync(selected.sessionFile) || this.isIgnored(sessionId)) {
        // A concurrent delete unlinked the file and tombstoned the id after
        // discovery; the stale record must be neither returned nor re-mapped.
        byId.delete(sessionId)
        continue
      }
      byId.set(sessionId, selected)
      if (inScope(selected.cwd) && (stored?.sessionFile !== selected.sessionFile || stored?.cwd !== selected.cwd)) {
        this.store.upsert(selected)
      }
      // Roots and explicit ACP titles follow the adapter mapping, not the discovered file.
      selected.additionalDirectories = stored?.additionalDirectories ?? []
      if (stored?.explicitTitle) selected.title = stored.explicitTitle
    }
    return [...byId.values()]
      .filter(record => inScope(record.cwd))
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.sessionId.localeCompare(b.sessionId))
  }

  async delete(sessionId: string): Promise<string | null> {
    let records = await this.matchingRecords(sessionId, undefined, true)
    if (records.length === 0 && !this.store.get(sessionId)) {
      records = await this.matchingRecords(sessionId, undefined, true, true)
    }
    let newest: SessionRecord | null = null
    for (const record of records) {
      if (!newest || isNewer(record, newest)) newest = record
      try {
        await unlink(record.sessionFile)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    this.store.delete(sessionId)
    return newest?.sessionFile ?? null
  }
}
