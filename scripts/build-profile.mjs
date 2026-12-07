// build-profile：对当前宿主实测生成画像（只读宿主）
//
// 两种来源：
//   1) --from=<画像或 _carried 表>   显式指定"从哪份带过来"
//   2) 默认：profiles/hosts/ 里版本号最高的那份画像 → 退到 profiles/_carried/ 里最新的表
//      理由：2.35 的用户最该从 2.36 带，而不是从 2.34（2.36 的锚集更新、覆盖更全）。
//
// 做的事：算 sha/size、逐锚实测存活、活着的留下、死掉的写进 verify.knownGone、
// 记录块补丁在这份二进制上放不放得下、核对 asar defaults 模块是否还能定位。
// 不做的事：不重锚（那是 reanchor）、不写宿主。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { loadConfig, profilePath, ROOT, hostVersion } from '../src/util/paths.mjs'
import { ensureDir, readJson, sha256, writeJson } from '../src/util/fs.mjs'
import { carryTable, compareVersion } from '../src/host/carry.mjs'
import { isMac, platformTag } from '../src/util/platform.mjs'
import { openAsar, findByContent, readEntry } from '../src/host/asar/read.mjs'
import { constantsOf } from '../src/host/asar/rewrite.mjs'
import { log } from '../src/util/log.mjs'

/* ── 参数（脚本层自己解析，不动 CLI 的严格白名单） ───────────────────── */
const argv = process.argv.slice(2)
const opt = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : null
}
const has = (name) => argv.includes(`--${name}`)
const wantJson = has('json')

if (argv.includes('-h') || argv.includes('--help')) {
  console.log(`用法：node scripts/build-profile.mjs [选项]

  --from=<路径>     源画像或携带表（默认：profiles/hosts 里最新画像 → profiles/_carried 最新表）
  --version=<版本>  目标版本号（默认：当前宿主 asar 里读到的版本）
  --out=<路径>      输出路径（默认：profiles/hosts/<版本>[-macos-<arch>]/profile.json）
  --app=<路径>      宿主目录 / Antigravity.app（装在非常规位置时用）
  --force           覆盖已存在的"非携带"画像（实测画像比携带画象权威）
  --allow-armored   以"已装甲的二进制"为基准（不推荐：会把每一处都记成死锚）
  --json            只输出机器可读报告`)
  process.exit(0)
}

/* ── 宿主 ─────────────────────────────────────────────────────────────── */
const cfg = loadConfig(opt('app'))
if (!cfg.hostRoot) {
  log.error('宿主未找到：先启动一次 Antigravity，或用 --app=<目录|Antigravity.app> 指定')
  process.exit(2)
}
if (!cfg.binaryPath || !existsSync(cfg.binaryPath)) {
  log.error('language_server 没找到' + (cfg.platform?.startsWith('macos')
    ? '（应在 ' + cfg.hostRoot + '/Contents/Resources/bin/）'
    : '（应在 ' + cfg.hostRoot + '/resources/bin/）'))
  process.exit(2)
}

const hostVer = hostVersion(cfg.hostRoot)
const targetVersion = opt('version') || hostVer
if (!targetVersion) {
  log.error('读不到宿主版本；用 --version= 指定')
  process.exit(2)
}
if (opt('version') && hostVer && opt('version') !== hostVer) {
  log.warn(`--version=${opt('version')} 与宿主实际版本 ${hostVer} 不一致：画像会按你指定的版本号落盘`)
}

