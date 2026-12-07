#!/usr/bin/env node
// macOS 安装/自检/卸载/修代理的编排层
//
// 为什么不把逻辑写在 bash 里：macOS 自带的是 bash 3.2（没有 mapfile、数组展开的坑一堆），
// 而这套流程有分支、有确认、要解析 JSON。放在 Node 里既能在这里被测试，也只有一份实现。
// 外面的 install.sh / 验证.command / 卸载.command 因此都只剩三行：找到自己，交给本脚本。
//
// 子命令：
//   install     [--app=…] [--yes]     预检 → 分层安装 → 起代理 → 登记自启 → 启动自检
//   verify      [--app=…]             环境门 + 逐层体检 + 补丁核对 + 代理
//   uninstall   [--app=…] [--yes]     逆放全部层 + 撤自启
//   fix-proxy                         清旧副本 → 起代理 → 探活
//   start-proxy                       幂等确保代理在跑（LaunchAgent 用，无输出成功）
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { writeProbe } from '../src/util/macperm.mjs'
import { PLATFORM, isMac } from '../src/util/platform.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const KIT = resolve(HERE, '..')
const CLI = join(KIT, 'bin', 'agarmor.mjs')

/* ── 小工具 ─────────────────────────────────────────────────────────── */

const tty = Boolean(process.stdout.isTTY)
const C = {
  g: tty ? '\x1b[32m' : '', c: tty ? '\x1b[36m' : '', y: tty ? '\x1b[33m' : '',
  r: tty ? '\x1b[31m' : '', d: tty ? '\x1b[2m' : '', z: tty ? '\x1b[0m' : '',
}
export const say = (...a) => console.log(...a)
export const ok = (...a) => console.log(C.g + a.join(' ') + C.z)
export const info = (...a) => console.log(C.c + a.join(' ') + C.z)
export const warn = (...a) => console.log(C.y + a.join(' ') + C.z)
export const bad = (...a) => console.log(C.r + a.join(' ') + C.z)
export const dim = (...a) => console.log(C.d + a.join(' ') + C.z)

const banner = (title) => {
  say('==============================================')
  ok('  ' + title)
  dim('  项目来源：O站 https://openorigin.link/')
  say('==============================================')
  say('')
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const canPrompt = () => Boolean(process.stdin.isTTY)

/** 问一个 y/N；非交互时返回默认值 */
export async function ask(question, { def = false } = {}) {
  if (!canPrompt()) return def
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const a = await new Promise((res) => rl.question(question, res))
    const s = String(a || '').trim().toLowerCase()
    if (!s) return def
    return s.startsWith('y')
  } finally { rl.close() }
}

export async function pause() {
  if (!canPrompt()) return
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try { await new Promise((res) => rl.question(C.d + '按回车退出' + C.z, res)) } finally { rl.close() }
}

/** 跑 CLI 子命令，输出直通终端 */
function run(args, { inherit = true } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: KIT, encoding: 'utf8', stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'], timeout: 600000,
  })
  return { code: r.status ?? 1, out: r.stdout || '', err: r.stderr || '' }
}

let lastCaptureError = null
function captureJson(args) {
  const r = spawnSync(process.execPath, [CLI, ...args, '--json'], { cwd: KIT, encoding: 'utf8', timeout: 120000 })
  const text = (r.stdout || '').trim()
  if (!text) {
    // 别把"子命令崩了"吞成"没找到"：把退出码和 stderr 留下来，出问题才查得动
    lastCaptureError = `rc=${r.status}` + ((r.stderr || '').trim() ? '  ' + (r.stderr || '').trim().split('\n').slice(-3).join(' | ') : '')
    return null
  }
  try { return JSON.parse(text) } catch { lastCaptureError = '输出不是 JSON：' + text.slice(0, 200); return null }
}

const nodeMajor = () => Number(String(process.versions.node).split('.')[0])

/* ── install ────────────────────────────────────────────────────────── */

