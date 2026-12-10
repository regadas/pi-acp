import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable'

const CONTEXT_LINES = 3
const MAX_MYERS_D = 1024
const MAX_MYERS_WORK = 2_000_000
const NO_NEWLINE_MARKER = '\\ No newline at end of file'

/** Cap on rendered `git_patch` UTF-8 byte length; larger diffs ship `changes` without `patch`. */
export const MAX_DIFF_PATCH_BYTES = 128 * 1024

interface SplitFile {
  readonly lines: string[]
  readonly trailingNewline: boolean
}

interface EditBlock {
  oldStart: number
  oldEnd: number
  newStart: number
  newEnd: number
}

/**
 * Quote a path using Git C-style quoting (also quoting spaces so
 * `diff --git <path> <path>` stays unambiguous without trailing-TAB hacks)
 * whenever it is empty or contains spaces, tabs, quotes, backslashes, control
 * bytes, or non-ASCII UTF-8 bytes.
 */
export function quoteGitPatchPath(path: string): string {
  const bytes = Buffer.from(path, 'utf8')
  let needsQuote = bytes.length === 0
  if (!needsQuote) {
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!
      if (b <= 0x20 || b === 0x22 || b === 0x5c || b >= 0x7f) {
        needsQuote = true
        break
      }
    }
  }
  if (!needsQuote) return path

  let out = '"'
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!
    switch (b) {
      case 0x07:
        out += '\\a'
        break
      case 0x08:
        out += '\\b'
        break
      case 0x09:
        out += '\\t'
        break
      case 0x0a:
        out += '\\n'
        break
      case 0x0b:
        out += '\\v'
        break
      case 0x0c:
        out += '\\f'
        break
      case 0x0d:
        out += '\\r'
        break
      case 0x22:
        out += '\\"'
        break
      case 0x5c:
        out += '\\\\'
        break
      default:
        if (b < 0x20 || b >= 0x7f) {
          out += '\\' + b.toString(8).padStart(3, '0')
        } else {
          out += String.fromCharCode(b)
        }
    }
  }
  return out + '"'
}

/**
 * Translate a v1 structured diff into an ACP v2 `Diff` tool-call content item
 * with structured `changes` and a minimal-hunk `git_patch` when within budget.
 */
export function toV2Diff(diff: { path: string; oldText?: string | null; newText: string }): v2.ToolCallContent {
  const oldText = diff.oldText ?? null
  const validNewText = isValidText(diff.newText)
  const patch = validNewText ? buildGitPatch(diff.path, oldText, diff.newText) : undefined
  const change: v2.DiffChange =
    oldText === null
      ? { operation: 'add', path: diff.path, ...(validNewText ? { fileType: 'text' as const } : {}) }
      : { operation: 'modify', path: diff.path, ...(validNewText ? { fileType: 'text' as const } : {}) }
  return {
    type: 'diff',
    changes: [change],
    ...(patch !== undefined ? { patch: { format: 'git_patch', text: patch } } : {})
  }
}

/**
 * Build a spec-compliant ACP v2 `git_patch` (native absolute path, no `a/` or
 * `b/` prefixes, 3-line unified context hunks). Returns `undefined` when inputs
 * contain NUL bytes or ill-formed UTF-16, a modification has no changes, or the
 * rendered patch exceeds `MAX_DIFF_PATCH_BYTES` UTF-8 bytes.
 */
