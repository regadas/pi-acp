import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  getEditOldTexts,
  resolveValidToolPath,
  toToolCallLocations,
  validLocationLine
} from '../../src/acp/translate/tool-calls.js'

// `oldText` candidates anchor a best-effort line hint for an edit tool call:
// complete `{ oldText, newText }` pairs are the strongest signal, but an entry
// that only carries `oldText` still locates the text being replaced.

test('getEditOldTexts: complete pairs come first, then any remaining candidate', () => {
  assert.deepEqual(
    getEditOldTexts({
      oldText: 'legacy',
      newText: 'legacy-new',
      edits: [
        { oldText: 'first', newText: 'first-new' },
        { oldText: 'second', newText: 'second-new' }
      ]
    }),
    ['legacy', 'first', 'second']
  )
})

test('getEditOldTexts: an entry with a malformed newText still contributes a hint', () => {
  assert.deepEqual(
    getEditOldTexts({
      edits: [{ oldText: 'complete', newText: 'done' }, { oldText: 'missing-new-text' }, { oldText: 'bad', newText: 7 }]
    }),
    ['complete', 'missing-new-text', 'bad']
  )

  // A legacy top-level `oldText` without its `newText` is not a complete pair,
  // so it is ordered after the pairs but still offered.
  assert.deepEqual(getEditOldTexts({ oldText: 'legacy', edits: [{ oldText: 'pair', newText: 'new' }] }), [
    'pair',
    'legacy'
  ])
})

test('getEditOldTexts: stringified edits are parsed and duplicates collapse', () => {
  assert.deepEqual(
    getEditOldTexts({
      oldText: 'shared',
      newText: 'shared-new',
      edits: JSON.stringify([{ oldText: 'shared', newText: 'shared-new' }, { oldText: 'extra' }])
    }),
    ['shared', 'extra']
  )
})

test('getEditOldTexts: malformed input yields no candidates', () => {
  assert.deepEqual(getEditOldTexts({ edits: '{not json' }), [])
  assert.deepEqual(getEditOldTexts({ edits: { oldText: 'not-an-array' } }), [])
  assert.deepEqual(getEditOldTexts({ oldText: 42, edits: [null, 'nope', { oldText: 5 }] }), [])
  assert.deepEqual(getEditOldTexts(null), [])
  assert.deepEqual(getEditOldTexts(undefined), [])
  assert.deepEqual(getEditOldTexts('edit'), [])
})

test('toToolCallLocations & resolveValidToolPath: drops malformed/NUL/non-file/broken-symlink hints and bad lines safely', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-tool-loc-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const filePath = join(root, 'file.txt')
  const dirPath = join(root, 'subdir')
  writeFileSync(filePath, 'hello\n', 'utf8')
  mkdirSync(dirPath)

  // Valid file + valid 1-based line.
  assert.deepEqual(toToolCallLocations('read', { path: 'file.txt' }, root, 3), [{ path: filePath, line: 3 }])

  // Non-integer, zero, negative, NaN, Infinity line numbers are dropped without dropping the valid path.
  for (const badLine of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(validLocationLine(badLine), undefined)
    assert.deepEqual(toToolCallLocations('read', { path: 'file.txt' }, root, badLine), [{ path: filePath }])
  }

  // NUL, control chars, blank paths, directories are dropped cleanly without throwing.
  assert.equal(resolveValidToolPath('foo\x00bar.txt', root), undefined)
  assert.equal(resolveValidToolPath('foo\nbar.txt', root), undefined)
  assert.equal(resolveValidToolPath('   ', root), undefined)
  assert.equal(toToolCallLocations('read', { path: 'foo\x00bar.txt' }, root), undefined)
  assert.equal(toToolCallLocations('write', { path: 'foo\x00bar.txt' }, root), undefined)
  assert.equal(toToolCallLocations('read', { path: 'subdir' }, root), undefined)

  // Missing target preserved for write, omitted for read.
  const newTarget = join(root, 'new.txt')
  assert.deepEqual(toToolCallLocations('write', { path: 'new.txt' }, root), [{ path: newTarget }])
  assert.equal(toToolCallLocations('read', { path: 'new.txt' }, root), undefined)

  // Broken symlink dropped cleanly without throwing; valid symlink preserved.
  if (process.platform !== 'win32') {
    const broken = join(root, 'broken-link')
    symlinkSync(join(root, 'does-not-exist'), broken)
    assert.equal(toToolCallLocations('read', { path: broken }, root), undefined)
    assert.equal(toToolCallLocations('write', { path: broken }, root), undefined)

    const validLink = join(root, 'valid-link')
    symlinkSync(filePath, validLink)
    assert.deepEqual(toToolCallLocations('read', { path: validLink }, root, 1), [{ path: validLink, line: 1 }])
  }
})

