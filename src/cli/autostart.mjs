// autostart：开机自启代理的登记/撤销/体检
//
// macOS 用 LaunchAgent（~/Library/LaunchAgents），Windows 仍由 install.ps1 建启动快捷方式；
// 这里统一成一个命令，目的是让 install.sh / uninstall 都能说同一句话。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { EXIT } from '../util/args.mjs'
import { log } from '../util/log.mjs'
import { ROOT } from '../util/paths.mjs'
import { isMac } from '../util/platform.mjs'
import * as autostart from '../util/autostart.mjs'

export function run(cfg, { flags, opts, rest }) {
  const sub = rest[0] || 'status'
  const scriptPath = opts.script ? String(opts.script) : join(ROOT, 'start-proxy.sh')
  const logPath = join(cfg.logDir || join(ROOT, 'logs'), 'autostart.log')

  if (sub === 'status') {
    const st = autostart.status()
    if (flags.json) { console.log(JSON.stringify(st, null, 2)); return EXIT.OK }
    log.raw(`autostart ${st.supported ? (st.installed ? (st.loaded ? '已登记且已加载' : '已登记未加载') : '未登记') : '本平台不适用'}${st.path ? '  ' + st.path : ''}`)
    return st.supported && st.installed && st.loaded ? EXIT.OK : (st.supported ? EXIT.ACTION : EXIT.OK)
  }
  if (sub === 'install') {
    if (!isMac) { log.info('autostart: Windows 上由 install.ps1 建「启动」快捷方式，这里不动'); return EXIT.OK }
    if (!existsSync(scriptPath)) { log.error('autostart: 缺 ' + scriptPath); return EXIT.ACTION }
    const r = autostart.install({ scriptPath, workdir: ROOT, logPath, apply: !flags.dry })
    log[r.ok ? 'ok' : 'error']('autostart: ' + (r.ok ? '已登记 ' + r.path : r.reason + ' ' + (r.detail || '')))
    return r.ok ? EXIT.OK : EXIT.ACTION
  }
  if (sub === 'remove') {
    if (!isMac) return EXIT.OK
    const r = autostart.remove({ apply: !flags.dry })
    log[r.ok ? 'ok' : 'warn']('autostart: ' + (r.ok ? '已撤销' : '撤销失败'))
    return r.ok ? EXIT.OK : EXIT.ACTION
  }
  log.error('autostart <status|install|remove>')
  return EXIT.FATAL
}
