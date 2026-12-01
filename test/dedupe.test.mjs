// test/dedupe.test.mjs — 同步后本地去重与孤儿投影缓存清理。
//
// 判据：只删可证明重复的副本——同一 id 的空目录（存在真实日志时）、逐字节相同的
// 日志副本；字节不同的副本必须保留。孤儿兜底 id（session-<n>）的投影缓存只有在
// 没有本地日志且非 live 时才移入备份。每个删除判据都单独断言，并用禁用对应分支
// 的 mutation 验证过。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dedupeLocalSessions } from '../lib/dedupe.mjs'
import { writeProjectionState } from '../lib/projection.mjs'

const SID = 'session-11111111-2222-3333-4444-555555555555'
const LOG = 'session.v4.jsonl'

async function makeTemp() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-dedupe-'))
  return { root, clean: () => fs.rm(root, { recursive: true, force: true }) }
}

async function writeCopy(root, project, id, content) {
  const dir = path.join(root, 'sessions', project, id)
  await fs.mkdir(dir, { recursive: true })
  if (content !== undefined) await fs.writeFile(path.join(dir, LOG), content)
  return dir
}

test('dedupe removes an empty duplicate session directory when a real copy exists', async (t) => {
  const { root, clean } = await makeTemp()
  t.after(clean)
  const sessionRoot = path.join(root, 'sessions')
  const repoDir = path.join(root, 'repo')
  await fs.mkdir(path.join(repoDir, '.git'), { recursive: true })
  await writeCopy(root, 'p1', SID, 'frame-A\n')
  const empty = await writeCopy(root, 'p2', SID, undefined)
  const result = await dedupeLocalSessions({ sessionRoot, repoDir })
  assert.deepEqual(result.removedCopies, [`p2/${SID}`])
  await assert.rejects(fs.stat(empty), { code: 'ENOENT' })
  assert.equal(await fs.readFile(path.join(sessionRoot, 'p1', SID, LOG), 'utf8'), 'frame-A\n')
})

test('dedupe removes only byte-identical log duplicates and keeps the projected copy', async (t) => {
  const { root, clean } = await makeTemp()
  t.after(clean)
  const sessionRoot = path.join(root, 'sessions')
  const repoDir = path.join(root, 'repo')
  await fs.mkdir(path.join(repoDir, '.git'), { recursive: true })
  await writeProjectionState(repoDir, [{
    canonicalRel: `canonical/${SID}`,
    projectedRel: `p2/${SID}`,
    id: SID,
    originalCwd: 'C:\\work',
    projectedCwd: '/work',
    readOnly: false,
    compressed: false,
  }])
  await writeCopy(root, 'p1', SID, 'identical\n')
  await writeCopy(root, 'p2', SID, 'identical\n')
  const result = await dedupeLocalSessions({ sessionRoot, repoDir })
  assert.deepEqual(result.removedCopies, [`p1/${SID}`])
  await assert.rejects(fs.stat(path.join(sessionRoot, 'p1', SID)), { code: 'ENOENT' })
  assert.equal(await fs.readFile(path.join(sessionRoot, 'p2', SID, LOG), 'utf8'), 'identical\n')
})

test('dedupe keeps differing copies and reports them as ambiguous', async (t) => {
  const { root, clean } = await makeTemp()
  t.after(clean)
  const sessionRoot = path.join(root, 'sessions')
  const repoDir = path.join(root, 'repo')
  await fs.mkdir(path.join(repoDir, '.git'), { recursive: true })
  await writeCopy(root, 'p1', SID, 'lineage-A\n')
  await writeCopy(root, 'p2', SID, 'lineage-B\n')
  const result = await dedupeLocalSessions({ sessionRoot, repoDir })
  assert.deepEqual(result.removedCopies, [])
  assert.equal(result.ambiguous.length, 1)
  assert.equal(result.ambiguous[0].id, SID)
  assert.equal(await fs.readFile(path.join(sessionRoot, 'p1', SID, LOG), 'utf8'), 'lineage-A\n')
  assert.equal(await fs.readFile(path.join(sessionRoot, 'p2', SID, LOG), 'utf8'), 'lineage-B\n')
})

test('dedupe never touches a host-held session id', async (t) => {
  const { root, clean } = await makeTemp()
  t.after(clean)
  const sessionRoot = path.join(root, 'sessions')
  const repoDir = path.join(root, 'repo')
  await fs.mkdir(path.join(repoDir, '.git'), { recursive: true })
  await writeCopy(root, 'p1', SID, 'frame-A\n')
  const empty = await writeCopy(root, 'p2', SID, undefined)
  const result = await dedupeLocalSessions({ sessionRoot, repoDir, isSessionLive: () => true })
  assert.deepEqual(result.removedCopies, [])
  assert.equal((await fs.stat(empty)).isDirectory(), true)
})

test('dedupe moves orphan fallback-id projection-cache entries to a backup directory', async (t) => {
  const { root, clean } = await makeTemp()
  t.after(clean)
  const sessionRoot = path.join(root, 'sessions')
  const repoDir = path.join(root, 'repo')
  const cacheDir = path.join(root, 'storages', 'session_projcache', 'sessions')
  await fs.mkdir(path.join(repoDir, '.git'), { recursive: true })
  await fs.mkdir(cacheDir, { recursive: true })
  // session-4: fallback id, no log -> orphan, moved.
  await fs.writeFile(path.join(cacheDir, 'session-4.json'), '{"version":7}')
  // session-<uuid>: has a local log -> kept.
  await writeCopy(root, 'p1', SID, 'frame-A\n')
  await fs.writeFile(path.join(cacheDir, `${SID}.json`), '{"version":7}')
  // session-7: fallback id but live -> kept.
  await fs.writeFile(path.join(cacheDir, 'session-7.json'), '{"version":7}')
  const result = await dedupeLocalSessions({
    sessionRoot,
    repoDir,
    projectionCacheDir: cacheDir,
    isSessionLive: (id) => id === 'session-7',
  })
  assert.deepEqual(result.orphansRemoved, ['session-4'])
  await assert.rejects(fs.stat(path.join(cacheDir, 'session-4.json')), { code: 'ENOENT' })
  assert.equal(await fs.readFile(path.join(cacheDir, `${SID}.json`), 'utf8'), '{"version":7}')
  assert.equal(await fs.readFile(path.join(cacheDir, 'session-7.json'), 'utf8'), '{"version":7}')
  const backups = await fs.readdir(path.join(repoDir, '.git', 'dedupe-backups'))
  assert.equal(backups.length, 1)
  assert.equal(await fs.readFile(path.join(repoDir, '.git', 'dedupe-backups', backups[0], 'session-4.json'), 'utf8'), '{"version":7}')
})
