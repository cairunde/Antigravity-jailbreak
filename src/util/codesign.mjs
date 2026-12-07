// macOS 代码签名
//
// 为什么非做不可（Windows 没有对应物，所以这是移植时最容易漏的一环）：
//  1) Apple Silicon 上**任何**可执行文件都必须带有效签名，内核才允许 exec。
//     改一个字节 → 签名失效 → CPU 直接 SIGKILL（"Killed: 9"），连 --stamp 自检都跑不起来。
//     所以二进制补丁必须先 ad-hoc 重签，再自检、再落盘。
//  2) 改 Contents/Resources/app.asar 会破坏包封印（bundle seal）。已装好的应用通常仍能启动，
//     但 LaunchServices / 更新器 / 首次启动校验可能炸，所以打完 asar 也顺手重签整包。
//
// 重签是 ad-hoc（-s -），不需要开发者证书，也不需要 sudo（前提是文件本人可写）。
// 代价：签名不再是 Google 的，凡是对「签名身份」较真的地方（公证、部分 MDM）会不一样。
import { existsSync, openSync, closeSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

export const CODESIGN = '/usr/bin/codesign'
export const XATTR = '/usr/bin/xattr'

const isMac = process.platform === 'darwin'

/** Mach-O 魔数（含 FAT 与字节序两种） */
const MACHO_MAGIC = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca])

export function isMachO(buf) {
  if (!buf || buf.length < 4) return false
  return MACHO_MAGIC.has(buf.readUInt32BE(0))
}

function run(bin, args, { timeoutMs = 180000 } = {}) {
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: timeoutMs })
  return {
    ok: r.status === 0,
    status: r.status,
    out: String(r.stdout || '').trim(),
    err: String(r.stderr || '').trim(),
    error: r.error ? r.error.message : null,
  }
}

/** 签名校验：--deep --strict 会把嵌套的 language_server 也算进去 */
export function verifySignature(target, { deep = true } = {}) {
  if (!isMac) return { ok: true, skipped: 'not-macos' }
  if (!existsSync(target)) return { ok: false, reason: 'missing', target }
  const args = ['--verify', '--verbose=2', ...(deep ? ['--deep', '--strict'] : []), target]
  const r = run(CODESIGN, args)
  return { ok: r.ok, out: r.out, err: r.err, target }
}

/** 签名身份（"Signature=adhoc" 说明是我们重签的） */
export function signatureInfo(target) {
  if (!isMac) return { ok: true, skipped: 'not-macos' }
  const r = run(CODESIGN, ['-dv', '--verbose=2', target], { timeoutMs: 30000 })
  const info = {}
  for (const line of (r.err + '\n' + r.out).split('\n')) {
    const m = line.match(/^(Identifier|Signature|TeamIdentifier|Authority|Format)=(.+)$/)
    if (m) info[m[1]] = m[2].trim()
  }
  return { ok: r.ok, info, raw: (r.err || r.out).slice(0, 800) }
}

/**
 * ad-hoc 重签。先试着保留原件里的 entitlements（Electron 的 JIT / 动态库放行要靠它），
 * 保留不成再退到纯 ad-hoc —— 后者更保险但会丢 entitlements。
 */
export function signAdhoc(target, { deep = false, timeoutMs = 300000 } = {}) {
  if (!isMac) return { ok: true, skipped: 'not-macos' }
  if (!existsSync(target)) return { ok: false, reason: 'missing', target }
  const base = ['--force', '--sign', '-']
  if (deep) base.push('--deep')
  const attempts = [
    [...base, '--preserve-metadata=entitlements', target],
    [...base, target],
  ]
  let last = null
  for (const args of attempts) {
    const r = run(CODESIGN, args, { timeoutMs })
    last = r
    if (r.ok) return { ok: true, args, keptEntitlements: args.includes('--preserve-metadata=entitlements') }
  }
  return { ok: false, target, error: last?.err || last?.error || `codesign rc=${last?.status}` }
}

/** 打完包里的东西之后：整包重签 + 校验 + 摘隔离标记。任一失败都要说清下一步。 */
export function resignBundle(appPath, { why = '' } = {}) {
  if (!isMac) return { ok: true, skipped: 'not-macos' }
  if (!appPath || !existsSync(appPath)) return { ok: false, reason: 'bundle-missing', appPath }

  const deep = signAdhoc(appPath, { deep: true })
  let verify = deep.ok ? verifySignature(appPath, { deep: true }) : { ok: false, err: deep.error }
  let used = deep

  // --deep 在某些 Electron 包上会被嵌套桥签卡住，退一步只签外层（资源封印照样更新）
  if (!verify.ok) {
    const shallow = signAdhoc(appPath, { deep: false })
    if (shallow.ok) {
      used = shallow
      verify = verifySignature(appPath, { deep: false })
    }
  }

  stripQuarantine(appPath)
  if (!verify.ok) {
    return {
      ok: false, reason: 'codesign-failed', appPath, why,
      error: used.error || verify.err || verify.out,
      hint: '手动重签：codesign --force --deep --sign - "' + appPath + '"；或重装 Antigravity 后重跑安装',
    }
  }
  return { ok: true, appPath, why, keptEntitlements: Boolean(used.keptEntitlements), deep: used === deep }
}

/** 摘掉 com.apple.quarantine：从网上下载的包里带着它，重签后第一次启动会被拦 */
export function stripQuarantine(target) {
  if (!isMac || !existsSync(target)) return { ok: false, skipped: true }
  const r = run(XATTR, ['-dr', 'com.apple.quarantine', target], { timeoutMs: 120000 })
  return { ok: r.ok, out: r.out, err: r.err }
}

export function quarantineOf(target) {
  if (!isMac || !existsSync(target)) return ''
  const r = run(XATTR, ['-p', 'com.apple.quarantine', target], { timeoutMs: 30000 })
  return r.ok ? r.out : ''
}

/** 文件是否可写（决定要不要提示 sudo chown） */
export function writableHint(appPath) {
  if (!isMac) return { ok: true }
  const probe = `${appPath}/.agarmor-write-probe`
  try {
    // 用 open 试写，失败会抛（不依赖外部命令）
    const fd = openSync(probe, 'w')
    closeSync(fd)
    rmSync(probe, { force: true })
    return { ok: true }
  } catch (e) {
    return {
      ok: false,
      reason: e.code || e.message,
      hint: '包在 /Applications 下但当前用户没有写权限。二选一：\n' +
            '   sudo chown -R "$USER" "' + appPath + '"\n' +
            '   或把 Antigravity.app 拖到 ~/Applications 后加 --app 指定',
    }
  }
}
