// rehearse：在临时副本上把整套安装演练一遍（零风险，绝不碰宿主）
//
// 为什么需要这个东西：这个仓的 mac 支持没法在开发机上端到端验证，
// 每次"真机试 → 失败 → 回滚 → 再试"的代价都由使用者承担。演练把代价挪回工具：
//   1) 把 app.asar / language_server / app-update.yml 复制到临时目录（APFS 上 `cp -c` 是秒级克隆）
//   2) 在副本上真跑一遍 binary / ide / update 三层（含 ad-hoc 重签、--stamp 自检、preflight verify）
//   3) 全过 → 再动真的；不过 → 宿主一个字节没动，且能说清差哪一条
//
// 三件只在真机上才发生的事，这里用等价手段覆盖：
//   · 整包重签（codesign --deep）→ 演练里先单签二进制（同样走 codesign），整包留给正式安装
//   · unpacked 校验 → 直接指向宿主的 app.asar.unpacked（只读，不复制几百 MB）
//   · 冻结更新器 → 在副本 yml 上真跑（回读校验也走）
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { EXIT } from '../util/args.mjs'
import { log } from '../util/log.mjs'
import { loadProfile } from '../host/profile.mjs'
import { isMac } from '../util/platform.mjs'
import { describeHostChoice } from '../util/paths.mjs'
import { writeProbe } from '../util/macperm.mjs'
import * as binary from '../layers/binary.mjs'
import * as ide from '../layers/ide.mjs'
import * as update from '../layers/update.mjs'

/** APFS 上 `cp -c` 是写时克隆，200MB 的二进制也能秒拷；其他情况退回普通复制 */
export function cloneFile(src, dst) {
  mkdirSync(dirname(dst), { recursive: true })
  if (isMac) {
    try {
      execFileSync('cp', ['-c', src, dst], { stdio: 'ignore', timeout: 120000 })
      return 'clone'
    } catch { /* 非 APFS 或不支持 -c */ }
  }
  copyFileSync(src, dst)
  return 'copy'
}

/** 把 cfg 里要动的那几个文件搬进临时目录，得到一个可以随便写的假宿主 */
export function stageHost(cfg, tmpRoot) {
  const L = cfg.hostLayout || { resources: 'resources' }
  const staged = { ok: true, missing: [], methods: {} }
  const put = (src, dst, label) => {
    if (!src || !existsSync(src)) { staged.missing.push(label); return null }
    staged.methods[label] = cloneFile(src, dst)
    return dst
  }

  const asarPath = put(cfg.asarPath, join(tmpRoot, cfg.host?.asar || L.asar), 'asar')
  const binaryPath = cfg.hostBinaryRel ? put(cfg.binaryPath, join(tmpRoot, cfg.hostBinaryRel), 'binary') : null
  const ymlPath = cfg.updateYmlPath ? put(cfg.updateYmlPath, join(tmpRoot, cfg.host?.updateYml || 'app-update.yml'), 'updateYml') : null

  // 临时 cfg：路径全指向副本，标记 rehearsal 以跳过"整包重签"（那一步需要真包）
  const cfgTmp = {
    ...cfg,
    rehearsal: true,
    hostRoot: tmpRoot,
    binaryPath,
    asarPath,
    asarOrigPath: asarPath ? asarPath + '.armor-orig' : null,
    updateYmlPath: ymlPath,
    appBundlePath: null,
    // unpacked 用宿主那份（只读校验），避免复制几百 MB
    unpackedDir: cfg.asarPath ? join(dirname(cfg.asarPath), 'app.asar.unpacked') : null,
  }
  return { cfgTmp, staged }
}

/** 演练一份"能装"的最小前提：能在临时目录里写东西 */
export function rehearsalRoom(tmpRoot) {
  mkdirSync(tmpRoot, { recursive: true })
  const p = writeProbe(tmpRoot)
  if (!p.ok) return { ok: false, ...p }
  return { ok: true }
}

