import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileSnapshot, MAX_SNAPSHOT_BYTES } from '../../src/acp/file-snapshot.js'

test('fileSnapshot: bounded regular files, absence, symlinks and raced replacement', t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'pi-acp-snapshot-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'file')
  assert.equal(fileSnapshot(path), null)
  assert.equal(fileSnapshot(root), undefined)
  fs.writeFileSync(path, 'before')
  assert.equal(fileSnapshot(path), 'before')
  if (process.platform !== 'win32') {
    fs.symlinkSync(path, join(root, 'link'))
    assert.equal(fileSnapshot(join(root, 'link')), 'before')
  }
  fs.truncateSync(path, MAX_SNAPSHOT_BYTES + 1)
  assert.equal(fileSnapshot(path), undefined)
  fs.writeFileSync(path, 'before')
  const open = fs.openSync
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    fs.renameSync(path, path + '.old')
    fs.writeFileSync(path, 'replacement')
    return open(...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  assert.equal(fileSnapshot(path), undefined, 'a different inode cannot become the pre-mutation snapshot')
})

test('fileSnapshot: rejects NUL paths safely and preserves CRLF bytes verbatim', t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'pi-acp-snapshot-crlf-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  assert.equal(fileSnapshot(`${root}/bad\x00path.txt`), undefined)
  assert.equal(fileSnapshot(''), undefined)

  const crlfPath = join(root, 'win.txt')
  fs.writeFileSync(crlfPath, 'line1\r\nline2\r\n', 'utf8')
  assert.equal(fileSnapshot(crlfPath), 'line1\r\nline2\r\n')
})

test('fileSnapshot: rejects NUL and invalid UTF-8 bytes while preserving valid multibyte UTF-8', t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'pi-acp-snapshot-utf8-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const nulPath = join(root, 'binary.bin')
  fs.writeFileSync(nulPath, Buffer.from([0x61, 0x00, 0x62]))
  assert.equal(fileSnapshot(nulPath), undefined)

  const invalidUtf8Path = join(root, 'invalid.bin')
  fs.writeFileSync(invalidUtf8Path, Buffer.from([0xff, 0x61, 0x0a]))
  assert.equal(fileSnapshot(invalidUtf8Path), undefined)

  const utf8Path = join(root, 'valid.txt')
  fs.writeFileSync(utf8Path, '\uFEFFcafé 日本語 🚀\r\n', 'utf8')
  assert.equal(fileSnapshot(utf8Path), '\uFEFFcafé 日本語 🚀\r\n')
})
