import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { buildGitPatch, MAX_DIFF_PATCH_BYTES, quoteGitPatchPath, toV2Diff } from '../../src/acp/v2/diff.js'
import { toV2SessionUpdate } from '../../src/acp/v2/translate.js'

/** Unquote a Git C-quoted path (inverse of `quoteGitPatchPath`). */
function unquoteGitPatchPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw
  const bytes: number[] = []
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i]!
    if (ch !== '\\') {
      bytes.push(ch.charCodeAt(0))
      continue
    }
    const next = raw[++i]!
    switch (next) {
      case 'a':
        bytes.push(0x07)
        break
      case 'b':
        bytes.push(0x08)
        break
      case 't':
        bytes.push(0x09)
        break
      case 'n':
        bytes.push(0x0a)
        break
      case 'v':
        bytes.push(0x0b)
        break
      case 'f':
        bytes.push(0x0c)
        break
      case 'r':
        bytes.push(0x0d)
        break
      case '"':
        bytes.push(0x22)
        break
      case '\\':
        bytes.push(0x5c)
        break
      default: {
        const octal = raw.slice(i, i + 3)
        assert.match(octal, /^[0-7]{3}$/, `expected 3-digit octal escape at ${octal}`)
        bytes.push(parseInt(octal, 8))
        i += 2
      }
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

interface LineEntry {
  readonly text: string
  readonly hasLf: boolean
}

function splitLineEntries(text: string): LineEntry[] {
  if (text === '') return []
  const trailingLf = text.endsWith('\n')
  const raw = (trailingLf ? text.slice(0, -1) : text).split('\n')
  return raw.map((line, i) => ({
    text: line,
    hasLf: i < raw.length - 1 || trailingLf
  }))
}

/** Pure unified patch applier verifying hunk headers, context, and per-line EOF terminators byte-for-byte. */
function applyGitPatch(oldText: string | null, patch: string): string {
  assert.ok(patch.endsWith('\n'), 'git_patch must terminate with LF')
  const patchLines = patch.slice(0, -1).split('\n')
  assert.ok(patchLines[0]?.startsWith('diff --git '), 'must start with diff --git header')

  if (oldText === null && patchLines.length === 2 && patchLines[1] === 'new file mode 100644') {
    return ''
  }

  let idx = 1
  if (oldText === null) {
    assert.equal(patchLines[idx++], 'new file mode 100644')
    assert.equal(patchLines[idx++], '--- /dev/null')
  } else {
    assert.ok(patchLines[idx++]?.startsWith('--- '))
  }
  assert.ok(patchLines[idx++]?.startsWith('+++ '))

  const oldEntries = splitLineEntries(oldText ?? '')
  const resultEntries: LineEntry[] = []
  let srcCursor = 0

  while (idx < patchLines.length) {
    const header = patchLines[idx++]!
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@$/.exec(header)
    assert.ok(match, `invalid hunk header: ${header}`)
    const oldStart = Number(match[1])
    const oldCount = match[2] === undefined ? 1 : Number(match[2])
    const newStart = Number(match[3])
    const newCount = match[4] === undefined ? 1 : Number(match[4])

    const hunkOldZero = oldCount === 0 ? oldStart : oldStart - 1
    assert.ok(hunkOldZero >= srcCursor, 'hunks must be strictly ordered')
    while (srcCursor < hunkOldZero) {
      resultEntries.push(oldEntries[srcCursor++]!)
    }

    const expectedNewZero = newCount === 0 ? newStart : newStart - 1
    assert.equal(resultEntries.length, expectedNewZero, `new hunk start mismatch in ${header}`)

    let seenOld = 0
    let seenNew = 0
    while (idx < patchLines.length && !patchLines[idx]!.startsWith('@@ ')) {
      const line = patchLines[idx++]!
      assert.notEqual(line, '\\ No newline at end of file', 'unexpected standalone no-newline marker')
      let lineHasLf = true
      if (idx < patchLines.length && patchLines[idx] === '\\ No newline at end of file') {
        lineHasLf = false
        idx++
      }
      const prefix = line[0]
      const body = line.slice(1)
      if (prefix === ' ') {
        const oldEntry = oldEntries[srcCursor]
        assert.ok(oldEntry !== undefined, `context out of range at line ${srcCursor + 1}`)
        assert.equal(oldEntry.text, body, `context mismatch at line ${srcCursor + 1}`)
        assert.equal(oldEntry.hasLf, lineHasLf, `context EOF newline mismatch at line ${srcCursor + 1}`)
        resultEntries.push({ text: body, hasLf: lineHasLf })
        srcCursor++
        seenOld++
        seenNew++
      } else if (prefix === '-') {
        const oldEntry = oldEntries[srcCursor]
        assert.ok(oldEntry !== undefined, `delete out of range at line ${srcCursor + 1}`)
        assert.equal(oldEntry.text, body, `delete mismatch at line ${srcCursor + 1}`)
        assert.equal(oldEntry.hasLf, lineHasLf, `delete EOF newline mismatch at line ${srcCursor + 1}`)
        srcCursor++
        seenOld++
      } else if (prefix === '+') {
        resultEntries.push({ text: body, hasLf: lineHasLf })
        seenNew++
      } else {
        assert.fail(`unexpected patch line: ${line}`)
      }
    }

    assert.equal(seenOld, oldCount, `old line count mismatch in ${header}`)
    assert.equal(seenNew, newCount, `new line count mismatch in ${header}`)
  }

  while (srcCursor < oldEntries.length) {
    resultEntries.push(oldEntries[srcCursor++]!)
  }
  for (let i = 0; i < resultEntries.length - 1; i++) {
    assert.equal(resultEntries[i]!.hasLf, true, `non-final output line ${i + 1} must end with LF`)
  }
  return resultEntries.map(entry => entry.text + (entry.hasLf ? '\n' : '')).join('')
}

function assertValidDiff(path: string, oldText: string | null, newText: string): v2.Diff & { type: 'diff' } {
  const diff = toV2Diff({ path, oldText, newText })
  assert.ok(v2.ToolCallContent.isDiff(diff), 'diff must pass v2.ToolCallContent.isDiff')
  assert.equal(diff.changes.length, 1)
  if (oldText === null) {
    assert.ok(v2.DiffChange.isAdd(diff.changes[0]!))
  } else {
    assert.ok(v2.DiffChange.isModify(diff.changes[0]!))
  }
  assert.equal(diff.changes[0]!.fileType, 'text')
  if (diff.patch) {
    assert.equal(diff.patch.format, 'git_patch')
    assert.equal(applyGitPatch(oldText, diff.patch.text), newText, 'applying patch must reconstruct newText exactly')
  }
  return diff
}

test('single-line edit in the middle of a multi-line file emits one minimal 3-context hunk', () => {
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
  const oldText = lines.join('\n') + '\n'
  const updated = [...lines]
  updated[9] = 'LINE TEN'
  const newText = updated.join('\n') + '\n'

  const diff = assertValidDiff('/repo/src/app.ts', oldText, newText)
  assert.equal(
    diff.patch?.text,
    [
      'diff --git /repo/src/app.ts /repo/src/app.ts',
      '--- /repo/src/app.ts',
      '+++ /repo/src/app.ts',
      '@@ -7,7 +7,7 @@',
      ' line 7',
      ' line 8',
      ' line 9',
      '-line 10',
      '+LINE TEN',
      ' line 11',
      ' line 12',
      ' line 13',
      ''
    ].join('\n')
  )
})

test('distant edits split into separate hunks with accurate shifted line numbers; close edits merge', () => {
  const base = Array.from({ length: 25 }, (_, i) => `L${i + 1}`)

  // 7 unchanged lines between edits (L4..L10) -> two separate hunks.
  // First edit replaces L3 with two lines so second hunk shifts +1 on new side.
  const distantNew = [...base]
  distantNew.splice(2, 1, 'L3-a', 'L3-b')
  distantNew[11] = 'L11-edited' // originally index 10 (L11), shifted to 11
  const distantDiff = assertValidDiff('/repo/a.ts', base.join('\n') + '\n', distantNew.join('\n') + '\n')
  const distantHunks = distantDiff.patch!.text.split('\n').filter(line => line.startsWith('@@ '))
  assert.deepEqual(distantHunks, ['@@ -1,6 +1,7 @@', '@@ -8,7 +9,7 @@'])

  // 6 unchanged lines between edits (L4..L9) -> merged into one hunk.
  const closeNew = [...base]
  closeNew[2] = 'L3-edited'
  closeNew[9] = 'L10-edited'
  const closeDiff = assertValidDiff('/repo/a.ts', base.join('\n') + '\n', closeNew.join('\n') + '\n')
  const closeHunks = closeDiff.patch!.text.split('\n').filter(line => line.startsWith('@@ '))
  assert.deepEqual(closeHunks, ['@@ -1,13 +1,13 @@'])
})

test('small edit in a large (> 100 KiB) file still emits a small minimal git_patch', () => {
  const line = 'x'.repeat(95)
  const lines = Array.from({ length: 2200 }, (_, i) => `${String(i + 1).padStart(4, '0')}: ${line}`)
  const oldText = lines.join('\n') + '\n'
  assert.ok(oldText.length > 200 * 1024, 'fixture should exceed 200 KiB')

  const nextLines = [...lines]
  nextLines[1100] = '1101: EDITED LINE'
  const newText = nextLines.join('\n') + '\n'

  const diff = assertValidDiff('/repo/large.txt', oldText, newText)
  assert.ok(diff.patch, 'small edit in large file must emit a patch')
  assert.ok(diff.patch.text.length < 2048, `expected tiny minimal patch, got ${diff.patch.text.length} chars`)
  assert.match(diff.patch.text, /^@@ -1098,7 \+1098,7 @@$/m)
})

test('oversized rendered patch gracefully omits patch while preserving valid changes', () => {
  const hugeLines = Array.from({ length: 2000 }, (_, i) => `old-${i}-${'a'.repeat(80)}`)
  const hugeNewLines = Array.from({ length: 2000 }, (_, i) => `new-${i}-${'b'.repeat(80)}`)
  const oldText = hugeLines.join('\n') + '\n'
  const newText = hugeNewLines.join('\n') + '\n'
  assert.ok(Buffer.byteLength(newText, 'utf8') > MAX_DIFF_PATCH_BYTES)

  const modifyDiff = assertValidDiff('/repo/huge.txt', oldText, newText)
  assert.equal(modifyDiff.patch, undefined)
  assert.deepEqual(modifyDiff.changes, [{ operation: 'modify', path: '/repo/huge.txt', fileType: 'text' }])

  const addDiff = assertValidDiff('/repo/huge-new.txt', null, newText)
  assert.equal(addDiff.patch, undefined)
  assert.deepEqual(addDiff.changes, [{ operation: 'add', path: '/repo/huge-new.txt', fileType: 'text' }])
})

test('128 KiB cap is enforced in UTF-8 bytes rather than UTF-16 code units', () => {
  const addedMultibyte = '界'.repeat(50_000) + '\n'
  assert.ok(addedMultibyte.length < MAX_DIFF_PATCH_BYTES, 'UTF-16 code-unit length stays below 128k')
  assert.ok(Buffer.byteLength(addedMultibyte, 'utf8') > MAX_DIFF_PATCH_BYTES, 'UTF-8 byte length exceeds 128 KiB')
  assert.equal(buildGitPatch('/repo/cjk-add.txt', null, addedMultibyte), undefined)
  const addDiff = assertValidDiff('/repo/cjk-add.txt', null, addedMultibyte)
  assert.equal(addDiff.patch, undefined)
  assert.deepEqual(addDiff.changes, [{ operation: 'add', path: '/repo/cjk-add.txt', fileType: 'text' }])

  // Equal-sized multibyte replacement bypasses the byte-delta precheck and hits renderPatch's UTF-8 byte cap
  // while the total rendered patch stays well below 128k UTF-16 code units (~50k code units, ~150 KiB UTF-8).
  const oldMultibyte = '界'.repeat(25_000) + '\n'
  const newMultibyte = '語'.repeat(25_000) + '\n'
  assert.ok(oldMultibyte.length + newMultibyte.length < MAX_DIFF_PATCH_BYTES)
  assert.ok(Buffer.byteLength(oldMultibyte, 'utf8') + Buffer.byteLength(newMultibyte, 'utf8') > MAX_DIFF_PATCH_BYTES)
  assert.equal(buildGitPatch('/repo/cjk-mod.txt', oldMultibyte, newMultibyte), undefined)
  const modDiff = assertValidDiff('/repo/cjk-mod.txt', oldMultibyte, newMultibyte)
  assert.equal(modDiff.patch, undefined)
  assert.deepEqual(modDiff.changes, [{ operation: 'modify', path: '/repo/cjk-mod.txt', fileType: 'text' }])
})

test('byte-cap boundary: no-newline marker fits at exact MAX_DIFF_PATCH_BYTES and aborts at +1 byte', () => {
  const path = '/repo/eof-cap.txt'
  const markerLine = '\\ No newline at end of file\n'
  const probe = buildGitPatch(path, 'a\n', 'x')
  assert.ok(probe && probe.endsWith(markerLine))
  const overhead = Buffer.byteLength(probe, 'utf8') - 1
  const exactBody = 'x'.repeat(MAX_DIFF_PATCH_BYTES - overhead)

  const exactPatch = buildGitPatch(path, 'a\n', exactBody)
  assert.ok(exactPatch, 'one-line no-newline change should fit at exact MAX_DIFF_PATCH_BYTES')
  assert.equal(Buffer.byteLength(exactPatch, 'utf8'), MAX_DIFF_PATCH_BYTES)
  assert.ok(exactPatch.endsWith(markerLine))
  assert.equal(applyGitPatch('a\n', exactPatch), exactBody)

  // +1 byte: the added data line itself stays under the cap while the trailing no-newline marker exceeds it.
  const overBody = exactBody + 'x'
  const bytesBeforeMarker = Buffer.byteLength(exactPatch, 'utf8') - Buffer.byteLength(markerLine, 'utf8') + 1
  assert.ok(bytesBeforeMarker < MAX_DIFF_PATCH_BYTES)
  assert.equal(bytesBeforeMarker + Buffer.byteLength(markerLine, 'utf8'), MAX_DIFF_PATCH_BYTES + 1)
  assert.equal(buildGitPatch(path, 'a\n', overBody), undefined)
  const overDiff = assertValidDiff(path, 'a\n', overBody)
  assert.equal(overDiff.patch, undefined)
})

test('NUL bytes and lone surrogates omit git_patch and guard fileType on non-text outputs', () => {
  for (const bad of ['abc\0def\n', 'abc\uD800def\n']) {
    assert.equal(buildGitPatch('/repo/bin.dat', null, bad), undefined)
    assert.equal(buildGitPatch('/repo/bin.dat', 'clean\n', bad), undefined)
    assert.equal(buildGitPatch('/repo/bin.dat', bad, 'clean\n'), undefined)

    const addBad = toV2Diff({ path: '/repo/bin.dat', oldText: null, newText: bad })
    assert.ok(v2.ToolCallContent.isDiff(addBad))
    assert.equal(addBad.patch, undefined)
    assert.deepEqual(addBad.changes, [{ operation: 'add', path: '/repo/bin.dat' }])
    assert.equal('fileType' in addBad.changes[0]!, false)

    const modBadNew = toV2Diff({ path: '/repo/bin.dat', oldText: 'clean\n', newText: bad })
    assert.ok(v2.ToolCallContent.isDiff(modBadNew))
    assert.equal(modBadNew.patch, undefined)
    assert.deepEqual(modBadNew.changes, [{ operation: 'modify', path: '/repo/bin.dat' }])
    assert.equal('fileType' in modBadNew.changes[0]!, false)

    // When oldText is non-text but newText is clean text, fileType stays 'text' while patch is omitted.
    const modBadOld = toV2Diff({ path: '/repo/bin.dat', oldText: bad, newText: 'clean\n' })
    assert.ok(v2.ToolCallContent.isDiff(modBadOld))
    assert.equal(modBadOld.patch, undefined)
    assert.deepEqual(modBadOld.changes, [{ operation: 'modify', path: '/repo/bin.dat', fileType: 'text' }])
  }
})

test('oversized path fast-fails cleanly without throwing', () => {
  const hugePath = '/' + 'a'.repeat(MAX_DIFF_PATCH_BYTES)
  assert.equal(buildGitPatch(hugePath, null, ''), undefined)
  assert.equal(buildGitPatch(hugePath, null, 'hello\n'), undefined)
  assert.equal(buildGitPatch(hugePath, 'old\n', 'new\n'), undefined)

  const diff = assertValidDiff(hugePath, 'old\n', 'new\n')
  assert.equal(diff.patch, undefined)
  assert.deepEqual(diff.changes, [{ operation: 'modify', path: hugePath, fileType: 'text' }])
})

test('Myers budget: exact D=1024 preserves matching middle anchors while D=1025 falls back to one hunk', () => {
  const anchors = Array.from({ length: 10 }, (_, i) => `anchor-${i}`)

  // Exact D = 1024 boundary (MAX_MYERS_D = 1024; worst-case outer loop iterations = 525,825 < MAX_MYERS_WORK = 2_000_000):
  // (256 del + 256 add) + 10 matching anchors + (256 del + 256 add) = 1024 edits.
  const exactOld =
    [
      ...Array.from({ length: 256 }, (_, i) => `oa${i}`),
      ...anchors,
      ...Array.from({ length: 256 }, (_, i) => `ob${i}`)
    ].join('\n') + '\n'
  const exactNew =
    [
      ...Array.from({ length: 256 }, (_, i) => `na${i}`),
      ...anchors,
      ...Array.from({ length: 256 }, (_, i) => `nb${i}`)
    ].join('\n') + '\n'

  const exactDiff = assertValidDiff('/repo/exact-d.txt', exactOld, exactNew)
  assert.ok(exactDiff.patch, 'exact D=1024 must succeed within patch cap')
  const exactHunks = exactDiff.patch.text.split('\n').filter(line => line.startsWith('@@ '))
  assert.deepEqual(exactHunks, ['@@ -1,259 +1,259 @@', '@@ -264,259 +264,259 @@'])
  assert.ok(exactDiff.patch.text.includes('\n anchor-0\n anchor-1\n anchor-2\n'))
  assert.ok(exactDiff.patch.text.includes('\n anchor-7\n anchor-8\n anchor-9\n'))
  assert.equal(
    exactDiff.patch.text.includes('anchor-4'),
    false,
    'middle anchor lines beyond 3-line context are omitted'
  )

  // Exceeding MAX_MYERS_D (D = 1025) with the same matching middle anchors measurably falls back to one hunk.
  const overOld =
    [
      ...Array.from({ length: 257 }, (_, i) => `oa${i}`),
      ...anchors,
      ...Array.from({ length: 256 }, (_, i) => `ob${i}`)
    ].join('\n') + '\n'

  const overDiff = assertValidDiff('/repo/over-d.txt', overOld, exactNew)
  assert.ok(overDiff.patch, 'fallback replacement hunk within cap should still render')
  const overHunks = overDiff.patch.text.split('\n').filter(line => line.startsWith('@@ '))
  assert.deepEqual(overHunks, ['@@ -1,523 +1,522 @@'])
  assert.ok(
    overDiff.patch.text.includes('\n-anchor-0\n'),
    'fallback replaces matching middle anchors instead of keeping context'
  )
})

test('added files (non-empty and empty), emptied files, and unchanged modify diffs', () => {
  // Added 1-line file (count 1 omits ,1)
  const addOne = assertValidDiff('/repo/new.ts', null, 'export const x = 1\n')
  assert.equal(
    addOne.patch?.text,
    [
      'diff --git /repo/new.ts /repo/new.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ /repo/new.ts',
      '@@ -0,0 +1 @@',
      '+export const x = 1',
      ''
    ].join('\n')
  )

  // Added empty file -> header-only (no --- / +++ / @@)
  const addEmpty = assertValidDiff('/repo/empty.ts', null, '')
  assert.equal(addEmpty.patch?.text, 'diff --git /repo/empty.ts /repo/empty.ts\nnew file mode 100644\n')

  // Added file without trailing newline
  const addNoNl = assertValidDiff('/repo/nonl.ts', null, 'line 1\nline 2')
  assert.equal(
    addNoNl.patch?.text,
    [
      'diff --git /repo/nonl.ts /repo/nonl.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ /repo/nonl.ts',
      '@@ -0,0 +1,2 @@',
      '+line 1',
      '+line 2',
      '\\ No newline at end of file',
      ''
    ].join('\n')
  )

  // Modified to empty
  const emptied = assertValidDiff('/repo/cleared.ts', 'first\nsecond\n', '')
  assert.equal(
    emptied.patch?.text,
    [
      'diff --git /repo/cleared.ts /repo/cleared.ts',
      '--- /repo/cleared.ts',
      '+++ /repo/cleared.ts',
      '@@ -1,2 +0,0 @@',
      '-first',
      '-second',
      ''
    ].join('\n')
  )

  // Modified from empty to non-empty
  const filled = assertValidDiff('/repo/filled.ts', '', 'hello\n')
  assert.equal(
    filled.patch?.text,
    [
      'diff --git /repo/filled.ts /repo/filled.ts',
      '--- /repo/filled.ts',
      '+++ /repo/filled.ts',
      '@@ -0,0 +1 @@',
      '+hello',
      ''
    ].join('\n')
  )

  // Identical oldText === newText omits patch
  const unchanged = assertValidDiff('/repo/same.ts', 'same\n', 'same\n')
  assert.equal(unchanged.patch, undefined)
  assert.equal(buildGitPatch('/repo/same.ts', '', ''), undefined)
})

test('EOF newline edge cases and verbatim CRLF preservation', () => {
  // Adding trailing newline only: "a" -> "a\n"
  const addNl = assertValidDiff('/repo/a.txt', 'a', 'a\n')
  assert.equal(
    addNl.patch?.text,
    [
      'diff --git /repo/a.txt /repo/a.txt',
      '--- /repo/a.txt',
      '+++ /repo/a.txt',
      '@@ -1 +1 @@',
      '-a',
      '\\ No newline at end of file',
      '+a',
      ''
    ].join('\n')
  )

  // Removing trailing newline only: "a\n" -> "a"
  const dropNl = assertValidDiff('/repo/a.txt', 'a\n', 'a')
  assert.equal(
    dropNl.patch?.text,
    [
      'diff --git /repo/a.txt /repo/a.txt',
      '--- /repo/a.txt',
      '+++ /repo/a.txt',
      '@@ -1 +1 @@',
      '-a',
      '+a',
      '\\ No newline at end of file',
      ''
    ].join('\n')
  )

  // Both lacking trailing newline on edited last line
  const bothEditNoNl = assertValidDiff('/repo/b.txt', 'a\nb', 'a\nc')
  assert.equal(
    bothEditNoNl.patch?.text,
    [
      'diff --git /repo/b.txt /repo/b.txt',
      '--- /repo/b.txt',
      '+++ /repo/b.txt',
      '@@ -1,2 +1,2 @@',
      ' a',
      '-b',
      '\\ No newline at end of file',
      '+c',
      '\\ No newline at end of file',
      ''
    ].join('\n')
  )

  // Both lacking trailing newline on unchanged last context line
  const ctxNoNl = assertValidDiff('/repo/c.txt', 'a\nb', 'x\nb')
  assert.equal(
    ctxNoNl.patch?.text,
    [
      'diff --git /repo/c.txt /repo/c.txt',
      '--- /repo/c.txt',
      '+++ /repo/c.txt',
      '@@ -1,2 +1,2 @@',
      '-a',
      '+x',
      ' b',
      '\\ No newline at end of file',
      ''
    ].join('\n')
  )

  // Appending a line to a file lacking trailing newline (previous last line gains a newline)
  const appendToNoNl = assertValidDiff('/repo/d.txt', 'a\nb', 'a\nb\nc')
  assert.equal(
    appendToNoNl.patch?.text,
    [
      'diff --git /repo/d.txt /repo/d.txt',
      '--- /repo/d.txt',
      '+++ /repo/d.txt',
      '@@ -1,2 +1,3 @@',
      ' a',
      '-b',
      '\\ No newline at end of file',
      '+b',
      '+c',
      '\\ No newline at end of file',
      ''
    ].join('\n')
  )

  // CRLF preserved verbatim
  const crlf = assertValidDiff('/repo/win.txt', 'one\r\ntwo\r\nthree\r\n', 'one\r\nTWO\r\nthree\r\n')
  assert.equal(
    crlf.patch?.text,
    [
      'diff --git /repo/win.txt /repo/win.txt',
      '--- /repo/win.txt',
      '+++ /repo/win.txt',
      '@@ -1,3 +1,3 @@',
      ' one\r',
      '-two\r',
      '+TWO\r',
      ' three\r',
      ''
    ].join('\n')
  )

  // CRLF line without final LF
  assertValidDiff('/repo/win-nonl.txt', 'one\r\ntwo\r', 'one\r\ntwo\r\n')

  // Editing line 1 of a file lacking trailing LF preserves untouched final line's missing LF
  const untouchedEofNoNl = assertValidDiff('/repo/e.txt', 'a\nb\nc\nd\ne', 'A\nb\nc\nd\ne')
  assert.equal(
    untouchedEofNoNl.patch?.text,
    [
      'diff --git /repo/e.txt /repo/e.txt',
      '--- /repo/e.txt',
      '+++ /repo/e.txt',
      '@@ -1,4 +1,4 @@',
      '-a',
      '+A',
      ' b',
      ' c',
      ' d',
      ''
    ].join('\n')
  )

  // applyGitPatch rejects a patch that omits an old-side no-newline marker
  const addNlPatch = buildGitPatch('/repo/a.txt', 'a', 'A\n')!
  assert.equal(applyGitPatch('a', addNlPatch), 'A\n')
  assert.throws(
    () => applyGitPatch('a', addNlPatch.replace('\\ No newline at end of file\n', '')),
    /delete EOF newline mismatch/
  )
})

test('Git C-style path quoting handles plain POSIX, spaces, Windows backslashes, quotes, control chars, and UTF-8', () => {
  assert.equal(quoteGitPatchPath('/repo/src/app.ts'), '/repo/src/app.ts')
  assert.equal(quoteGitPatchPath('/repo/my dir/a b.ts'), '"/repo/my dir/a b.ts"')
  assert.equal(quoteGitPatchPath('C:\\repo\\src\\app.ts'), '"C:\\\\repo\\\\src\\\\app.ts"')
  assert.equal(quoteGitPatchPath('/repo/a"b\\c\td.ts'), '"/repo/a\\"b\\\\c\\td.ts"')
  assert.equal(
    quoteGitPatchPath('/repo/\x07\x08\x0a\x0b\x0c\x0d\x01\x7f.ts'),
    '"/repo/\\a\\b\\n\\v\\f\\r\\001\\177.ts"'
  )
  assert.equal(quoteGitPatchPath('/repo/café.ts'), '"/repo/caf\\303\\251.ts"')

  for (const path of [
    '/repo/src/app.ts',
    '/repo/my dir/a b.ts',
    'C:\\repo\\src\\app.ts',
    '/repo/a"b\\c\td.ts',
    '/repo/\x01\x07\x08\x09\x0a\x0b\x0c\x0d\x7f.ts',
    '/repo/café/日本語.ts'
  ]) {
    const quoted = quoteGitPatchPath(path)
    assert.equal(unquoteGitPatchPath(quoted), path, `round-trip failed for ${JSON.stringify(path)}`)
    const diff = assertValidDiff(path, 'old\n', 'new\n')
    const firstLine = diff.patch!.text.split('\n')[0]!
    assert.equal(firstLine, `diff --git ${quoted} ${quoted}`)
    assert.equal(diff.changes[0]!.path, path)
  }

  // Valid surrogate-pair path (4-byte UTF-8) escapes and round-trips cleanly
  const emojiPath = '/repo/🚀.txt'
  const quotedEmoji = quoteGitPatchPath(emojiPath)
  assert.equal(quotedEmoji, '"/repo/\\360\\237\\232\\200.txt"')
  assert.equal(unquoteGitPatchPath(quotedEmoji), emojiPath)
  const emojiDiff = assertValidDiff(emojiPath, 'old\n', 'new\n')
  assert.ok(emojiDiff.patch, 'well-formed surrogate-pair path must emit a git_patch')
  assert.equal(emojiDiff.patch.text.split('\n')[0], `diff --git ${quotedEmoji} ${quotedEmoji}`)

  // Ill-formed UTF-16 path (lone surrogate) omits patch while keeping valid changes
  const loneSurrogatePath = '/repo/\uD800.txt'
  assert.equal(buildGitPatch(loneSurrogatePath, 'old\n', 'new\n'), undefined)
  assert.equal(buildGitPatch(loneSurrogatePath, null, 'new\n'), undefined)
  const illFormedDiff = assertValidDiff(loneSurrogatePath, 'old\n', 'new\n')
  assert.equal(illFormedDiff.patch, undefined)
  assert.deepEqual(illFormedDiff.changes, [{ operation: 'modify', path: loneSurrogatePath, fileType: 'text' }])
})

test('toV2SessionUpdate translates v1 diff tool_call_update into a schema-valid v2 minimal diff', () => {
  const translated = toV2SessionUpdate(
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'edit-1',
      status: 'completed',
      content: [
        {
          type: 'diff',
          path: '/repo/src/main.ts',
          oldText: 'a\nb\nc\nd\ne\nf\ng\nh\ni\n',
          newText: 'a\nb\nc\nd\nE\nf\ng\nh\ni\n'
        }
      ]
    },
    undefined
  ) as { content?: v2.ToolCallContent[] }

  assert.equal(translated.content?.length, 1)
  const item = translated.content![0]!
  assert.ok(v2.ToolCallContent.isDiff(item))
  assert.deepEqual(item.changes, [{ operation: 'modify', path: '/repo/src/main.ts', fileType: 'text' }])
  assert.equal(item.patch?.format, 'git_patch')
  assert.match(item.patch?.text ?? '', /^@@ -2,7 \+2,7 @@$/m)
})