export function runRehearsal(cfg, { profile, tmpRoot, keep = false } = {}) {
  const steps = []
  // ok=false 才算失败；ok=true 且 warn=true 表示"这层不用重打了，但结论要如实标出来"
  const add = (layer, ok, detail, extra = {}) => steps.push({ layer, ok, detail, ...extra })
  const hasWarn = () => steps.some((s) => s.warn)

  if (!cfg.hostRoot) return { ok: false, steps: [add('host', false, '宿主未找到')], fatal: 'no-host' }
  if (!profile) return { ok: false, steps: [add('profile', false, '没有该版本的画像')], fatal: 'no-profile' }

  // 0) 宿主可写（真机上真正的拦路虎：macOS 14+ 的 App 管理 TCC）
  const binDir = cfg.binaryPath ? dirname(cfg.binaryPath) : join(cfg.hostRoot, cfg.hostLayout?.resources || 'resources')
  const w = writeProbe(binDir)
  add('宿主可写', w.ok, w.ok ? binDir : `${w.code}  ${w.message || ''}`, { hint: w.hint })
  if (!w.ok) return { ok: false, steps, fatal: 'not-writable', hint: w.hint }

  const { cfgTmp, staged } = stageHost(cfg, tmpRoot)
  if (staged.missing.length) {
    add('暂存副本', false, '缺文件：' + staged.missing.join(', '))
    return { ok: false, steps, fatal: 'staging' }
  }
  add('暂存副本', true, Object.entries(staged.methods).map(([k, v]) => `${k}:${v}`).join('  ') || 'ok')

  // 1) 二进制层：真打 + 真签 + 真自检 + preflight verify（都在副本上）
  try {
    const r = binary.install(cfgTmp, { apply: true, profile, force: true })
    if (r?.soft) {
      // "已是装甲态但无法确认"：副本原样就是已打过的状态，没有原件可还原也就重打不了。
      // 这不该判 FAIL —— 真机上它的含义是"已经装好了，只是当前画像复核不了"。
      add('binary', true, '已是装甲态，跳过重打', { warn: true, reasons: r.reasons || [], hint: r.hint })
    } else {
      const ok = Boolean(r.changed) && !r.reason
      add('binary', ok, r.reason ? `${r.reason}${r.reasons ? ': ' + r.reasons.slice(0, 4).join(' / ') : ''}` : `${r.edits || 0} 处编辑`, { reasons: r.reasons || [], hint: r.hint })
      if (!ok) return { ok: false, steps, fatal: 'binary:' + (r.reason || 'unchanged') }
    }
  } catch (e) {
    add('binary', false, e.message)
    return { ok: false, steps, fatal: 'binary:exception' }
  }

  // 2) asar 层：真重打包 + 四条自检（unpacked 指向宿主那份，只读）
  try {
    const r = ide.install(cfgTmp, { apply: true, profile })
    const ok = Boolean(r.changed) && !r.reason
    add('ide', ok, r.reason ? `${r.reason}${r.reasons ? ': ' + r.reasons.slice(0, 3).join(' / ') : ''}` : `${r.bytes || 0} 字节`, { reasons: r.reasons || [] })
    if (!ok) return { ok: false, steps, fatal: 'ide:' + (r.reason || 'unchanged') }
  } catch (e) {
    add('ide', false, e.message)
    return { ok: false, steps, fatal: 'ide:exception' }
  }

  // 3) 更新器冻结：在副本 yml 上真跑（含回读校验）
  try {
    const r = update.freeze(cfgTmp, { apply: true })
    add('update', Boolean(r.ok), r.ok ? '冻结回读校验通过' : r.reason)
    if (!r.ok) return { ok: false, steps, fatal: 'update:' + r.reason }
  } catch (e) {
    add('update', false, e.message)
    return { ok: false, steps, fatal: 'update:exception' }
  }

  return { ok: true, steps, staged, warned: hasWarn() }
}

export function run(cfg, { flags, opts }) {
  const prof = loadProfile(cfg)
  if (!cfg.hostRoot) {
    log.error('宿主未找到：先启动一次 Antigravity，或用 --app=<目录|Antigravity.app> 指定')
    return EXIT.FATAL
  }
  if (!prof.ok) {
    log.error(`没有该版本的画像（${prof.version || '?'} / ${prof.error}）`)
    if (prof.hint) for (const line of String(prof.hint).split('\n')) log.warn('  ' + line)
    return EXIT.ACTION
  }

  const stamp = `rehearse-${process.pid}-${Date.now()}`
  const tmpRoot = join(cfg.stateDir, 'rehearsal', stamp)
  mkdirSync(tmpRoot, { recursive: true })
  log.info(`演练开始（临时副本：${tmpRoot}）—— 不会改动宿主`)
  const hostNote = describeHostChoice(cfg)
  if (hostNote) for (const line of hostNote.split('\n')) log.warn(line)

  let result
  try {
    result = runRehearsal(cfg, { profile: prof.profile, tmpRoot })
  } finally {
    if (!flags.json && !flags.verbose) {
      // 演练产物没用，删掉；--verbose 留着好排查
      try { rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
    }
  }

  if (flags.json) {
    console.log(JSON.stringify({ ok: result.ok, fatal: result.fatal || null, steps: result.steps }, null, 2))
    return result.ok ? EXIT.OK : EXIT.ACTION
  }

  for (const s of result.steps) {
    const tag = s.ok ? (s.warn ? 'WARN' : 'PASS') : 'FAIL'
    log[s.ok ? (s.warn ? 'warn' : 'ok') : 'error'](`  ${tag}  ${s.layer}  ${s.detail || ''}`)
    if (s.hint) for (const line of String(s.hint).split('\n')) log.warn('        ' + line)
    if (!s.ok) for (const r of (s.reasons || []).slice(0, 8)) log.warn('        - ' + r)
  }
  console.log('')
  if (result.ok) {
    if (result.warned) {
      log.warn('演练通过（有 1 处警告）：二进制已是装甲态，不会重打 —— 其余层按正常流程安装')
      log.ok('可以继续 install --apply')
    } else {
      log.ok('演练全部通过 —— 现在可以放心 install --apply')
    }
    return EXIT.OK
  }
  log.error('演练没过（宿主未改动）：' + (result.fatal || 'unknown'))
  log.warn('  按上面 FAIL 那一层的提示处理后重跑本命令；这一轮没有任何东西被写进宿主')
  return EXIT.ACTION
}

export const stats = { sizeOf: (p) => { try { return statSync(p).size } catch { return 0 } } }
