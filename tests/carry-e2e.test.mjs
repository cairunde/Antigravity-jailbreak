// 端到端：模拟"用户版本比仓库新、仓库没适配"时的携带流程
//
// 场景就是 2.35.0 用户的处境：仓库只有 2.36.0 的画像。
// 这里造一个假宿主（结构是真的，二进制是拼的），跑 scripts/build-profile.mjs，
// 再用 loadProfile + shapeGate 走一遍真实判形，验证：
//   1) 脚本能落盘一份当前平台的画像（mac 上落到 <版本>-macos-<arch>）
//   2) 覆盖率够时形状门判 near（可以装），不够时判 foreign（拒绝装）
//   3) 死锚进了 knownGone，且 verify 的 mustVanish 只含活锚
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { hostLayout, platformTag } from '../src/util/platform.mjs'
import { loadConfig, profileKey } from '../src/util/paths.mjs'
import { shapeGate } from '../src/host/profile.mjs'
import { readJson } from '../src/util/fs.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const SCRIPT = join(ROOT, 'scripts', 'build-profile.mjs')
const SOURCE_PROFILE = join(ROOT, 'profiles', 'hosts', '2.36.0', 'profile.json')
const TARGET = '2.35.0'

/**
 * 按当前平台的真实布局造一个假宿主。
 *
 * 关键细节：行级锚（linePatches）在真机上是"长行里的一小段"，补丁往那一段里填更长的文本，
 * 所以要给同一行留出空间（这里补 200 空格）。合成二进制如果让探针独占一行，
 * 行级补丁会因为"行里放不下"被跳过，测出来的覆盖率是假的。
 */
function fakeHost({ sentences = [], fixed = [], lines = [], block = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agarmor-carry-e2e-'))
  const L = hostLayout()
  const resDir = join(root, L.resources)
  mkdirSync(join(resDir, 'bin'), { recursive: true })
  writeFileSync(join(root, L.updateYml), 'provider: generic\nurl: http://127.0.0.1:1/manifest/\n')
  const parts = ['FAKE-BINARY-HEADER']
  for (const p of sentences) parts.push(p)
  for (const p of fixed) parts.push(p)
  for (const p of lines) parts.push(p + ' '.repeat(200)) // 同一行留出改写空间
  if (block) parts.push(block.startAnchor, ' '.repeat(4000), block.endAnchor)
  parts.push('FAKE-TAIL')
  const bin = Buffer.from(parts.join('\n'), 'utf8')
  const binPath = join(root, L.binDir, process.platform === 'win32' ? 'language_server.exe' : 'language_server_macos_arm')
  writeFileSync(binPath, bin)
  return { root, bin, binPath }
}

/** 从 2.36 画像里按类取探针 */
function probesOf(src) {
  const pick = (list) => (list || []).map((p) => p.probe)
  return { sentences: pick(src.sentencePatches), fixed: pick(src.fixedPatches), lines: pick(src.linePatches) }
}

const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 120000 })

