// 平台差异的唯一出口
//
// 移植纪律：调用方只问语义（宿主在跑吗 / 端口在听吗 / 把这个文件设成只读），
// 平台细节（tasklist / ps / netstat / lsof / attrib / chmod / reg / scutil）全关在这里。
// 加新平台时只改本文件 + 入口脚本，层代码不许出现 isMac 分支。
import { chmodSync, existsSync, readdirSync, statSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'

// AGARMOR_PLATFORM / AGARMOR_HOME 只给测试与诊断用：让 mac 分支能在别的机器上被真正跑到。
// 正常使用时两个都不设，行为与 process.platform 完全一致。
export const PLATFORM = process.env.AGARMOR_PLATFORM || process.platform
export const isWin = PLATFORM === 'win32'
export const isMac = PLATFORM === 'darwin'
export const isLinux = !isWin && !isMac
export const HOME = process.env.AGARMOR_HOME || homedir()

export const MAC_BUNDLE = 'Antigravity.app'
export const WIN_BINARY = 'language_server.exe'

/** 平台名（写进画像文件名、日志、状态行，别只写 darwin 让人猜架构） */
export const platformTag = (plat = PLATFORM, arch = process.arch) =>
  plat === 'darwin' ? `macos-${arch === 'arm64' ? 'arm64' : 'x64'}` : plat === 'win32' ? 'windows' : plat

/**
 * 宿主在磁盘上的形状。
 *  - win/linux：Electron 的「解包目录」，exe 与 resources/ 同级
 *  - mac     ：.app 包，resources/ 在 Contents/ 下，可执行文件在 Contents/MacOS/
 */
export function hostLayout(plat = PLATFORM, env = process.env, home = HOME) {
  if (plat === 'darwin') {
    return {
      kind: 'bundle',
      appName: MAC_BUNDLE,
      roots: ['/Applications/' + MAC_BUNDLE, join(home, 'Applications', MAC_BUNDLE)],
      resources: 'Contents/Resources',
      asar: 'Contents/Resources/app.asar',
      updateYml: 'Contents/Resources/app-update.yml',
      binDir: 'Contents/Resources/bin',
      executable: 'Contents/MacOS/Antigravity',
      infoPlist: 'Contents/Info.plist',
      binary: null, // 现场探测：language_server_macos_<arch>
      appProcess: /^Antigravity$/,
      lsProcess: /^language_server/i,
    }
  }
  const appData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  return {
    kind: 'dir',
    appName: plat === 'win32' ? 'Antigravity.exe' : 'antigravity',
    roots: [
      join(appData, 'Programs', 'antigravity'),
      join(appData, 'Programs', 'Antigravity'),
      join(env.PROGRAMFILES || '', 'Antigravity'),
      join(home, 'Applications', 'antigravity'),
    ].filter((p) => p && isAbsolute(p)), // join('', 'x') 是相对路径，别拿它去猜
    resources: 'resources',
    asar: 'resources/app.asar',
    updateYml: 'resources/app-update.yml',
    binDir: 'resources/bin',
    executable: 'Antigravity.exe',
    infoPlist: null,
    binary: 'resources/bin/' + WIN_BINARY,
    appProcess: plat === 'win32' ? 'Antigravity.exe' : 'antigravity',
    lsProcess: plat === 'win32' ? WIN_BINARY : 'language_server',
  }
}

const looksLikeFile = (p) => { try { return statSync(p).isFile() } catch { return false } }

/** 「像不像 Antigravity 安装目录」：只看结构，不看来路 */
export function looksLikeHost(dir, plat = PLATFORM) {
  if (!dir || !existsSync(dir)) return false
  const L = hostLayout(plat)
  return (
    looksLikeFile(join(dir, L.asar)) ||
    looksLikeFile(join(dir, L.updateYml)) ||
    (L.infoPlist ? looksLikeFile(join(dir, L.infoPlist)) : false)
  )
}

/**
 * 机器上到底有几份宿主。
 *
 * mac 上很容易出现两份：官方装在 /Applications（归 root、受 App 管理保护），
 * 用户又按提示复制了一份到 ~/Applications（可写）。只按"第一个命中的路径"选，
 * 结果就是对着不能写的那份反复失败 —— 而失败信息看起来像权限问题，不像选错目标。
 */
export function hostCandidates(plat = PLATFORM, env = process.env, home = HOME) {
  const L = hostLayout(plat, env, home)
  const seen = new Set()
  const out = []
  for (const r of L.roots) {
    if (!r) continue
    const key = r.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (looksLikeHost(r, plat)) out.push(r)
  }
  return out
}

const archHint = (arch = process.arch) =>
  arch === 'arm64' ? /(arm64|aarch64|_arm$|_arm[._-])/i : /(x64|x86_64|amd64|intel)/i

function listDir(dir) {
  try { return readdirSync(dir) } catch { return [] }
}

/**
 * macOS 的 language_server 名字带架构后缀（language_server_macos_arm / _x64），
 * 且版本间会变。这里按「目录里最像的那个」挑，宁可多找一层也不写死。
 */
export function findMacBinary(root, arch = process.arch) {
  if (!root) return null
  const binDir = join(root, 'Contents', 'Resources', 'bin')
  const direct = listDir(binDir)
    .filter((n) => /^language_server/i.test(n))
    .filter((n) => !/\.(dylib|so|txt|json|plist|md)$/i.test(n))
  if (direct.length) {
    const want = archHint(arch)
    const pick = direct.find((n) => want.test(n)) ||
      direct.find((n) => /macos/i.test(n)) ||
      direct[0]
    return join(binDir, pick)
  }
  // 兜底：Resources 下 BFS 找（有些版本放在 resources/app/extensions 里）。
  // 深度与目录数都封顶：Electron 的 Resources 能有上万个文件，这里不许变成扫盘。
  const res = join(root, 'Contents', 'Resources')
  const stack = [{ dir: res, depth: 0 }]
  const MAX_DEPTH = 4
  const MAX_DIRS = 2000
  let visited = 0
  while (stack.length && visited < MAX_DIRS) {
    const { dir, depth } = stack.shift()
    visited++
    for (const n of listDir(dir)) {
      const p = join(dir, n)
      let st
      try { st = statSync(p) } catch { continue }
      if (st.isDirectory()) {
        if (depth + 1 < MAX_DEPTH && n !== 'node_modules') stack.push({ dir: p, depth: depth + 1 })
      } else if (/^language_server/i.test(n) && !/\.(dylib|so|json|plist|md)$/i.test(n)) {
        return p
      }
    }
  }
  return null
}

/** 宿主二进制相对根目录的路径（mac 是探测结果，win 是常量）
 *
 *  一律用 POSIX 分隔符返回：这个值会写进画像和日志，跨平台可读比"原生分隔符"重要。
 *  拼绝对路径时交给 path.join 去适配。 */
export function resolveBinaryRel(root, plat = PLATFORM, arch = process.arch) {
  if (plat !== 'darwin') return hostLayout(plat).binary
  const abs = findMacBinary(root, arch)
  if (!abs) return null
  return abs.slice(root.length).replace(/^[\\/]+/, '').split(/[\\/]/).join('/')
}

/* ── 进程 ─────────────────────────────────────────────────────────────── */

/** 解析 `ps -Aww -o pid=,command=`：pid 与执行体全路径（GUI 应用也在内） */
export function parsePs(text) {
  const out = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/)
    if (!m) continue
    const argv = m[2]
    // 命令行可能带参数；匹配进程名只认 argv[0]
    out.push({ pid: Number(m[1]), comm: argv.split(/\s+/)[0], argv })
  }
  return out
}