export function buildGitPatch(path: string, oldText: string | null, newText: string): string | undefined {
  if (oldText !== null && oldText === newText) return undefined
  if (path.length * 2 + 33 > MAX_DIFF_PATCH_BYTES) return undefined
  if (!isValidText(newText) || (oldText !== null && !isValidText(oldText))) return undefined

  if (oldText === null) {
    if (newText !== '' && Buffer.byteLength(newText, 'utf8') > MAX_DIFF_PATCH_BYTES) return undefined
  } else {
    if (Math.abs(Buffer.byteLength(newText, 'utf8') - Buffer.byteLength(oldText, 'utf8')) > MAX_DIFF_PATCH_BYTES) {
      return undefined
    }
  }

  if (!isWellFormedUtf16(path)) return undefined
  const qpath = quoteGitPatchPath(path)

  if (oldText === null) {
    if (newText === '') {
      const headerOnly = `diff --git ${qpath} ${qpath}\nnew file mode 100644\n`
      return Buffer.byteLength(headerOnly, 'utf8') <= MAX_DIFF_PATCH_BYTES ? headerOnly : undefined
    }
    const emptyOld: SplitFile = { lines: [], trailingNewline: true }
    const next = splitLines(newText)
    const edits: EditBlock[] = [{ oldStart: 0, oldEnd: 0, newStart: 0, newEnd: next.lines.length }]
    return renderPatch(
      [`diff --git ${qpath} ${qpath}`, 'new file mode 100644', '--- /dev/null', `+++ ${qpath}`],
      emptyOld,
      next,
      edits
    )
  }

  const oldFile = splitLines(oldText)
  const newFile = splitLines(newText)

  let prefix = 0
  const minLen = Math.min(oldFile.lines.length, newFile.lines.length)
  while (prefix < minLen && linesEqual(oldFile, prefix, newFile, prefix)) {
    prefix++
  }

  let suffix = 0
  const maxSuffix = minLen - prefix
  while (
    suffix < maxSuffix &&
    linesEqual(oldFile, oldFile.lines.length - 1 - suffix, newFile, newFile.lines.length - 1 - suffix)
  ) {
    suffix++
  }

  const oldStart = prefix
  const oldEnd = oldFile.lines.length - suffix
  const newStart = prefix
  const newEnd = newFile.lines.length - suffix

  if (oldStart === oldEnd && newStart === newEnd) return undefined

  let edits: EditBlock[]
  if (oldStart === oldEnd || newStart === newEnd) {
    edits = [{ oldStart, oldEnd, newStart, newEnd }]
  } else {
    edits = myersDiff(oldFile, oldStart, oldEnd, newFile, newStart, newEnd) ?? [{ oldStart, oldEnd, newStart, newEnd }]
  }

  return renderPatch([`diff --git ${qpath} ${qpath}`, `--- ${qpath}`, `+++ ${qpath}`], oldFile, newFile, edits)
}

function isValidText(text: string): boolean {
  return isWellFormedUtf16(text) && !text.includes('\0')
}

function isWellFormedUtf16(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return false
      i++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

function splitLines(text: string): SplitFile {
  if (text === '') return { lines: [], trailingNewline: true }
  const lines = text.split('\n')
  const trailingNewline = lines[lines.length - 1] === ''
  if (trailingNewline) lines.pop()
  return { lines, trailingNewline }
}

/**
 * Two lines match only if both their text (including any `\r`) and their line
 * terminator presence match, so EOF newline differences stay visible as edits.
 */
function linesEqual(a: SplitFile, ai: number, b: SplitFile, bi: number): boolean {
  if (a.lines[ai] !== b.lines[bi]) return false
  const aHasNewline = ai < a.lines.length - 1 || a.trailingNewline
  const bHasNewline = bi < b.lines.length - 1 || b.trailingNewline
  return aHasNewline === bHasNewline
}

function myersDiff(
  oldFile: SplitFile,
  oldStart: number,
  oldEnd: number,
  newFile: SplitFile,
  newStart: number,
  newEnd: number
): EditBlock[] | null {
  const n = oldEnd - oldStart
  const m = newEnd - newStart
  const maxD = Math.min(n + m, MAX_MYERS_D)
  const offset = maxD
  const v = new Int32Array(2 * maxD + 1)
  const trace: Int32Array[] = []
  let work = 0

  for (let d = 0; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!)) {
        x = v[k + 1 + offset]!
      } else {
        x = v[k - 1 + offset]! + 1
      }
      let y = x - k
      if (++work > MAX_MYERS_WORK) return null
      while (x < n && y < m && linesEqual(oldFile, oldStart + x, newFile, newStart + y)) {
        x++
        y++
        if (++work > MAX_MYERS_WORK) return null
      }
      v[k + offset] = x
      if (x === n && y === m) {
        return backtrackMyers(trace, d, n, m, oldStart, newStart)
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1))
  }
  return null
}

function backtrackMyers(
  trace: readonly Int32Array[],
  foundD: number,
  n: number,
  m: number,
  oldStart: number,
  newStart: number
): EditBlock[] {
  const reversed: EditBlock[] = []
  let x = n
  let y = m

  for (let d = foundD; d > 0; d--) {
    const prevV = trace[d - 1]!
    const prevOffset = d - 1
    const k = x - y
    let prevK: number
    if (k === -d || (k !== d && prevV[k - 1 + prevOffset]! < prevV[k + 1 + prevOffset]!)) {
      prevK = k + 1
    } else {
      prevK = k - 1
    }
    const prevX = prevV[prevK + prevOffset]!
    const prevY = prevX - prevK

    if (prevK === k + 1) {
      reversed.push({
        oldStart: oldStart + prevX,
        oldEnd: oldStart + prevX,
        newStart: newStart + prevY,
        newEnd: newStart + prevY + 1
      })
    } else {
      reversed.push({
        oldStart: oldStart + prevX,
        oldEnd: oldStart + prevX + 1,
        newStart: newStart + prevY,
        newEnd: newStart + prevY
      })
    }
    x = prevX
    y = prevY
  }

  const edits: EditBlock[] = []
  for (let i = reversed.length - 1; i >= 0; i--) {
    const step = reversed[i]!
    const prev = edits[edits.length - 1]
    if (prev && prev.oldEnd === step.oldStart && prev.newEnd === step.newStart) {
      prev.oldEnd = step.oldEnd
      prev.newEnd = step.newEnd
    } else {
      edits.push({ ...step })
    }
  }
  return edits
}

