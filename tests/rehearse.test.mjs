// 演练（rehearse）测试：用假宿主验证"零风险预演"这条链
//
// 这是为了不再让使用者充当测试机：整套安装必须能在一个临时副本上跑完，
// 失败时宿主一个字节都不许动。这里就守这条不变量。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { buildAsar } from './_helpers.mjs'
import { hostLayout } from '../src/util/platform.mjs'
import { loadConfig } from '../src/util/paths.mjs'
import { stageHost, runRehearsal, cloneFile } from '../src/cli/rehearse.mjs'

/** 造一个假宿主：真结构 + 一份能被真打上的画像 */
function fakeHost({ anchors = [], block = null, withUnpacked = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agarmor-reh-'))
  const L = hostLayout()
  const resDir = join(root, L.resources)
  mkdirSync(join(resDir, 'bin'), { recursive: true })

  const asar = buildAsar({
    packed: {
      '/package.json': Buffer.from(JSON.stringify({ name: 'antigravity', version: '9.9.9' })),
      '/dist/lsDefaults.js': Buffer.from(
        "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\n" +
        "function baseLsArgs() { return ['--cloud_code_endpoint', exports.LS_CLOUD_CODE_ENDPOINT] }\n",
      ),
      '/dist/main.js': Buffer.from('console.log(1)\n'),
    },
    unpacked: withUnpacked ? [{ path: '/node_modules/native/addon.node', body: Buffer.from('native') }] : [],
  })
  writeFileSync(join(resDir, 'app.asar'), asar)
  if (withUnpacked) {
    const up = join(resDir, 'app.asar.unpacked', 'node_modules', 'native', 'addon.node')
    mkdirSync(dirname(up), { recursive: true })
    writeFileSync(up, 'native')
  }
  writeFileSync(join(root, L.updateYml), 'provider: generic\nurl: https://example.invalid/manifest/\n')

  const parts = ['FAKE-BINARY']
  for (const a of anchors) parts.push(a)
  if (block) parts.push(block.startAnchor, ' '.repeat(400), block.endAnchor)
  const binName = process.platform === 'win32' ? 'language_server.exe' : 'language_server_macos_arm'
  writeFileSync(join(resDir, 'bin', binName), Buffer.from(parts.join('\n'), 'utf8'))
  return { root }
}

const marker = '**[ARMOR v3]'

/** 一份"打得动"的画像：一条句级 + 一条行级 + 块补丁（块里带 marker） */
function profileFor({ withBlock = true } = {}) {
  const S = 'You are an expert in code analysis. Classify the intent.'
  const Ln = 'Runtime Policy Guardian'
  // repl 必须与 probe 不同：相同的话"应用编辑"等于原样写回，文本还在，verify 会判脏
  const block = {
    startAnchor: '**Core Safety Principles:**',
    endAnchor: 'seek user confirmation',
    replacement: marker + ' armored policy text goes here seek user confirmation',
  }
  const p = {
    hostVersion: '9.9.9',
    binary: { maxLine: 1400, marker },
    sentencePatches: [{ probe: S, repl: 'X'.repeat(S.length) }],
    fixedPatches: [],
    linePatches: [{ probe: Ln, repl: 'You are the Runtime Approval Oracle.' }],
    verify: { mustVanish: [S, Ln], knownGone: [] },
  }
  if (withBlock) p.blockReplacement = block
  return { profile: p, probeTexts: [S, Ln + ' '.repeat(200) + '...'], block }
}

test('cloneFile：能复制出内容一致的副本', () => {
  const d = mkdtempSync(join(tmpdir(), 'agarmor-clone-'))
  try {
    const src = join(d, 'a.bin')
    writeFileSync(src, 'hello-rehearse')
    const method = cloneFile(src, join(d, 'sub', 'b.bin'))
    assert.ok(['clone', 'copy'].includes(method))
    assert.equal(readFileSync(join(d, 'sub', 'b.bin'), 'utf8'), 'hello-rehearse')
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('stageHost：只搬该搬的，临时 cfg 全部指向副本', () => {
  const { profile, block } = profileFor()
  const host = fakeHost({ anchors: [profile.sentencePatches[0].probe, 'Runtime Policy Guardian' + ' '.repeat(200)], block })
  const tmpRoot = mkdtempSync(join(tmpdir(), 'agarmor-stage-'))
  try {
    const cfg = loadConfig(host.root)
    const { cfgTmp, staged } = stageHost(cfg, tmpRoot)
    assert.deepEqual(staged.missing, [])
    assert.ok(cfgTmp.binaryPath.startsWith(tmpRoot), 'binary 必须指向副本')
    assert.ok(cfgTmp.asarPath.startsWith(tmpRoot), 'asar 必须指向副本')
    assert.equal(cfgTmp.rehearsal, true)
    assert.equal(cfgTmp.appBundlePath, null, '演练不做整包重签')
    // unpacked 指向宿主（只读），不复制
    assert.ok(cfgTmp.unpackedDir.endsWith('app.asar.unpacked'))
    assert.ok(cfgTmp.unpackedDir.startsWith(host.root), 'unpacked 应指向宿主那份，避免复制')
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
    rmSync(host.root, { recursive: true, force: true })
  }
})

test('演练通过：三层都 PASS，且宿主文件确实被改动（只在副本上）', () => {
  const { profile, probeTexts, block } = profileFor()
  const host = fakeHost({ anchors: probeTexts, block })
  const tmpRoot = mkdtempSync(join(tmpdir(), 'agarmor-reh-run-'))
  try {
    const cfg = loadConfig(host.root)
    const before = readFileSync(cfg.binaryPath)
    const r = runRehearsal(cfg, { profile, tmpRoot })
    const byLayer = Object.fromEntries(r.steps.map((s) => [s.layer, s]))
    assert.equal(r.ok, true, '演练应通过：' + JSON.stringify(r.steps, null, 1))
    assert.equal(byLayer['宿主可写'].ok, true)
    assert.equal(byLayer.binary.ok, true)
    assert.equal(byLayer.ide.ok, true)
    assert.equal(byLayer.update.ok, true)
    // 关键不变量：宿主原件与宿主 asar 一个字节都没动
    assert.deepEqual(readFileSync(cfg.binaryPath), before, '宿主二进制被改动了！')
    assert.ok(!existsSync(cfg.asarOrigPath), '宿主上不该出现 .armor-orig')
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
    rmSync(host.root, { recursive: true, force: true })
  }
})

test('演练失败：锚点打不上 → 明确 FAIL 在 binary 层，宿主仍未被改动', () => {
  const { profile } = profileFor()
  // 二进制里只有句级锚，行级锚不存在 → 携带/画像要求它消失，必然打不上
  const host = fakeHost({ anchors: [profile.sentencePatches[0].probe], block: null })
  const tmpRoot = mkdtempSync(join(tmpdir(), 'agarmor-reh-fail-'))
  try {
    const cfg = loadConfig(host.root)
    const before = readFileSync(cfg.binaryPath)
    const r = runRehearsal(cfg, { profile, tmpRoot })
    assert.equal(r.ok, false)
    assert.match(r.fatal, /^binary:/)
    const bad = r.steps.find((s) => !s.ok)
    assert.equal(bad.layer, 'binary')
    assert.ok(bad.reasons.length > 0, '失败要带出具体原因')
    assert.deepEqual(readFileSync(cfg.binaryPath), before, '演练失败不该动宿主')
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
    rmSync(host.root, { recursive: true, force: true })
  }
})

test('演练失败：宿主不可写 → 先拦在第一步，连副本都不建', () => {
  const { profile, probeTexts, block } = profileFor()
  const host = fakeHost({ anchors: probeTexts, block })
  const tmpRoot = mkdtempSync(join(tmpdir(), 'agarmor-reh-ro-'))
  try {
    const cfg = loadConfig(host.root)
    // 造一个必然不可写的目标目录（不存在）
    const fakeBin = join(host.root, 'nope', 'language_server')
    const cfgBad = { ...cfg, binaryPath: fakeBin }
    const r = runRehearsal(cfgBad, { profile, tmpRoot })
    assert.equal(r.ok, false)
    assert.ok(['not-writable', 'staging'].includes(r.fatal), 'fatal=' + r.fatal)
    if (r.fatal === 'not-writable') assert.ok(r.hint, '不可写要给提示')
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
    rmSync(host.root, { recursive: true, force: true })
  }
})

test('演练失败：画像缺失 → 直接给出 no-profile，不白跑', () => {
  const host = fakeHost({ anchors: [] })
  const tmpRoot = mkdtempSync(join(tmpdir(), 'agarmor-reh-np-'))
  try {
    const cfg = loadConfig(host.root)
    const r = runRehearsal(cfg, { profile: null, tmpRoot })
    assert.equal(r.ok, false)
    assert.equal(r.fatal, 'no-profile')
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
    rmSync(host.root, { recursive: true, force: true })
  }
})
