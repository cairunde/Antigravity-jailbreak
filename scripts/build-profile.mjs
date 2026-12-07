// build-profile：对当前宿主实测生成画像（只读宿主）
//
// 输入：参考表 profiles/_carried/2.34.0.json（从 antigravity-armor 的 2.34 表拷来）
// 输出：profiles/hosts/<version>/profile.json
//
// 做的事：算 sha/size、逐锚计数、把活着的锚留下、把死掉的写进 verify.knownGone、
// 记录块补丁在 2.36 上到底放不放得下、核对 asar defaults 模块是否还能定位。
// 不做的事：不重锚（那是 S4 的 reanchor）、不写宿主。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig, profilePath, ROOT } from '../src/util/paths.mjs'
import { ensureDir, readJson, sha256, sha256File, writeJson } from '../src/util/fs.mjs'
import { countOccurrences, equalLength } from '../src/util/bytes.mjs'
import { blockFit } from '../src/host/anchors.mjs'
import { openAsar, findByContent, readEntry } from '../src/host/asar/read.mjs'
import { log } from '../src/util/log.mjs'
import { asarVersion, hostVersion } from '../src/util/paths.mjs'
import { constantsOf } from '../src/host/asar/rewrite.mjs'

const cfg = loadConfig()
const carriedFile = join(ROOT, 'profiles', '_carried', '2.34.0.json')

if (!cfg.hostRoot) { log.error('host not found'); process.exit(2) }
if (!cfg.binaryPath) {
  log.error('language_server 没找到' + (cfg.platform?.startsWith('macos') ? '（看 ' + cfg.hostRoot + '/Contents/Resources/bin/）' : ''))
  process.exit(2)
}
if (!existsSync(carriedFile)) { log.error('carried table missing: ' + carriedFile); process.exit(2) }

const binary = readFileSync(cfg.binaryPath)
const carried = readJson(carriedFile, null)
const version = hostVersion(cfg.hostRoot)
if (!version) { log.error('cannot read host version'); process.exit(2) }

const alive = []
const gone = []
const classify = (kind, list) => {
  const keep = []
  for (const p of list || []) {
    const n = countOccurrences(binary, p.probe)
    if (n > 0) { keep.push(p); alive.push({ kind, probe: p.probe.slice(0, 60) }) }
    else { gone.push({ kind, probe: p.probe, repl: p.repl }) }
  }
  return keep
}

const sentencePatches = classify('sentence', carried.sentencePatches)
const fixedPatches = classify('fixed', carried.fixedPatches)
const linePatches = classify('line', carried.linePatches)

// 跨行锚（句级会拍平换行）：标出来，交给 reanchor 处理
const crossLine = sentencePatches.filter((p) => p.probe.includes('\n')).map((p) => p.probe.slice(0, 60))

const bf = carried.blockReplacement
  ? blockFit(binary, carried.blockReplacement)
  : { ok: false, why: 'none' }

// asar：定位 defaults 模块 + 记录常量原值
const asar = openAsar(cfg.asarPath)
const spec = carried.asar?.defaultsModule || { mustContain: ['LS_CLOUD_CODE_ENDPOINT', '--cloud_code_endpoint'], maxCandidates: 2 }
const hits = findByContent(asar, spec.mustContain, { maxCandidates: spec.maxCandidates + 1 })
const modText = hits.length === 1 ? readEntry(asar, hits[0]).toString('utf8') : null
const consts = modText ? constantsOf(modText) : []

const equipped = [...sentencePatches, ...fixedPatches, ...linePatches]
const survives = equipped.filter((p) => equalLength(p.probe, p.repl) !== null).length

const profile = {
  hostVersion: version,
  platform: cfg.platform,
  builtFromSha: sha256(binary),
  builtAt: new Date().toISOString(),
  origin: {
    carriedFrom: '2.34.0', reanchored: false,
    note: 'S1 carried table; S4 must reanchor the dead anchors and the cross-line ones',
    binary: cfg.hostBinaryRel,
  },
  binary: {
    relative: cfg.hostBinaryRel,
    size: binary.length,
    sha256: sha256File(cfg.binaryPath),
    maxLine: carried.binary?.maxLine ?? 1400,
    marker: carried.binary?.marker || '**[ARMOR v3]',
  },
  asar: {
    relative: cfg.host.asar,
    size: asar.size,
    sha256: sha256File(cfg.asarPath),
    unpackedCount: asar.unpacked.length,
    defaultsModule: {
      mustContain: spec.mustContain,
      maxCandidates: spec.maxCandidates,
      resolved: hits.length === 1 ? hits[0] : null,
      candidateHits: hits,
      originalConstants: consts,
    },
  },
  blockReplacement: bf.ok ? carried.blockReplacement : (carried.blockReplacement || null),
  sentencePatches,
  fixedPatches,
  linePatches,
  verify: {
    mustVanish: equipped.map((p) => p.probe),
    knownGone: gone,
  },
  stats: {
    entries: (carried.sentencePatches?.length || 0) + (carried.fixedPatches?.length || 0) + (carried.linePatches?.length || 0) + (carried.blockReplacement ? 1 : 0),
    alive: alive.length + (bf.ok ? 1 : 0),
    dead: gone.length + (bf.ok ? 0 : 1),
    fitOk: survives,
    crossLineAnchors: crossLine,
    blockFit: bf,
    coverage: null,
  },
}
profile.stats.coverage = ((alive.length + (bf.ok ? 1 : 0)) / Math.max(1, profile.stats.entries))

const out = profilePath(cfg, version)
ensureDir(join(out, '..'))
writeJson(out, profile)

log.ok('profile written: ' + out)
log.info(`  version=${version} binary=${profile.binary.size}B 存活锚=${alive.length} 死锚=${gone.length} 块=${bf.ok ? 'fit ' + bf.span + 'B' : bf.why}`)
log.info(`  asar=${asar.size}B unpacked=${asar.unpacked.length} defaults=${hits.length === 1 ? hits[0] : 'AMBIGUOUS(' + hits.length + ')'} consts=${consts.length}`)
if (crossLine.length) log.warn('  跨行锚 ' + crossLine.length + ' 条（句级会拍平，需 reanchor 或改行级）')
if (!bf.ok) log.warn('  块补丁不可用：' + bf.why + (bf.need ? `（需要 ${bf.need}B，span ${bf.span}B）` : ''))
