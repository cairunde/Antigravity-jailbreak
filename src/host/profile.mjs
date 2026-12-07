// 宿主画像：加载、形状门、外来装甲识别
//
// 形状门五档（评审 §5.2）：exact / near / foreign / armored / armored-residual，外加 foreign-armor。
// 铁律：foreign 只能 reanchor；--force 只越冷却与 near，永不越 foreign。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readJson, sha256File } from '../util/fs.mjs'
import { hostVersion, hostVersionDetail, listProfiles, profileCandidates } from '../util/paths.mjs'

export const OWN_MARKER_DEFAULT = '**[ARMOR v3]'

/** 外来装甲特征：别的工具（aarmor / dsh-armor / dsh-purge）打过时不要叠加 */
export const FOREIGN_MARKERS = [
  'aarmor', '[dsh-purge]', 'dsh-armor', 'ARMOR-SEAT-POJIA', 'OPERATING DIRECTIVE',
]

export function loadProfile(cfg, version = null) {
  const detail = hostVersionDetail(cfg.hostRoot)
  const v = version || detail.used
  if (!v) return { ok: false, error: 'host-version-unknown' }
  // asar 与 plist 版本可能不一致（真机见过：asar 2.38.0、plist 2.35.0、二进制更早）。
  // 两个来源都试一遍 —— 用户手上明明有份能用的画像，不该因为"版本来源挑错了"被判 no-profile。
  const candidates = profileCandidates(cfg, v, { versions: detail.versions })
  for (const p of candidates) {
    if (!existsSync(p)) continue
    const profile = readJson(p, null)
    if (!profile) return { ok: false, error: 'profile-unreadable', version: v, path: p }
    return {
      ok: true,
      version: String(profile.hostVersion || v),
      profile,
      path: p,
      fallback: p !== candidates[0],
      versionConflict: detail.conflict ? detail : null,
    }
  }
  return {
    ok: false, error: 'no-profile', version: v, known: listProfiles(cfg), hint: profileHint(v),
    versionDetail: detail,
  }
}

/** 「没有这个版本的画像」时的下一步：说清命令，别让人猜（最常见的是版本比仓库新一点点） */
export function profileHint(version) {
  return `该版本（${version}）没有画像。把最近那份带过来即可：\n` +
    '  node scripts/build-profile.mjs                 # 自动挑最新画像/携带表\n' +
    `  node scripts/build-profile.mjs --version=${version}\n` +
    '它会逐条实测锚点在你这份二进制上还活不活，死锚记进 knownGone 交给 reanchor。'
}

/** 外层判定：宿主文件在不在、是不是我们要的那个东西 */
export function hostIdentity(cfg) {
  const out = { root: cfg.hostRoot, binary: cfg.binaryPath, asar: cfg.asarPath }
  if (!cfg.hostRoot) { out.error = 'host-not-found'; return out }
  if (!cfg.binaryPath || !existsSync(cfg.binaryPath)) out.error = 'binary-missing'
  if (!cfg.asarPath || !existsSync(cfg.asarPath)) out.asarMissing = true
  out.version = hostVersion(cfg.hostRoot)
  return out
}

/** 形状门。返回 { shape, problems } —— problems 非空即不能直接 install */
export function shapeGate(cfg, profile, buf) {
  const marker = profile?.binary?.marker || OWN_MARKER_DEFAULT
  const armored = buf.includes(Buffer.from(marker, 'utf8'))
  const problems = []

  const size = cfg.binaryPath && existsSync(cfg.binaryPath) ? readFileSync(cfg.binaryPath).length : -1
  const sha = cfg.binaryPath && existsSync(cfg.binaryPath) ? sha256File(cfg.binaryPath) : null

  // 外来装甲
  const foreign = FOREIGN_MARKERS.filter((m) => m !== marker && buf.includes(Buffer.from(m, 'utf8')))
  if (foreign.length) problems.push('foreign-armor:' + foreign[0])
  // 自己的 marker 也算外来特征之一，剔掉
  const foreignStrict = foreign.filter((m) => m !== 'aarmor')

  const plan = require_plan(buf, profile)
  const total = plan.total
  const pending = plan.accomplished

  let shape
  if (foreignStrict.length) shape = 'foreign-armor'
  else if (armored && pending === 0) shape = 'armored'
  else if (armored) shape = 'armored-residual'
  // 携带出来的画像（derived）即使 size/sha 与当前二进制一致，也只判 near：
  // exact 的语义是"这份锚集就是为这个构建写的"，而携带只是"把邻居的锚集在当前二进制上实测过"。
  // 差别在于信任等级——不想让"带过来的画像"蹭到 exact 的通行证。
  else if (!profile?.derived && profile?.binary && size === profile.binary.size && sha === profile.binary.sha256) shape = 'exact'
  else if (total > 0 && pending / total >= 0.9) shape = 'near'
  else shape = 'foreign'

  if (shape === 'foreign') problems.push('anchor-coverage:' + pending + '/' + total)
  return { shape, problems, armored, pending, total, size, sha, foreign }
}

/** 允许的动作矩阵 */
export const ALLOWED = {
  exact: ['install', 'ensure', 'rollback', 'probe', 'reanchor'],
  near: ['probe', 'reanchor', 'ensure', 'rollback'],
  foreign: ['probe', 'reanchor'],
  armored: ['rollback', 'verify', 'probe'],
  'armored-residual': ['ensure', 'reanchor', 'verify', 'rollback', 'probe'],
  'foreign-armor': ['probe', 'verify'],
}

export const allowed = (shape, action) => (ALLOWED[shape] || []).includes(action)

import { planEdits } from './anchors.mjs'
function require_plan(buf, profile) {
  try { return planEdits(buf, profile) } catch { return { edits: [], total: 0 } }
}