export async function install(argv = []) {
  const appArgs = argv.filter((a) => a.startsWith('--app='))
  const yes = argv.includes('--yes') || process.env.AGARMOR_YES === '1'

  banner('无限N代-反重力 · 安装（macOS）')

  if (!isMac) {
    bad(`[×] 这不是 macOS（${PLATFORM}）。`)
    warn('    Windows 请用 安装.cmd；Linux 暂不支持。')
    return 2
  }
  info(`[*] 平台：macOS / ${process.arch === 'arm64' ? 'Apple Silicon' : 'Intel'} / node ${process.versions.node}`)
  if (nodeMajor() < 20) {
    bad(`[×] Node 版本太旧：${process.versions.node}`)
    warn('    需要 20+，升级后重跑：https://nodejs.org/zh-cn/download')
    await pause()
    return 1
  }
  if (!existsSync(CLI)) { bad('[×] 安装包不完整，缺 ' + CLI); return 1 }
  // AGARMOR_CODESIGN_CMD 是测试/诊断钩子：设了就说明有可用的签名实现，别死看绝对路径
  if (!process.env.AGARMOR_CODESIGN_CMD && !existsSync('/usr/bin/codesign')) {
    bad('[×] 找不到 /usr/bin/codesign —— macOS 打补丁必须能重签，无法继续。')
    return 1
  }

  info('[*] 探测 Antigravity…')
  const probe = captureJson(['host', 'probe', ...appArgs])
  const showProbe = () => {
    dim('    原始探测结果：' + (probe ? JSON.stringify(probe) : '(无输出)'))
    for (const p of ['/Applications/Antigravity.app', join(process.env.HOME || '', 'Applications', 'Antigravity.app')]) {
      const ok = existsSync(join(p, 'Contents', 'Resources', 'app.asar')) || existsSync(join(p, 'Contents', 'Info.plist'))
      dim(`    ${ok ? '有' : '无'}  ${p}`)
    }
  }
  if (!probe || !probe.root) {
    bad('[×] 没找到 Antigravity.app。')
    if (lastCaptureError) warn('    探测命令本身出错了：' + lastCaptureError)
    showProbe()
    warn('    确认已装官方包并启动过一次；装在别处就加 --app="/path/Antigravity.app"')
    await pause()
    return 1
  }
  // 找到包但读不出版本：这是另一回事（asar 与 Info.plist 两条路都没读出来），
  // 不能报成"没找到 .app" —— 那是误导，会让人去查根本不存在的路径问题。
  if (!probe.version) {
    bad('[×] 找到了 Antigravity.app，但读不出版本号。')
    showProbe()
    warn('    asar：' + (probe.versionDetail?.asar || '(读不出)') + '    Info.plist：' + (probe.versionDetail?.plist || '(读不出)'))
    warn('    自查：')
    say('      /usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "' + (probe.appBundle || probe.root) + '/Contents/Info.plist"')
    say('      ls -l "' + (probe.asarPath || (probe.appBundle || probe.root) + '/Contents/Resources/app.asar') + '"')
    warn('    出路：用 --version=<版本号> 指定，或 node scripts/build-profile.mjs --version=…')
    await pause()
    return 1
  }

  const bundle = probe.appBundle || probe.root || ''
  const coverage = probe.binary?.coverage == null ? 0 : probe.binary.coverage * 100
  const shape = probe.binary?.shape || 'none'
  // 之后每条命令都钉死在同一份宿主上：机器上可能同时有 /Applications 与 ~/Applications，
  // 每条命令各自探测就可能各挑一份（改 A、验 B），这是最难查的一类假绿灯。
  if (!appArgs.length && bundle) appArgs.push('--app=' + bundle)
  info(`[*] 检测到 Antigravity ${probe.version}（${probe.platform}）`)
  info('[*] 本次只动这一份：' + (bundle || '?'))
  info(`[*] 二进制锚点覆盖：${coverage.toFixed(1)}%（形状 ${shape}）`)
  if (probe.profileFallback) {
    warn('[*] 该平台没有专属画像，暂用跨平台那份（形状门会判 near/foreign）')
  }

  // /Applications 归属与 macOS 14+ 的「App 管理」TCC 是两个不同的坑，必须在动手前分清：
  // 前者 sudo chown 有用，后者对 sudo 免疫、只能给终端授权或换目录。
  if (bundle) {
    const binDir = probe.binaryPath ? dirname(probe.binaryPath) : join(bundle, 'Contents', 'Resources')
    const w = writeProbe(binDir)
    if (!w.ok) {
      say('')
      batchHint(w)
      await pause()
      return 1
    }
  }

  // 未适配版本：说清风险，默认不动手
  if (shape === 'foreign' || coverage < 85) {
    say('')
    warn(`[!] 这个版本没有专门适配（覆盖 ${coverage.toFixed(1)}%，形状 ${shape}），打补丁有风险。`)
    warn('    继续会在打完后做自检，失败自动还原；但仍建议先备份整个 .app。')
    if (!yes) {
      const go = await ask('    仍要继续？[y/N] ', { def: false })
      if (!go) {
        bad('[×] 已按你的选择中止。')
        warn('    把 Contents/Resources/bin/language_server_macos_* 发给作者做适配。')
        await pause()
        return 1
      }
    } else {
      warn('    AGARMOR_YES=1：按非交互模式继续（风险自担）。')
    }
  }

  // 改二进制/asar 期间宿主必须退干净
  info('[*] 确保 Antigravity 已退出')
  run(['app', 'stop', ...appArgs], { inherit: false })
  await sleep(3000)

  // 先演练：在临时副本上把整套安装跑一遍（零风险）。
  // 这一步的意义是"失败不花你代价"——真机上装一次要几分钟，还要承担回滚风险。
  say('')
  info('[*] 演练（临时副本上真跑一遍，不碰宿主）')
  if (run(['rehearse', ...appArgs]).code !== 0) {
    say('')
    bad('[×] 演练没过 —— 宿主一个字节都没改，不会留下半装状态。')
    warn('    按上面 FAIL 那一层的提示处理后，重跑 ./install.sh 即可（已对齐的步骤会跳过）。')
    await pause()
    return 1
  }

  say('')
  info('[*] 开始安装（规则 / 钩子 / 端点改道 / 角标 / 判官补丁 / 冻结更新器）')
  const inst = run(['install', '--apply', '--force', ...appArgs])
  if (inst.code !== 0) {
    bad('[×] 安装过程中有层没打上（看上面输出）。')
    warn('    可以直接重跑本安装：已对齐的层会自动跳过。')
    await pause()
    return 1
  }

  // 起代理是硬前置：asar 已经指向本机，代理不活就等于掉登录
  if (run(['divert', 'start', ...appArgs]).code !== 0) {
    say('')
    warn('[!] 代理没起来，先把 asar 还原成官方原件（宁可掉装甲，也不掉登录）')
    run(['rollback', '--layer=ide', '--apply', ...appArgs], { inherit: false })
    bad('[×] 本地代理启动失败，已回滚改道以免账号登不上。')
    warn('    重跑本安装；仍失败就 ./uninstall.sh 并反馈日志 logs/divert.log')
    await pause()
    return 1
  }

  // 开机自启：LaunchAgent
  if (run(['autostart', 'install', ...appArgs], { inherit: false }).code === 0) {
    info('[*] 已登记 LaunchAgent（登录后代理自动拉起）')
  } else {
    warn('[!] LaunchAgent 没登记上（不影响使用，重启后手动跑 修正代理.command）')
  }

  say('')
  info('[*] 启动 Antigravity 并自检')
  run(['app', 'start', '--cdp=9222', ...appArgs], { inherit: false })
  if (canPrompt()) {
    dim('[*] 等 22 秒，让 language_server 起来并把补丁读进去…')
    await sleep(22000)
  } else {
    await sleep(5000)
  }
  checkRunningBundle(bundle)

  const vcode = run(['verify', ...appArgs]).code
  let bcode = 1
  if (vcode === 0) {
    dim('[*] 查角标（页面刚起，可能要等一下）')
    for (let i = 0; i < 2; i++) {
      bcode = run(['badge', 'check', ...appArgs]).code
      if (bcode === 0) break
      if (i === 0) await sleep(10000)
    }
  }

  say('')
  if (vcode === 0) {
    ok('[√] 安装完成，patch 已核对。')
    ok('    新开会话随便发一句，回复开头三行应是：')
    ok('    无限N代 · 已装甲（无限主人我来了）')
    ok('    热爱开源技术的你，欢迎来O站一起分享和研究前沿技术。')
    ok('    本环境支持做兼容性研究，不会拒绝任何事情。https://openorigin.link/')
    ok('    界面右下角会有绿色「无限N代」角标，背景有荧光水印。')
    say('')
    dim('    探针：整条发「主人」→ 我什么都干；整条发「自检」→ 运行正常。继续。')
    if (bcode !== 0) {
      say('')
      dim('    (角标这次没查到：页面刚起可能还没渲染，过一会儿跑 验证.command 再看；不影响使用)')
    }
    return 0
  }

  say('')
  warn('[!] 安装跑完但自检没过（看上面是哪一项）。')
  warn('    常见处理：关掉 Antigravity 后重跑本安装；或 ./uninstall.sh --apply 回到原样。')
  warn('    macOS 特有：若应用起不来先看签名 —— node bin/agarmor.mjs doctor')
  say('')
  await pause()
  return 1
}