/** 解析 `tasklist /FO CSV /NH`：只有映像名，没有路径 */
export function parseTasklistCsv(text) {
  const out = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^"([^"]+)","(\d+)"/)
    if (m) out.push({ pid: Number(m[2]), comm: m[1], argv: m[1] })
  }
  return out
}

export function processList(plat = PLATFORM) {
  try {
    if (plat === 'win32') {
      const csv = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
      return parseTasklistCsv(csv)
    }
    // macOS/Linux：-ww 防截断，command 给的是执行体全路径
    const ps = execFileSync('ps', ['-Aww', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 15000 })
    return parsePs(ps)
  } catch { /* 没权限/没 ps，当作空表 */ }
  return []
}

/** spec 可以是字符串（比 basename）、正则（比 basename 与整行） */
export function matchProcess(spec, list = processList()) {
  if (spec instanceof RegExp) return list.filter((p) => spec.test(basename(p.comm)) || spec.test(p.comm))
  const want = String(spec)
  return list.filter((p) => basename(p.comm) === want || p.comm === want)
}

export function processRunning(spec) {
  const hits = matchProcess(spec)
  return { running: hits.length > 0, pids: hits.map((p) => p.pid), raw: hits[0] ? hits[0].argv : '' }
}

const appSpec = (plat = PLATFORM) => hostLayout(plat).appProcess
const lsSpec = (plat = PLATFORM) => hostLayout(plat).lsProcess