/* ── 源画像 ───────────────────────────────────────────────────────────── */
/** 在若干 profile/携带表里挑"版本最新、其次构建时间最新"的那份 */
function newestOf(entries, { preferTag = null } = {}) {
  const items = entries
    .filter((e) => e && existsSync(e.path))
    .map((e) => {
      const j = readJson(e.path, null)
      if (!j) return null
      const name = basename(dirname(e.path))
      return {
        ...e,
        version: String(j.hostVersion || e.version || ''),
        at: j.builtAt || j.refit?.at || '',
        samePlatform: preferTag ? name.endsWith('-' + preferTag) : true,
      }
    })
    .filter(Boolean)
  if (!items.length) return null
  // 优先同平台：拿 mac 的画像去携带 Windows 的二进制毫无意义（反之亦然）
  const pool = items.some((i) => i.samePlatform) ? items.filter((i) => i.samePlatform) : items
  pool.sort((a, b) => compareVersion(b.version, a.version) || String(b.at).localeCompare(String(a.at)))
  return pool[0]
}

const shippedEntries = () => {
  if (!existsSync(cfg.profileDir)) return []
  return readdirSync(cfg.profileDir)
    .filter((n) => existsSync(join(cfg.profileDir, n, 'profile.json')))
    .map((n) => ({ path: join(cfg.profileDir, n, 'profile.json'), version: n }))
}
const carriedEntries = () => {
  const dir = join(ROOT, 'profiles', '_carried')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => ({ path: join(dir, n), version: n.replace(/\.json$/, '') }))
}

let sourcePath = opt('from')
if (sourcePath) {
  if (!existsSync(sourcePath)) { log.error('--from 指向的文件不存在：' + sourcePath); process.exit(2) }
} else {
  const preferTag = isMac ? platformTag() : null
  const pick = newestOf(shippedEntries(), { preferTag }) || newestOf(carriedEntries(), { preferTag })
  if (!pick) { log.error('没有可用的源画像：profiles/hosts 与 profiles/_carried 都是空的'); process.exit(2) }
  sourcePath = pick.path
}

const source = readJson(sourcePath, null)
if (!source) { log.error('源画像读不了：' + sourcePath); process.exit(2) }

/* ── 目标已存在？ ─────────────────────────────────────────────────────── */
const outPath = opt('out') || profilePath(cfg, targetVersion)
if (existsSync(outPath) && !has('force')) {
  const old = readJson(outPath, {}) || {}
  if (!old.derived) {
    log.error('该版本已有实测画像：' + outPath)
    log.warn('实测画像比携带画像权威（它有 binary.size/sha256，形状门能判 exact）。要覆盖加 --force')
    process.exit(1)
  }
  log.info('已有携带画像，将覆盖：' + outPath)
}

/* ── 实测 ─────────────────────────────────────────────────────────────── */
const binary = readFileSync(cfg.binaryPath)

// 关键守门：已经装甲的二进制不能当基准。
// 打完补丁之后原锚点都变成了空格/替身文本，"还在不在"的答案全是"不在" ——
// 用它生成画像等于把每一处都记成死锚，之后再装就永远对不上。
// 真机上就有人在这条路上绕过一圈（先装成功、再重跑 build-profile、然后彻底迷茫）。
const markerOf = source.binary?.marker || '**[ARMOR v3]'
if (binary.includes(Buffer.from(markerOf, 'utf8')) && !has('allow-armored')) {
  log.error('这个二进制已经是装甲态（含 ' + markerOf + '），不能拿它生成画像。')
  log.warn('  打完补丁后原锚点已不存在，生成的画像会把每一处都记成"死锚"，之后永远对不上。')
  log.warn('  两条正路：')
  log.warn('    先还原原件再携带： node bin/agarmor.mjs rollback --layer=binary')
  log.warn('    或用官方安装包重装 Antigravity（恢复原版二进制）后再跑本命令')
  log.warn('  确实想以装甲态为基准（不推荐，仅诊断）：加 --allow-armored')
  process.exit(2)
}

