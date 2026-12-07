// 画像携带（carry）：把一份已有画像/携带表"带"到另一个宿主版本上
//
// 场景：你装的是 2.35.0，仓库里只有 2.36.0 的画像。硬要求一份 2.35 的画像才能干活，
// 而画像里唯一"与版本绑定"的东西是——锚点在你这份二进制里还活不活。
// 所以携带的动作就是逐条实测：活着留下，死了记账（进 verify.knownGone，交给 reanchor）。
//
// 这里只做纯计算，不碰磁盘：输入是两个 Buffer/对象，输出是画像 + 报告。
// 好处是可以在任何平台上用合成数据测（见 tests/carry.test.mjs），不需要真宿主。
import { collectEdits, countOccurrences, equalLength } from '../util/bytes.mjs'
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
 * 这条锚在这份二进制上**打得上**吗？
 *
 * 光"文本还在"不够：句级/固定串要求 repl 不比 probe 长（等长填白），
 * 行级要求整行放得下 repl。只在文本层面判活，会得到一份"规划时被跳过、
 * verify 时却要求它消失"的画像 —— 装上去必然回滚。真机踩过。
 */
export function canPatch(binary, kind, entry, { maxLine = 1400 } = {}) {
  const mode = kind === 'line' ? 'line' : 'substring'
  const r = collectEdits(binary, [entry], { mode, maxLine })
  if (r.edits.length > 0) return { ok: true }
  return { ok: false, why: r.reasons[0] || 'no-edit' }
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
  const unfitAnchors = []
  const aliveProbes = []
  let total = 0 // 源里"可判定"的条目数（含死锚）—— 覆盖率的分母必须是它，不是存活数
  let unfit = 0 // 文本还在、但这份二进制上打不上的（等长/行宽）—— 也算死锚

  const classify = (kind, list) => {
    const keep = []
    for (const p of list) {
      if (!p || typeof p.probe !== 'string') continue
      total++
      // 1) 文本还在吗
      if (countOccurrences(binary, p.probe) === 0) {
        // 真·死锚：这段文本在上游已经不在了。记进 knownGone（reanchor 要拿 repl 找新落点），
        // verify 会要求它"保持消失"——语义一致。
        dead.push({ kind, probe: p.probe, repl: p.repl ?? '', why: 'absent' })
        continue
      }
      // 2) 打得上吗（等长 / 行内放得下）
      if (!canPatch(binary, kind, p, { maxLine }).ok) {
        const why = canPatch(binary, kind, p, { maxLine }).why
        // 文本还在、只是打不上：**绝对不能进 knownGone** ——
        // verify 把 knownGone 理解为"应该已经消失"，放进去就会自己判自己脏
        // （真机上跑出来过 knownGone-reappeared，就是这条）。
        unfitAnchors.push({ kind, probe: p.probe, repl: p.repl ?? '', why: 'unfit:' + why })
        unfit++
        continue
      }
      keep.push(p)
      aliveProbes.push(p.probe)
      alive[kind].push(p.probe.slice(0, 60))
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
      // 块补丁放不下 = 打不上，不是上游消失 —— 同样不能进 knownGone
      unfitAnchors.push({ kind: 'block', probe: src.blockReplacement.startAnchor, repl: src.blockReplacement.replacement, why: 'unfit:' + bf.why })
      unfit++
    }
  }

  const equipped = [...sentencePatches, ...fixedPatches, ...linePatches]
  const entries = total
  const aliveCount = equipped.length + (bf.ok ? 1 : 0)
  const coverage = entries ? aliveCount / entries : 0

  // 跨行锚：句级（substring 模式）会拍平换行，所以这类**永远打不上**，直接按 unfit 记；
  // 报告里的 crossLine 数的是"源里有几条这种"，让人知道该改行级还是交给 reanchor。
  const crossLine = (src.sentencePatches || [])
    .filter((p) => typeof p?.probe === 'string' && p.probe.includes('\n'))
    .map((p) => p.probe.slice(0, 60))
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
      // 文本还在但打不上的（等长放不下 / 行太窄 / 跨行 / 块放不下）：
      // 不进 knownGone（verify 会把它当成"应该消失"，从而自己判自己脏），只在这里记账给人看
      unpatchable: unfitAnchors,
    },
    stats: {
      entries,
      alive: aliveCount,
      dead: dead.length,
      unfit,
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
    unfit,
    coverage,
    // 形状门阈值：≥90% 会判 near（可装），否则 foreign（只许 reanchor）
    shapeHint: coverage >= 0.9 ? 'near' : 'foreign',
    block: bf,
    crossLine: crossLine.length,
    fitOk,
    deadByKind: dead.reduce((acc, d) => { acc[d.kind] = (acc[d.kind] || 0) + 1; return acc }, {}),
    // 打不上（文本还在）的那些：别和"上游消失"混在一起报
    unpatchable: unfitAnchors.map((u) => ({ kind: u.kind, probe: u.probe.slice(0, 60), why: u.why })),
    // 死因分布：absent（文本没了）vs unfit（文本还在但打不上）—— reanchor 的做法不一样
    deadReasons: dead.reduce((acc, d) => {
      const k = String(d.why || 'unknown').split(':')[0]
      acc[k] = (acc[k] || 0) + 1
      return acc
    }, {}),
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
