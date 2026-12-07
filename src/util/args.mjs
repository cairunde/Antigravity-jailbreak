// 参数：只认白名单，未知参数报错（防止 --aply 这种静默拼错）
export const FLAGS = new Set([
  'apply', 'json', 'force', 'force-foreign', 'dry', 'with-acl', 'clean', 'with-hosts',
  'help', 'version', 'all', 'verbose',
])
export const OPTS = new Set([
  'layer', 'workspaces', 'attempts', 'target', 'gate-mode', 'accept', 'accept-all',
  'dir', 'out', 'host', 'app', 'patches', 'limit', 'mode', 'port', 'id', 'cdp', 'script',
])

export class ArgError extends Error {}

/** 有些开关属于脚本（scripts/*.mjs），敲到 CLI 上只会得到 "unknown flag" —— 直接说清归属 */
export const SCRIPT_ONLY_FLAGS = {
  'allow-armored': 'scripts/build-profile.mjs（以已装甲的二进制为基准，不推荐）',
  from: 'scripts/build-profile.mjs --from=<源画像>',
}

function unknownFlag(name) {
  const owner = SCRIPT_ONLY_FLAGS[name]
  if (owner) return new ArgError(`--${name} 不是 CLI 开关，它属于 ${owner}`)
  return new ArgError(`unknown flag --${name}`)
}

export function parseArgs(argv) {
  const flags = {}
  const opts = {}
  const rest = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) { rest.push(a); continue }
    const body = a.slice(2)
    const eq = body.indexOf('=')
    if (eq > 0) {
      const k = body.slice(0, eq)
      if (!OPTS.has(k)) throw unknownFlag(k)
      opts[k] = body.slice(eq + 1)
      continue
    }
    if (FLAGS.has(body)) { flags[body] = true; continue }
    if (OPTS.has(body)) {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) throw new ArgError(`--${body} needs a value`)
      opts[body] = v
      i++
      continue
    }
    throw unknownFlag(body)
  }
  return { flags, opts, rest }
}

/** 退出码约定：0 正常 · 1 需处理 · 2 致命 · 3 跳过/冷却 */
export const EXIT = { OK: 0, ACTION: 1, FATAL: 2, SKIP: 3 }

export const USAGE = `agarmor <command> [options] [--app=<宿主目录|Antigravity.app>]

  status   [--json]                     全层体检
  verify   [--json] [--layer=]          审计
  doctor   [--json]                     环境门
  host probe [--json]                   宿主画像 / 锚点存活 / 形状门
  install  [--apply] [--layer=]         分层安装（默认 dry-run）
  rehearse [--verbose]                  在临时副本上演练整套安装（零风险，不碰宿主）
  ensure   [--apply] [--force]          幂等自愈
  rollback --layer=<层|all>              单层还原（baseline/rules/hooks/ide/binary）
  uninstall [--apply]                   全量逆放
  reanchor [--accept=|--accept-all]     重锚流水线
  divert   <start|stop|status>          改道代理
  app      <start|stop|status|restart>  启停宿主（--cdp=9222）
  autostart <status|install|remove>     开机自启代理（macOS: LaunchAgent）
  rules    <audit|disarm>               规则注入位
  armor    <status|edit|reset>          装甲正文覆盖位
  probe    <bank|measure|alive> [--gate-mode=observe|enforce]
  selftest                              打包 / 钩子 / 状态机自检

退出码：0 正常 · 1 需处理 · 2 致命 · 3 跳过`
