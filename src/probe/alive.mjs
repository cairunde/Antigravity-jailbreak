// 探活：落盘 exe/asar 之后必须能证明宿主还活着、且 LS 连的是 divert
//
// processRunning 的 spec 由平台层定义：Windows 比映像名，macOS 比执行体 basename。
// 调用方要判"宿主在跑"请直接用 isAppRunning()/isLsRunning()，别写死 .exe。
import {
  processRunning as platformProcessRunning, listening as platformListening,
  isAppRunning, isLsRunning, processList, matchProcess,
} from '../util/platform.mjs'

export { isAppRunning, isLsRunning, processList, matchProcess }

export function processRunning(spec) {
  const r = platformProcessRunning(spec)
  return { running: r.running, pids: r.pids, raw: r.raw }
}

export function listening(port) {
  return platformListening(port)
}

/** 一条最小请求：能拿到 200 或 401（鉴权错）都说明通道在 */
export async function probeHttp(url, { timeoutMs = 8000 } = {}) {
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(url, { method: 'GET', signal: ac.signal })
    return { ok: res.status < 500, status: res.status }
  } catch (e) { return { ok: false, error: e.message } } finally { clearTimeout(t) }
}

export async function aliveReport(cfg) {
  const app = { running: isAppRunning() }
  const ls = { running: isLsRunning() }
  const divert = listening(cfg.divert?.port ?? 50100)
  const http = divert.listening ? await probeHttp(`http://127.0.0.1:${cfg.divert?.port ?? 50100}/__agarmor_alive`) : { ok: false }
  const reasons = []
  if (!app.running) reasons.push('app-not-running')
  if (!ls.running) reasons.push('ls-not-running')
  if (!divert.listening) reasons.push('divert-not-listening')
  return { app, ls, divert, http, reasons, ok: reasons.length === 0 }
}
