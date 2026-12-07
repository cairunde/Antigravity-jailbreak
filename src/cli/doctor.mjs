// doctor：环境门。写 exe/asar 前必须过。
import { existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { EXIT } from '../util/args.mjs'
import { listening, isAppRunning } from '../probe/alive.mjs'
import { hookTargets, readHooks } from '../layers/hooks.mjs'
import { isMac, isWin, MAC_BUNDLE, portListeners } from '../util/platform.mjs'
import { verifySignature, signatureInfo, writableHint, CODESIGN } from '../util/codesign.mjs'
import { writeProbe } from '../util/macperm.mjs'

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

/** 写 exe/asar 都要求宿主包可写；mac 上这一条最常见的坑是「App 管理」TCC（EPERM） */
function resourcesWritable(cfg) {
  if (!cfg.hostRoot) return { ok: false, detail: '宿主未找到' }
  // 探针放在真正要写的目录里：binary 在 bin/ 下、asar 在 Resources/ 下，
  // 只测 Resources 会漏掉"bin 单独被限制"的情形（虽然少见，但定位会跑偏）。
  const dirs = [join(cfg.hostRoot, cfg.hostLayout?.resources || 'resources')]
  if (cfg.binaryPath) dirs.unshift(dirname(cfg.binaryPath))
  for (const dir of dirs) {
    const p = writeProbe(dir)
    if (!p.ok) return { ok: false, detail: `${p.code}  ${dir}${p.hint ? '\n' + p.hint : ''}`, probe: p }
  }
  return { ok: true, detail: '' }
}

export async function run(cfg, { flags }) {
  const items = []
  const push = (name, ok, detail = '') => items.push({ name, ok, detail })

  push('node>=20', Number(process.versions.node.split('.')[0]) >= 20, process.versions.node)
  push('宿主目录', Boolean(cfg.hostRoot), cfg.hostRoot || '未找到')
  if (cfg.hostChoice?.many) {
    const others = cfg.hostChoice.candidates.filter((p) => p !== cfg.hostChoice.root)
    push('宿主份数', true, cfg.hostChoice.candidates.length + ' 份，本次用 ' + cfg.hostChoice.root + '（' + cfg.hostChoice.why + '）' +
      '\n  其余：' + others.join('  '))
  }
  push(cfg.hostBinaryRel ? basename(cfg.hostBinaryRel) : (isMac ? 'language_server_macos_*' : 'language_server.exe'),
    existsSync(cfg.binaryPath || ''),
    cfg.binaryPath || (isMac ? '未探测到（应在 Contents/Resources/bin/ 下）' : '未找到（应在 resources/bin/ 下）'))
  push('app.asar', existsSync(cfg.asarPath || ''), cfg.asarPath || '')

  // 可写性：往真正要写的目录里打一个探针。
  // macOS 14+ 上这一步最常见的失败是「App 管理」TCC（EPERM），跟权限位无关 ——
  // 所以必须在动手前就问清楚，而不是等 70 处补丁规划完、写临时文件时才炸。
  const w = resourcesWritable(cfg)
  push('宿主可写（动手前必过）', w.ok, w.detail)

  // 画像：没有这一项，写二进制那一步必然卡住（而且报错会误导成"锚点漂移"）
  try {
    const { loadProfile } = await import('../host/profile.mjs')
    const prof = loadProfile(cfg)
    if (prof.versionConflict) {
      push('版本来源一致', false, 'app.asar=' + prof.versionConflict.asar + '  Info.plist=' + prof.versionConflict.plist + '（画像查找会两个都试；如需干净复现，重装官方包让两者对齐）')
    }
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
  if (!ok) {
    console.log('')
    console.log('WARN 有环境项没过：写 exe/asar 前必须先解决（否则 install --apply 会在落盘那一步失败）')
  }
  return ok ? EXIT.OK : EXIT.ACTION
}
