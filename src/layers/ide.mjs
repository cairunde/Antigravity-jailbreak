// L3 asar 层：常量重写 + 重打包（永远从 .armor-orig 原件起算）
import { existsSync, readFileSync, renameSync, copyFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { asarVersion } from '../util/paths.mjs'
import { atomicWrite, copyAtomic } from '../util/fs.mjs'
import { log } from '../util/log.mjs'
import { openAsar, readEntry } from '../host/asar/read.mjs'
import { packAsar, assertCanPack } from '../host/asar/pack.mjs'
import { verifyPacked } from '../host/asar/verify.mjs'
import { locateDefaultsModule, rewriteEndpoints, constantsOf } from '../host/asar/rewrite.mjs'
import { injectBadge, MARK as BADGE_MARK } from './badge.mjs'
import { isMac } from '../util/platform.mjs'
import { resignBundle } from '../util/codesign.mjs'
import { explainWriteError } from '../util/macperm.mjs'

const localBase = (cfg) => `http://127.0.0.1:${cfg.divert.port}`

export function status(cfg, profile) {
  if (!cfg.asarPath || !existsSync(cfg.asarPath)) return { layer: 'ide', pending: 1, notes: ['asar-missing'] }
  const hasOrig = Boolean(cfg.asarOrigPath) && existsSync(cfg.asarOrigPath)
  let asar
  try { asar = openAsar(cfg.asarPath) } catch (e) { return { layer: 'ide', pending: 1, notes: ['unreadable:' + e.message] } }
  const spec = profile?.asar?.defaultsModule || {}
  const loc = locateDefaultsModule(asar, spec)
  if (!loc.ok) return { layer: 'ide', pending: 1, notes: [loc.why] }
  const consts = constantsOf(readEntry(asar, loc.path).toString('utf8'))
  const isLocal = consts.length > 0 && consts.every((c) => c.includes('127.0.0.1:'))
  const mainText = readEntry(asar, '/dist/main.js')?.toString('utf8') || ''
  const badged = mainText.includes(BADGE_MARK)
  const notes = []
  if (!isLocal) notes.push('points-at-google')
  if (cfg.badge?.enabled && !badged) notes.push('badge-missing')
  if (!hasOrig && isLocal) notes.push('missing-original-backup')
  if (asar.unpacked.length === 0) notes.push('unpacked-lost')
  return { layer: 'ide', pending: notes.length, notes, local: isLocal, badged, unpacked: asar.unpacked.length, hasOrig }
}

/** 从原件（没有就先拿当前 live 当原件，前提是 live 还没被改过）准备只读源 */
function sourceFor(cfg) {
  if (existsSync(cfg.asarOrigPath)) return { path: cfg.asarOrigPath, pristine: true }
  const cur = openAsar(cfg.asarPath)
  const spec = { mustContain: ['LS_CLOUD_CODE_ENDPOINT', '--cloud_code_endpoint'] }
  const loc = locateDefaultsModule(cur, spec)
  const local = loc.ok && constantsOf(readEntry(cur, loc.path).toString('utf8')).some((c) => c.includes('127.0.0.1:'))
  return { path: cfg.asarPath, pristine: !local }
}

export function install(cfg, { apply = false, profile = null } = {}) {
  const st = status(cfg, profile)
  if (st.pending === 0) { log.info('ide: already local (noop)'); return { changed: false } }
  if (st.notes.includes('asar-missing')) { log.error('ide: app.asar 不存在'); return { changed: false, reason: 'missing' } }

  const src = sourceFor(cfg)
  if (!src.pristine) {
    log.error('ide: 当前 asar 已指向本地但缺原件备份 —— 跑 rollback --layer=ide 需要原件，先补备份再继续')
    return { changed: false, reason: 'missing-original-backup' }
  }
  const asar = openAsar(src.path)
  const sourceVersion = asarVersion(src.path)
  assertCanPack(asar)
  const spec = profile?.asar?.defaultsModule || {}
  const loc = locateDefaultsModule(asar, spec)
  if (!loc.ok) { log.error('ide: ' + loc.why + '（' + (loc.hits || []).length + ' 个候选）'); return { changed: false, reason: loc.why } }
  const rw = rewriteEndpoints(asar, { modulePath: loc.path, base: localBase(cfg) })
  if (!rw.ok) { log.error('ide: 重写失败 ' + rw.why); return { changed: false, reason: rw.why } }

  log.info(`ide: 模块 ${loc.path}  ${rw.before.join(' | ')} → ${rw.after.join(' | ')}`)
  const overrides = new Map([[loc.path, rw.override]])

  if (cfg.badge?.enabled) {
    const bd = injectBadge(asar, undefined, { watermark: cfg.watermark?.enabled !== false })
    if (!bd.ok) log.warn('ide: 角标注入失败 ' + bd.why)
    else if (bd.changed) { overrides.set(bd.path, bd.override); log.info('ide: 角标已准备（' + bd.path + '）') }
    else log.info('ide: 角标已存在')
  }
  const { buf, packedCount, unpackedCount } = packAsar(asar, overrides)
  log.info(`ide: packed=${packedCount} unpacked=${unpackedCount} size ${asar.size} → ${buf.length}`)
  if (!apply) return { changed: false, planned: true }

  const tmp = cfg.asarPath + '.new'  // 同 binary 层：写不进去先说人话（macOS 的 App 管理 TCC 是 EPERM，不是权限位）
  try {
    atomicWrite(tmp, buf)
  } catch (e) {
    const ex = explainWriteError(e, tmp)
    log.error('ide: app.asar 写不进去 —— ' + ex.message)
    if (ex.hint) for (const line of String(ex.hint).split('\n')) log.warn('  ' + line)
    return { changed: false, reason: ex.code, hint: ex.hint }
  }
  const v = verifyPacked(asar, tmp, {
    host: cfg.hostRoot,
    // unpacked 跟 asar 同级（mac 上是 Contents/Resources/app.asar.unpacked）；
    // 演练时会把 cfg.unpackedDir 指到宿主那份（只读），免得复制几百 MB
    unpackedDir: cfg.unpackedDir || join(dirname(cfg.asarPath), 'app.asar.unpacked'),
    overrides,
    // 用**源 asar 自己的版本**做"重打包不许改版本"的校验。
    // 拿画像版本比是错的：真机上见过 asar 2.38.0 + 画像 2.35.0（plist 还是 2.35），会假报 version-changed。
    expectVersion: sourceVersion,
  })
  if (!v.ok) {
    log.error('ide: 宿主口径自检不过 —— ' + v.reasons.join(', '))
    if (v.unpackedDir) log.warn('ide: unpacked 目录按 ' + v.unpackedDir + ' 校验')
    // 自检不过就别在包内留一个 7MB 的 app.asar.new：既脏了人家目录，也容易让人误以为已经改过
    try { rmSync(tmp, { force: true }) } catch {}
    return { changed: false, reason: 'verify-failed', reasons: v.reasons, tmp }
  }
  log.ok('ide: 四条自检全过')
  if (!existsSync(cfg.asarOrigPath)) copyAtomic(src.path, cfg.asarOrigPath)
  // 运行中的 Electron 会占着 app.asar：rename 会 EPERM。先试 rename，再试覆盖写，
  // 都失败就把产物留在 app.asar.new 并明确要求「关掉应用后再 ensure --apply」。
  try {
    renameSync(tmp, cfg.asarPath)
    log.ok('ide: 已写入 app.asar（原件 ' + cfg.asarOrigPath + '）')
    // macOS：Resources 是包封印的一部分，改完必须重签，否则 Gatekeeper/更新器可能拒认
    // 演练时临时目录里没有真 bundle：跳过，别报"重签失败 bundle-missing"制造噪音
    if (isMac && !cfg.rehearsal) {
      const rg = resignBundle(cfg.appBundlePath, { why: 'ide' })
      log[rg.ok ? 'ok' : 'warn']('ide: ' + (rg.ok ? '整包已重签（ad-hoc）' : '重签失败 ' + (rg.error || rg.reason) + (rg.hint ? '\n  ' + rg.hint : '')))
    }
    if (cfg.badge?.enabled) log.info('ide: 角标随 asar 生效，重启后用 agarmor badge check 复核（缺了用 badge push）')
    return { changed: true, bytes: buf.length }
  } catch {
    try {
      copyFileSync(tmp, cfg.asarPath)
      rmSync(tmp, { force: true })
      log.ok('ide: 已覆盖写入 app.asar')
      if (isMac && !cfg.rehearsal) {
        const rg = resignBundle(cfg.appBundlePath, { why: 'ide-copy' })
        if (!rg.ok) log.warn('ide: 重签失败 ' + (rg.error || rg.reason))
      }
      return { changed: true, bytes: buf.length, via: 'copy' }
    } catch {
      const keep = cfg.asarPath + '.new'
      try { renameSync(tmp, keep) } catch {}
      log.warn('ide: 应用占着 app.asar，写入失败 —— 产物留在 ' + keep)
      log.warn('ide: 完全退出 Antigravity 后跑 agarmor ensure --apply 完成落盘')
      return { changed: false, reason: 'pending-restart', staged: keep }
    }
  }
}

export function rollback(cfg) {
  if (!cfg.asarOrigPath || !existsSync(cfg.asarOrigPath)) return { restored: false, reason: 'no-original-backup' }
  // 运行中的 Electron 占着 asar：rename 会 EPERM，退回覆盖写
  try { copyAtomic(cfg.asarOrigPath, cfg.asarPath) }
  catch {
    try { copyFileSync(cfg.asarOrigPath, cfg.asarPath) }
    catch (e) { return { restored: false, reason: 'locked:' + e.code } }
  }
  if (isMac && !cfg.rehearsal) {
    const rg = resignBundle(cfg.appBundlePath, { why: 'ide-rollback' })
    if (!rg.ok) log.warn('ide: 还原后重签失败 ' + (rg.error || rg.reason))
  }
  return { restored: true }
}