function formatHunkRange(sign: '-' | '+', startZeroBased: number, count: number): string {
  if (count === 0) return `${sign}${startZeroBased},0`
  if (count === 1) return `${sign}${startZeroBased + 1}`
  return `${sign}${startZeroBased + 1},${count}`
}

function renderPatch(
  headers: readonly string[],
  oldFile: SplitFile,
  newFile: SplitFile,
  edits: readonly EditBlock[]
): string | undefined {
  const out: string[] = []
  let totalBytes = 0

  const pushLine = (line: string): boolean => {
    totalBytes += Buffer.byteLength(line, 'utf8') + 1
    if (totalBytes > MAX_DIFF_PATCH_BYTES) return false
    out.push(line)
    return true
  }

  for (const header of headers) {
    if (!pushLine(header)) return undefined
  }

  let groupStart = 0
  while (groupStart < edits.length) {
    let groupEnd = groupStart
    while (
      groupEnd + 1 < edits.length &&
      edits[groupEnd + 1]!.oldStart - edits[groupEnd]!.oldEnd <= 2 * CONTEXT_LINES
    ) {
      groupEnd++
    }

    const firstEdit = edits[groupStart]!
    const lastEdit = edits[groupEnd]!
    const leadingContext = Math.min(CONTEXT_LINES, firstEdit.oldStart, firstEdit.newStart)
    const trailingContext = Math.min(
      CONTEXT_LINES,
      oldFile.lines.length - lastEdit.oldEnd,
      newFile.lines.length - lastEdit.newEnd
    )

    const hunkOldStart = firstEdit.oldStart - leadingContext
    const hunkNewStart = firstEdit.newStart - leadingContext
    const hunkOldEnd = lastEdit.oldEnd + trailingContext
    const hunkNewEnd = lastEdit.newEnd + trailingContext
    const oldCount = hunkOldEnd - hunkOldStart
    const newCount = hunkNewEnd - hunkNewStart

    const hunkHeader = `@@ ${formatHunkRange('-', hunkOldStart, oldCount)} ${formatHunkRange('+', hunkNewStart, newCount)} @@`
    if (!pushLine(hunkHeader)) return undefined

    let oldCursor = hunkOldStart
    let newCursor = hunkNewStart

    for (let i = groupStart; i <= groupEnd; i++) {
      const edit = edits[i]!
      while (oldCursor < edit.oldStart) {
        if (!pushLine(' ' + oldFile.lines[oldCursor]!)) return undefined
        if (oldCursor === oldFile.lines.length - 1 && !oldFile.trailingNewline) {
          if (!pushLine(NO_NEWLINE_MARKER)) return undefined
        }
        oldCursor++
        newCursor++
      }
      while (oldCursor < edit.oldEnd) {
        if (!pushLine('-' + oldFile.lines[oldCursor]!)) return undefined
        if (oldCursor === oldFile.lines.length - 1 && !oldFile.trailingNewline) {
          if (!pushLine(NO_NEWLINE_MARKER)) return undefined
        }
        oldCursor++
      }
      while (newCursor < edit.newEnd) {
        if (!pushLine('+' + newFile.lines[newCursor]!)) return undefined
        if (newCursor === newFile.lines.length - 1 && !newFile.trailingNewline) {
          if (!pushLine(NO_NEWLINE_MARKER)) return undefined
        }
        newCursor++
      }
    }

    while (oldCursor < hunkOldEnd) {
      if (!pushLine(' ' + oldFile.lines[oldCursor]!)) return undefined
      if (oldCursor === oldFile.lines.length - 1 && !oldFile.trailingNewline) {
        if (!pushLine(NO_NEWLINE_MARKER)) return undefined
      }
      oldCursor++
      newCursor++
    }

    groupStart = groupEnd + 1
  }

  return out.join('\n') + '\n'
}
