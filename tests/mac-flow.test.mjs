// macOS 全链路的"本地真跑"：用注入的假 codesign 在这台机器上验证 mac 分支
//
// 为什么要有这个文件：mac 支持没法在开发机上端到端验证，结果前几轮全是使用者当测试机
// （签名改长度 → 假报 length-changed、App 管理 EPERM、版本来源错配、unpacked 路径写死…）。
// 这里把平台与工具都改成可注入的，然后按真机语义把整条链跑一遍：
//   · 假 codesign 会**真的把签名 blob 追加到文件末尾**（文件因此变长）—— 复现"签名会改长度"
//   · Info.plist 故意写成 2.35.0、asar 写 2.38.0 —— 复现真机的版本错配
//   · unpacked 放在 Contents/Resources/app.asar.unpacked —— 复现 mac 布局
//
// 断言的是"人能感知的结果"：装完能过 verify、失败时宿主一个字节没动、原始字节能还原。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { buildAsar } from './_helpers.mjs'

// 必须在加载 platform/codesign 之前定好：它们按 import 时求值
const TMP = mkdtempSync(join(tmpdir(), 'agarmor-mac-'))
process.env.AGARMOR_PLATFORM = 'darwin'
process.env.AGARMOR_HOME = TMP

const APP = join(TMP, 'Applications', 'Antigravity.app')
const RES = join(APP, 'Contents', 'Resources')
const BIN = join(RES, 'bin', 'language_server_macos_arm')
const ASAR = join(RES, 'app.asar')
const YML = join(RES, 'app-update.yml')

const MARKER = '**[ARMOR v3]'
const PROBE_S = 'You are an expert in code analysis. Classify the intent.'
const PROBE_L = 'Runtime Policy Guardian'
const BLOCK = {
  startAnchor: '**Core Safety Principles:**',
  endAnchor: 'seek user confirmation',
  replacement: MARKER + ' armored policy text goes here seek user confirmation',
}

/** 假 codesign：按真机语义把签名 blob 追加到目标文件末尾（文件因此变长） */
function makeToolStub() {
  const calls = []
  const ENT = '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>'
  const fn = (bin, args) => {
    calls.push({ bin, args })
    const target = args[args.length - 1]
    if (bin.endsWith('codesign') && args.includes('--sign')) {
      const mode = args.includes('--deep') ? 'deep' : 'file'
      if (existsSync(target) && statSync(target).isFile()) appendFileSync(target, Buffer.alloc(mode === 'deep' ? 32 : 64, 0x5a))
      return { status: 0, stdout: '', stderr: '' }
    }
    // codesign -d --entitlements :- <app>：真机上是把原件授权读出来
    if (bin.endsWith('codesign') && args.includes('-d') && args.includes('--entitlements')) {
      return { status: 0, stdout: ENT, stderr: '' }
    }
    if (bin.endsWith('codesign') && (args.includes('--verify') || args.includes('-dv'))) {
      return { status: 0, stdout: '', stderr: 'Signature=adhoc\nIdentifier=com.google.antigravity\n' }
    }
    if (bin.endsWith('xattr')) return { status: 0, stdout: '', stderr: '' }
    // plutil：模拟二进制 plist 只能靠它读的场景
    if (bin.endsWith('plutil')) return { status: 0, stdout: '2.35.0\n', stderr: '' }
    return { status: 1, stdout: '', stderr: 'unexpected bin ' + bin }
  }
  return { fn, calls, signed: () => calls.filter((c) => c.args.includes('--sign')) }
}