test('2.35.0 没适配 → 携带流程落盘一份专属画像，形状门判 near', (t) => {
  if (!existsSync(SOURCE_PROFILE)) { t.skip('仓库里没有 2.36.0 画像'); return }
  const src = readJson(SOURCE_PROFILE, {})
  const all = probesOf(src)
  const totalProbes = all.sentences.length + all.fixed.length + all.lines.length
  assert.ok(totalProbes > 40, '源画像条目太少，测不出覆盖率：' + totalProbes)

  // 只让几条行级锚漂掉（模拟"相邻版本改了几句话"），覆盖率仍在 90% 以上。
  // 挑"不在别的类别里也出现"的探针，否则同一段文本被 fixed 表补上，死锚数会少一条。
  const elsewhere = new Set([...all.sentences, ...all.fixed])
  const droppable = [...new Set(all.lines)].filter((p) => !elsewhere.has(p))
  const dropped = droppable.slice(-5)
  const keepLines = all.lines.filter((p) => !dropped.includes(p))
  const host = fakeHost({ sentences: all.sentences, fixed: all.fixed, lines: keepLines, block: src.blockReplacement })
  try {
    const out = join(host.root, 'profile.json')
    const r = run(['--app=' + host.root, '--version=' + TARGET, '--out=' + out, '--json'])
    assert.equal(r.status, 0, '脚本应成功退出；stderr=' + r.stderr)
    const report = JSON.parse(r.stdout)
    assert.equal(report.version, TARGET)
    assert.equal(report.entries, totalProbes + 1, '分母 = 源全部条目（含块补丁）')
    assert.equal(report.dead, dropped.length)
    assert.ok(report.coverage >= 0.9, 'coverage=' + report.coverage)
    assert.equal(report.shapeHint, 'near')
    assert.ok(existsSync(out), '画像没落盘')

    // 落盘的画像要被真实链路认：字段对、平台相关字段跟着平台走
    const cfg = loadConfig(host.root)
    const profile = readJson(out, null)
    assert.ok(profile, '画像读不出来')
    assert.equal(profile.derived, true)
    assert.equal(profile.hostVersion, TARGET)
    assert.equal(profile.binary.relative, cfg.hostBinaryRel, 'binary.relative 必须跟着平台走')

    // 形状门：判 near。携带画像即使 size/sha 对得上也不许判 exact（信任等级不同）
    const g = shapeGate(cfg, profile, host.bin)
    assert.equal(g.shape, 'near', '形状门应判 near，实际 ' + g.shape + '（pending/total=' + g.pending + '/' + g.total + '）')
    assert.ok(g.problems.every((p) => !p.startsWith('foreign-armor')), '不该被当成外来装甲')

    // 死锚进 knownGone；mustVanish 只含活锚
    const gone = profile.verify.knownGone
    assert.equal(gone.length, dropped.length)
    const mustVanish = new Set(profile.verify.mustVanish)
    for (const g2 of gone) assert.ok(!mustVanish.has(g2.probe), '死锚跑进了 mustVanish')
  } finally {
    rmSync(host.root, { recursive: true, force: true })
  }
})

test('2.35.0 漂得太多 → 判 foreign 并给修复动作，不假装能装', (t) => {
  if (!existsSync(SOURCE_PROFILE)) { t.skip('仓库里没有 2.36.0 画像'); return }
  const src = readJson(SOURCE_PROFILE, {})
  const all = probesOf(src)
  // 只留一半句级锚、不要行级锚、块补丁也放不下 → 覆盖率远低于阈值
  const host = fakeHost({ sentences: all.sentences.slice(0, Math.ceil(all.sentences.length / 2)), fixed: [], lines: [], block: null })
  try {
    const out = join(host.root, 'profile.json')
    const r = run(['--app=' + host.root, '--version=' + TARGET, '--out=' + out, '--json'])
    const report = JSON.parse(r.stdout)
    assert.ok(report.coverage < 0.9, 'coverage=' + report.coverage)
    assert.equal(report.shapeHint, 'foreign')
    // 覆盖率不足时脚本以退出码 1 结束 —— 它本身就是一个"需要处理"的信号
    assert.equal(r.status, 1, '覆盖率不足应以 1 退出；status=' + r.status)

    const cfg = loadConfig(host.root)
    const profile = readJson(out, null)
    assert.ok(profile)
    const g = shapeGate(cfg, profile, host.bin)
    assert.equal(g.shape, 'foreign', '形状门应判 foreign，实际 ' + g.shape)
  } finally {
    rmSync(host.root, { recursive: true, force: true })
  }
})

test('默认落点遵循平台命名：mac 是 <版本>-macos-<arch>，win 是裸版本号', () => {
  const cfg = { profileDir: join('/x', 'profiles', 'hosts') }
  const want = process.platform === 'darwin' ? `${TARGET}-${platformTag()}` : TARGET
  assert.equal(profileKey(cfg, TARGET), want)
})
