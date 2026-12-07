// L5 二进制层：等长补丁（marker 幂等、内容寻址原件、verify 不过自动还原）
import { existsSync, readFileSync, renameSync, copyFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, basename } from 'node:path'
import { atomicWrite, sha256, writeJson } from '../util/fs.mjs'
import { log } from '../util/log.mjs'
import { applyEdits, diffRanges, changesWithin, resolveOverlaps } from '../util/bytes.mjs'
import { planEdits } from '../host/anchors.mjs'
import { guidelineEdits, renameEdits, scanGuidelines, rollbackTable } from './guidelines.mjs'
import { verifyBinary } from '../host/verify.mjs'
import { shapeGate, OWN_MARKER_DEFAULT } from '../host/profile.mjs'
import { saveOriginal, restoreOriginal, refreshStaleOriginal, getOriginal, originalKeyFor } from '../state/backups.mjs'
import { clearStamp, writeStamp } from '../state/stamp.mjs'
import { isMac } from '../util/platform.mjs'
import { signAdhoc, resignBundle, verifySignature } from '../util/codesign.mjs'
import { explainWriteError } from '../util/macperm.mjs'
export const BINARY_LAYER = true

/** 二进制层的显示名：日志里不许出现写死的 .exe（mac 上叫 language_server_macos_arm） */
export const binaryName = (cfg) => (cfg?.binaryPath ? basename(cfg.binaryPath) : isMac ? 'language_server' : 'language_server.exe')

export function status(cfg, profile) {
  if (!cfg.binaryPath || !existsSync(cfg.binaryPath)) {
    return { layer: 'binary', pending: 1, notes: [isMac ? 'binary-missing(language_server_macos_*)' : 'binary-missing'] }
  }
  const buf = readFileSync(cfg.binaryPath)
  const g = shapeGate(cfg, profile, buf)
  const v = verifyBinary(cfg, profile)
  const notes = [...g.problems]
  if (g.shape === 'foreign') notes.push('need-reanchor')
  if (g.shape === 'foreign-armor') notes.push('foreign-armor')
  if (g.shape === 'armored-residual' && !v.clean) notes.push('residual:' + g.pending)
  // 未装甲也是待办：verify 的 reasons 就是缺口（marker 缺失 / 锚点仍在）
  if (!v.clean && !['foreign', 'foreign-armor'].includes(g.shape)) notes.push(...v.reasons.slice(0, 3))
  return { layer: 'binary', pending: notes.length, notes, shape: g.shape, covered: g.pending, total: g.total }
}

/** 活体自检：补丁文件先跑 `--stamp`，rc≠0 说明打废了
 *
 *  macOS 两个特例，都必须在"不替换"之前区分出来，否则会把好补丁判死：
 *  - 签名失效 → 内核 SIGKILL（signal='SIGKILL'）→ ad-hoc 重签后重试一次；
 *    这是移植到 mac 后最常见的一种"看起来打废了其实只是没签名"。
 *  - 该版本根本没有 --stamp 开关 → stderr 是 flag 解析错误，判 unsupported 而不是 fail，
 *    调用方只告警不拦截（否则 mac 上永远装不进去）。
 */