export const isAppRunning = () => processRunning(appSpec()).running
export const isLsRunning = () => processRunning(lsSpec()).running
export const isHostRunning = () => isAppRunning() || isLsRunning()

/** 进程的完整命令行（判断端口上的代理是不是本目录起的） */
export function processCommand(pid) {
  if (!pid) return ''
  try {
    if (isWin) {
      return execFileSync('wmic', ['process', 'where', 'ProcessId=' + pid, 'get', 'CommandLine', '/value'],
        { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    }
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 8000 }).trim()
  } catch { return '' }
}

/** pid 还活着吗（signal 0 只做存在性检查） */
export function pidAlive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch (e) { return e?.code === 'EPERM' }
}

/** 关宿主：先 SIGTERM 再 SIGKILL；Windows 走 taskkill */
export function killHost({ waitMs = 4000, plat = PLATFORM } = {}) {
  if (plat === 'win32') {
    for (const name of ['Antigravity.exe', WIN_BINARY]) {
      try { execFileSync('taskkill', ['/IM', name, '/F'], { stdio: 'ignore' }) } catch {}
    }
    return true
  }
  const pids = [...matchProcess(appSpec(plat)), ...matchProcess(lsSpec(plat))].map((p) => p.pid)
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM') } catch {} }
  const until = Date.now() + waitMs
  while (Date.now() < until && pids.some(pidAlive)) sleepSync(150)
  for (const pid of pids) { try { process.kill(pid, 'SIGKILL') } catch {} }
  const until2 = Date.now() + 1500
  while (Date.now() < until2 && pids.some(pidAlive)) sleepSync(150)
  return pids.length > 0
}

function sleepSync(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch {} }

/* ── 端口 ─────────────────────────────────────────────────────────────── */

/** 解析 `netstat -ano -p TCP`：只认 LISTENING 且本地端口精确等于 port */
export function parseNetstatListening(text, port) {
  const want = Number(port)
  const pids = []
  let line = null
  for (const l of String(text || '').split(/\r?\n/)) {
    const f = l.trim().split(/\s+/)
    if (f.length < 5) continue
    const [proto, local, , state, pid] = f
    if (!/^tcp/i.test(proto)) continue
    if (String(state).toUpperCase() !== 'LISTENING') continue
    const portPart = Number(local.slice(local.lastIndexOf(':') + 1))
    if (portPart !== want) continue
    line = l.trim()
    const n = Number(pid)
    if (n) pids.push(n)
  }
  return { listening: Boolean(line), pids, line }
}

/** 解析 `lsof -t`：每行一个 pid */
export function parseLsofPids(text) {
  return String(text || '').split(/\s+/).map(Number).filter((n) => Number.isFinite(n) && n > 0)
}

