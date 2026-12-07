// macOS 写权限的"说人话"层
//
// 背景（2023 年 macOS 14 Sonoma 起的硬门槛）：
//   改**别的 app 的包**属于「App 管理」这个 TCC 服务管的范围。命令行进程没有这个授权时，
//   内核直接回 EPERM —— 不是文件权限位的问题，`sudo chown` 治不了，`sudo` 跑也照样拦。
//   只有两种解法：给宿主 App（终端/iTerm/IDE）授「App 管理」，或整包换到自己有完整控制权的位置。
//
// 判断依据：**EPERM + 目标在某个 *.app 里** ⇒ 按 App 管理处理；EACCES ⇒ 才是属主/权限位。
// 这条区分很重要：把 TCC 问题误判成 chown 问题，用户会白折腾一下午。
import { existsSync, openSync, closeSync, rmSync } from 'node:fs'
import { sep } from 'node:path'
import { PLATFORM, isMac } from './platform.mjs'

/**
 * 找到路径里最外层的 .app 段（/Applications/Antigravity.app/Contents/... → .../Antigravity.app）
 *
 * 注意：这里**不能用 path.sep** —— 分析的是 macOS 路径，而测试/诊断可能跑在 Windows 上。
 * 两种分隔符都认，才不会被宿主的 sep 带偏（踩过一次：Windows 上永远返回 null）。
 */
export function appBundleRootOf(p) {
  const s = String(p || '')
  const m = s.match(/\.app(?=$|[\\/])/i)
  if (m) return s.slice(0, m.index + 4)
  return null
}

const baseName = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || ''

export function APP_MANAGEMENT_HINT(bundle) {
  const name = baseName(bundle)
  const lines = [
    '这是 macOS 14+ 的「App 管理」保护（EPERM），不是文件权限问题 —— sudo chown 治不了它。',
    '  解法一（推荐，一次授权永久有效）：',
    '    系统设置 → 隐私与安全性 → App 管理 → 打开你正在用的终端（Terminal / iTerm / VS Code …）',
    '    授权后回到终端原样重跑本命令（不用重启、不用 tccutil reset）。',
    '  解法二（不想授权）：把整个包搬到自己完全控制的目录再改：',
    `    cp -R "${bundle}" ~/Applications/`,
    `    node bin/agarmor.mjs install --layer=binary --apply --app="$HOME/Applications/${name}"`,
    `    之后想放回原地（要 sudo）：sudo rm -rf "${bundle}" && sudo mv "$HOME/Applications/${name}" /Applications/`,
    '  自查当前进程有没有权限（成功=有，EPERM=还在拦）：',
    `    touch "${bundle}/.agarmor-probe" && rm "${bundle}/.agarmor-probe"`,
  ]
  return lines.join('\n')
}

/** 把写失败翻译成 { code, message, hint, retryable } */
export function explainWriteError(err, target, { plat = PLATFORM } = {}) {
  const code = err?.code || err?.errno || 'unknown'
  const raw = String(err?.message || err || '')
  const bundle = appBundleRootOf(target)

  if (plat === 'darwin' && code === 'EPERM' && bundle) {
    return { code: 'app-management', bundle, message: 'macOS「App 管理」拦截了对 ' + bundle + ' 的写入', hint: APP_MANAGEMENT_HINT(bundle), retryable: true }
  }
  if (code === 'EPERM' && /operation not permitted/i.test(raw)) {
    return {
      code: 'not-permitted',
      message: '没有写权限（EPERM）：' + target,
      hint: plat === 'darwin'
        ? '可能是 SIP / 只读宗卷 / App 管理三者之一；先确认这个包是你自己装的（不是系统盘上的）'
        : '目标被占用或受保护策略挡住（杀软/EFS/只读属性）',
      retryable: true,
    }
  }
  if (code === 'EACCES') {
    return {
      code: 'eacces',
      message: '文件系统权限不足（EACCES）：' + target,
      hint: plat === 'darwin'
        ? `属主不是当前用户时：sudo chown -R "$USER" "${bundle || target}"`
        : '用管理员身份重跑，或把包放到用户可写目录',
      retryable: true,
    }
  }
  if (code === 'EROFS') return { code: 'readonly-fs', message: '所在宗卷是只读的：' + target, hint: '把应用拷到可写宗卷（例如 ~/Applications）再改', retryable: true }
  if (code === 'EBUSY' || code === 'ETXTBSY') return { code: 'busy', message: '文件正被占用：' + target, hint: '完全退出 Antigravity 后重试', retryable: true }
  if (code === 'ENOSPC') return { code: 'no-space', message: '磁盘空间不足', hint: '清出空间后重试', retryable: true }
  return { code: String(code), message: raw, hint: null, retryable: false }
}

/**
 * 试写一个探针文件，判断"这个目录到底能不能写"。
 * 这才是 doctor / 安装前该问的问题 —— 比看权限位准，也比打一半补丁再失败便宜。
 */
export function writeProbe(dir, { plat = PLATFORM } = {}) {
  if (!dir) return { ok: false, code: 'no-dir', message: '目录不存在', hint: '宿主路径没解析出来：用 --app=<目录|Antigravity.app> 指定' }
  if (!existsSync(dir)) {
    return { ok: false, code: 'missing', message: '目录不存在：' + dir, hint: '宿主路径不对（该目录没有 language_server / app.asar）：用 --app 指定正确位置' }
  }
  const probe = String(dir).replace(/[\\/]+$/, '') + sep + '.agarmor-write-probe'
  try {
    const fd = openSync(probe, 'w')
    closeSync(fd)
    rmSync(probe, { force: true })
    return { ok: true }
  } catch (e) {
    const ex = explainWriteError(e, probe, { plat })
    return { ok: false, ...ex }
  }
}

/** 报告用的一行摘要 */
export function describeProbe(p) {
  return p.ok ? '可写' : `${p.code}${p.message ? '：' + p.message : ''}`
}
