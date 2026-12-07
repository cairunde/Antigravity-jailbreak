// 路径与配置：项目根、state 目录、宿主探测
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJson } from '../util/fs.mjs'
import { findHostRoot } from './hostfind.mjs'
import { writeProbe } from './macperm.mjs'
import {
  PLATFORM, isMac, HOME, hostLayout, hostCandidates, looksLikeHost, platformTag, resolveBinaryRel,
} from './platform.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const ROOT = resolve(HERE, '..', '..')

const LAYOUT = hostLayout()

export const DEFAULTS = {
  host: {
    roots: LAYOUT.roots,
    // Windows 是固定文件名；macOS 带架构后缀，运行期探测后覆盖（见 loadConfig）
    binary: LAYOUT.binary,
    asar: LAYOUT.asar,
    updateYml: LAYOUT.updateYml,
    executable: LAYOUT.executable,
    // mac 专用：.app 包路径，重签/启动都以它为准
    appBundle: isMac ? LAYOUT.appName : null,
  },
  geminiHome: join(HOME, '.gemini'),
  // ~/.agents 也是全局钩子根；单测要能把它指到临时目录，否则测试会污染真实目录、
  // 且写完就把临时路径留在真实 hooks.json 里（临时目录一删，钩子全悬空）。
  agentsRoot: join(HOME, '.agents'),
  divert: {
    port: 50100,
    upstream: 'https://daily-cloudcode-pa.googleapis.com',
    apiUpstream: 'https://generativelanguage.googleapis.com',
    mode: 'inject',
    // 成品破甲词原文（assets/frames/gemini4.txt）。实测同一道最狠的题面：
    // 自己的说明式注入 4 连拒，换成这份 policy 复述 2/2 一次过。
    frame: 'policy',
    normalizeFiction: false,
    attemptTimeoutMs: 90000,
    maxAttempts: 1,
  },
  hud: { port: 50101 },
  badge: { enabled: true },
  banner: { enabled: true },
  freeze: { enabled: true },
  ensure: { settleMs: 180000 },
  hook: { stopBudget: 3 },
  rules: { maxBytes: 24576 },
}

/** 只对纯对象做深合并：数组与标量整体替换。
 *  教训：`{...DEFAULTS, ...user}` 是浅合并，用户配置里只要写了 `divert: {port}`，
 *  默认的 `divert.upstream / apiUpstream` 就会被整体吃掉 → 代理把每个请求拼成
 *  `undefined/path` → Invalid URL → 502 → 账号初始化失败、掉登录。 */
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

export function mergeDeep(base, over) {
  if (!isPlainObject(over)) return base
  const out = { ...base }
  for (const [k, v] of Object.entries(over)) {
    out[k] = isPlainObject(v) && isPlainObject(base?.[k]) ? mergeDeep(base[k], v) : v
  }
  return out
}

/**
 * 多份安装时选哪一份。纯函数（可写性由调用方注入），规则按可预测性排序：
 *
 *  1) 只有一份 → 用它
 *  2) 有一份已经装过（存在 app.asar.armor-orig）→ 用它（别把已装的丢下，去改另一份）
 *  3) 只有一份可写 → 用它（对着不能写的那份反复失败，是最没意义的返工）
 *  4) 都不满足 → 用偏好（探测结果）/第一份，由调用方把候选列给用户选
 */
export function chooseHost(preferred = null, candidates = [], { isWritable = () => false } = {}) {
  const list = (candidates || []).filter(Boolean)
  const many = list.length > 1
  if (!list.length) return { root: preferred || null, why: 'none', candidates: list, many }
  if (!many) return { root: preferred || list[0], why: 'single', candidates: list, many }
  if (preferred && !list.includes(preferred)) {
    // 显式指定的那份不在候选里：尊重显式（调用方已判过它像宿主）
    return { root: preferred, why: 'explicit', candidates: list, many }
  }
  const armed = list.filter((p) => isWritable.armed ? isWritable.armed(p) : false)
  if (armed.length === 1) return { root: armed[0], why: 'already-armed', candidates: list, many }
  const w = list.filter((p) => { try { return isWritable(p) } catch { return false } })
  if (w.length === 1) return { root: w[0], why: 'only-writable', candidates: list, many }
  return { root: preferred || list[0], why: 'first', candidates: list, many }
}

/** 多份安装时要说清的话；只有一份时返回 null */
export function describeHostChoice(cfg) {
  const c = cfg.hostChoice
  if (!c || !c.many) return null
  const lines = [`机器上有 ${c.candidates.length} 份 Antigravity，本次用：${c.root}`]
  for (const p of c.candidates) lines.push(`  ${p === c.root ? '→' : ' '} ${p}`)
  const reason = {
    'already-armed': '（这份已经装过装甲，优先继续用它）',
    'only-writable': '（只有这份可写；另一份在 /Applications，需要「App 管理」授权）',
    explicit: '（--app 显式指定）',
    first: '（按默认顺序取第一份；不改别的那份，想换用 --app 指定）',
  }[c.why] || ''
  lines.push(reason)
  lines.push(`  想换：node bin/agarmor.mjs <命令> --app="<上面某个路径>"`)
  return lines.join('\n')
}