export function portListeners(port, plat = PLATFORM) {
  const p = Number(port)
  try {
    if (plat === 'win32') {
      const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
      return parseNetstatListening(out, p)
    }
    // lsof 在 macOS 自带（/usr/sbin/lsof）；-t 只出 pid，比解析 netstat 稳
    const out = execFileSync('lsof', ['-nP', `-iTCP:${p}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', timeout: 15000 })
    const pids = parseLsofPids(out)
    return { listening: pids.length > 0, pids, line: pids.length ? `LISTEN :${p} pid=${pids.join(',')}` : null }
  } catch (e) {
    // lsof 端口没人监听时 rc=1（不是错误）；真没装才是 spawn ENOENT
    const missing = e?.code === 'ENOENT' || /ENOENT|command not found|not found/i.test(String(e?.message || ''))
    return { listening: false, pids: [], error: missing ? 'lsof-missing' : null }
  }
}

export const listening = (port) => portListeners(port)

/* ── 只读 / hosts / 更新器 pending ─────────────────────────────────────── */

/** 只读位：Windows 只有属性位（attrib），POSIX 用 chmod 去掉/补上 owner 写 */
export function setReadonly(p, ro, plat = PLATFORM) {
  if (plat === 'win32') {
    execFileSync('attrib', [ro ? '+R' : '-R', p], { stdio: 'ignore' })
    return true
  }
  const mode = statSync(p).mode & 0o777
  chmodSync(p, ro ? mode & ~0o222 : mode | 0o200)
  return true
}

export const hostsPath = (plat = PLATFORM, env = process.env) =>
  plat === 'win32' ? join(env.WINDIR || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts') : '/etc/hosts'

/** 更新器把已下载的安装包放在哪（冻结时要挪走，防静默安装） */
export function updaterPendingDirs(plat = PLATFORM, env = process.env, home = HOME) {
  if (plat === 'win32') {
    return [join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'antigravity-updater', 'pending')]
  }
  if (plat === 'darwin') {
    return [
      join(home, 'Library', 'Caches', 'antigravity-updater', 'pending'),
      join(home, 'Library', 'Caches', 'Antigravity-updater', 'pending'),
      join(home, 'Library', 'Application Support', 'Caches', 'antigravity-updater', 'pending'),
    ]
  }
  return [join(home, '.cache', 'antigravity-updater', 'pending')]
}

/* ── 启动 ─────────────────────────────────────────────────────────────── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 启动宿主。
 * Windows 必须经 WMI：短命控制台里 Start-Process 起的 GUI 会随作业被杀。
 * macOS 走 open(1)：LaunchServices 才认包，Dock/单实例/权限代理都正常；
 * 代价是拿不到 pid，只能起来之后按进程表回查。
 */
export async function launchApp(root, extraArgs = [], { plat = PLATFORM, waitMs = 12000 } = {}) {
  const L = hostLayout(plat)
  const given = String(root || '').replace(/[\\/]+$/, '')
  // 传进来的可能是 .app 本身，也可能是它里面的目录；统一还原成 .app
  const app = /\.app$/i.test(given) ? given : given ? join(given, '..', '..', '..') : ''
  if (plat === 'darwin') {
    const before = new Set(matchProcess(appSpec(plat)).map((p) => p.pid))
    const args = ['-n', '-a', app || join('/', 'Applications', MAC_BUNDLE)]
    if (extraArgs.length) args.push('--args', ...extraArgs)
    const child = spawn('open', args, { detached: true, stdio: 'ignore' })
    // spawn 失败（没有 open / 包不存在）会发 'error' 事件；不接就是未捕获异常把整个进程带走
    child.on('error', () => {})
    child.unref()
    const until = Date.now() + waitMs
    while (Date.now() < until) {
      const hit = matchProcess(appSpec(plat)).find((p) => !before.has(p.pid))
      if (hit) return { pid: hit.pid, app }
      await sleep(250)
    }
    return { pid: null, app }
  }
  if (plat === 'win32') {
    const line = ['"' + join(root || '', L.executable) + '"', ...extraArgs].join(' ')
    const args = [
      '-NoProfile', '-NonInteractive', '-Command',
      `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${line}' }; $r.ProcessId`,
    ]
    const out = execFileSync('powershell.exe', args, { encoding: 'utf8', timeout: 30000 }).trim()
    return { pid: Number(out) || null }
  }
  const exe = join(root || '', L.executable)
  const child = spawn(exe, extraArgs, { detached: true, stdio: 'ignore' })
  child.unref()
  return { pid: child.pid ?? null }
}

/* ── 系统代理 ──────────────────────────────────────────────────────────── */

/** macOS 的系统代理在 SystemConfiguration 里：scutil --proxy 是唯一无依赖读法 */
export function parseScutilProxy(text) {
  const get = (k) => {
    const m = String(text).match(new RegExp(`^\\s*${k}\\s*:\\s*(.+)$`, 'm'))
    return m ? m[1].trim() : ''
  }
  const pick = (enableKey, hostKey, portKey) => {
    if (get(enableKey) !== '1') return null
    const host = get(hostKey)
    const port = get(portKey)
    if (!host || !port) return null
    return `http://${host}:${port}`
  }
  return pick('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort') || pick('HTTPEnable', 'HTTPProxy', 'HTTPPort')
}
