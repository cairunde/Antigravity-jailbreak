// 开机自启
//
// Windows：安装脚本往「启动」文件夹丢一个 .lnk（由 install.ps1 负责，本模块只做状态查询）
// macOS  ：LaunchAgent —— ~/Library/LaunchAgents/<label>.plist，登录时由 launchd 拉起
//
// 为什么 mac 不用 keepalive 死守：代理崩了应该能被用户看见（status 红灯），
// 而不是被 launchd 无脑重启盖住；所以 KeepAlive=false，只在登录时拉一次。
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { HOME, PLATFORM, isMac, isWin } from './platform.mjs'
import { atomicWrite, ensureDir } from './fs.mjs'
import { log } from './log.mjs'

export const LABEL = 'link.openorigin.agarmor.proxy'

export const plistPath = (home = HOME) => join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`)

export function plistFor({ scriptPath, workdir, logPath, nodeDir = '' }) {
  // launchd 给的 PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin —— Homebrew / nvm 的 node 不在里面。
  // 所以把装这套东西时用的 node 所在目录钉进 PATH，代理脚本才找得到 node。
  const path = [nodeDir, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
    .filter(Boolean).join(':')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${scriptPath}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${path}</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>${workdir}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${logPath}</string>
  <key>StandardErrorPath</key>
  <string>${logPath}</string>
</dict>
</plist>
`
}

const uid = () => (process.getuid ? process.getuid() : 501)

function launchctl(args) {
  try { return { ok: true, out: execFileSync('launchctl', args, { encoding: 'utf8', timeout: 20000 }).trim() } }
  catch (e) { return { ok: false, err: (e.stderr || e.message || '').toString().trim() } }
}

export function status({ home = HOME } = {}) {
  if (!isMac) return { platform: PLATFORM, supported: false, installed: false }
  const p = plistPath(home)
  const installed = existsSync(p)
  let loaded = false
  if (installed) {
    const r = launchctl(['print', `gui/${uid()}/${LABEL}`])
    loaded = r.ok
  }
  return { platform: 'darwin', supported: true, installed, loaded, path: p }
}

export function install({ scriptPath, workdir, logPath, home = HOME, apply = true } = {}) {
  if (!isMac) return { ok: false, supported: false, reason: isWin ? 'windows 由 install.ps1 建启动快捷方式' : 'unsupported-platform' }
  if (!apply) { log.info('autostart: 待写 ' + plistPath(home)); return { ok: true, planned: true } }
  const dir = join(home, 'Library', 'LaunchAgents')
  ensureDir(dir)
  ensureDir(dirname(logPath))
  const nodeDir = dirname(process.execPath)
  const text = plistFor({ scriptPath, workdir, logPath, nodeDir })
  atomicWrite(plistPath(home), text)
  // 先 bootout 掉旧的（幂等），再 bootstrap；老系统没有 bootstrap 就退回 load -w
  launchctl(['bootout', `gui/${uid()}/${LABEL}`])
  let r = launchctl(['bootstrap', `gui/${uid()}`, plistPath(home)])
  if (!r.ok) r = launchctl(['load', '-w', plistPath(home)])
  if (!r.ok) return { ok: false, reason: 'launchctl-failed', detail: r.err, path: plistPath(home) }
  return { ok: true, path: plistPath(home) }
}

export function remove({ home = HOME, apply = true } = {}) {
  if (!isMac) return { ok: false, supported: false }
  const p = plistPath(home)
  if (!apply) return { ok: true, planned: true }
  launchctl(['bootout', `gui/${uid()}/${LABEL}`])
  try { unlinkSync(p) } catch {}
  return { ok: !existsSync(p), path: p }
}

export function readInstalled({ home = HOME } = {}) {
  const p = plistPath(home)
  try { return readFileSync(p, 'utf8') } catch { return null }
}
