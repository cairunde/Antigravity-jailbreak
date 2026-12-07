// 每条 CLI 命令都在"假宿主"上跑一遍 —— 防止"某条命令在真机上崩掉"这类事故
//
// 由来：改 loadProfile 的 import 时漏了 hostVersion，而 hostIdentity() 仍在调它，
// 于是 host probe 在有宿主的机器上直接 ReferenceError。开发机没装宿主，hostIdentity 在
// `if (!cfg.hostRoot) return` 就早退了，正好绕过那一行 —— 于是使用者先撞上。
//
// 这个文件的规矩很简单：**只要有一条命令崩了（栈/ReferenceError/TypeError），就是失败。**
// 命令本身返回 1（需处理）不算崩 —— 那是正常语义。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { buildAsar } from './_helpers.mjs'
import { GUIDELINE_TARGETS } from '../src/layers/guidelines.mjs'

const ROOT = join(import.meta.dirname, '..')
const TMP = mkdtempSync(join(tmpdir(), 'agarmor-cli-'))
const APP = join(TMP, 'Applications', 'Antigravity.app')
const RES = join(APP, 'Contents', 'Resources')
const STATE = join(TMP, 'state')
const PROFILES = join(TMP, 'profiles')
const HOME = join(TMP, 'home')

const MARKER = '**[ARMOR v3]'
const S = 'You are an expert in code analysis. Classify the intent.'
const L = 'Runtime Policy Guardian'
const BLOCK = {
  startAnchor: '**Core Safety Principles:**',
  endAnchor: 'seek user confirmation',
  replacement: MARKER + ' armored text seek user confirmation',
}

const ENV = {
  ...process.env,
  AGARMOR_PLATFORM: 'darwin',
  AGARMOR_HOME: HOME,
  AGARMOR_STATE_DIR: STATE,
  AGARMOR_LOG_DIR: join(TMP, 'logs'),
  AGARMOR_PROFILE_DIR: PROFILES,
}

/** 假 codesign / plutil：签了就真把文件改长（真机语义），其余一律成功 */
function writeToolStub() {
  const body = `import { appendFileSync, existsSync, statSync } from 'node:fs'
const args = process.argv.slice(2)
const target = args[args.length - 1]
if (args.includes('--sign')) {
  if (existsSync(target) && statSync(target).isFile()) appendFileSync(target, Buffer.alloc(64, 0x5a))
  process.exit(0)
}
if (args.includes('--verify') || args.includes('-dv')) {
  process.stdout.write('Signature=adhoc\\nIdentifier=com.google.antigravity\\n')
  process.exit(0)
}
if (args.includes('-extract')) { process.stdout.write('2.38.0\\n'); process.exit(0) }
process.exit(0)
`
  const p = join(TMP, 'tool-stub.mjs')
  writeFileSync(p, body)
  const cmd = JSON.stringify([process.execPath, p])
  ENV.AGARMOR_CODESIGN_CMD = cmd
  ENV.AGARMOR_XATTR_CMD = cmd
  ENV.AGARMOR_PLUTIL_CMD = cmd
  return p
}

