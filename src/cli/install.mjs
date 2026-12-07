// install：分层安装，默认 dry-run。每层先算 pending，0 就 noop。
import { dirname, join } from 'node:path'
import { EXIT } from '../util/args.mjs'
import { log } from '../util/log.mjs'
import { loadProfile } from '../host/profile.mjs'
import { describeHostChoice } from '../util/paths.mjs'
import { isHostRunning } from '../util/platform.mjs'
import { writeProbe } from '../util/macperm.mjs'
import * as baseline from '../layers/baseline.mjs'
import * as rules from '../layers/rules.mjs'
import * as hooks from '../layers/hooks.mjs'
import * as ide from '../layers/ide.mjs'
import * as binary from '../layers/binary.mjs'
import * as update from '../layers/update.mjs'

export const LAYERS = { baseline, rules, hooks, ide, binary, update }

export function parseLayers(opts) {
  if (!opts.layer) return ['baseline', 'rules', 'hooks', 'ide', 'binary', 'update']
  const want = String(opts.layer).split(',').map((s) => s.trim()).filter(Boolean)
  for (const w of want) if (!LAYERS[w]) throw new Error('未知层: ' + w + '（可用：' + Object.keys(LAYERS).join('/') + '）')
  return want
}

export function run(cfg, { flags, opts }) {
  const layers = parseLayers(opts)
  const workspaces = opts.workspaces ? String(opts.workspaces).split(',').filter(Boolean) : []
  const prof = loadProfile(cfg)
  let pending = 0
  let blocked = 0
  let warned = 0
  let worst = EXIT.OK
  const rows = []

  if (prof.ok && prof.versionConflict) {
    log.warn('版本来源不一致：app.asar=' + prof.versionConflict.asar + '  Info.plist=' + prof.versionConflict.plist)
    log.warn('  画像按 ' + prof.version + ' 选用，asar 层按它自己的版本校验（重打包不许改版本）')
  }
  // 多份安装（/Applications + ~/Applications）时先说清这次改哪一份、为什么
  const hostNote = describeHostChoice(cfg)
  if (hostNote) for (const line of hostNote.split('\n')) log.warn(line)

  // 可写性只测一次（同一轮里 binary/ide 在同一个包内）
  let writeGateCache = null
  const writeGate = (dir) => (writeGateCache ??= writeProbe(dir))

  // 没有画像就去打二进制：形状门只会报 foreign/need-reanchor，
  // 让人误以为锚点漂了，其实是"这个版本压根还没有画像"。先把话说对。
  if (layers.includes('binary') && !prof.ok) {
    log.error(`binary: 没有该版本的画像（${prof.version || '?'} / ${prof.error}）`)
    if (prof.hint) for (const line of String(prof.hint).split('\n')) log.warn('  ' + line)
    blocked++
    worst = Math.max(worst, EXIT.ACTION)
  }

  for (const name of layers) {
    if (name === 'binary' && !prof.ok) {
      rows.push({ layer: 'binary', pending: 1, notes: ['no-profile'], blocked: 'no-profile' })
      continue
    }
    const mod = LAYERS[name]
    const st = (name === 'ide' || name === 'binary')
      ? mod.status(cfg, prof.ok ? prof.profile : null)
      : mod.status(cfg, { workspaces })
    rows.push({ layer: name, pending: st.pending, notes: st.notes })
    pending += st.pending
    if (st.pending === 0) { log.info(`${name}: aligned (noop)`); continue }

    // 写 exe/asar 期间应用得关掉；--force 可越过（exe 仍可能被占，会走 locked 分支）
    const needsClosed = name === 'ide' || name === 'binary'
    if (needsClosed && isHostRunning() && !flags.force) {
      log.warn(`${name}: Antigravity 正在运行 → deferred（--force 可越过）`)
      rows[rows.length - 1].deferred = true
      worst = Math.max(worst, EXIT.ACTION)
      continue
    }

    // 动手前先问一句"这个目录到底能不能写"。
    // macOS 14+ 的「App 管理」TCC 会让写入返回 EPERM（不是权限位），
    // 不先问就得等规划完 70 处补丁、写临时文件时才炸，白等一轮。
    if (needsClosed) {
      const dir = name === 'binary' && cfg.binaryPath
        ? dirname(cfg.binaryPath)
        : join(cfg.hostRoot || '', cfg.hostLayout?.resources || 'resources')
      const g = writeGate(dir)
      if (!g.ok) {
        if (flags.apply) {
          log.error(`${name}: 目标目录不可写（${g.code}）—— ${dir}`)
          if (g.hint) for (const line of String(g.hint).split('\n')) log.warn('  ' + line)
          rows[rows.length - 1].blocked = g.code
          blocked++
          worst = Math.max(worst, EXIT.ACTION)
          continue
        }
        log.warn(`${name}: dry-run 照常出计划，但 --apply 会失败（${g.code}，见 agarmor doctor）`)
      }
    }

    const r = name === 'update'
      ? mod.freeze(cfg, { apply: flags.apply, withHosts: Boolean(flags['with-hosts']) })
      : mod.install(cfg, {
        apply: flags.apply, workspaces,
        profile: prof.ok ? prof.profile : null,
        force: Boolean(flags.force),
        forceForeign: Boolean(flags['force-foreign']),
      })
    if (r?.reason) {
      rows[rows.length - 1].blocked = r.reason
      if (r?.soft) {
        // 软失败：这一层现在是"装甲态但无法确认"，不该拖累其余层（asar 改道、冻结更新器照装）
        rows[rows.length - 1].soft = true
        warned++
        worst = Math.max(worst, EXIT.ACTION)
        log.warn(`${name}: 跳过（${r.reason}）`)
        if (r.hint) for (const line of String(r.hint).split('\n')) log.warn('  ' + line)
      } else if (!['planned'].includes(r.reason)) { worst = Math.max(worst, EXIT.ACTION); blocked++ }
    }
  }

  if (flags.json) { console.log(JSON.stringify({ applied: Boolean(flags.apply), pending, blocked, warned, rows }, null, 2)); return (pending || blocked || warned) && !flags.apply ? EXIT.ACTION : worst }
  if (blocked) {
    log.warn(`${blocked} 层被卡住（见上面的 ERROR）—— 其余层已处理`)
    return worst
  }
  if (warned) {
    log.warn(`${warned} 层跳过（已是装甲态但无法确认）—— 其余层已处理；详见上面的提示`)
    return worst
  }
  if (!pending) { log.ok('全部已对齐'); return worst }
  if (!flags.apply) { log.warn(`待办 ${pending} 处 —— 加 --apply 落盘`); return EXIT.ACTION }
  log.ok('已落盘；跑 verify 复核')
  return worst
}
