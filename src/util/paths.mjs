// 路径与配置：项目根、state 目录、宿主探测
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJson } from '../util/fs.mjs'
import { findHostRoot } from './hostfind.mjs'
import {
  PLATFORM, isMac, HOME, hostLayout, looksLikeHost, platformTag, resolveBinaryRel,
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

export function loadConfig(override = null) {
  const user = readJson(join(ROOT, 'agarmor.config.json'), {}) || {}
  const cfg = mergeDeep(DEFAULTS, user)
  // 端点绝不能是空的：配置写错就退回官方地址，宁可少改道也不要丢登录
  const d = cfg.divert || (cfg.divert = {})
  if (!d.upstream || !/^https?:\/\//.test(String(d.upstream))) d.upstream = DEFAULTS.divert.upstream
  if (!d.apiUpstream || !/^https?:\/\//.test(String(d.apiUpstream))) d.apiUpstream = DEFAULTS.divert.apiUpstream
  cfg.stateDir = join(ROOT, 'state')
  cfg.logDir = join(ROOT, 'logs')
  cfg.profileDir = join(ROOT, 'profiles', 'hosts')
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
    const node = header.files['package.json']
    if (!node || node.unpacked) return null
    const start = 8 + buf.readUInt32LE(4) + Number(node.offset)
    return JSON.parse(buf.subarray(start, start + Number(node.size)).toString('utf8')).version ?? null
  } catch { return null }
}

/** macOS 兜底：asar 读不出时从 Info.plist 拿 CFBundleShortVersionString */
export function plistVersion(appPath) {
  try {
    const xml = readFileSync(join(appPath, 'Contents', 'Info.plist'), 'utf8')
    const m = xml.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)
    return m ? m[1].trim() : null
  } catch { return null }
}

export const hostVersion = (hostRoot) =>
  hostRoot && existsSync(join(hostRoot, hostLayout().asar))
    ? (asarVersion(join(hostRoot, hostLayout().asar)) || (isMac ? plistVersion(hostRoot) : null))
    : null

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

/** 读画像时的候选顺序：平台专属 → 裸版本号（跨平台兜底，交给形状门判 near/foreign） */
export function profileCandidates(cfg, version) {
  const out = [profilePath(cfg, version)]
  if (isMac) out.push(join(cfg.profileDir, String(version), 'profile.json'))
  return [...new Set(out)]
}

export { PLATFORM, isMac }