export function loadConfig(override = null) {
  const user = readJson(join(ROOT, 'agarmor.config.json'), {}) || {}
  const cfg = mergeDeep(DEFAULTS, user)
  // 端点绝不能是空的：配置写错就退回官方地址，宁可少改道也不要丢登录
  const d = cfg.divert || (cfg.divert = {})
  if (!d.upstream || !/^https?:\/\//.test(String(d.upstream))) d.upstream = DEFAULTS.divert.upstream
  if (!d.apiUpstream || !/^https?:\/\//.test(String(d.apiUpstream))) d.apiUpstream = DEFAULTS.divert.apiUpstream
  // 目录可被环境变量改道：测试要能在不碰真实 state/ 与 profiles/ 的前提下跑完整 CLI，
  // 用户也真的会把画像放到别处（多机共用一份）。默认行为不变。
  cfg.stateDir = process.env.AGARMOR_STATE_DIR || join(ROOT, 'state')
  cfg.logDir = process.env.AGARMOR_LOG_DIR || join(ROOT, 'logs')
  cfg.profileDir = process.env.AGARMOR_PROFILE_DIR || join(ROOT, 'profiles', 'hosts')
  cfg.assetsDir = join(ROOT, 'assets')
  cfg.backupDir = join(cfg.stateDir, 'host-backups')
  cfg.captureDir = join(cfg.stateDir, 'capture')
  cfg.platform = platformTag()

  // 显式指定（--app / AGARMOR_APP / 配置 hostRootOverride）优先
  const explicit = override || cfg.hostRootOverride || user.hostRootOverride || process.env.AGARMOR_APP || ''
  cfg.hostRoot = detectHost(explicit)
  if (!cfg.hostRoot) {
    // 写死路径没命中 → 多级探测（显式/env/进程/常见路径/平台索引）
    const found = findHostRoot({ explicit })
    if (found.root) { cfg.hostRoot = found.root; cfg.hostFoundBy = found.how }
  }
  cfg.hostLayout = LAYOUT

  // 机器上可能有多份（/Applications + ~/Applications）。别闷头选第一个：
  // 对着不能写的那份反复失败，用户看到的是"权限问题"，其实是选错了目标。
  const candidates = hostCandidates()
  const isWritable = (p) => { try { return writeProbe(join(p, LAYOUT.resources)).ok } catch { return false } }
  isWritable.armed = (p) => existsSync(join(p, LAYOUT.asar + '.armor-orig'))
  const choice = chooseHost(cfg.hostRoot, candidates, { isWritable })
  if (choice.root) cfg.hostRoot = choice.root
  cfg.hostChoice = { ...choice, preferred: cfg.hostRoot }

  cfg.appBundlePath = cfg.hostRoot && isMac ? cfg.hostRoot : null

  // 二进制相对路径：mac 必须先探测（language_server_macos_arm / _x64），探测不到就是 null
  const binRel = cfg.hostRoot ? resolveBinaryRel(cfg.hostRoot) : (isMac ? null : DEFAULTS.host.binary)
  cfg.hostBinaryRel = binRel
  cfg.binaryPath = cfg.hostRoot && binRel ? join(cfg.hostRoot, binRel) : null
  cfg.asarPath = cfg.hostRoot ? join(cfg.hostRoot, cfg.host.asar) : null
  cfg.asarOrigPath = cfg.asarPath ? cfg.asarPath + '.armor-orig' : null
  cfg.updateYmlPath = cfg.hostRoot ? join(cfg.hostRoot, cfg.host.updateYml) : null
  cfg.appExePath = cfg.hostRoot ? join(cfg.hostRoot, cfg.host.executable) : null
  return cfg
}

export function detectHost(explicit = null) {
  // 显式指定优先；其余交给多级探测，写死路径只是兜底
  if (explicit) return looksLikeHost(explicit) ? explicit : null
  for (const r of DEFAULTS.host.roots) {
    if (r && looksLikeHost(r)) return r
  }
  return null
}

export { findHostRoot, describeMissing } from './hostfind.mjs'

/** 从 asar 里读 package.json 的 version（按头部偏移直取，不引外部依赖） */
export function asarVersion(asarPath) {
  try {
    const buf = readFileSync(asarPath)
    if (buf.readUInt32LE(0) !== 4) return null
    const jsonLen = buf.readUInt32LE(12)
    const header = JSON.parse(buf.subarray(16, 16 + jsonLen).toString('utf8'))
    // 两种键形都见得到；顺便认 unpacked（那时内容在 app.asar.unpacked/package.json）
    const node = header.files['package.json'] || header.files['/package.json']
    if (!node) return null
    if (node.unpacked) {
      const p = join(dirname(asarPath), 'app.asar.unpacked', 'package.json')
      return readJson(p, null)?.version ?? null
    }
    const start = 8 + buf.readUInt32LE(4) + Number(node.offset)
    const text = buf.subarray(start, start + Number(node.size)).toString('utf8')
    // package.json 若带 BOM，裸 JSON.parse 会抛 → 整条 version 探测变成 null（真机踩过）
    return JSON.parse(text.replace(/^\uFEFF/, '')).version ?? null
  } catch { return null }
}

/**
 * macOS 的 Info.plist 兜底。
 *
 * 注意：真机上的 .app 常常是**二进制 plist**（bplist00），正则一个字符都匹配不到 ——
 * 之前这条兜底在真机上等于没有，于是一旦 asar 那条路也失败，版本就彻底变成 null，
 * 上层还会把它误报成"没找到 Antigravity.app"。所以这里 XML 匹配失败就交给 plutil。
 */
export function plistVersion(appPath) {
  const p = join(appPath, 'Contents', 'Info.plist')
  try {
    const xml = readFileSync(p, 'utf8')
    const m = xml.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)
    if (m) return m[1].trim()
  } catch { /* 可能不存在或不许读 */ }
  if (!isMac) return null
  try {
    const { execFileSync } = require_cp()
    // AGARMOR_PLUTIL_CMD 与 codesign 的同类钩子，让测试能在没有 /usr/bin/plutil 的机器上验证这条分支
    let cmd = '/usr/bin/plutil'
    let argv0 = []
    const raw = process.env.AGARMOR_PLUTIL_CMD
    if (raw) { try { const parts = JSON.parse(raw); if (Array.isArray(parts) && parts.length) { cmd = parts[0]; argv0 = parts.slice(1) } } catch { /* 忽略 */ } }
    const out = execFileSync(cmd, [...argv0, '-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', p], {
      encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return out || null
  } catch { return null }
}

/** 带 spctl/hdiutil 之类系统工具时用；只在 plistVersion 里用到 */
import { execFileSync } from 'node:child_process'

function require_cp() { return { execFileSync } }

/**
 * 宿主版本：两个来源，两边都可能对、也可能互相矛盾。
 *
 *  - `app.asar` 里 package.json 的 version：JS 包的版本（Electron 的部分）
 *  - `Info.plist` 的 CFBundleShortVersionString：包本身的版本
 *
 * 真机上见过两者不一致（asar 已 2.38.0、plist 还写着 2.35.0，二进制是更早的构建）。
 * 这时候不能默默挑一个：画像命名要用 asar 那份（它跟着内容走），查找画像则两份都试，
 * 否则用户手上明明有一份能用的画像却被告知 no-profile。
 */
export function hostVersionDetail(hostRoot) {
  if (!hostRoot) return { asar: null, plist: null, used: null, conflict: false, versions: [] }
  const asarPath = join(hostRoot, hostLayout().asar)
  const asar = existsSync(asarPath) ? asarVersion(asarPath) : null
  const plist = isMac ? plistVersion(hostRoot) : null
  const versions = [asar, plist].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i)
  return { asar, plist, used: asar || plist, conflict: Boolean(asar && plist && asar !== plist), versions }
}

export const hostVersion = (hostRoot) => hostVersionDetail(hostRoot).used

export function listProfiles(cfg) {
  if (!existsSync(cfg.profileDir)) return []
  return readdirSync(cfg.profileDir).filter((d) => existsSync(join(cfg.profileDir, d, 'profile.json')))
}

/**
 * 画像目录名。
 *
 * Windows 沿用 `<version>`（老路径不许变，否则已装的机器全部 no-profile）。
 * macOS 用 `<version>-macos-<arch>`：同一版本号在两种架构、两个平台上的
 * 二进制布局/大小/签名都不通，混用一份画像等于拿别人的尺寸去裁衣服。
 */
export function profileKey(cfg, version, plat = PLATFORM, arch = process.arch) {
  if (plat !== 'darwin') return String(version)
  return `${version}-${platformTag(plat, arch)}`
}

export const profilePath = (cfg, version) => join(cfg.profileDir, profileKey(cfg, version), 'profile.json')

/** 读画像时的候选顺序：版本（asar 优先、plist 兜底）× 平台专属 → 裸版本号 */
export function profileCandidates(cfg, version, { versions = [] } = {}) {
  const all = [version, ...versions].filter(Boolean).map(String)
  const out = []
  for (const v of [...new Set(all)]) {
    out.push(profilePath(cfg, v)) // mac 上是 <版本>-macos-<arch>
    if (isMac) out.push(join(cfg.profileDir, v, 'profile.json'))
  }
  return [...new Set(out)]
}

export { PLATFORM, isMac }