test('toToolCallLocations: read tool uses 1-based uint32 offset as line with explicit line precedence', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-tool-offset-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const filePath = join(root, 'notes.txt')
  writeFileSync(filePath, 'a\nb\nc\n', 'utf8')

  assert.deepEqual(toToolCallLocations('read', { path: 'notes.txt', offset: 1 }, root), [{ path: filePath, line: 1 }])
  assert.deepEqual(toToolCallLocations('read', { path: 'notes.txt', offset: 42 }, root), [{ path: filePath, line: 42 }])
  assert.deepEqual(toToolCallLocations('READ', { path: 'notes.txt', offset: 0xffffffff }, root), [
    { path: filePath, line: 0xffffffff }
  ])
  assert.deepEqual(toToolCallLocations('read', { path: 'notes.txt', offset: 12 }, root, undefined), [
    { path: filePath, line: 12 }
  ])

  for (const badOffset of [0, -1, 1.5, '10', 0x100000000, Number.NaN, Number.POSITIVE_INFINITY, null]) {
    assert.equal(validLocationLine(badOffset), undefined)
    assert.deepEqual(toToolCallLocations('read', { path: 'notes.txt', offset: badOffset }, root), [{ path: filePath }])
  }

  // Non-read tools ignore args.offset.
  assert.deepEqual(toToolCallLocations('write', { path: 'notes.txt', offset: 5 }, root), [{ path: filePath }])
  assert.deepEqual(toToolCallLocations('edit', { path: 'notes.txt', offset: 5 }, root), [{ path: filePath }])

  // Explicit line takes precedence over args.offset, even when invalid.
  assert.deepEqual(toToolCallLocations('read', { path: 'notes.txt', offset: 20 }, root, 7), [
    { path: filePath, line: 7 }
  ])
  for (const invalidExplicit of [0, -1, Number.NaN, 0x100000000]) {
    assert.deepEqual(toToolCallLocations('read', { path: 'notes.txt', offset: 20 }, root, invalidExplicit), [
      { path: filePath }
    ])
  }
})

test('resolveValidToolPath & toToolCallLocations: expands ~ and file:// URLs, preserves absolute paths and @ prefixes', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-tool-path-norm-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const home = homedir()
  assert.equal(resolveValidToolPath('~', root), home)
  assert.equal(resolveValidToolPath('~/sub/file.txt', root), join(home, 'sub/file.txt'))
  assert.equal(resolveValidToolPath('~/a/../b.txt', root), join(home, 'b.txt'))
  assert.equal(resolveValidToolPath('~otheruser/file.txt', root), join(root, '~otheruser', 'file.txt'))
  assert.equal(
    resolveValidToolPath('~\\sub\\file.txt', root),
    process.platform === 'win32' ? join(home, 'sub\\file.txt') : join(root, '~\\sub\\file.txt')
  )

  const spacedPath = join(root, 'my file.txt')
  writeFileSync(spacedPath, 'hello\n', 'utf8')
  const fileUrl = pathToFileURL(spacedPath).href
  const localhostUrl = fileUrl.replace(/^file:\/\//, 'file://localhost')
  assert.equal(resolveValidToolPath(fileUrl, root), spacedPath)
  assert.equal(resolveValidToolPath(localhostUrl, root), spacedPath)
  assert.deepEqual(toToolCallLocations('read', { path: fileUrl, offset: 3 }, root), [{ path: spacedPath, line: 3 }])

  // Uppercase FILE:// is not decoded as a file:// URL (matches pi's case-sensitive normalizePath).
  const upperFileUrl = fileUrl.replace(/^file:/, 'FILE:')
  assert.notEqual(resolveValidToolPath(upperFileUrl, root), spacedPath)
  assert.equal(resolveValidToolPath(upperFileUrl, root), join(root, upperFileUrl))

  // Malformed, remote-host, and percent-encoded control-char file:// URLs are rejected across platforms.
  assert.equal(resolveValidToolPath('file://%ZZ', root), undefined)
  assert.equal(resolveValidToolPath('file://example.com/tmp/a.txt', root), undefined)
  assert.equal(resolveValidToolPath('file://example.com/', root), undefined)
  assert.equal(resolveValidToolPath(fileUrl.replace(/my%20file\.txt$/, 'foo%00bar.txt'), root), undefined)
  assert.equal(resolveValidToolPath(fileUrl.replace(/my%20file\.txt$/, 'foo%0Abar.txt'), root), undefined)

  // Already-absolute native paths are preserved rather than lexically collapsed.
  if (process.platform !== 'win32') {
    const trailingSlashFile = `${spacedPath}/`
    assert.equal(resolveValidToolPath(trailingSlashFile, root), trailingSlashFile)
    assert.equal(toToolCallLocations('read', { path: trailingSlashFile }, root), undefined)

    const otherDir = join(root, 'other')
    const otherSub = join(otherDir, 'sub')
    const linkDir = join(root, 'link')
    mkdirSync(otherSub, { recursive: true })
    writeFileSync(join(root, 'target.txt'), 'wrong\n', 'utf8')
    symlinkSync(otherSub, linkDir)

    const rawViaSymlink = `${linkDir}/../target.txt`
    assert.equal(resolveValidToolPath(rawViaSymlink, root), rawViaSymlink)
    assert.equal(toToolCallLocations('read', { path: rawViaSymlink }, root), undefined)
    writeFileSync(join(otherDir, 'target.txt'), 'real\n', 'utf8')
    assert.deepEqual(toToolCallLocations('read', { path: rawViaSymlink }, root), [{ path: rawViaSymlink }])
  }

  // Leading @ is preserved for real @-prefixed filenames/scopes.
  const atDir = join(root, '@scope')
  const atFile = join(atDir, 'pkg.ts')
  mkdirSync(atDir)
  writeFileSync(atFile, 'export {}\n', 'utf8')
  assert.equal(resolveValidToolPath('@scope/pkg.ts', root), atFile)
  assert.deepEqual(toToolCallLocations('read', { path: '@scope/pkg.ts' }, root), [{ path: atFile }])
})

test('resolveValidToolPath: rejects ~ expansion when HOME/USERPROFILE is non-absolute or blank', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-bad-home-'))
  const savedHome = process.env.HOME
  const savedUserProfile = process.env.USERPROFILE
  t.after(() => {
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    if (savedUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedUserProfile
    rmSync(root, { recursive: true, force: true })
  })

  for (const badHome of ['relative-home', '.', '   ']) {
    process.env.HOME = badHome
    process.env.USERPROFILE = badHome
    assert.equal(resolveValidToolPath('~', root), undefined)
    assert.equal(resolveValidToolPath('~/notes.txt', root), undefined)
  }
})
