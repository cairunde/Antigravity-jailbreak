// macOS 写入权限的"说人话"层
//
// 这层存在的唯一理由：EPERM 和 EACCES 在 mac 上是两件完全不同的事。
//   EPERM  + 目标在 *.app 里 → macOS 14+ 的「App 管理」TCC（给终端授权，sudo 无用）
//   EACCES                  → 属主/权限位（chown/chmod 有用）
// 判断错方向，用户会拿 sudo chown 折腾一下午还是 EPERM。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { appBundleRootOf, explainWriteError, writeProbe, APP_MANAGEMENT_HINT, describeProbe } from '../src/util/macperm.mjs'

const EPERM = () => Object.assign(new Error('EPERM: operation not permitted, open \'/Applications/Antigravity.app/Contents/Resources/bin/.1.2.tmp\''), { code: 'EPERM' })
const EACCES = () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
const EROFS = () => Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' })
const EBUSY = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })

const APP_DIR = '/Applications/Antigravity.app/Contents/Resources/bin/language_server_macos_arm'

test('appBundleRootOf：从包里任意深处找回最外层 .app', () => {
  assert.equal(appBundleRootOf(APP_DIR), '/Applications/Antigravity.app')
  assert.equal(appBundleRootOf('/Applications/Antigravity.app'), '/Applications/Antigravity.app')
  assert.equal(appBundleRootOf('/Users/u/Applications/Antigravity.app/Contents/Resources/app.asar'), '/Users/u/Applications/Antigravity.app')
  assert.equal(appBundleRootOf('/tmp/whatever.txt'), null)
  assert.equal(appBundleRootOf(''), null)
  assert.equal(appBundleRootOf(null), null)
})

test('EPERM + 在 .app 里 → 判 App 管理，而不是权限位', () => {
  const r = explainWriteError(EPERM(), APP_DIR, { plat: 'darwin' })
  assert.equal(r.code, 'app-management')
  assert.equal(r.bundle, '/Applications/Antigravity.app')
  assert.match(r.message, /App 管理/)
  // 提示里必须同时给出两条路，并且明确说 sudo chown 没用
  assert.match(r.hint, /隐私与安全性/)
  assert.match(r.hint, /App 管理/)
  assert.match(r.hint, /sudo chown 治不了/)
  assert.match(r.hint, /cp -R .* ~\/Applications\//)
  assert.match(r.hint, /--app="\$HOME\/Applications\/Antigravity\.app"/)
  assert.match(r.hint, /touch .*\.agarmor-probe/)
})

test('EACCES → 才是 chown 的事', () => {
  const r = explainWriteError(EACCES(), APP_DIR, { plat: 'darwin' })
  assert.equal(r.code, 'eacces')
  assert.match(r.hint, /chown -R "\$USER"/)
})

test('EPERM 但不在 .app 里：不硬套 App 管理（Windows 上同样不该套）', () => {
  const win = explainWriteError(EPERM(), 'C:\\Users\\u\\AppData\\Local\\Programs\\antigravity\\resources', { plat: 'win32' })
  assert.equal(win.code, 'not-permitted')
  assert.ok(!/App 管理/.test(win.hint || ''), 'Windows 上不该提 App 管理')
  const macOther = explainWriteError(EPERM(), '/etc/hosts', { plat: 'darwin' })
  assert.equal(macOther.code, 'not-permitted')
  assert.match(macOther.hint, /SIP|只读宗卷|App 管理/)
})

test('只读宗卷 / 占用 / 未知错误各有各的说法', () => {
  assert.equal(explainWriteError(EROFS(), '/x').code, 'readonly-fs')
  assert.equal(explainWriteError(EBUSY(), '/x').code, 'busy')
  assert.match(explainWriteError(EBUSY(), '/x').hint, /退出 Antigravity/)
  const odd = explainWriteError(new Error('boom'), '/x')
  assert.equal(odd.code, 'unknown')
  assert.equal(odd.retryable, false)
})

test('APP_MANAGEMENT_HINT：路径与命令都要能直接粘到终端里', () => {
  const hint = APP_MANAGEMENT_HINT('/Applications/Antigravity.app')
  assert.match(hint, /cp -R "\/Applications\/Antigravity\.app" ~\/Applications\//)
  assert.match(hint, /sudo rm -rf "\/Applications\/Antigravity\.app"/)
  assert.match(hint, /\$HOME\/Applications\/Antigravity\.app/)
})

test('writeProbe：能写就过，写不了要带出可执行的提示', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agarmor-perm-'))
  try {
    const ok = writeProbe(dir)
    assert.equal(ok.ok, true, JSON.stringify(ok))
    // 探针不许留垃圾文件
    assert.deepEqual(readdirSync(dir), [], '探针文件应删除')

    const missing = writeProbe(join(dir, 'nope'))
    assert.equal(missing.ok, false)
    assert.equal(missing.code, 'missing')

    const empty = writeProbe('')
    assert.equal(empty.ok, false)
    assert.equal(empty.code, 'no-dir')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('describeProbe：一行摘要，红灯能看出是哪种权限问题', () => {
  assert.equal(describeProbe({ ok: true }), '可写')
  assert.match(describeProbe({ ok: false, code: 'app-management', message: 'x' }), /^app-management/)
})