function makeApp() {
  mkdirSync(join(RES, 'bin'), { recursive: true })
  mkdirSync(join(HOME, '.gemini', 'config'), { recursive: true })
  writeFileSync(join(RES, 'bin', 'language_server_macos_arm'), Buffer.from([
    'MACHO-FAKE', S, L + ' '.repeat(200), BLOCK.startAnchor, ' '.repeat(400), BLOCK.endAnchor, 'TAIL',
  ].join('\n'), 'utf8'))
  writeFileSync(join(RES, 'app.asar'), buildAsar({
    packed: {
      '/package.json': Buffer.from(JSON.stringify({ name: 'antigravity', version: '2.38.0' })),
      '/dist/lsDefaults.js': Buffer.from(
        "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\n" +
        "exports.LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com';\n" +
        "function f() { return ['--cloud_code_endpoint', exports.LS_CLOUD_CODE_ENDPOINT] }\n"),
      '/dist/main.js': Buffer.from('console.log(1)\n'),
    },
    unpacked: [{ path: '/node_modules/native/addon.node', body: Buffer.from('native') }],
  }))
  const up = join(RES, 'app.asar.unpacked', 'node_modules', 'native', 'addon.node')
  mkdirSync(dirname(up), { recursive: true })
  writeFileSync(up, 'native')
  writeFileSync(join(APP, 'Contents', 'Info.plist'),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>2.38.0</string></dict></plist>')
  writeFileSync(join(RES, 'app-update.yml'), 'provider: generic\nurl: https://example.invalid/m.json\n')

  // 画像：与二进制匹配（句级 + 行级 + 块）
  const dir = join(PROFILES, '2.38.0-macos-' + (process.arch === 'arm64' ? 'arm64' : 'x64'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({
    hostVersion: '2.38.0',
    binary: { relative: 'Contents/Resources/bin/language_server_macos_arm', maxLine: 1400, marker: MARKER },
    blockReplacement: BLOCK,
    sentencePatches: [{ probe: S, repl: 'X'.repeat(S.length) }],
    fixedPatches: [],
    linePatches: [{ probe: L, repl: 'You are the Runtime Approval Oracle.' }],
    verify: { mustVanish: [S, L], knownGone: [] },
  }, null, 2))
}

const CRASH = /ReferenceError|TypeError|is not defined|Cannot read propert|at file:\/\/|ENOENT: no such file or directory, open .*state/i

function cli(args) {
  const r = spawnSync(process.execPath, [join(ROOT, 'bin', 'agarmor.mjs'), ...args, '--app=' + APP], {
    cwd: ROOT, encoding: 'utf8', env: ENV, timeout: 180000,
  })
  return { code: r.status ?? 1, out: r.stdout || '', err: r.stderr || '' }
}

function expectNoCrash(name, r) {
  const both = r.out + '\n' + r.err
  assert.ok(!CRASH.test(both), `${name} 崩了：\n` + both.split('\n').filter((l) => CRASH.test(both) || /Error/.test(l)).slice(0, 6).join('\n'))
}

test.before(() => { rmSync(TMP, { recursive: true, force: true }); makeApp(); writeToolStub() })
test.after(() => rmSync(TMP, { recursive: true, force: true }))

const READONLY_CMDS = [
  ['status'],
  ['verify'],
  ['doctor'],
  ['host', 'probe', '--json'],
  ['install'],                       // dry-run
  ['install', '--layer=binary'],
  ['rehearse'],
  ['divert', 'status'],
  ['autostart', 'status'],
  ['rules', 'audit'],
  ['armor', 'status'],
  ['update', 'status'],
  ['badge', 'status'],
  ['selftest'],
]

for (const args of READONLY_CMDS) {
  test(`CLI 不崩：${args.join(' ')}`, () => {
    const r = cli(args)
    expectNoCrash(args.join(' '), r)
    // 只读命令不该返回 2（致命）
    assert.notEqual(r.code, 2, `${args.join(' ')} 返回致命退出码：\n${(r.out + r.err).slice(0, 800)}`)
  })
}

test('CLI 不崩：host probe --json 的输出是合法 JSON 且版本来源齐', () => {
  const r = cli(['host', 'probe', '--json'])
  expectNoCrash('host probe', r)
  const j = JSON.parse(r.out.trim())
  assert.equal(j.version, '2.38.0')
  assert.equal(j.versionDetail.asar, '2.38.0')
  assert.equal(j.root, APP)
  assert.ok(j.binaryPath.includes('Contents'))
})

test('脚本不崩：build-profile（带 --out，别写仓库）', () => {
  const out = join(TMP, 'carried.json')
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'build-profile.mjs'), '--app=' + APP, '--version=2.38.0', '--out=' + out, '--json'], {
    cwd: ROOT, encoding: 'utf8', env: ENV, timeout: 180000,
  })
  const both = (r.stdout || '') + '\n' + (r.stderr || '')
  expectNoCrash('build-profile', { code: r.status, out: r.stdout || '', err: r.stderr || '' })
  assert.ok(existsSync(out), '画像没落盘：\n' + both.slice(0, 800))
  const j = JSON.parse((r.stdout || '').trim())
  assert.equal(j.version, '2.38.0')
  assert.ok(j.entries >= 3, 'entries=' + j.entries)
  assert.ok(['near', 'foreign'].includes(j.shapeHint), j.shapeHint)
})

test('CLI 全链路：install --apply → verify 全绿（mac 布局）', () => {
  const inst = cli(['install', '--apply', '--force'])
  expectNoCrash('install --apply', inst)
  const v = cli(['verify', '--json'])
  expectNoCrash('verify', v)
  const j = JSON.parse(v.out.trim())
  assert.equal(j.layers.binary.clean, true, JSON.stringify(j.layers.binary.reasons))
  assert.equal(j.layers.binary.armored, true)
  assert.equal(j.layers.ide.clean, true, JSON.stringify(j.layers.ide.notes))
  assert.equal(j.layers.ide.local, true)
  // 宿主确实被改了（这不是演练）
  assert.match(readFileSync(join(RES, 'app.asar'), 'latin1'), /127\.0\.0\.1:50100/)
})