test('generated git_patch applies cleanly with real git apply --check on POSIX', t => {
  if (process.platform === 'win32') {
    t.skip('POSIX path stripping check')
    return
  }
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
  } catch {
    t.skip('git not available')
    return
  }

  const gitEnv: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_PARAMETERS'
  ]) {
    delete gitEnv[key]
  }
  gitEnv.GIT_CONFIG_GLOBAL = '/dev/null'
  gitEnv.GIT_CONFIG_NOSYSTEM = '1'

  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-git-apply-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir, env: gitEnv })
    const strip = dir.split(sep).filter(Boolean).length + 1
    const checkApply = (patch: string): void => {
      execFileSync('git', ['apply', '--check', `-p${strip}`], { cwd: dir, env: gitEnv, input: patch })
    }

    // 1. Multi-hunk modification in a plain file
    const multiPath = join(dir, 'multi.txt')
    const base = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
    const oldMulti = base.join('\n') + '\n'
    const nextMulti = [...base]
    nextMulti[1] = 'LINE TWO'
    nextMulti[17] = 'LINE EIGHTEEN'
    writeFileSync(multiPath, oldMulti)
    checkApply(buildGitPatch(multiPath, oldMulti, nextMulti.join('\n') + '\n')!)

    // 2. Quoted path with spaces and EOF no-newline change
    const spacePath = join(dir, 'with space.txt')
    writeFileSync(spacePath, 'alpha\nbeta')
    checkApply(buildGitPatch(spacePath, 'alpha\nbeta', 'alpha\nbeta\n')!)

    // 3. UTF-8 non-ASCII octal-quoted path
    const utf8Path = join(dir, 'café.txt')
    writeFileSync(utf8Path, 'hello\n')
    checkApply(buildGitPatch(utf8Path, 'hello\n', 'bonjour\n')!)

    // 4. Added non-empty and empty files
    checkApply(buildGitPatch(join(dir, 'added file.txt'), null, 'one\ntwo\n')!)
    checkApply(buildGitPatch(join(dir, 'empty.txt'), null, '')!)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
