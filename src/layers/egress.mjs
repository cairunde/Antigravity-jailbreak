// 出站路径：divert 往上游发请求时走哪条路。
//
// 事故背景（论坛 12 楼那份诊断的机制，在本仓同样成立）：
//   asar 把 `--cloud_code_endpoint` 改指本地后，`loadCodeAssist` 这类**账号类请求**也会进本代理；
//   而我们过去只会裸连。用户如果用 Clash TUN 并且关掉了系统代理（Windows ProxyEnable=0 /
//   macOS 网络服务里 Proxy 关掉），node 发出的裸连接不一定被 TUN 接管 → 15 秒超时 → 502
//   → 应用卡在 OAuth 换 token，表现为「登录无网络」。所以按"配置 → 环境变量 → 系统代理 → 裸连"
//   依次找出口，并把结果写进日志。
import { execFileSync } from 'node:child_process'
import { connect as netConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { isMac, parseScutilProxy } from '../util/platform.mjs'

export const DIRECT = { kind: 'direct', url: '' }

export function parseProxyUrl(raw) {
  if (!raw) return null
  let s = String(raw).trim()
  if (!s) return null
  if (!/^[a-z]+:\/\//i.test(s)) s = 'http://' + s
  try {
    const u = new URL(s)
    if (!/^https?:$/.test(u.protocol)) return null   // socks / PAC 暂不支持，明确返回 null 而不是瞎猜
    if (!u.hostname || !u.port) return null
    return { kind: 'http', url: `${u.protocol}//${u.hostname}:${u.port}` }
  } catch { return null }
}

// Windows：注册表 Internet Settings
const defaultWinExec = (args) => execFileSync('reg', args, { encoding: 'utf8', windowsHide: true, timeout: 3000 })
// macOS：scutil --proxy（SystemConfiguration 的唯一无依赖读法）
const defaultMacExec = (args) => execFileSync('scutil', args, { encoding: 'utf8', timeout: 3000 })

/** 读 Windows「系统代理」：ProxyEnable=0x1 且 ProxyServer 是 http/https 才认 */
export function systemProxy({ run = defaultWinExec } = {}) {
  try {
    const out = run(['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'])
    const get = (name) => {
      const m = String(out).match(new RegExp(name + '\\s+REG_\\w+\\s+(.+)'))
      return m ? m[1].trim() : ''
    }
    if (get('ProxyEnable') !== '0x1') return null
    const server = get('ProxyServer')
    if (!server) return null
    const part = server.includes('=')
      ? ((server.split(';').find((p) => /^https=/i.test(p)) || server.split(';').find((p) => /^http=/i.test(p)) || '').split('=')[1])
      : server
    return parseProxyUrl(part)
  } catch { return null }
}

/** 读 macOS 系统代理：scutil --proxy 里 HTTPS/HTTP 两段，取先开着的那个 */
export function macSystemProxy({ run = defaultMacExec } = {}) {
  try {
    const raw = parseScutilProxy(run(['--proxy']))
    return parseProxyUrl(raw)
  } catch { return null }
}

export const readSystemProxy = (deps = {}) => (isMac ? macSystemProxy(deps) : systemProxy(deps))

/** 显式配置 > 环境变量 > 系统代理 > 直连 */
export function resolveEgress(cfg = {}, env = process.env, deps = {}) {
  const explicit = cfg.divert?.proxy
  if (explicit === 'direct' || explicit === false) return { ...DIRECT, why: 'config:direct' }
  const fromCfg = parseProxyUrl(explicit)
  if (fromCfg) return { ...fromCfg, why: 'config' }

  const fromEnv = parseProxyUrl(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy)
  if (fromEnv) return { ...fromEnv, why: 'env' }

  const fromSys = readSystemProxy(deps)
  if (fromSys) return { ...fromSys, why: 'system' }

  return { ...DIRECT, why: 'fallback-direct' }
}

export function describeEgress(e) {
  return e.kind === 'direct' ? `direct(${e.why})` : `${e.url}(${e.why})`
}

/** 通过 HTTP 代理建到 host:port 的 TLS 隧道（CONNECT） */
export function tunnelViaProxy(proxyUrl, host, port, timeoutMs = 20000) {
  const p = new URL(proxyUrl)
  return new Promise((resolve, reject) => {
    const sock = netConnect({ host: p.hostname, port: Number(p.port || 80) })
    let done = false
    const fail = (e) => { if (done) return; done = true; clearTimeout(timer); try { sock.destroy() } catch {} ; reject(e) }
    const timer = setTimeout(() => fail(new Error('proxy-connect-timeout')), timeoutMs)
    timer.unref && timer.unref()

    sock.on('error', fail)
    sock.on('connect', () => {
      sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Connection: keep-alive\r\n\r\n`)
    })
    let buf = ''
    const onData = (chunk) => {
      buf += chunk.toString('latin1')
      if (!buf.includes('\r\n\r\n')) return
      sock.removeListener('data', onData)
      const line = buf.split('\r\n')[0] || ''
      const m = line.match(/^HTTP\/1\.[01]\s+(\d{3})/)
      const code = m ? Number(m[1]) : 0
      if (code !== 200) { return fail(new Error('proxy-connect-' + (code || 'bad'))) }
      clearTimeout(timer)
      if (done) return
      done = true
      const tls = tlsConnect({ socket: sock, servername: host })
      tls.on('error', reject)
      tls.once('secureConnect', () => resolve(tls))
    }
    sock.on('data', onData)
  })
}