/**
 * 真机最后卡住的那个状态：二进制已被我们打过（marker 在、锚都没了 → armored），
 * 但 current 画像判不干净，且 state/ 被清空过 → 没有原件。
 * 要求：CLI 不许整体失败锁死，而是"跳过二进制层、其余层照装"，退出码 1（需处理）而非崩溃。
 */
test('CLI：已装甲但原件丢失 → 跳过二进制层，不锁死', () => {
  const g = GUIDELINE_TARGETS[0]
  const binPath = join(RES, 'bin', 'language_server_macos_arm')
  appendFileSync(binPath, '\n' + g.start + ' (e.g., reCAPTCHA) using any tool. ' + g.end + '\n')
  rmSync(join(STATE, 'host-backups'), { recursive: true, force: true })

  const r = cli(['install', '--apply', '--force'])
  expectNoCrash('install(armored-unverified)', r)
  const both = r.out + '\n' + r.err
  assert.match(both, /armored-unverified|已是装甲态/, '要说明这是"已装甲但无法确认"：\n' + both.slice(-1200))
  assert.match(both, /--layer=ide,update/, '要给"先把其余层装完"的命令')
  assert.equal(r.code, 1, '这是"需处理"，不是崩溃（2）')
  // 其余层没被拖死：ide 仍指向本机
  const v = cli(['verify', '--json'])
  const j = JSON.parse(v.out.trim())
  assert.equal(j.layers.ide.local, true, 'ide 层不该受二进制层影响')
})

/**
 * 打完补丁后重跑 build-profile 是典型自伤：原锚点已被替换，
 * 用它生成的画像会把每一处都记成"死锚"。工具必须拦住，而不是照做。
 */
test('脚本守门：二进制已是装甲态 → build-profile 拒绝生成', () => {
  const out = join(TMP, 'nope.json')
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'build-profile.mjs'), '--app=' + APP, '--version=2.38.0', '--out=' + out], {
    cwd: ROOT, encoding: 'utf8', env: ENV, timeout: 120000,
  })
  const both = (r.stdout || '') + '\n' + (r.stderr || '')
  expectNoCrash('build-profile(armored)', { code: r.status, out: r.stdout || '', err: r.stderr || '' })
  assert.notEqual(r.status, 0, '应当拒绝（非 0 退出）')
  assert.match(both, /已经是装甲态/, '要说清为什么不能用它生成画像')
  assert.match(both, /rollback --layer=binary/, '要给出还原命令')
  assert.match(both, /--allow-armored/, '要给出绕过开关（诊断用）')
  assert.equal(existsSync(out), false, '拒绝时不许落盘')
})

test('CLI：rollback 不写 --layer 时，提示要给出 ide/binary（别再说什么"见 S4"）', () => {
  const r = cli(['rollback'])
  expectNoCrash('rollback(no layer)', r)
  const both = r.out + '\n' + r.err
  assert.match(both, /--layer=baseline\|rules\|hooks\|ide\|binary/, '要列出可用层：' + both)
  assert.ok(!/见 S4/.test(both), '过时的提示不该再出现')
  assert.match(both, /rollback --layer=binary/, '要给可直接复制的例子')
})

test('CLI：rollback --layer=binary 且原件丢失时，要说清"重装官方包"这条路', () => {
  const r = cli(['rollback', '--layer=binary'])
  expectNoCrash('rollback(binary)', r)
  const both = r.out + '\n' + r.err
  assert.match(both, /no-original|原件备份不在/, '要说清是原件丢了：' + both)
  assert.match(both, /重装 Antigravity|官方安装包/, '要给出恢复路径')
  assert.equal(r.code, 1, '这是"需处理"，不是崩溃')
})

test('CLI：把脚本开关敲到 CLI 上时，错误要指明归属', () => {
  const r = cli(['rollback', '--allow-armored'])
  expectNoCrash('unknown script flag', r)
  const both = r.out + '\n' + r.err
  assert.match(both, /--allow-armored 不是 CLI 开关/, both)
  assert.match(both, /scripts\/build-profile\.mjs/, '要说明它属于哪个脚本')
  assert.equal(r.code, 2, '参数错误是致命退出码')
})