// asar：定位 defaults 模块 + 记录常量原值（位置与平台无关，包结构由 cfg 决定）
let asarInfo = source.asar || null
if (cfg.asarPath && existsSync(cfg.asarPath)) {
  try {
    const asar = openAsar(cfg.asarPath)
    const spec = source.asar?.defaultsModule || { mustContain: ['LS_CLOUD_CODE_ENDPOINT', '--cloud_code_endpoint'], maxCandidates: 2 }
    const hits = findByContent(asar, spec.mustContain, { maxCandidates: (spec.maxCandidates || 2) + 1 })
    const modText = hits.length === 1 ? readEntry(asar, hits[0])?.toString('utf8') : null
    asarInfo = {
      relative: cfg.host.asar,
      size: asar.size,
      sha256: sha256(readFileSync(cfg.asarPath)),
      unpackedCount: asar.unpacked.length,
      defaultsModule: {
        mustContain: spec.mustContain,
        maxCandidates: spec.maxCandidates || 2,
        resolved: hits.length === 1 ? hits[0] : null,
        candidateHits: hits,
        originalConstants: modText ? constantsOf(modText) : [],
      },
    }
  } catch (e) {
    log.warn('asar 实测失败（画像里保留源信息）：' + e.message)
  }
}

const { profile, report } = carryTable(source, binary, {
  hostVersion: targetVersion,
  sourceLabel: basename(sourcePath) === 'profile.json'
    ? (source.hostVersion || targetVersion) + ' (' + sourcePath.replace(ROOT + '\\', '').replace(ROOT + '/', '') + ')'
    : source.hostVersion || basename(sourcePath),
  asar: asarInfo,
  maxLine: source.binary?.maxLine ?? 1400,
  marker: source.binary?.marker || '**[ARMOR v3]',
  builtFromSha: sha256(binary),
  size: binary.length,
})
profile.binary.relative = cfg.hostBinaryRel
profile.platform = cfg.platform

ensureDir(join(outPath, '..'))
writeJson(outPath, profile)

/* ── 报告 ─────────────────────────────────────────────────────────────── */
if (wantJson) {
  console.log(JSON.stringify({ out: outPath, ...report }, null, 2))
  process.exit(report.shapeHint === 'near' ? 0 : 1)
}

log.ok('画像已写入：' + outPath)
log.info(`  版本 ${targetVersion}（宿主 ${hostVer || '?'} / ${cfg.platform}）  源 ${report.source}`)
log.info(`  锚点 ${report.alive}/${report.entries} 存活（覆盖 ${(report.coverage * 100).toFixed(1)}%）→ 形状门预计判 ${report.shapeHint}`)
log.info(`  分类 句=${report.aliveByKind.sentence} 固定串=${report.aliveByKind.fixed} 行级=${report.aliveByKind.line} 块=${report.aliveByKind.block ? 'fit ' + report.block.span + 'B' : report.block.why}`)
if (report.dead) log.warn(`  死锚 ${report.dead} 条已记入 verify.knownGone（${JSON.stringify(report.deadByKind)}）—— 这些要 reanchor 才能捡回来`)
if (report.unfit) log.warn(`  其中 ${report.unfit} 条是"文本还在但打不上"（等长放不下/行太窄/跨行），已按死锚处理：不打它们也不会被 verify 判脏`)
if (report.crossLine) log.warn(`  跨行锚 ${report.crossLine} 条（句级会拍平换行，建议改成行级或交给 reanchor）`)
log.info(`  等长可行 ${report.fitOk}/${report.entries - report.aliveByKind.block} 条`)

console.log('')
if (report.shapeHint === 'near') {
  log.ok('下一步：node bin/agarmor.mjs install --layer=binary   # 先看 dry-run 计划，再 --apply')
} else {
  log.error('覆盖率不足 90%：形状门会判 foreign，install 会拒绝打补丁（这是保护，别用 --force 硬来）')
  log.warn('可选动作：')
  log.warn('  1) node bin/agarmor.mjs reanchor            # 看死锚能重绑到哪些新文本')
  log.warn('  2) 换更新的源：--from=profiles/hosts/<更高版本>/profile.json')
  log.warn('  3) 把 ' + (cfg.hostBinaryRel || 'language_server') + ' 发给作者做适配')
}
process.exit(report.shapeHint === 'near' ? 0 : 1)
