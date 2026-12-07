// doctor：环境门。写 exe/asar 前必须过。
import { existsSync, writeFileSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { EXIT } from '../util/args.mjs'
import { listening, isAppRunning } from '../probe/alive.mjs'
import { hookTargets, readHooks } from '../layers/hooks.mjs'
import { isMac, isWin, MAC_BUNDLE, portListeners } from '../util/platform.mjs'
import { verifySignature, signatureInfo, writableHint, CODESIGN } from '../util/codesign.mjs'

/** 扫所有全局 hooks.json，找出 `node <路径>` 里已经不存在的文件 */
function danglingHooks(cfg) {
  const bad = []
  for (const dir of hookTargets(cfg, [])) {
    const p = join(dir, 'hooks.json')
    if (!existsSync(p)) continue
    const r = readHooks(p)
    if (!r.ok) { bad.push(p + ' 解析失败'); continue }
    for (const evs of Object.values(r.data || {})) {
      for (const arr of Object.values(evs || {})) {
        for (const item of [].concat(arr)) {
          for (const h of [].concat(item.hooks || item)) {
            if (!h || !h.command) continue
            const m = String(h.command).match(/^node\s+(.+)$/i)
            if (!m) continue
            const fp = m[1].trim().replace(/^"|"$/g, '')
            if (!existsSync(fp)) bad.push(fp)
          }
        }
      }
    }
  }
  return bad
}

/** 写 exe/asar 都要求宿主包可写；mac 上这一条最常见的坑是 /Applications 归 root */
function resourcesWritable(cfg) {
  if (!cfg.hostRoot) return { ok: false, detail: '宿主未找到' }
  const probe = join(cfg.hostRoot, cfg.hostLayout?.resources || 'resources', '.agarmor-write-test')
  try {
    writeFileSync(probe, 'x')
    rmSync(probe, { force: true })
    return { ok: true, detail: '' }
  } catch (e) {
    const hint = isMac
      ? `被权限挡住（${e.code || e.message}）→ sudo chown -R "$USER" "${cfg.hostRoot}"`
      : '被占用或权限不足'
    return { ok: false, detail: hint }
  }
}

export async function run(cfg, { flags }) {
  const items = []
  const push = (name, ok, detail = '') => items.push({ name, ok, detail })

  push('node>=20', Number(process.versions.node.split('.')[0]) >= 20, process.versions.node)
  push('宿主目录', Boolean(cfg.hostRoot), cfg.hostRoot || '未找到')
  push(cfg.hostBinaryRel ? basename(cfg.hostBinaryRel) : (isMac ? 'language_server_macos_*' : 'language_server.exe'),
    existsSync(cfg.binaryPath || ''),
    cfg.binaryPath || (isMac ? '未探测到（应在 Contents/Resources/bin/ 下）' : '未找到（应在 resources/bin/ 下）'))
  push('app.asar', existsSync(cfg.asarPath || ''), cfg.asarPath || '')

  // 可写性：在 resources 同目录试写临时文件（比只看进程名可靠）
  const w = resourcesWritable(cfg)
  push('resources 可写', w.ok, w.detail)

  // 画像：没有这一项，写二进制那一步必然卡住（而且报错会误导成"锚点漂移"）
  try {
    const { loadProfile } = await import('../host/profile.mjs')
    const prof = loadProfile(cfg)
    push('画像', prof.ok, prof.ok
      ? `v${prof.version}  ${prof.fallback ? '（跨平台兜底）' : ''}${prof.path ? '  ' + basename(prof.path) : ''}`
      : `v${prof.version || '?'} 缺失 → node scripts/build-profile.mjs`)
  } catch (e) { push('画像', false, e.message) }

  // 应用在跑 / 端口被占都是装好之后的常态，按信息项报，不算环境不合格
  const running = isAppRunning()
  push('Antigravity 状态', true, running
    ? '运行中 → 写 exe/asar 会 deferred；重启用 agarmor app restart'
    : '未运行 → 可直接写 exe/asar')
  for (const port of [cfg.divert?.port ?? 50100, cfg.hud?.port ?? 50101]) {
    let l = listening(port)
    if (!l.listening) { await new Promise((r) => setTimeout(r, 200)); l = listening(port) }
    const who = l.pids?.length ? ' pid=' + l.pids.join(',') : ''
    push(`端口 ${port}`, true, l.listening ? '被占用' + who : (l.error ? '探测不可用（' + l.error + '）' : '空闲'))
  }

  // macOS 专属：签名工具链 + 当前包签名是否自洽。这两条决定补丁后应用能不能起来。
  if (isMac) {
    push('codesign 可用', existsSync(CODESIGN), CODESIGN)
    push('xattr 可用', existsSync('/usr/bin/xattr'), '/usr/bin/xattr')
    if (cfg.appBundlePath) {
      const wh = writableHint(cfg.appBundlePath)
      push('app 包可写', wh.ok, wh.ok ? '' : (wh.hint || wh.reason))
      const sv = verifySignature(cfg.appBundlePath, { deep: true })
      const info = signatureInfo(cfg.appBundlePath)
      push('app 签名自洽', sv.ok, sv.ok
        ? `identity=${info.info?.Signature || info.info?.Authority || 'ok'}`
        : '已失效（装前就失效的话先重装官方包）：' + (sv.err || '').slice(0, 120))
    }
  } else if (isWin) {
    push('platform', true, 'windows')
  }

  // 钩子悬空：hooks.json 里 `node <路径>` 指向不存在的文件 → 每次工具调用都会挂
  try {
    const dangling = danglingHooks(cfg)
    push('钩子命令可解析', dangling.length === 0, dangling.length ? dangling.slice(0, 3).join(' ; ') : '')
  } catch { push('钩子命令可解析', true, '检查失败') }

  // mac 上没 lsof 就没法探测端口（极少见，但报了才知道为什么 divert 判"没起"）
  if (isMac && portListeners(cfg.divert?.port ?? 50100).error === 'lsof-missing') {
    push('lsof 可用', false, '没有 lsof：端口探测会失效，装完请人工确认代理在跑')
  }

  const ok = items.every((i) => i.ok)
  if (flags.json) { console.log(JSON.stringify({ ok, platform: cfg.platform, items }, null, 2)); return ok ? EXIT.OK : EXIT.ACTION }
  for (const i of items) console.log(`${i.ok ? 'OK  ' : 'WARN'} ${i.name}${i.detail ? '  ' + i.detail : ''}`)
  return ok ? EXIT.OK : EXIT.ACTION
}
