import { spawn } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { EXIT } from '../util/args.mjs'
import { log } from '../util/log.mjs'
import { atomicWrite, readJson } from '../util/fs.mjs'
import { startDivert } from '../layers/divert.mjs'
import { listening, probeHttp } from '../probe/alive.mjs'
import { ROOT } from '../util/paths.mjs'
import { processCommand, portListeners, pidAlive as alive } from '../util/platform.mjs'

const pidFile = (cfg) => join(cfg.stateDir, 'divert.pid')

const readPid = (cfg) => Number(readJson(pidFile(cfg), {})?.pid || 0)

/** 停代理（供 stop / uninstall 共用） */
export async function stopDivert(cfg) {
  const pid = readPid(cfg)
  if (!alive(pid)) { rmSync(pidFile(cfg), { force: true }); return false }
  try { process.kill(pid) } catch {}
  for (let i = 0; i < 30 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100))
  rmSync(pidFile(cfg), { force: true })
  return true
}

export async function run(cfg, { flags, opts, rest }) {
  const sub = rest[0] || 'status'

  if (sub === 'run') {
    startDivert(cfg, { mode: opts.mode || cfg.divert.mode, port: Number(opts.port || cfg.divert.port) })
    return new Promise(() => {}) // 常驻
  }

  if (sub === 'start') {
    const port = Number(opts.port || cfg.divert.port)
    if (listening(port).listening) {
      // 已经在跑：但可能是**别的目录**装的那一份（临时解压目录被删掉后就废了），
      // 所以不能只看端口有没有人听，要看是不是本目录起的。
      const http = await probeHttp(`http://127.0.0.1:${port}/__agarmor_alive`)
      const pid = readPid(cfg)
      // 是不是「本目录」起的：比对进程命令行里有没有本仓路径（win 靠 wmic，mac 靠 ps）
      const owner = processCommand(pid)
      const mine = pid && alive(pid) && owner.includes(ROOT)
      if (http.ok && mine) { log.ok('divert 已在运行 :' + port + '（无需重复启动）'); return EXIT.OK }
      if (http.ok && !mine) {
        log.warn('端口 ' + port + ' 上是另一份副本起的代理（多半是旧解压目录）→ 换成本目录的')
        // pidfile 是各目录自己的，装不下别人的 pid，只能按端口找占用者
        for (const p of portListeners(port).pids) {
          if (p && p !== pid) { try { process.kill(p) } catch {} }
        }
        await stopDivert(cfg)
        await new Promise((r) => setTimeout(r, 900))
      }
      if (!http.ok) {
        log.warn('端口 ' + port + ' 被占用，但不是我们的代理（探活失败）')
        return EXIT.SKIP
      }
    }
    const args = [join(ROOT, 'bin', 'agarmor.mjs'), 'divert', 'run', '--port=' + port]
    if (opts.mode) args.push('--mode=' + opts.mode)
    const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', cwd: ROOT })
    child.unref()
    atomicWrite(pidFile(cfg), JSON.stringify({ pid: child.pid, at: Date.now(), port }))
    // 起 node 进程 + 绑端口不保证在 700ms 内完成（mac 上尤其慢），轮询到真的通了为止。
    // 这一步是安装流程的硬前置：早判失败会把一次正常的启动报成 error。
    let ok = false
    for (let i = 0; i < 40 && !ok; i++) {
      await new Promise((r) => setTimeout(r, 300))
      ok = Boolean(listening(port).listening) || (await probeHttp(`http://127.0.0.1:${port}/__agarmor_alive`, { timeoutMs: 2000 })).ok
    }
    log[ok ? 'ok' : 'error']('divert ' + (ok ? '已启动 :' + port : '启动后探活失败'))
    if (!ok) log.warn('divert: 看 logs/divert.log；端口被别的程序占着就先腾出 ' + port)
    return ok ? EXIT.OK : EXIT.ACTION
  }

  if (sub === 'stop') {
    await stopDivert(cfg)
    log.ok('divert 已停')
    return EXIT.OK
  }

  if (sub === 'status') {
    const port = cfg.divert.port
    const l = listening(port)
    const pid = readPid(cfg)
    const http = l.listening ? await probeHttp(`http://127.0.0.1:${port}/__agarmor_alive`) : { ok: false }
    if (flags.json) { console.log(JSON.stringify({ port, listening: l.listening, pid, http }, null, 2)); return l.listening ? EXIT.OK : EXIT.ACTION }
    log.raw(`divert ${l.listening ? 'LISTENING :' + port : 'down'}  pid=${pid || '-'}  alive=${http.ok}`)
    if (!l.listening) log.raw('起：agarmor divert start')
    return l.listening ? EXIT.OK : EXIT.ACTION
  }

  log.error('divert <start|stop|status|run>')
  return EXIT.FATAL
}
