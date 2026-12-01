// lib/dedupe.mjs — 同步后的本地去重与孤儿投影缓存清理（零 DSH 依赖）。
//
// 背景：宿主在把一次会话"继续/fork"成新会话时，子会话会继承父会话的标题事件，
// 且当调用方省掉 session id 时，SessionStore 会用 `session-<n>` 的兜底计数 id 造出
// 一个没有日志、只有投影缓存条目的"种子"条目；侧栏因此出现与父会话同名的重复项
// （上游讨论 deepseek-ai/deepseek-harness#14647）。本模块只做本插件能安全负责的
// 部分：
//   1. 同一 session id 的空目录副本：仅在存在真实日志副本时删除；
//   2. 同一 session id、逐字节相同的日志副本：保留投影/规范位置的那份，删其余；
//   3. 无任何本地日志、非 live、且 id 是兜底计数形态（session-<n>）的投影缓存
//      条目：移到仓库内的 dedupe-backups/ 备份目录（可恢复），让侧栏不再列出
//      没有日志的种子条目。
// 分叉的副本（字节不同）一律保留并只报告；宿主持有（live）的会话一律不碰。

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { readProjectionState } from './projection.mjs'

// 会话日志文件名（与宿主/恢复守卫同范围；本分支独立于守卫系列，故不依赖 constants）。
const SESSION_LOG_NAME_RE = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/u
const SESSION_DIR_RE = /^(?:session-[0-9a-f][0-9a-f-]*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u
/** SessionStore.prepare() 未收到 id 时铸造的兜底计数 id。 */
const FALLBACK_ID_RE = /^session-\d+$/u

/**
 * 列出 sessionRoot 下所有会话目录副本（`<projectKey>/<sessionId>/`）。
 * @param {string} sessionRoot - 会话存储根。
 * @returns {Promise<Map<string, Array<{rel: string, dir: string, log: string|undefined, files: string[]}>>>}
 */
async function listSessionCopies(sessionRoot) {
  const copies = new Map()
  let projects = []
  try { projects = await fs.readdir(sessionRoot) } catch { return copies }
  for (const project of projects) {
    const projectDir = path.join(sessionRoot, project)
    let projectStat
    try { projectStat = await fs.lstat(projectDir) } catch { continue }
    if (!projectStat.isDirectory() || projectStat.isSymbolicLink()) continue
    let ids = []
    try { ids = await fs.readdir(projectDir) } catch { continue }
    for (const id of ids) {
      if (!SESSION_DIR_RE.test(id)) continue
      const dir = path.join(projectDir, id)
      let stat
      try { stat = await fs.lstat(dir) } catch { continue }
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue
      let files = []
      try { files = await fs.readdir(dir) } catch { continue }
      const log = files.find(name => SESSION_LOG_NAME_RE.test(name))
      const list = copies.get(id) ?? []
      list.push({ rel: `${project}/${id}`, dir, log, files })
      copies.set(id, list)
    }
  }
  return copies
}

/**
 * 选保留副本：优先投影目标位置，其次规范（镜像）位置，最后第一个。
 * @param {Array<{rel: string}>} copies - 带日志的副本。
 * @param {{entries: Array<{projectedRel: string, canonicalRel: string}>}} projectionState - 投影表。
 * @returns {object} 选中的副本。
 */
function preferredCopy(copies, projectionState) {
  const projected = new Set((projectionState.entries ?? []).map(entry => entry.projectedRel))
  const canonical = new Set((projectionState.entries ?? []).map(entry => entry.canonicalRel))
  return copies.find(copy => projected.has(copy.rel))
    ?? copies.find(copy => canonical.has(copy.rel))
    ?? copies[0]
}

/**
 * 同步后的本地去重：删除可证明重复的副本、把孤儿兜底 id 的投影缓存移入备份。
 * @param {object} deps - 去重依赖。
 * @param {string} deps.sessionRoot - 会话存储根。
 * @param {string} deps.repoDir - 同步仓库根（备份写在 `<repoDir>/.git/dedupe-backups/`，不进工作树/不推送）。
 * @param {string} [deps.projectionCacheDir] - 宿主投影缓存目录（`storages/session_projcache/sessions`）。
 * @param {(sessionId: string) => boolean} [deps.isSessionLive] - 宿主活性探针；抛错按持有处理。
 * @param {object} [deps.projectionState] - 预读的投影表。
 * @returns {Promise<{removedCopies: string[], orphansRemoved: string[], ambiguous: Array<{id: string, rels: string[]}>}>}
 */
export async function dedupeLocalSessions(deps) {
  const copies = await listSessionCopies(deps.sessionRoot)
  const projectionState = deps.projectionState ?? await readProjectionState(deps.repoDir).catch(() => ({ entries: [] }))
  const removedCopies = []
  const ambiguous = []
  const isLive = (id) => {
    if (typeof deps.isSessionLive !== 'function') return false
    try { return deps.isSessionLive(id) === true } catch { return true }
  }

  for (const [id, list] of copies) {
    if (list.length < 2) continue
    if (isLive(id)) continue
    const withLog = list.filter(copy => copy.log !== undefined)
    const empty = list.filter(copy => copy.log === undefined && copy.files.length === 0)
    // 有真实日志副本时，空目录副本是历史恢复留下的壳子。
    if (withLog.length > 0) {
      for (const copy of empty) {
        try {
          await fs.rm(copy.dir, { recursive: true, force: true })
          removedCopies.push(copy.rel)
        } catch { /* 已不存在 */ }
      }
    }
    // 多份日志副本：只有逐字节相同才删，保留投影/规范位置那份。
    if (withLog.length > 1) {
      const keeper = preferredCopy(withLog, projectionState)
      let keeperBytes
      try { keeperBytes = await fs.readFile(path.join(keeper.dir, keeper.log)) } catch { continue }
      for (const copy of withLog) {
        if (copy === keeper) continue
        let bytes
        try { bytes = await fs.readFile(path.join(copy.dir, copy.log)) } catch { continue }
        if (bytes.equals(keeperBytes)) {
          try {
            await fs.rm(copy.dir, { recursive: true, force: true })
            removedCopies.push(copy.rel)
          } catch { /* 已不存在 */ }
        } else if (!ambiguous.some(item => item.id === id)) {
          ambiguous.push({ id, rels: withLog.map(item => item.rel) })
        }
      }
    }
  }

  // 孤儿兜底 id 的投影缓存：没有日志、非 live 才移入备份。
  const orphansRemoved = []
  if (deps.projectionCacheDir !== undefined) {
    let names = []
    try { names = await fs.readdir(deps.projectionCacheDir) } catch { names = [] }
    const backupDir = path.join(deps.repoDir, '.git', 'dedupe-backups', String(Date.now()))
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -'.json'.length)
      if (!FALLBACK_ID_RE.test(id)) continue
      if ((copies.get(id) ?? []).some(copy => copy.log !== undefined)) continue
      if (isLive(id)) continue
      try {
        await fs.mkdir(backupDir, { recursive: true })
        await fs.rename(path.join(deps.projectionCacheDir, name), path.join(backupDir, name))
        orphansRemoved.push(id)
      } catch { /* 缓存条目已被宿主移除 */ }
    }
  }
  return { removedCopies, orphansRemoved, ambiguous }
}
