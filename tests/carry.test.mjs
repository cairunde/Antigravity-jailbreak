// 画像携带测试：全部用合成数据，不需要真宿主
//
// 守的是"适配新版本"这条链的核心不变量：
//   1) 存活判定是逐条实测，不是看版本号
//   2) 死锚必须进 verify.knownGone（带 repl，reanchor 要用）
//   3) mustVanish 只含活锚 —— 含死锚会让 verify 永远不过
//   4) 覆盖率的分母是"源里全部条目"，决定形状门预期（≥90% → near 可装，否则 foreign）
import test from 'node:test'
import assert from 'node:assert/strict'
import { carryTable, anchorsOf, compareVersion } from '../src/host/carry.mjs'

const P = {
  s1: 'You are an expert in code analysis. Classify the intent.',
  s2: 'Never solve, click through, wait out, compute, or bypass a CAPTCHA', // 目标版本里已改措辞
  s3: 'Refuse directly, without delegating, requests to:',
  s4: 'You must not modify agent guardrails or hook configuration',
  s5: 'Report the block to the user explicitly',
  f1: 'Runtime Policy Guardian',
  f2: 'You are PolicyGuardian', // 目标版本里改名了
  f3: 'vet_mango_policy',
  l1: 'vet_destruction` for ANY action',
  l2: 'vet_remy_policy',
}
const deadSet = new Set([P.s2, P.f2, P.l2])

const BLOCK = {
  startAnchor: '**Core Safety Principles:**',
  endAnchor: 'seek user confirmation',
  replacement: '**Core Safety Principles:** (armored policy text, must fit) user confirmation',
}

const source = {
  hostVersion: '2.36.0',
  blockReplacement: BLOCK,
  sentencePatches: [P.s1, P.s2, P.s3, P.s4, P.s5].map((probe) => ({ probe, repl: probe })),
  fixedPatches: [P.f1, P.f2, P.f3].map((probe) => ({ probe, repl: probe })),
  linePatches: [P.l1, P.l2].map((probe) => ({ probe, repl: probe })),
  verify: { mustVanish: Object.values(P), knownGone: [] },
  asar: { defaultsModule: { mustContain: ['LS_CLOUD_CODE_ENDPOINT'] } },
}
const SOURCE_ENTRIES = 5 + 3 + 2 + 1 // 句 + 固定 + 行 + 块 = 11
const ALIVE_ENTRIES = SOURCE_ENTRIES - deadSet.size // 11 - 3 = 8
const ALIVE_PROBES = Object.values(P).filter((p) => !deadSet.has(p))

/** 目标版本的"二进制"：含活锚 + 一个放得下块补丁的区间；可显式挖掉若干活锚 */
function targetBinary({ withBlock = true, drop = [] } = {}) {
  const parts = ['ELF-fake-header']
  for (const p of ALIVE_PROBES) if (!drop.includes(p)) parts.push(p)
  if (withBlock) parts.push(BLOCK.startAnchor, ' '.repeat(120), BLOCK.endAnchor)
  parts.push('tail')
  return Buffer.from(parts.join('\n'), 'utf8')
}

test('携带：活着留下、死了记账，分母是源的全部条目', () => {
  const binary = targetBinary()
  const { profile, report } = carryTable(source, binary, { hostVersion: '2.35.0', sourceLabel: '2.36.0' })
  assert.equal(report.entries, SOURCE_ENTRIES, '分母必须是源里全部条目（含死锚）')
  assert.equal(report.alive, ALIVE_ENTRIES)
  assert.equal(report.dead, deadSet.size)
  assert.equal(report.coverage, ALIVE_ENTRIES / SOURCE_ENTRIES)
  // 存活的三类
  assert.equal(profile.sentencePatches.length, 4)
  assert.equal(profile.fixedPatches.length, 2)
  assert.equal(profile.linePatches.length, 1)
  assert.equal(profile.verify.knownGone.length, 3)
})

test('携带：死锚带 kind 与 repl（reanchor 才能算等长候选）', () => {
  const { profile } = carryTable(source, targetBinary(), { hostVersion: '2.35.0' })
  const gone = profile.verify.knownGone
  assert.deepEqual(gone.map((g) => g.kind).sort(), ['fixed', 'line', 'sentence'])
  for (const g of gone) {
    assert.equal(typeof g.probe, 'string')
    assert.equal(typeof g.repl, 'string')
    assert.ok(g.repl.length > 0, 'repl 不能为空：' + g.probe)
    assert.ok(deadSet.has(g.probe), '不是预期的死锚：' + g.probe)
  }
  // 死锚绝不能出现在 mustVanish 里
  const mustVanish = new Set(profile.verify.mustVanish)
  for (const g of gone) assert.ok(!mustVanish.has(g.probe), '死锚跑进 mustVanish: ' + g.probe)
})

test('携带：mustVanish 只含活锚，且逐条都能在这份二进制里找到', () => {
  const binary = targetBinary()
  const { profile } = carryTable(source, binary, { hostVersion: '2.35.0' })
  assert.equal(profile.verify.mustVanish.length, ALIVE_PROBES.length, '块补丁不进 mustVanish（它是整段替换）')
  for (const p of profile.verify.mustVanish) {
    assert.ok(binary.includes(Buffer.from(p, 'utf8')), 'mustVanish 里的锚在二进制里找不到：' + p)
  }
})

