// 画像携带（carry）：把一份已有画像/携带表"带"到另一个宿主版本上
//
// 场景：你装的是 2.35.0，仓库里只有 2.36.0 的画像。硬要求一份 2.35 的画像才能干活，
// 而画像里唯一"与版本绑定"的东西是——锚点在你这份二进制里还活不活。
// 所以携带的动作就是逐条实测：活着留下，死了记账（进 verify.knownGone，交给 reanchor）。
//
// 这里只做纯计算，不碰磁盘：输入是两个 Buffer/对象，输出是画像 + 报告。
// 好处是可以在任何平台上用合成数据测（见 tests/carry.test.mjs），不需要真宿主。
import { countOccurrences, equalLength } from '../util/bytes.mjs'
import { blockFit } from './anchors.mjs'

export const OWN_MARKER_DEFAULT = '**[ARMOR v3]'

/** 从源里取三类锚。源可能是完整画像，也可能是 _carried 表（字段名一致） */
export function anchorsOf(source) {
  return {
    sentencePatches: source?.sentencePatches || [],
    fixedPatches: source?.fixedPatches || [],
    linePatches: source?.linePatches || [],
    blockReplacement: source?.blockReplacement || null,
  }
}

/**
 * 携带。
 *
 * @param source  源画像/携带表（只读）
 * @param binary  目标版本的二进制内容（Buffer）
 * @param opts.hostVersion  目标版本号
 * @param opts.sourceLabel  源的名字（写进 origin，方便回溯）
 * @param opts.asar         asar 相关实测结果（defaultsModule 等），原样带过去
 * @param opts.marker       我方 marker
 * @param opts.maxLine      行级锚上限
 * @param opts.binaryPath   写进 report，不参与计算
 */
export function carryTable(source, binary, opts = {}) {
  const {
    hostVersion = null, sourceLabel = '', asar = null,
    marker = OWN_MARKER_DEFAULT, maxLine = 1400, builtFromSha = null,
    size = null,
  } = opts
  const src = anchorsOf(source)

  const alive = { sentence: [], fixed: [], line: [] }
  const dead = []
  const aliveProbes = []
  let total = 0 // 源里"可判定"的条目数（含死锚）—— 覆盖率的分母必须是它，不是存活数

  const classify = (kind, list) => {
    const keep = []
    for (const p of list) {
      if (!p || typeof p.probe !== 'string') continue
      total++
      // 一个字节都不能少才算"活着"：0 次说明这段文本在这个版本里已经不存在
      if (countOccurrences(binary, p.probe) > 0) {
        keep.push(p)
        aliveProbes.push(p.probe)
        alive[kind].push(p.probe.slice(0, 60))
      } else {
        // 死锚必须连 repl 一起记：reanchor 要拿 repl 去算等长候选
        dead.push({ kind, probe: p.probe, repl: p.repl ?? '' })
      }
    }
    return keep
  }

  const sentencePatches = classify('sentence', src.sentencePatches)
  const fixedPatches = classify('fixed', src.fixedPatches)
  const linePatches = classify('line', src.linePatches)

  const bf = src.blockReplacement ? blockFit(binary, src.blockReplacement) : { ok: false, why: 'none' }
  if (src.blockReplacement) {
    total++
    if (!bf.ok) {
      dead.push({ kind: 'block', probe: src.blockReplacement.startAnchor, repl: src.blockReplacement.replacement, why: bf.why })
    }
  }

  const equipped = [...sentencePatches, ...fixedPatches, ...linePatches]
  const entries = total
  const aliveCount = equipped.length + (bf.ok ? 1 : 0)
  const coverage = entries ? aliveCount / entries : 0

  // 跨行锚：句级补丁会拍平换行，这类要交给 reanchor 或改成行级
  const crossLine = sentencePatches.filter((p) => p.probe.includes('\n')).map((p) => p.probe.slice(0, 60))
  // 套用后长度不变的有多少条（等长不变式的可行性）
  const fitOk = equipped.filter((p) => equalLength(p.probe, p.repl) !== null).length

  const profile = {
    hostVersion,
    derived: true,
    carriedFrom: sourceLabel || source?.hostVersion || null,
    builtFromSha,
    builtAt: new Date().toISOString(),
    origin: {
      carriedFrom: sourceLabel || source?.hostVersion || null,
      reanchored: false,
      derived: true,
      note: 'carried: 锚点已对目标二进制逐条实测；死锚进 verify.knownGone，等 reanchor 处理',
    },
    binary: {
      size,
      sha256: builtFromSha,
      maxLine,
      marker,
    },
    asar: asar || source?.asar || null,
    blockReplacement: src.blockReplacement,
    sentencePatches,
    fixedPatches,
    linePatches,
    verify: {
      // 只把"实际打得上"的锚列进 mustVanish；死锚不能进，否则 verify 永远不过
      mustVanish: aliveProbes,
      knownGone: dead,
    },
    stats: {
      entries,
      alive: aliveCount,
      dead: dead.length,
      fitOk,
      crossLineAnchors: crossLine,
      blockFit: bf,
      coverage,
    },
  }

  const report = {
    version: hostVersion,
    source: sourceLabel,
    entries,
    alive: aliveCount,
    dead: dead.length,
    coverage,
    // 形状门阈值：≥90% 会判 near（可装），否则 foreign（只许 reanchor）
    shapeHint: coverage >= 0.9 ? 'near' : 'foreign',
    block: bf,
    crossLine: crossLine.length,
    fitOk,
    deadByKind: dead.reduce((acc, d) => { acc[d.kind] = (acc[d.kind] || 0) + 1; return acc }, {}),
    aliveByKind: {
      sentence: sentencePatches.length,
      fixed: fixedPatches.length,
      line: linePatches.length,
      block: bf.ok ? 1 : 0,
    },
  }

  return { profile, report }
}

/** 版本号比较（只比数字段，够用；不引依赖） */
export function compareVersion(a, b) {
  const pa = String(a).split('.').map((n) => Number(n) || 0)
  const pb = String(b).split('.').map((n) => Number(n) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d
  }
  return 0
}
