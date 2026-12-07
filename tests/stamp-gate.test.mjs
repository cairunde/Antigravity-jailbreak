// 「--stamp 自检失败」的两种结局：该跳过，还是该拒绝
//
// 这是二进制层最关键的一道判据：判错一次，要么把好补丁拦下（使用者白跑一轮），
// 要么把打废的二进制写进去（应用起不来）。真机上踩过的坑：
//   同一个文件复制成 .probe 报 EFTYPE，复制成 .exe 报 UNKNOWN —— 同一件事两种错误码，
//   靠字面比较就会把"该跳过"误判成"该拒绝"。
import test from 'node:test'
import assert from 'node:assert/strict'
import { sameFailure, stampCheck, explainVerifyFailure } from '../src/layers/binary.mjs'

const spawnFail = (err) => ({ ok: false, signal: null, status: null, err })
const exitWith = (status, err = '') => ({ ok: false, signal: null, status, err })
const killed = (signal) => ({ ok: false, signal, status: null, err: '' })

test('两边都是 spawn 级失败 → 同一种（这份二进制在这台机器上跑不了）', () => {
  // 真实观测：同一内容两个扩展名给出不同错误码
  assert.equal(sameFailure(spawnFail('spawnSync a.exe.probe EFTYPE'), spawnFail('spawnSync a.exe UNKNOWN')), true)
  assert.equal(sameFailure(spawnFail('spawnSync x ENOEXEC'), spawnFail('spawnSync y EFTYPE')), true)
})

test('一边根本没启动、一边正常跑了 → 不是同一种（说明补丁把文件弄坏了）', () => {
  assert.equal(sameFailure(spawnFail('spawnSync a EFTYPE'), exitWith(0, '')), false)
  assert.equal(sameFailure(exitWith(0, ''), spawnFail('spawnSync a EFTYPE')), false)
  assert.equal(sameFailure(spawnFail('spawnSync a EFTYPE'), exitWith(1, 'boom')), false)
})

test('同信号才算同一种（macOS 签名失效是 SIGKILL）', () => {
  assert.equal(sameFailure(killed('SIGKILL'), killed('SIGKILL')), true)
  assert.equal(sameFailure(killed('SIGKILL'), killed('SIGSEGV')), false)
  assert.equal(sameFailure(killed('SIGKILL'), exitWith(1, '')), false)
})

test('两边都非 0 且像"没这个开关" → 同一种（该版本没有 --stamp）', () => {
  assert.equal(sameFailure(exitWith(2, 'flag provided but not defined: -stamp'), exitWith(1, 'nope')), true)
  assert.equal(sameFailure(exitWith(1, 'x'), exitWith(2, 'unknown flag: --stamp')), true)
  assert.equal(sameFailure(exitWith(1, 'boom'), exitWith(2, 'bang')), false, '看不出是开关问题就别放过')
})

test('错误码一致也算同一种', () => {
  assert.equal(sameFailure(exitWith(1, 'EACCES on /x'), exitWith(1, 'EACCES on /y')), true)
  assert.equal(sameFailure(exitWith(1, 'EACCES /x'), exitWith(1, 'ENOENT /x')), false)
})

test('stampCheck：真的跑不起来也不抛异常，返回结构化结果', () => {
  const r = stampCheck('/definitely/not/here/binary', { sign: false, timeoutMs: 3000 })
  assert.equal(r.ok, false)
  assert.ok(typeof r.err === 'string')
})

test('explainVerifyFailure：每条原因都给出可执行动作', () => {
  const a = explainVerifyFailure(['mustVanish-still-present:Runtime Policy Guardian'])
  assert.match(a, /重新携带|reanchor/)
  const b = explainVerifyFailure(['guidelines-present:{"captcha_ban":1},tpl=0'])
  assert.match(b, /条文|措辞/)
  const c = explainVerifyFailure(['changed-outside-plan:3'])
  assert.match(c, /reanchor/)
  const d = explainVerifyFailure(['marker-missing'])
  assert.match(d, /marker/)
  assert.equal(explainVerifyFailure([]), '')
  assert.equal(explainVerifyFailure(['完全未知的原因']), '', '不认识的原因不瞎编')
})

// ── macOS 的"签名会改长度"这条坑，必须在单测里钉住 ──────────────────────
test('verifyBinary：拿签名后的文件比"未签名原件+计划"必然假报 length-changed', async () => {
  const { verifyBinary } = await import('../src/host/verify.mjs')
  const { applyEdits } = await import('../src/util/bytes.mjs')
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const marker = '**[ARMOR v3]'
  const probe = 'You are an expert in code analysis.'
  const original = Buffer.from(`head\n${probe}\n${marker}\ntail`, 'utf8')
  const at = original.indexOf(probe)
  const edits = [{ from: at, to: at + probe.length, repl: 'X'.repeat(probe.length) }]
  const { out } = applyEdits(original, edits)
  assert.equal(out.length, original.length, '内存产物必须是等长的')

  // 模拟 codesign：在末尾追加签名 blob（真机上就是这样把文件改长）
  const signed = Buffer.concat([out, Buffer.alloc(64, 0x5a)])
  assert.ok(signed.length > out.length)

  const dir = mkdtempSync(join(tmpdir(), 'agarmor-signed-'))
  try {
    const path = join(dir, 'language_server')
    writeFileSync(path, signed)
    const profile = {
      binary: { marker },
      verify: { mustVanish: [probe], knownGone: [] },
      blockReplacement: null, sentencePatches: [], fixedPatches: [], linePatches: [],
    }
    // 带 planned（拿内存产物当基准）→ 长度对不上 → 假报。这正是 mac 上的老 bug。
    const stale = verifyBinary({ binaryPath: path }, profile, { path, planned: { edits, original } })
    assert.ok(stale.reasons.includes('length-changed'), '这条假报必须被复现出来，否则测不到本质')

    // 不带 planned（mac 的正确做法）→ 语义检查通过
    const semantic = verifyBinary({ binaryPath: path }, profile, { path })
    assert.equal(semantic.clean, true, '语义检查应通过：' + semantic.reasons.join(','))
    assert.equal(semantic.armored, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