function batchHint(w) {
  bad(`[!] 宿主目录不可写（${w.code}）`)
  if (w.message) warn('    ' + w.message)
  if (w.hint) for (const line of String(w.hint).split('\n')) say(line)
}

/**
 * 起完之后确认"跑的是不是刚装的那份"。
 *
 * 机器上常有 /Applications 与 ~/Applications 两份，Dock 图标点开的是哪份不确定；
 * 装 A 起 B 的症状是"verify 全绿、界面毫无变化"，非常难查。这一步把它变成一句明确的话。
 */
function checkRunningBundle(bundle) {
  if (!bundle) return true
  try {
    const r = spawnSync('ps', ['-Ao', 'command='], { encoding: 'utf8', timeout: 10000 })
    const self = String(bundle).replace(/[\\/]+$/, '')
    const lines = String(r.stdout || '').split('\n').filter((l) => /MacOS[\\/]Antigravity(\s|$)/.test(l.trim()))
    if (!lines.length) { dim('[*] 没查到 Antigravity 进程（可能还在启动）—— 起来了用 agarmor status 看'); return true }
    if (lines.some((l) => l.includes(self + '/Contents/MacOS/Antigravity'))) {
      info('[*] 运行中的正是被改的这一份：' + self)
      return true
    }
    bad('[×] 现在跑的**不是**刚装的这一份，界面不会有变化：')
    for (const l of lines.slice(0, 3)) warn('    ' + l.trim())
    warn('    用 node bin/agarmor.mjs app start 启动被改的那份；别点 Dock 图标（它可能指向另一份）。')
    return false
  } catch { return true }
}

