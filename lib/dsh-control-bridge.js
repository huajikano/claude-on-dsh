import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { redact } from './acceptance/contract.js'

const UUID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
const MAX_MSG_BYTES = 2 * 1024 * 1024
const HOST_FRESH_MS = 30_000
const STALE_FILE_MS = 5 * 60_000

const sign = (key, value) => createHmac('sha256', key).update(JSON.stringify(value)).digest('hex')
function verify(key, value, signature) {
  return Boolean(
    value &&
    typeof signature === 'string' &&
    /^[a-f\d]{64}$/.test(signature) &&
    timingSafeEqual(Buffer.from(sign(key, value), 'hex'), Buffer.from(signature, 'hex')),
  )
}

function readJson(file) {
  if (statSync(file).size > MAX_MSG_BYTES) throw new Error('控制桥消息超过大小限制')
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}

async function writeJson(file, value) {
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temp, JSON.stringify(value) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    await rename(temp, file)
  } finally {
    await unlink(temp).catch(() => {})
  }
}

/**
 * Local user-owned HMAC-authenticated file RPC bridge between the live DSH Host
 * plugin (`claude-on-dsh`) and external MCP clients (Antigravity, Claude Desktop).
 * Uses zero network ports; requires only user-owned `$DSH_HOME` filesystem access.
 */
export class DshControlBridge {
  constructor({ home, root = path.join(home, 'claude-on-dsh', 'control-bridge'), now = Date.now }) {
    this.home = home
    this.root = root
    this.now = now
    this.requestsDir = path.join(root, 'requests')
    this.responsesDir = path.join(root, 'responses')
    this.hostFile = path.join(root, 'host.json')
    this.draining = false
  }

  async ensure() {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    try {
      await writeFile(path.join(this.root, 'bridge.key'), randomBytes(32), { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    this.key()
    await mkdir(this.requestsDir, { recursive: true, mode: 0o700 })
    await mkdir(this.responsesDir, { recursive: true, mode: 0o700 })
  }

  key() {
    const buf = readFileSync(path.join(this.root, 'bridge.key'))
    if (buf.length !== 32) throw new Error('DSH 控制桥密钥无效')
    return buf
  }

  async hostHeartbeat(meta = {}) {
    if (!existsSync(path.dirname(this.root))) return
    await this.ensure()
    const value = {
      pid: process.pid,
      version: String(meta.version || '1.0.0'),
      lastSeenAt: this.now(),
    }
    await writeJson(this.hostFile, { value, signature: sign(this.key(), value) })
  }

  hostStatus() {
    try {
      const { value, signature } = readJson(this.hostFile)
      if (!verify(this.key(), value, signature)) return { online: false }
      const age = this.now() - value.lastSeenAt
      let online = Number.isSafeInteger(value.pid) && value.pid > 0 && age >= 0 && age < HOST_FRESH_MS
      if (online) {
        try { process.kill(value.pid, 0) } catch { online = false }
      }
      return { ...value, online }
    } catch {
      return { online: false }
    }
  }

  async call(action, params = {}, { timeoutMs = 45_000 } = {}) {
    if (!existsSync(path.join(this.root, 'bridge.key'))) {
      throw new Error('DSH 控制桥尚未初始化。请确认 DeepSeek Harness Desktop 已启动并启用了 claude-on-dsh 插件。')
    }
    const status = this.hostStatus()
    if (!status.online) {
      throw new Error('DeepSeek Harness Desktop 当前未运行或插件未就绪。可先调用 dsh_launch_desktop 启动 DSH 后重试。')
    }
    const id = randomUUID()
    const value = { id, action: String(action), params: params && typeof params === 'object' ? params : {}, createdAt: this.now() }
    const reqFile = path.join(this.requestsDir, `${id}.json`)
    const resFile = path.join(this.responsesDir, `${id}.json`)
    await writeJson(reqFile, { value, signature: sign(this.key(), value) })

    const deadline = this.now() + Math.max(2_000, timeoutMs)
    while (this.now() < deadline) {
      if (existsSync(resFile)) {
        try {
          const envelope = readJson(resFile)
          await unlink(resFile).catch(() => {})
          if (!verify(this.key(), envelope.value, envelope.signature) || envelope.value.id !== id) {
            throw new Error('DSH 控制桥响应签名校验失败')
          }
          if (!envelope.value.ok) {
            throw new Error(envelope.value.error || 'DSH 执行请求失败')
          }
          return envelope.value.data
        } catch (error) {
          if (error.code === 'ENOENT') {
            await new Promise((r) => setTimeout(r, 60))
            continue
          }
          throw error
        }
      }
      await new Promise((r) => setTimeout(r, 70))
    }
    await unlink(reqFile).catch(() => {})
    throw new Error(`等待 DSH Host 响应超时（${Math.round(timeoutMs / 1000)}s）：${action}`)
  }

  async drain(handler) {
    if (this.draining || !existsSync(this.requestsDir)) return
    this.draining = true
    try {
      const names = (await readdir(this.requestsDir))
        .filter((name) => name.endsWith('.json') && UUID.test(name.slice(0, -5)))
        .slice(0, 12)
      for (const name of names) {
        const file = path.join(this.requestsDir, name)
        const claimed = `${file}.processing`
        const id = name.slice(0, -5)
        if (existsSync(claimed)) continue
        try {
          await rename(file, claimed)
        } catch (error) {
          if (error.code === 'ENOENT') continue
          throw error
        }
        let payload = { id, ok: false, error: '未知错误', processedAt: this.now() }
        try {
          const { value, signature } = readJson(claimed)
          if (!verify(this.key(), value, signature) || value.id !== id) {
            throw new Error('控制请求签名无效')
          }
          const age = this.now() - value.createdAt
          if (!Number.isFinite(age) || age < 0 || age > STALE_FILE_MS) {
            throw new Error('控制请求已过期')
          }
          const data = await handler(value.action, value.params || {})
          payload = { id, ok: true, data, processedAt: this.now() }
        } catch (error) {
          payload = { id, ok: false, error: redact(String(error?.message || error)).slice(0, 4000), processedAt: this.now() }
        } finally {
          await unlink(claimed).catch(() => {})
        }
        await writeJson(path.join(this.responsesDir, name), { value: payload, signature: sign(this.key(), payload) })
      }
      // Best-effort cleanup of abandoned response/processing files older than STALE_FILE_MS
      for (const dir of [this.responsesDir, this.requestsDir]) {
        const entries = await readdir(dir).catch(() => [])
        const cutoff = this.now() - STALE_FILE_MS
        for (const entry of entries) {
          const full = path.join(dir, entry)
          try {
            if (statSync(full).mtimeMs < cutoff) await unlink(full).catch(() => {})
          } catch {}
        }
      }
    } finally {
      this.draining = false
    }
  }
}