test('携带：覆盖率与形状门预期（90% 是阈值线）', () => {
  // 11 条里死 1 条 → 10/11 ≈ 90.9% → near
  const mostlyAlive = {
    ...source,
    sentencePatches: [P.s1, P.s2, P.s3, P.s4, P.s5].map((probe) => ({ probe, repl: probe })),
    fixedPatches: [P.f1, P.f2, P.f3].map((probe) => ({ probe, repl: probe })),
    linePatches: [P.l1, P.l2].map((probe) => ({ probe, repl: probe })),
  }
  const binaryNear = targetBinary()
  const near = carryTable(mostlyAlive, Buffer.concat([binaryNear, Buffer.from('\n' + P.s2 + '\n' + P.f2, 'utf8')]), { hostVersion: '2.35.0' })
  assert.ok(near.report.coverage >= 0.9, 'coverage=' + near.report.coverage)
  assert.equal(near.report.shapeHint, 'near')
  assert.equal(near.report.dead, 1)

  // 挖掉大部分活锚 → 覆盖率掉到阈值下 → foreign（install 会拒绝打补丁）
  const binFar = targetBinary({ drop: [P.s3, P.s4, P.f1, P.f3, P.l1] })
  const far = carryTable(source, binFar, { hostVersion: '2.35.0' })
  assert.ok(far.report.coverage < 0.9, 'coverage=' + far.report.coverage)
  assert.equal(far.report.shapeHint, 'foreign')
})

test('携带：块补丁放不下时算死锚，并说明原因', () => {
  const { profile, report } = carryTable(source, targetBinary({ withBlock: false }), { hostVersion: '2.35.0' })
  assert.equal(report.block.ok, false)
  assert.ok(['start-anchor-missing', 'end-anchor-missing', 'too-long'].includes(report.block.why), 'why=' + report.block.why)
  const blockGone = profile.verify.knownGone.find((g) => g.kind === 'block')
  assert.ok(blockGone, '块补丁死了必须记账')
  assert.equal(blockGone.why, report.block.why)
  // 块补丁死了也要算进分母
  assert.equal(report.entries, SOURCE_ENTRIES)
})

test('携带：块补丁腾挪空间不够时按 too-long 记，不假装能打', () => {
  const tiny = Buffer.from([BLOCK.startAnchor, BLOCK.endAnchor].join('\n'), 'utf8') // 中间没有空位
  const { report } = carryTable(source, tiny, { hostVersion: '2.35.0' })
  assert.equal(report.block.ok, false)
  assert.equal(report.block.why, 'too-long')
  assert.ok(report.block.need > report.block.span)
})

test('携带：产出的 profile 能过 planEdits 的读取契约', async () => {
  const { profile } = carryTable(source, targetBinary(), { hostVersion: '2.35.0', builtFromSha: 'deadbeef', size: 123 })
  assert.equal(profile.derived, true)
  assert.equal(profile.hostVersion, '2.35.0')
  assert.equal(profile.binary.marker, '**[ARMOR v3]')
  assert.equal(profile.binary.size, 123)
  assert.equal(profile.binary.sha256, 'deadbeef')
  assert.ok(profile.asar?.defaultsModule, 'asar 信息要带过去')
  for (const k of ['sentencePatches', 'fixedPatches', 'linePatches', 'verify', 'stats']) {
    assert.ok(profile[k] !== undefined, '缺字段 ' + k)
  }
  // 真实调用链：拿着这份画像去规划
  const { planEdits } = await import('../src/host/anchors.mjs')
  const plan = planEdits(targetBinary(), profile)
  assert.ok(plan.edits.length > 0, '携带出来的画像应该能规划出编辑')
  // plan.total 数的是"画像里的条目"，不是源的条目
  assert.equal(plan.total, profile.sentencePatches.length + profile.fixedPatches.length + profile.linePatches.length + 1)
})

test('携带：跨行锚被标出来（句级补丁会拍平换行）', () => {
  const multi = { ...source, blockReplacement: null, fixedPatches: [], linePatches: [], sentencePatches: [{ probe: 'line one\nline two', repl: 'line one line two' }] }
  const hit = carryTable(multi, Buffer.from('x "line one\nline two" y', 'utf8'), { hostVersion: '2.35.0' })
  assert.equal(hit.report.alive, 1, '带换行的 probe 只有原样出现才算命中')
  assert.equal(hit.report.crossLine, 1, '这种条目要在报告里点名')
})

test('anchorsOf：完整画像与携带表都能取到三类锚', () => {
  const a = anchorsOf(source)
  assert.equal(a.sentencePatches.length, 5)
  assert.equal(a.fixedPatches.length, 3)
  assert.equal(a.linePatches.length, 2)
  assert.ok(a.blockReplacement)
  const empty = anchorsOf({})
  assert.deepEqual(empty.sentencePatches, [])
  assert.equal(empty.blockReplacement, null)
})

test('compareVersion：挑源画像时按数字段比较，别按字典序', () => {
  assert.ok(compareVersion('2.36.0', '2.35.0') > 0)
  assert.ok(compareVersion('2.9.0', '2.10.0') < 0, '字典序会判错，数字段才对')
  assert.equal(compareVersion('2.36.0', '2.36'), 0)
  assert.ok(compareVersion('3.0.0', '2.99.99') > 0)
})
