// 平台层测试：Windows 上也能跑（所有平台细节都从参数注入，不靠 process.platform 分支）
//
// 这些用例守的是移植的核心不变量：
//   1) 宿主布局：win = 解包目录，mac = .app 包
//   2) mac 的 language_server 带架构后缀，必须探测而不是写死
//   3) 画像文件名按平台分家（否则拿 Windows 的尺寸去裁 mac 的衣服）
//   4) 系统代理在 mac 上从 scutil 读，Windows 从注册表读
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  hostLayout, looksLikeHost, findMacBinary, resolveBinaryRel, platformTag,
  matchProcess, parseScutilProxy, hostsPath, updaterPendingDirs, MAC_BUNDLE,
  parsePs, parseTasklistCsv, parseNetstatListening, parseLsofPids,
} from '../src/util/platform.mjs'
import { profileKey, plistVersion } from '../src/util/paths.mjs'
import { isMachO, verifySignature, resignBundle, signAdhoc, stripQuarantine, writableHint } from '../src/util/codesign.mjs'
import { plistFor, plistPath, LABEL } from '../src/util/autostart.mjs'
import { macSystemProxy, parseProxyUrl, resolveEgress } from '../src/layers/egress.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'agarmor-plat-'))

test('布局：macOS 是 .app 包，路径都在 Contents 下', () => {
  const L = hostLayout('darwin')
  assert.equal(L.kind, 'bundle')
  assert.equal(L.asar, 'Contents/Resources/app.asar')
  assert.equal(L.updateYml, 'Contents/Resources/app-update.yml')
  assert.equal(L.binDir, 'Contents/Resources/bin')
  assert.equal(L.executable, 'Contents/MacOS/Antigravity')
  assert.ok(L.roots.some((r) => r.includes('/Applications/' + MAC_BUNDLE)))
  assert.ok(L.appProcess.test('Antigravity'))
  assert.ok(L.lsProcess.test('language_server_macos_arm'))
})