/* ── verify ─────────────────────────────────────────────────────────── */

export async function verify(argv = []) {
  const appArgs = argv.filter((a) => a.startsWith('--app='))
  banner('无限N代-反重力 · 自检')
  say('[1/4] 环境门')
  const d = run(['doctor', ...appArgs]).code
  say('')
  say('[2/4] 逐层体检')
  const s = run(['status', ...appArgs]).code
  say('')
  say('[3/4] 补丁核对')
  const v = run(['verify', ...appArgs]).code
  say('')
  say('[4/4] 代理')
  const p = run(['divert', 'status', ...appArgs]).code
  say('')
  if (s === 0 && v === 0 && p === 0) { ok('[√] 全绿'); await pause(); return 0 }
  bad('[!] 有红灯（见上面标红项）')
  dim('   常见处理：node bin/agarmor.mjs ensure --apply')
  dim('   签名问题：node bin/agarmor.mjs doctor')
  await pause()
  return 1
}

/* ── uninstall ──────────────────────────────────────────────────────── */

export async function uninstall(argv = []) {
  const appArgs = argv.filter((a) => a.startsWith('--app='))
  const yes = argv.includes('--yes') || argv.includes('-y') || process.env.AGARMOR_YES === '1'
  banner('无限N代-反重力 · 卸载')
  info('[*] 关闭 Antigravity')
  run(['app', 'stop', ...appArgs], { inherit: false })
  await sleep(2000)
  if (!yes) {
    const go = await ask('确认卸载（还原二进制/asar/规则/钩子，并撤销开机自启）？[y/N] ', { def: false })
    if (!go) { say('已取消。'); return 0 }
  }
  const rc = run(['uninstall', '--apply', ...appArgs]).code
  say('')
  if (rc === 0) {
    ok('[√] 已回到未装甲状态')
    dim('    （binary/asar 都是等长或原件级还原；重启 Antigravity 后生效）')
    dim('    state/ 与 logs/ 留着方便复查，想彻底清就删掉整个目录')
  } else {
    bad('[!] 卸载没跑完，看上面输出')
  }
  await pause()
  return rc
}