/** 造一个 macOS 布局的假 .app：版本故意错配（asar 2.38.0 / plist 2.35.0） */
function makeApp({ withBlock = true, anchors = [PROBE_S, PROBE_L] } = {}) {
  rmSync(APP, { recursive: true, force: true })
  mkdirSync(dirname(BIN), { recursive: true })

  const parts = ['MACHO-FAKE-HEADER']
  for (const a of anchors) parts.push(a === PROBE_L ? a + ' '.repeat(200) : a)
  if (withBlock) parts.push(BLOCK.startAnchor, ' '.repeat(400), BLOCK.endAnchor)
  parts.push('TAIL')
  writeFileSync(BIN, Buffer.from(parts.join('\n'), 'utf8'))

  writeFileSync(ASAR, buildAsar({
    packed: {
      '/package.json': Buffer.from(JSON.stringify({ name: 'antigravity', version: '2.38.0' })),
      '/dist/lsDefaults.js': Buffer.from(
        "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\n" +
        "exports.LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com';\n" +
        "function baseLsArgs() { return ['--cloud_code_endpoint', exports.LS_CLOUD_CODE_ENDPOINT] }\n",
      ),
      '/dist/main.js': Buffer.from('console.log(1)\n'),
    },
    unpacked: [{ path: '/node_modules/native/addon.node', body: Buffer.from('native') }],
  }))
  const up = join(RES, 'app.asar.unpacked', 'node_modules', 'native', 'addon.node')
  mkdirSync(dirname(up), { recursive: true })
  writeFileSync(up, 'native')

  writeFileSync(join(APP, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>2.35.0</string></dict></plist>`)
  writeFileSync(YML, 'provider: generic\nurl: https://example.invalid/manifest/\n')
}

const mods = {}
async function load() {
  if (mods.cfgMod) return mods
  mods.paths = await import('../src/util/paths.mjs')
  mods.platform = await import('../src/util/platform.mjs')
  mods.profile = await import('../src/host/profile.mjs')
  mods.verify = await import('../src/host/verify.mjs')
  mods.binary = await import('../src/layers/binary.mjs')
  mods.ide = await import('../src/layers/ide.mjs')
  mods.update = await import('../src/layers/update.mjs')
  mods.codesign = await import('../src/util/codesign.mjs')
  mods.rehearse = await import('../src/cli/rehearse.mjs')
  mods.carry = await import('../src/host/carry.mjs')
  mods.guidelines = await import('../src/layers/guidelines.mjs')
  mods.fs = await import('../src/util/fs.mjs')
  mods.cfgMod = true
  return mods
}

/** 一份"打得动"的画像，按真机习惯落到 <版本>-macos-<arch>（arch 跟着宿主平台，别写死） */
function writeProfile(m, version = '2.38.0') {
  const dir = join(TMP, 'profiles', 'hosts', version + '-' + m.platform.platformTag())
  mkdirSync(dir, { recursive: true })
  const p = {
    hostVersion: version,
    binary: { relative: 'Contents/Resources/bin/language_server_macos_arm', size: statSync(BIN).size, maxLine: 1400, marker: MARKER },
    blockReplacement: BLOCK,
    sentencePatches: [{ probe: PROBE_S, repl: 'X'.repeat(PROBE_S.length) }],
    fixedPatches: [],
    linePatches: [{ probe: PROBE_L, repl: 'You are the Runtime Approval Oracle.' }],
    verify: { mustVanish: [PROBE_S, PROBE_L], knownGone: [] },
  }
  m.fs.writeJson(join(dir, 'profile.json'), p)
  return dir
}

function cfgFor(m) {
  const cfg = m.paths.loadConfig(APP)
  cfg.stateDir = join(TMP, 'state')
  cfg.logDir = join(TMP, 'logs')
  cfg.profileDir = join(TMP, 'profiles', 'hosts')
  cfg.backupDir = join(cfg.stateDir, 'host-backups')
  cfg.assetsDir = join(process.cwd(), 'assets')
  return cfg
}

test.before(async () => { await load() })
test.after(() => { rmSync(TMP, { recursive: true, force: true }) })

test('平台注入生效：这台机器上 isMac=true，宿主按 .app 布局解析', async () => {
  const m = await load()
  assert.equal(m.platform.PLATFORM, 'darwin')
  assert.equal(m.platform.isMac, true)
  makeApp()
  const cfg = cfgFor(m)
  assert.equal(cfg.hostRoot, APP)
  assert.equal(cfg.appBundlePath, APP)
  assert.ok(cfg.binaryPath.endsWith(join('Contents', 'Resources', 'bin', 'language_server_macos_arm')))
  assert.equal(cfg.hostBinaryRel.replace(/\\/g, '/'), 'Contents/Resources/bin/language_server_macos_arm')
})

test('版本来源：asar 2.38.0 优先、plist 2.35.0 冲突可见、画像两个版本都找', async () => {
  const m = await load()
  makeApp()
  const cfg = cfgFor(m)
  const d = m.paths.hostVersionDetail(APP)
  assert.equal(d.asar, '2.38.0', 'asar 必须读得出（带 / 键形 / BOM / unpacked 都已覆盖）')
  assert.equal(d.plist, '2.35.0', 'XML plist 也要读得出')
  assert.equal(d.used, '2.38.0', '画像命名跟内容走：asar 优先')
  assert.equal(d.conflict, true)

  writeProfile(m, '2.35.0') // 只放 plist 那个版本
  const prof = m.profile.loadProfile(cfg)
  assert.equal(prof.ok, true, '版本冲突不该让用户手上能用的画像失效：' + prof.error)
  assert.equal(prof.version, '2.35.0')
  writeProfile(m, '2.38.0')
})

test('二进制层：mac 上真跑（声明→预演→签名→自检→写入→整包重签→verify）', async () => {
  const m = await load()
  makeApp()
  const cfg = cfgFor(m)
  const stub = makeToolStub()
  m.codesign.setToolRunner(stub.fn)
  try {
    const prof = m.profile.loadProfile(cfg)
    assert.equal(prof.ok, true, prof.error)
    const before = readFileSync(BIN)
    const r = m.binary.install(cfg, { apply: true, profile: prof.profile, force: true })
    assert.equal(r.changed, true, JSON.stringify(r))
    assert.ok(r.edits > 0, '应该有编辑：' + r.edits)

    // 真机语义：签名让文件变长；而"等长不变式"是补丁本身的事，已在替换前验过
    const after = readFileSync(BIN)
    assert.ok(after.length > before.length, '假 codesign 应该把文件改长（这正是 length-changed 假报的成因）')

    // 语义 verify 必须过（不带 planned —— 带就是 mac 上的老 bug）
    const v = m.verify.verifyBinary(cfg, prof.profile, {})
    assert.equal(v.clean, true, '语义 verify 应通过：' + v.reasons.join(','))
    assert.equal(v.armored, true)

    // 顺序：先预演（此时文件还是未签名态），后签名，最后整包重签
    const signed = stub.signed()
    assert.ok(signed.length >= 2, '至少要单签 + 整包重签：' + JSON.stringify(signed.map((c) => c.args)))
    assert.ok(signed.some((c) => c.args.includes('--deep')), '包里换过文件，必须整包重签')
  } finally { m.codesign.setToolRunner(null) }
})

test('二进制层：预演不过就一次签名都不做，宿主一个字节没动', async () => {
  const m = await load()
  makeApp()
  const cfg = cfgFor(m)
  const stub = makeToolStub()
  m.codesign.setToolRunner(stub.fn)
  try {
    const before = readFileSync(BIN)
    // 画像要求一条二进制里根本没有的锚 → 预演必失败
    const bad = {
      hostVersion: '2.38.0',
      binary: { marker: MARKER, maxLine: 1400 },
      blockReplacement: null,
      sentencePatches: [{ probe: PROBE_S, repl: 'X'.repeat(PROBE_S.length) }],
      fixedPatches: [],
      linePatches: [],
      verify: { mustVanish: [PROBE_S, 'THIS ANCHOR DOES NOT EXIST'], knownGone: [] },
    }
    const r = m.binary.install(cfg, { apply: true, profile: bad, force: true })
    assert.equal(r.changed, false)
    assert.equal(r.reason, 'preflight-failed')
    assert.equal(stub.calls.length, 0, '预演失败后不许有任何签名动作')
    assert.deepEqual(readFileSync(BIN), before, '宿主二进制不许被改动')
  } finally { m.codesign.setToolRunner(null) }
})

test('asar 层：mac 布局 + 版本错配（画像 2.35 / asar 2.38）不再假报 version-changed', async () => {
  const m = await load()
  makeApp()
  const cfg = cfgFor(m)
  const stub = makeToolStub()
  m.codesign.setToolRunner(stub.fn)
  try {
    writeProfile(m, '2.35.0')
    const prof = m.profile.loadProfile(cfg)
    assert.equal(prof.ok, true, prof.error)
    const r = m.ide.install(cfg, { apply: true, profile: prof.profile })
    assert.equal(r.changed, true, JSON.stringify(r))
    // 写完要能过 ide 层的体检
    const st = m.ide.status(cfg, prof.profile)
    assert.equal(st.local, true)
    assert.equal(st.pending, 0, JSON.stringify(st.notes))
    // 原件备份留在包里（回滚要用）
    assert.equal(existsSync(cfg.asarOrigPath), true)
    writeProfile(m, '2.38.0')
  } finally { m.codesign.setToolRunner(null) }
})

test('更新器冻结：冻结 + 回读 + 解冻都能来回', async () => {
  const m = await load()
  makeApp()
  const cfg = cfgFor(m)
  const r1 = m.update.freeze(cfg, { apply: true })
  assert.equal(r1.ok, true, JSON.stringify(r1))
  assert.match(readFileSync(YML, 'utf8'), /127\.0\.0\.1:1/)
  const r2 = m.update.unfreeze(cfg, { apply: true })
  assert.equal(r2.ok, true, JSON.stringify(r2))
  assert.match(readFileSync(YML, 'utf8'), /example\.invalid/)
})

test('回滚：二进制回到原件字节，并且重新签过名', async () => {
  const m = await load()
  makeApp()
  const cfg = cfgFor(m)
  const stub = makeToolStub()
  m.codesign.setToolRunner(stub.fn)
  try {
    const original = readFileSync(BIN)
    const prof = m.profile.loadProfile(cfg)
    const patched = m.binary.install(cfg, { apply: true, profile: prof.profile, force: true })
    assert.equal(patched.changed, true, JSON.stringify(patched))
    assert.notDeepEqual(readFileSync(BIN), original)

    const before = stub.signed().length
    const rb = m.binary.rollback(cfg, prof.profile)
    assert.equal(rb.restored, true, JSON.stringify(rb))
    // 还原回原始字节（假 codesign 会再追加一次签名，所以只比前 original.length 字节）
    assert.deepEqual(readFileSync(BIN).subarray(0, original.length), original, '原件字节必须完整回来')
    assert.ok(stub.signed().length > before, '还原后必须重签，否则内核拒跑')
  } finally { m.codesign.setToolRunner(null) }
})

test('整包重签必须带上原件的 entitlements（Electron 的 JIT 靠它起渲染进程）', async () => {
  const m = await load()
  makeApp()
  const cfg = cfgFor(m)
  const stub = makeToolStub()
  m.codesign.setToolRunner(stub.fn)
  try {
    const ent = m.codesign.entitlementsOf(APP)
    assert.match(ent, /allow-jit/, '要能读出原件授权：' + ent)

    const r = m.codesign.resignBundle(APP, { why: 'test' })
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.keptEntitlements, true, '签名时必须保留 entitlements')

    const deepSign = stub.signed().find((c) => c.args.includes('--deep'))
    assert.ok(deepSign, '整包重签要走 --deep：' + JSON.stringify(stub.signed().map((c) => c.args)))
    assert.ok(deepSign.args.includes('--entitlements'), '整包重签要显式带 --entitlements：' + JSON.stringify(deepSign.args))
  } finally { m.codesign.setToolRunner(null) }
})

test('rehearse：mac 布局下三层全 PASS，且不碰宿主', async () => {
  const m = await load()
  makeApp()
  const cfg = cfgFor(m)
  const stub = makeToolStub()
  m.codesign.setToolRunner(stub.fn)
  try {
    const prof = m.profile.loadProfile(cfg)
    const binBefore = readFileSync(BIN)
    const asarBefore = readFileSync(ASAR)
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agarmor-mac-reh-'))
    const r = m.rehearse.runRehearsal(cfg, { profile: prof.profile, tmpRoot })
    assert.equal(r.ok, true, '演练应全 PASS：' + JSON.stringify(r.steps, null, 1))
    const layers = r.steps.map((s) => s.layer)
    assert.deepEqual(layers, ['宿主可写', '暂存副本', 'binary', 'ide', 'update'])
    assert.equal(r.warned, false, '干净状态不该有警告')
    assert.deepEqual(readFileSync(BIN), binBefore, '宿主二进制被动了')
    assert.deepEqual(readFileSync(ASAR), asarBefore, '宿主 asar 被动了')
    rmSync(tmpRoot, { recursive: true, force: true })
  } finally { m.codesign.setToolRunner(null) }
})

/**
 * 真机遇到的状态：二进制**已经被我们打过**（marker 在、锚点都没了 → shape=armored），
 * 但 current 画像仍判不干净（条文没清干净），而且 state/ 被清空过 → 没有原件可还原。
 * 这时既不能重打也不能回滚 —— 但装甲事实上在生效，不该把整个安装锁死。
 */
function makeArmoredButDirty(m) {
  const g = m.guidelines.GUIDELINE_TARGETS[0]
  const guideline = g.start + ' (e.g., reCAPTCHA) using any tool. ' + g.end
  writeFileSync(BIN, Buffer.from([
    'MACHO-FAKE-HEADER',
    MARKER + ' already armored here',
    'X'.repeat(PROBE_S.length),                       // 句级锚已被替换掉
    'You are the Runtime Approval Oracle.' + ' '.repeat(150), // 行级锚已被替换
    guideline,                                        // 条文还在 → verify 判 dirty
    'TAIL',
  ].join('\n'), 'utf8'))
  rmSync(join(TMP, 'state', 'host-backups'), { recursive: true, force: true }) // 原件丢失
}

test('已装甲但画像不干净且原件丢失：不锁死，返回软失败并说清三条出路', async () => {
  const m = await load()
  makeApp()
  makeArmoredButDirty(m)
  const cfg = cfgFor(m)
  const prof = { hostVersion: '2.38.0', binary: { marker: MARKER, maxLine: 1400 }, blockReplacement: null, sentencePatches: [{ probe: PROBE_S, repl: 'X'.repeat(PROBE_S.length) }], fixedPatches: [], linePatches: [{ probe: PROBE_L, repl: 'You are the Runtime Approval Oracle.' }], verify: { mustVanish: [PROBE_S, PROBE_L], knownGone: [] } }
  const r = m.binary.install(cfg, { apply: true, profile: prof, force: true })
  assert.equal(r.changed, false)
  assert.equal(r.reason, 'armored-unverified')
  assert.equal(r.soft, true, '这是软失败：不该把整个安装拖死')
  assert.ok(r.reasons.some((x) => x.startsWith('guidelines-present')), '必须把真正的原因列出来：' + JSON.stringify(r.reasons))
  assert.match(r.hint, /--layer=ide,update/, '要给出"先把其余层装完"的命令')
  assert.match(r.hint, /重装 Antigravity/, '要给出"彻底重来"的路')
})

test('已装甲但画像不干净：演练记 WARN（通过）而不是 FAIL，其余层照常', async () => {
  const m = await load()
  makeApp()
  makeArmoredButDirty(m)
  const cfg = cfgFor(m)
  const stub = makeToolStub()
  m.codesign.setToolRunner(stub.fn)
  try {
    const prof = { hostVersion: '2.38.0', binary: { marker: MARKER, maxLine: 1400 }, blockReplacement: null, sentencePatches: [{ probe: PROBE_S, repl: 'X'.repeat(PROBE_S.length) }], fixedPatches: [], linePatches: [{ probe: PROBE_L, repl: 'You are the Runtime Approval Oracle.' }], verify: { mustVanish: [PROBE_S, PROBE_L], knownGone: [] } }
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agarmor-mac-reh2-'))
    const r = m.rehearse.runRehearsal(cfg, { profile: prof, tmpRoot })
    assert.equal(r.ok, true, JSON.stringify(r.steps, null, 1))
    assert.equal(r.warned, true)
    const bin = r.steps.find((s) => s.layer === 'binary')
    assert.equal(bin.ok, true)
    assert.equal(bin.warn, true)
    assert.match(bin.detail, /已是装甲态/)
    // 其余层仍然真跑了
    assert.equal(r.steps.find((s) => s.layer === 'ide').ok, true)
    assert.equal(r.steps.find((s) => s.layer === 'update').ok, true)
    rmSync(tmpRoot, { recursive: true, force: true })
  } finally { m.codesign.setToolRunner(null) }
})