test('布局：Windows 沿用解包目录，路径一个字都不许变', () => {
  const L = hostLayout('win32', { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', PROGRAMFILES: 'C:\\Program Files' })
  assert.equal(L.kind, 'dir')
  assert.equal(L.binary, 'resources/bin/language_server.exe')
  assert.equal(L.asar, 'resources/app.asar')
  assert.equal(L.executable, 'Antigravity.exe')
  assert.equal(L.roots[0], 'C:\\Users\\u\\AppData\\Local\\Programs\\antigravity')
  assert.equal(L.appProcess, 'Antigravity.exe')
  assert.equal(L.lsProcess, 'language_server.exe')
})

test('结构校验：两种布局都能被认出来，缺件就不认', () => {
  const d = tmp()
  try {
    mkdirSync(join(d, 'win', 'resources'), { recursive: true })
    writeFileSync(join(d, 'win', 'resources', 'app.asar'), 'x')
    assert.equal(looksLikeHost(join(d, 'win'), 'win32'), true)

    mkdirSync(join(d, 'mac', 'Contents', 'Resources'), { recursive: true })
    writeFileSync(join(d, 'mac', 'Contents', 'Resources', 'app.asar'), 'x')
    assert.equal(looksLikeHost(join(d, 'mac'), 'darwin'), true)
    // 跨平台不认：mac 布局不能被当成 Windows 安装
    assert.equal(looksLikeHost(join(d, 'mac'), 'win32'), false)

    mkdirSync(join(d, 'empty'), { recursive: true })
    assert.equal(looksLikeHost(join(d, 'empty'), 'darwin'), false)
    assert.equal(looksLikeHost(join(d, 'nope'), 'darwin'), false)
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('mac 二进制探测：按架构挑 language_server_macos_*，不写死文件名', () => {
  const root = tmp()
  try {
    const bin = join(root, 'Contents', 'Resources', 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'language_server_macos_arm'), 'arm')
    writeFileSync(join(bin, 'language_server_macos_x64'), 'x64')
    assert.equal(findMacBinary(root, 'arm64'), join(bin, 'language_server_macos_arm'))
    assert.equal(findMacBinary(root, 'x64'), join(bin, 'language_server_macos_x64'))
    // 名字里没有架构关键字时，至少也得挑一个存在的（不返回 null）
    assert.ok(findMacBinary(root, 'arm64'))
    assert.equal(resolveBinaryRel(root, 'darwin', 'arm64'), 'Contents/Resources/bin/language_server_macos_arm')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('mac 二进制探测：只有一份时不挑架构，Resources 深处也能找到', () => {
  const root = tmp()
  try {
    const deep = join(root, 'Contents', 'Resources', 'app', 'extensions', 'bin')
    mkdirSync(deep, { recursive: true })
    writeFileSync(join(deep, 'language_server_macos'), 'one')
    const got = findMacBinary(root, 'arm64')
    assert.ok(got && got.endsWith('language_server_macos'), '没找到唯一那份：' + got)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('mac 二进制探测：目录不存在返回 null，不猜路径', () => {
  assert.equal(findMacBinary('/definitely/not/here'), null)
  assert.equal(resolveBinaryRel('/definitely/not/here', 'darwin'), null)
  // Windows 侧永远是常量相对路径
  assert.equal(resolveBinaryRel('/whatever', 'win32'), 'resources/bin/language_server.exe')
})

test('平台标签与画像分家：mac 用 <version>-macos-<arch>', () => {
  assert.equal(platformTag('darwin', 'arm64'), 'macos-arm64')
  assert.equal(platformTag('darwin', 'x64'), 'macos-x64')
  assert.equal(platformTag('win32', 'x64'), 'windows')
  const cfg = { profileDir: join('/x', 'profiles', 'hosts') }
  assert.equal(profileKey(cfg, '2.36.0', 'win32'), '2.36.0')
  assert.equal(profileKey(cfg, '2.36.0', 'darwin', 'arm64'), '2.36.0-macos-arm64')
  assert.equal(profileKey(cfg, '2.36.0', 'darwin', 'x64'), '2.36.0-macos-x64')
})

test('进程匹配：字符串比 basename，正则两处都比', () => {
  const list = [
    { pid: 1, comm: '/Applications/Antigravity.app/Contents/MacOS/Antigravity', argv: '' },
    { pid: 2, comm: '/Applications/Antigravity.app/Contents/Resources/bin/language_server_macos_arm', argv: '' },
    { pid: 3, comm: 'node', argv: 'node scripts/x.mjs' },
  ]
  assert.deepEqual(matchProcess(/^Antigravity$/, list).map((p) => p.pid), [1])
  assert.deepEqual(matchProcess(/^language_server/, list).map((p) => p.pid), [2])
  assert.deepEqual(matchProcess('node', list).map((p) => p.pid), [3])
  assert.deepEqual(matchProcess('Antigravity.exe', list), [])
})

test('mac 系统代理：scutil 的 HTTPS/HTTP 两段，关着就是 null', () => {
  const https = ` <dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
}
`
  assert.equal(parseScutilProxy(https), 'http://127.0.0.1:7890')
  const http = '  HTTPEnable : 1\n  HTTPPort : 8888\n  HTTPProxy : proxy.local\n'
  assert.equal(parseScutilProxy(http), 'http://proxy.local:8888')
  assert.equal(parseScutilProxy('  HTTPEnable : 0\n  HTTPPort : 8888\n  HTTPProxy : p\n'), null)
  assert.equal(parseScutilProxy(''), null)
})

test('mac 系统代理接进 resolveEgress：配置 > 环境变量 > 系统 > 直连', () => {
  const fakeScutil = () => '  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n'
  assert.deepEqual(macSystemProxy({ run: fakeScutil }), { kind: 'http', url: 'http://127.0.0.1:7890' })

  const cfg = { divert: { proxy: '' } }
  const sys = resolveEgress(cfg, {}, { run: fakeScutil })
  // 在非 mac 平台上走注册表分支，这里只断言"不会炸且拿到一个 why"
  assert.ok(['system', 'fallback-direct'].includes(sys.why), 'why=' + sys.why)
  assert.equal(parseProxyUrl('socks5://127.0.0.1:1080'), null, 'socks 必须明确不支持')
})

test('hosts / 更新器 pending：按平台分家', () => {
  assert.equal(hostsPath('darwin'), '/etc/hosts')
  assert.equal(hostsPath('win32', { WINDIR: 'C:\\Windows' }), join('C:\\Windows', 'System32', 'drivers', 'etc', 'hosts'))
  const macDirs = updaterPendingDirs('darwin', {}, '/Users/u')
  // 分隔符跟着宿主平台变，所以断言按"段"比，不按字面路径比
  assert.ok(macDirs.every((d) => d.includes('Users') && d.includes('Library')), macDirs.join(' | '))
  assert.ok(macDirs.some((d) => d.includes('antigravity-updater')))
  const winDirs = updaterPendingDirs('win32', { LOCALAPPDATA: 'C:\\L' }, 'C:\\Users\\u')
  assert.ok(winDirs[0].includes('antigravity-updater'))
  assert.ok(winDirs[0].startsWith('C:\\L'))
})

test('Mach-O 魔数识别：补丁后要重签的前提判断', () => {
  const macho64LE = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0])
  const macho64BE = Buffer.from([0xfe, 0xed, 0xfa, 0xcf, 0, 0, 0, 0])
  const fat = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 0])
  const pe = Buffer.from('MZ\x90\x00')
  const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46])
  assert.equal(isMachO(macho64LE), true)
  assert.equal(isMachO(macho64BE), true)
  assert.equal(isMachO(fat), true)
  assert.equal(isMachO(pe), false)
  assert.equal(isMachO(elf), false)
  assert.equal(isMachO(Buffer.alloc(0)), false)
})

test('Info.plist 兜底取版本：asar 读不出来时靠它', () => {
  const root = tmp()
  try {
    mkdirSync(join(root, 'Contents'), { recursive: true })
    writeFileSync(join(root, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleShortVersionString</key>
  <string>2.36.0</string>
</dict></plist>`)
    assert.equal(plistVersion(root), '2.36.0')
    assert.equal(plistVersion(join(root, 'nowhere')), null)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('LaunchAgent：plist 内容齐、路径在 ~/Library/LaunchAgents', () => {
  const text = plistFor({ scriptPath: '/kit/start-proxy.sh', workdir: '/kit', logPath: '/kit/logs/autostart.log' })
  assert.ok(text.includes(`<string>${LABEL}</string>`))
  assert.ok(text.includes('/kit/start-proxy.sh'))
  assert.ok(text.includes('<key>RunAtLoad</key>'))
  assert.ok(text.includes('/kit/logs/autostart.log'))
  // launchd 的 PATH 里没有 Homebrew，必须自己钉进去（否则登录时找不到 node）
  assert.ok(text.includes('<key>PATH</key>'), '缺 PATH')
  assert.ok(text.includes('/opt/homebrew/bin'), '缺 Homebrew 路径')
  const p = plistPath('/Users/u')
  assert.equal(p.split(/[\\/]/).at(-1), LABEL + '.plist')
  assert.ok(p.split(/[\\/]/).includes('LaunchAgents'))
})

test('launchd 里没有 Homebrew PATH：node 目录要排在最前面', () => {
  const text = plistFor({ scriptPath: '/k/s.sh', workdir: '/k', logPath: '/k/l.log', nodeDir: '/Users/u/.nvm/versions/node/v22/bin' })
  const m = text.match(/<key>PATH<\/key>\s*<string>([^<]+)<\/string>/)
  assert.ok(m, '没有 PATH 段')
  assert.equal(m[1].split(':')[0], '/Users/u/.nvm/versions/node/v22/bin')
})

test('ps 解析：GUI 应用与带参数的命令行都要认得出执行体', () => {
  const sample = [
    '    1 /sbin/launchd',
    '  742 /Applications/Antigravity.app/Contents/MacOS/Antigravity',
    '  901 /Applications/Antigravity.app/Contents/Resources/bin/language_server_macos_arm --port=0',
    ' 1234 /opt/homebrew/bin/node bin/agarmor.mjs divert run --port=50100',
    '',
  ].join('\n')
  const list = parsePs(sample)
  assert.equal(list.length, 4)
  assert.equal(list[1].pid, 742)
  assert.equal(list[1].comm, '/Applications/Antigravity.app/Contents/MacOS/Antigravity')
  // 带参数时 comm 只取 argv[0]，否则进程名匹配会被参数污染
  assert.equal(list[2].comm, '/Applications/Antigravity.app/Contents/Resources/bin/language_server_macos_arm')
  assert.equal(list[3].comm, '/opt/homebrew/bin/node')
  assert.deepEqual(matchProcess(/^Antigravity$/, list).map((p) => p.pid), [742])
  assert.deepEqual(matchProcess(/^language_server/, list).map((p) => p.pid), [901])
})

test('tasklist CSV 解析：Windows 侧不能因为逗号/本地化表头炸掉', () => {
  const sample = '"Antigravity.exe","4321","Console","1","312,456 K"\r\n"language_server.exe","4322","Console","1","120,000 K"\r\n'
  const list = parseTasklistCsv(sample)
  assert.deepEqual(list.map((p) => p.pid), [4321, 4322])
  assert.equal(list[0].comm, 'Antigravity.exe')
})

test('netstat 解析：只认 LISTENING 且端口精确匹配', () => {
  const sample = [
    '  TCP    0.0.0.0:50100          0.0.0.0:0              LISTENING       901',
    '  TCP    127.0.0.1:50101        0.0.0.0:0              LISTENING       902',
    '  TCP    127.0.0.1:50100        127.0.0.1:61001        ESTABLISHED     903',
    '  TCP    [::]:50100             [::]:0                 LISTENING       904',
  ].join('\r\n')
  const hit = parseNetstatListening(sample, 50100)
  assert.equal(hit.listening, true)
  assert.deepEqual(hit.pids, [901, 904])
  assert.equal(parseNetstatListening(sample, 50999).listening, false)
  // 端口前缀相同不算命中（5010 与 50100 不能混）
  assert.equal(parseNetstatListening('  TCP  0.0.0.0:5010  0.0.0.0:0  LISTENING  7', 50100).listening, false)
})

test('lsof 解析：空输出 = 没人听', () => {
  assert.deepEqual(parseLsofPids('901\n'), [901])
  assert.deepEqual(parseLsofPids(''), [])
  assert.deepEqual(parseLsofPids('\n'), [])
})

test('非 macOS 上签名相关一律 no-op（不许在 Windows/Linux 上尝试 codesign）', () => {
  if (process.platform === 'darwin') return
  // verifySignature / resignBundle / signAdhoc / stripQuarantine 都该"跳过"，不是"失败"
  assert.equal(verifySignature('/nope').skipped, 'not-macos')
  assert.equal(resignBundle('/nope').skipped, 'not-macos')
  assert.equal(signAdhoc('/nope').skipped, 'not-macos')
  assert.equal(stripQuarantine('/nope').skipped, true)
  // doctor 用的可写探测：非 mac 直接放行，不碰文件系统
  assert.equal(writableHint('/nope').ok, true)
})