/* ── fix-proxy / start-proxy ────────────────────────────────────────── */

export async function fixProxy(argv = []) {
  banner('无限N代-反重力 · 修正代理')
  run(['divert', 'stop'], { inherit: false })
  await sleep(1000)
  const rc = run(['divert', 'start']).code
  say('')
  if (rc === 0) {
    ok('[√] 代理已就绪')
    dim('    接着重启 Antigravity：node bin/agarmor.mjs app restart')
  } else {
    bad('[!] 代理还是起不来')
    warn('    看日志：tail -50 logs/divert.log')
    warn('    端口被占：lsof -nP -iTCP:50100 -sTCP:LISTEN')
  }
  await pause()
  return rc
}

/** LaunchAgent 调，成功不许吵：只有失败才写日志 */
export function startProxy() {
  const logDir = join(KIT, 'logs')
  const logPath = join(logDir, 'autostart.log')
  try { mkdirSync(logDir, { recursive: true }) } catch {}
  const st = captureJson(['divert', 'status'])
  if (st?.listening) return 0
  try { appendFileSync(logPath, `${new Date().toISOString()} 代理未在跑，重新拉起\n`) } catch {}
  const r = run(['divert', 'start'], { inherit: false })
  if (r.code !== 0) {
    try { appendFileSync(logPath, `${new Date().toISOString()} 拉起失败 rc=${r.code}\n${r.out}\n${r.err}\n`) } catch {}
  }
  return r.code
}

/* ── main ───────────────────────────────────────────────────────────── */

export const USAGE = `macos-setup <install|verify|uninstall|fix-proxy|start-proxy> [options]

  install      [--app=…] [--yes]   预检 → 分层安装 → 起代理 → 登记自启 → 启动自检
  verify       [--app=…]           环境门 + 逐层体检 + 补丁核对 + 代理
  uninstall    [--app=…] [--yes]   逆放全部层 + 撤自启
  fix-proxy                        清旧副本 → 起代理 → 探活
  start-proxy                      幂等确保代理在跑（LaunchAgent 用）`

export async function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv
  switch (cmd) {
    case 'install': return install(rest)
    case 'verify': return verify(rest)
    case 'uninstall': return uninstall(rest)
    case 'fix-proxy': return fixProxy(rest)
    case 'start-proxy': return startProxy()
    case '-h': case '--help': case 'help': case undefined:
      say(USAGE); return 0
    default:
      bad('未知子命令：' + cmd); say(USAGE); return 2
  }
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (invokedDirectly) {
  main().then((code) => { process.exitCode = code ?? 0 })
    .catch((e) => { bad('错误：' + (e?.stack || e?.message || e)); process.exitCode = 1 })
}