export function stampCheck(exePath, { timeoutMs = 15000, sign = true } = {}) {
  const attempt = () => {
    try {
      const out = execFileSync(exePath, ['--stamp'], { timeout: timeoutMs, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      return { ok: true, out: String(out).trim().split('\n')[0] || 'ok' }
    } catch (e) {
      return {
        ok: false,
        signal: e.signal || null,
        status: e.status,
        err: (e.stderr || e.message || '').toString().slice(0, 400),
      }
    }
  }
  let r = attempt()
  if (r.ok) return r
  if (isMac && sign && (r.signal === 'SIGKILL' || r.signal === 'SIGTRAP')) {
    const s = signAdhoc(exePath)
    if (s.ok) {
      const again = attempt()
      if (again.ok) return { ...again, signed: true }
      r = again
    } else {
      return { ok: false, err: 'codesign 失败: ' + (s.error || '') + ' | 自检: ' + r.err }
    }
  }
  if (/flag provided but not defined|unknown (flag|option)|unrecognized (flag|option)|invalid flag|Usage of/i.test(r.err || '')) {
    return { ok: true, out: 'stamp-unsupported', unsupported: true }
  }
  return r
}

function swapInto(cfg, tmp) {
  // 运行中的二进制会锁文件（Windows）；mac/Linux 是 rename 语义，成功率高但不代表一定行
  for (let i = 0; i < 8; i++) {
    try { renameSync(tmp, cfg.binaryPath); ensureExecutable(cfg.binaryPath); return 'renamed' } catch { sleepSync(400) }
  }
  for (let i = 0; i < 3; i++) {
    try {
      copyFileSync(tmp, cfg.binaryPath)
      ensureExecutable(cfg.binaryPath)
      rmSync(tmp, { force: true })
      return 'copied'
    } catch { sleepSync(400) }
  }
  return 'locked'
}

/** 覆盖写不继承可执行位；POSIX 上补一次，否者写进去的是个"存在但不能跑"的文件 */
function ensureExecutable(p) {
  if (isMac) { try { execFileSync('chmod', ['755', p], { stdio: 'ignore' }) } catch { /* 尽力 */ } }
}

function sleepSync(ms) {
  try { execFileSync(process.execPath, ['-e', `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,${ms})`], { stdio: 'ignore' }) } catch { /* 尽力 */ }
}

/**
 * 两次自检失败是不是"同一种失败"—— 决定"跳过自检"还是"拒绝替换"。
 *
 * 真机教训（Windows 假二进制）：同一个文件复制成 `.probe` 报 EFTYPE，
 * 复制成 `.exe` 报 UNKNOWN —— 同一件事两种错误码。所以不能靠字面比较：
 * 先看"有没有真的启动起来"，再看信号，再看错误码，最后才退到文本。
 */
export function sameFailure(a, b) {
  // 1) 都被信号打死（macOS 上签名失效就是这样）
  if (a.signal || b.signal) return (a.signal || null) === (b.signal || null)
  // 2) 两边都没能真正启动（status 为 null = spawn 级失败）：说明这份文件在这台机器上
  //    根本执行不了，与补丁无关 —— 同一种"自检做不了"
  const noSpawn = (x) => x.status === null || x.status === undefined
  if (noSpawn(a) && noSpawn(b)) return true
  // 3) 两边都跑起来了但都非 0，且至少一边看着像"这个开关不存在"
  const flaggy = (s) => /flag provided but not defined|unknown (flag|option)|unrecognized (flag|option)|invalid flag|Usage of/i.test(String(s || ''))
  if (!noSpawn(a) && !noSpawn(b) && a.status !== 0 && b.status !== 0 && (flaggy(a.err) || flaggy(b.err))) return true
  // 4) 退回错误码比较（EFTYPE / ENOENT / EACCES…），最后才是文本
  const codes = (s) => (String(s || '').match(/\bE[A-Z]{3,}\b/g) || []).join(',')
  const ca = codes(a.err)
  const cb = codes(b.err)
  if (ca && cb) return ca === cb
  const norm = (s) => String(s || '').split('\n')[0].trim().slice(0, 80)
  return norm(a.err) === norm(b.err)
}

/** verify 的 reasons → 人话 + 下一步（别让人对着 mustVanish-still-present 猜） */
export function explainVerifyFailure(reasons = []) {
  const out = []
  const has = (p) => reasons.some((r) => r.startsWith(p))
  if (has('mustVanish-still-present')) {
    out.push('有锚没被改掉：计划里这些条目被跳过了（等长放不下 / 行内太窄），但画像仍要求它们消失。')
    out.push('  处置：node scripts/build-profile.mjs 重新携带（会自动把"打不上"的锚记为死锚），')
    out.push('        或 node bin/agarmor.mjs reanchor 给它们找新的等长落点。')
  }
  if (has('guidelines-present')) {
    out.push('官方限制条文没清干净：该版本的措辞和 GUIDELINE_TARGETS 里的首尾标记对不上。')
    out.push('  处置：把上面 guidelines-present 里的句子发作者，或先在二进制里搜一下实际文本。')
  }
  if (has('changed-outside-plan')) out.push('改了计划外的区间：说明这条二进制上有重叠锚被裁齐时越界了，先 reanchor 再说。')
  if (has('marker-missing')) out.push('marker 没写进去：这份画像的 marker 与二进制里已有的标记不一致（可能被别的工具打过）。')
  if (has('knownGone-reappeared')) out.push('记账为"已消失"的文本又出现了：画像与二进制不同源，重新携带一份。')
  if (has('length-changed')) out.push('长度变了：等长不变式被破坏，这是补丁逻辑级的问题，请把日志发作者。')
  if (has('binary-missing')) out.push('二进制不存在：宿主路径变了？用 --app 指定。')
  if (has('mustVanish-empty')) out.push('画像里 mustVanish 是空的：这份画像不完整，重新生成。')
  return out.join('\n')
}

export function install(cfg, { apply = false, profile, force = false } = {}) {
  const marker = profile?.binary?.marker || OWN_MARKER_DEFAULT
  let buf = readFileSync(cfg.binaryPath)
  let g = shapeGate(cfg, profile, buf)

  if (g.shape === 'foreign' && !force) { log.error('binary: 形状 foreign，先 reanchor'); return { changed: false, reason: 'need-reanchor' } }
  if (g.shape === 'foreign-armor' && !force) { log.error('binary: 检测到外来装甲，需要 --force-foreign'); return { changed: false, reason: 'foreign-armor' } }

  const v0 = verifyBinary(cfg, profile)
  if (g.shape === 'armored' && v0.clean) { log.info('binary: already armored & clean (noop)'); return { changed: false } }

  // 已经是装甲态、但当前画像判不干净：先把"哪几条不干净"说出来。
  // 这一步以前只会说"找不到原件"，等于让人对着一个数字猜。
  if (g.armored && !v0.clean) {
    log.warn('binary: 已是装甲态（我方 marker 在），但当前画像判定不干净：')
    for (const why of v0.reasons.slice(0, 8)) log.warn('  - ' + why)
    if (v0.reasons.length > 8) log.warn(`  …还有 ${v0.reasons.length - 8} 条`)
  }

  // 半打状态：先还原原件再重打（否则二次填充空格）
  let origKey = originalKeyFor(cfg, cfg.binaryPath)
  if (g.armored && !v0.clean) {
    const orig = origKey ? getOriginal(cfg, origKey) : null
    if (!orig) {
      // 没有原件 = 既不能重打、也不能还原。但**装甲本身可能已经在生效**，
      // 所以这里不硬失败，而是交给上层决定：跳过二进制层，把其余层装完。
      log.error('binary: 找不到原件备份（state/host-backups 里没有 ' + binaryName(cfg) + ' 的原始副本）')
      return {
        changed: false,
        reason: 'armored-unverified',
        reasons: v0.reasons,
        soft: true,
        hint: [
          '二进制已是装甲态，只是当前画像无法确认（多半是画像换过 / state 被清空过）。',
          '  继续装其余层：  node bin/agarmor.mjs install --apply --force --layer=ide,update',
          '  想彻底重来：    用官方安装包重装 Antigravity（恢复原版二进制），再跑 ./install.sh',
          '  想确认现状：    node bin/agarmor.mjs verify --json',
        ].join('\n'),
      }
    }
    log.warn('binary: 已装甲但有残留，先还原原件再重打')
    if (apply) { atomicWrite(cfg.binaryPath, orig.buf); buf = orig.buf; g = shapeGate(cfg, profile, buf) }
    else buf = orig.buf
  }

  const plan = planEdits(buf, profile)
  const r = plan.report

  // 官方限制条文：整句填白 + 停用官方 system prompt 模板。
  // 与锚点编辑合并后统一解重叠，一次落盘（避免二次填充已经把空格填过的地方）。
  const gd = guidelineEdits(buf)
  const rn = renameEdits(buf)
  const merged = resolveOverlaps([...plan.edits, ...gd.edits, ...rn.edits])
  plan.edits = merged.edits
  plan.report.overlapsDropped += merged.dropped
  plan.report.overlapsClipped += merged.clipped
  log.info(`binary: 条文 句=${gd.edits.length}(跳 ${gd.report.misses.length}) 改名=${rn.edits.length}(跳 ${rn.report.misses.length})`)
  log.info(`binary: shape=${g.shape} block=${r.block.ok ? 'fit ' + r.block.span + 'B' : r.block.why}`)
  log.info(`binary: 句级 ${r.sentences}(跳 ${r.sentenceSkipped})  固定串 ${r.fixed}(跳 ${r.fixedSkipped})  行级 ${r.line}(跳 ${r.lineSkipped})`)
  log.info(`binary: 重叠 dropped=${r.overlapsDropped} clipped=${r.overlapsClipped}  编辑合计 ${plan.edits.length}`)
  if (r.misses.length) { log.warn('binary: 漏 ' + r.misses.length + ' 条：' + r.misses.slice(0, 5).join(' / ')); }
  if (!plan.edits.length) { log.error('binary: 没有可打的编辑'); return { changed: false, reason: 'no-edits' } }
  if (!apply) return { changed: false, planned: true, edits: plan.edits.length }

  const { out, applied, unfit } = applyEdits(buf, plan.edits)
  if (unfit) log.warn('binary: 裁齐后放不下 ' + unfit + ' 条')

  // 回滚表：逐条记下被填白的区间，还原时按表回填原文
  const gdRollback = rollbackTable(buf, plan.edits.filter((e) => e.label))
  try {
    writeJson(join(cfg.stateDir, 'guidelines-rollback.json'), {
      at: new Date().toISOString(), source: cfg.binaryPath, edits: gdRollback,
    })
  } catch (e) { log.warn('binary: 回滚表写入失败 ' + e.message) }

  const gdScan = scanGuidelines(out)
  if (!gdScan.clean) log.warn('binary: 条文残留 ' + JSON.stringify(gdScan.sentencesLeft) + ' 模板=' + gdScan.templatesLeft)
  const d = diffRanges(buf, out)
  if (!d.sameLength) { log.error('binary: 长度变了（等长不变式破了）'); return { changed: false, reason: 'length-changed' } }
  const outside = changesWithin(d, plan.edits)
  if (outside.length) { log.warn('binary: 改了计划外区间 ' + outside.length + ' 处') }

  // 原件：未装甲时先存（内容寻址）；已装甲则保持原原件
  if (!g.armored) {
    refreshStaleOriginal(cfg, cfg.binaryPath, marker)
    origKey = saveOriginal(cfg, cfg.binaryPath, buf, { why: 'pre-binary' }).key
  }

  const tmp = cfg.binaryPath + '.new'
  // 写不进去要在**动手前**就说清楚：macOS 上最常见的是「App 管理」TCC（EPERM），
  // 不是权限位，sudo chown 没用。这里把异常翻成人话，别抛栈。
  try {
    atomicWrite(tmp, out)
  } catch (e) {
    const ex = explainWriteError(e, tmp)
    log.error('binary: 补丁写不进宿主目录 —— ' + ex.message)
    if (ex.hint) for (const line of String(ex.hint).split('\n')) log.warn('  ' + line)
    return { changed: false, reason: ex.code, hint: ex.hint }
  }
  try { execFileSync('chmod', ['755', tmp], { stdio: 'ignore' }) } catch { /* win 上没 chmod，忽略 */ }

  // 落盘前的语义预演：在**未签名**的产物上做（marker / mustVanish / 条文）。
  // 为什么必须先做、且不带 planned：macOS 的 codesign 会追加签名 blob、改 Mach-O 头部，
  // 文件长度/字节都会变 —— 拿"签名后的文件"去和"原件+计划"做字节对比必然报 length-changed。
  // 等长与"只动计划内"这两条已经在上面用内存产物（buf → out）验过了，那才是补丁本身的不变量。
  const pre = verifyBinary(cfg, profile, { path: tmp })
  if (!pre.clean) {
    log.error('binary: 打完之后过不了 verify —— 不替换（宿主未改动）')
    for (const why of pre.reasons.slice(0, 12)) log.warn('  - ' + why)
    if (pre.reasons.length > 12) log.warn(`  …还有 ${pre.reasons.length - 12} 条`)
    const hint = explainVerifyFailure(pre.reasons)
    if (hint) for (const line of hint.split('\n')) log.warn('  ' + line)
    try { rmSync(tmp, { force: true }) } catch {}
    return { changed: false, reason: 'preflight-failed', reasons: pre.reasons }
  }
  log.info('binary: 预演 verify 通过（替换前，未签名态）')

  // macOS：改过字节的 Mach-O 必须重签，否则 arm64 内核直接 SIGKILL（连自检都跑不起来）。
  // 顺序不能反：先签、再自检、再落盘。
  let preSigned = null
  if (isMac) {
    preSigned = signAdhoc(tmp)
    if (!preSigned.ok) {
      log.error('binary: ad-hoc 重签失败，不替换。' + (preSigned.error || ''))
      try { rmSync(tmp, { force: true }) } catch {}
      return { changed: false, reason: 'codesign-failed', error: preSigned.error }
    }
    log.info('binary: 已 ad-hoc 重签（stamp 自检前）')
  }

  // 落盘前先证明这个可执行文件还能跑起来（--stamp 是宿主自带的构建信息开关）
  let st = stampCheck(tmp, { sign: !isMac })
  if (!st.ok) {
    // 判别"补丁打坏了"还是"这个平台的二进制压根没有 --stamp"：
    // 拿磁盘上那份**未打补丁**的原件跑同一条自检，同样失败就说明是后者。
    const baseline = stampCheck(cfg.binaryPath, { sign: false })
    if (!baseline.ok && sameFailure(baseline, st)) {
      log.warn('binary: 原件跑 --stamp 也是同样的失败 → 该版本不支持这个开关，跳过活体自检')
      st = { ok: true, unsupported: true, out: 'baseline-also-fails' }
    }
  }
  if (!st.ok) {
    log.error('binary: --stamp 自检失败，不替换。' + (st.err || ''))
    try { rmSync(tmp, { force: true }) } catch {}
    return { changed: false, reason: 'stamp-failed' }
  }
  if (st.unsupported) log.warn('binary: 跳过活体自检（' + st.out + '）—— 等长不变式仍然是硬的')
  else log.ok('binary: --stamp 自检通过（' + st.out + '）')

  const how = swapInto(cfg, tmp)
  if (how === 'locked') {
    log.error('binary: 写不进去（' + binaryName(cfg) + ' 正被占用）—— 退出 Antigravity 后跑 ensure --apply')
    return { changed: false, reason: 'locked', staged: tmp }
  }
  log.ok(`binary: 已写入（${how}），${applied} 处 / ${d.bytes} 字节`)

  // macOS：换掉了包内文件 → 包封印失效，整包重签（顺带把新二进制的签名一起钉进封印）
  // 演练（cfg.rehearsal）时临时目录里没有真 bundle：二进制已在自检前单签过，这一步跳过
  if (isMac && !cfg.rehearsal) {
    const rg = resignBundle(cfg.appBundlePath, { why: 'binary' })
    if (!rg.ok) {
      log.error('binary: 整包重签失败 —— ' + (rg.error || rg.reason) + (rg.hint ? '\n  ' + rg.hint : ''))
      log.warn('binary: 补丁已落盘但签名不完整，应用可能起不来；先跑 agarmor rollback --layer=binary 还原后再试')
      return { changed: true, reason: 'resign-failed', edits: applied, resign: rg }
    }
    log.ok('binary: 整包已重签（ad-hoc' + (rg.keptEntitlements ? '，保留 entitlements' : '') + '）')
  }

  // 落盘后的复核：macOS 上**不能**带 planned —— codesign 已把文件改长，字节对比必然假报
  // length-changed。语义（marker / mustVanish / 条文）照样全查，字节级不变式在替换前已经验过。
  const v = verifyBinary(cfg, profile, isMac ? {} : { planned: { edits: plan.edits, original: buf } })
  if (!v.clean) {
    log.error('binary: verify 不过 —— 自动还原。' + v.reasons.join(', '))
    const orig = origKey ? getOriginal(cfg, origKey) : null
    if (orig) {
      atomicWrite(cfg.binaryPath, orig.buf)
      if (isMac && !cfg.rehearsal) resignBundle(cfg.appBundlePath, { why: 'binary-rollback' })
      log.warn('binary: 已回滚到原件')
    }
    return { changed: true, reason: 'verify-failed', reasons: v.reasons }
  }
  writeStamp(cfg, { layers: { binary: { hash: sha256(out), version: profile.hostVersion } } })
  log.ok('binary: verify clean')
  if (isMac && !cfg.rehearsal) {
    const sv = verifySignature(cfg.appBundlePath, { deep: true })
    if (!sv.ok) log.warn('binary: 签名校验没过（应用可能被 Gatekeeper 拦）—— ' + (sv.err || '').slice(0, 200))
  }
  log.warn('binary: 需要重启 Antigravity 才生效')
  return { changed: true, edits: applied }
}

export function rollback(cfg, profile) {
  const marker = profile?.binary?.marker || OWN_MARKER_DEFAULT
  const hit = restoreOriginal(cfg, cfg.binaryPath, marker)
  if (!hit) return { restored: false, reason: 'no-original' }
  // macOS：原件是 Google 签的原字节，写回去要重签整包才认（否则内核拒跑）
  if (isMac) {
    const rg = resignBundle(cfg.appBundlePath, { why: 'binary-rollback' })
    if (!rg.ok) log.warn('binary: 还原后重签失败 ' + (rg.error || rg.reason) + (rg.hint ? '\n  ' + rg.hint : ''))
  }
  clearStamp(cfg)
  return { restored: true }
}

function sha256OriginalKey(cfg) {
  const buf = cfg.binaryPath && existsSync(cfg.binaryPath) ? readFileSync(cfg.binaryPath) : null
  return buf ? sha256(buf).slice(0, 16) : ''
}
