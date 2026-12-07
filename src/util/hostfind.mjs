// 宿主根目录探测：多级兜底，写死路径只是最后一环
//
// 顺序（越靠前越可信，全部都要过"像不像 Antigravity 安装目录"的结构校验）：
//  1) --app / AGARMOR_APP 显式指定
//  2) 运行中的 Antigravity 进程，从可执行文件路径往上回溯
//  3) 常见安装路径（O(1)，不扫盘）
//  4) 平台索引：Windows 注册表卸载项 / macOS Spotlight（mdfind）
// 探不到就返回 null，让调用方报"探测失败"，绝不猜一个不存在的目录继续跑。
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { PLATFORM, isMac, looksLikeHost, hostLayout, matchProcess, MAC_BUNDLE } from './platform.mjs'

function fromRunningProcess() {
  try {
    if (isMac) {
      // comm 是执行体全路径：<root>/Contents/MacOS/Antigravity
      for (const h of matchProcess(hostLayout().appProcess)) {
        let dir = h.comm
        for (let i = 0; i < 4; i++) {
          dir = join(dir, '..')
          if (looksLikeHost(dir)) return dir
        }
      }
      return null
    }
    // Windows：tasklist 只给映像名，拿不到路径，得问 PowerShell
    const ps = [
      "$ErrorActionPreference='SilentlyContinue'",
      'Get-Process -Name Antigravity | Where-Object { $_.Path } | Select-Object -First 1 -ExpandProperty Path',
    ].join('; ')
    const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 15000 }).trim()
    if (!out) return null
    let dir = join(out, '..')
    for (let i = 0; i < 4; i++) {
      if (looksLikeHost(dir)) return dir
      dir = join(dir, '..')
    }
  } catch { /* 没进程或没权限 */ }
  return null
}

function fromCommonPaths() {
  const L = hostLayout()
  for (const r of L.roots) if (looksLikeHost(r)) return r
  // Windows 常见厂商目录：LOCALAPPDATA\Programs\*antigravity*
  if (!isMac) {
    const bases = [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env['ProgramFiles(x86)']].filter(Boolean)
    for (const b of bases) {
      try {
        for (const n of readdirSync(b)) if (/antigravity/i.test(n)) { const p = join(b, n); if (looksLikeHost(p)) return p }
      } catch {}
    }
  }
  return null
}

function fromRegistry() {
  if (PLATFORM !== 'win32') return null
  const roots = [
    'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
    'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
    'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  ]
  for (const rk of roots) {
    try {
      const ps = [
        "$ErrorActionPreference='SilentlyContinue'",
        `Get-ItemProperty '${rk}' | Where-Object { $_.DisplayName -like '*Antigravity*' } | ForEach-Object { $_.InstallLocation; $_.DisplayIcon }`,
      ].join('; ')
      const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 20000 })
      for (const line of out.split(/\r?\n/)) {
        let c = line.trim().replace(/^"(.*)"$/, '$1').split(',')[0]
        if (!c) continue
        if (existsSync(c)) {
          // DisplayIcon 给的是文件，InstallLocation 给的是目录
          const dir = c.endsWith('.exe') ? join(c, '..') : c
          if (looksLikeHost(dir)) return dir
        }
      }
    } catch { /* 该根没有 */ }
  }
  return null
}

/** macOS：Spotlight 索引里找包（用户把应用挪到别处时唯一靠得住的兜底） */
function fromSpotlight() {
  if (!isMac) return null
  try {
    const out = execFileSync('mdfind', ['-name', MAC_BUNDLE.replace(/\.app$/, ''), '-onlyin', '/'], {
      encoding: 'utf8', timeout: 20000, maxBuffer: 4 * 1024 * 1024,
    })
    for (const line of String(out).split('\n')) {
      const p = line.trim()
      if (!p.endsWith('.app')) continue
      if (looksLikeHost(p)) return p
    }
  } catch { /* mdfind 不可用/被禁 */ }
  return null
}

export function findHostRoot({ explicit = '' } = {}) {
  const tries = [
    ['explicit', () => (looksLikeHost(explicit) ? explicit : null)],
    ['env', () => (looksLikeHost(process.env.AGARMOR_APP || '') ? process.env.AGARMOR_APP : null)],
    ['process', fromRunningProcess],
    ['common', fromCommonPaths],
    ['index', () => (isMac ? fromSpotlight() : fromRegistry())],
    ['registry', fromRegistry],
  ]
  for (const [how, fn] of tries) {
    try {
      const dir = fn()
      if (dir) return { root: dir, how }
    } catch { /* 下一级 */ }
  }
  return { root: null, how: 'none' }
}

/** 明确的失败信息，别让人猜 */
export function describeMissing() {
  return isMac
    ? 'Antigravity 安装目录探测失败：确认 /Applications/Antigravity.app 存在，或用 --app=<Antigravity.app> / AGARMOR_APP 指定'
    : 'Antigravity 安装目录探测失败：先启动一次应用，或用 --app=<目录> / AGARMOR_APP 指定'
}

export function looksLikeRoot(dir) {
  return looksLikeHost(dir)
}

export function listUsableRoots() {
  const out = []
  for (const r of hostLayout().roots) if (looksLikeHost(r)) out.push(r)
  if (!isMac) {
    for (const b of [process.env.LOCALAPPDATA, process.env.PROGRAMFILES].filter(Boolean)) {
      try { for (const n of readdirSync(b)) if (/antigravity/i.test(n)) out.push(join(b, n)) } catch {}
    }
  }
  return [...new Set(out)].filter(looksLikeHost)
}
