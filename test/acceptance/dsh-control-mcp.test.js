import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { apply } from '../../index.js'

const entry = fileURLToPath(new URL('../../bin/dsh-control-mcp.mjs', import.meta.url))

test('dsh-control MCP connects over stdio and controls DSH sessions, supervision, runs and workflows end-to-end', { timeout: 25_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cod-control-mcp-'))
  const workspace = path.join(root, 'proj')
  await mkdir(workspace, { recursive: true })
  await mkdir(path.join(root, 'claude-on-dsh'), { recursive: true })

  const envKeys = ['DSH_HOME', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']
  const previous = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]))
  process.env.DSH_HOME = root

  const disposers = []
  const liveSessions = new Map()
  const liveAgents = new Map()
  const sessionEvents = new Map()
  const cancelled = []
  const archived = []
  let seq = 0

  const ctx = {
    logger: { info() {}, warn() {} },
    on() { return () => {} },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
    get() { return undefined },
    connection: { fetch: { register() { return () => {} } } },
    sessions: { get: (id) => liveSessions.get(id) },
    agents: { get: (id) => liveAgents.get(id) },
    permissionPresets: { set() {}, current: () => 'danger-full-access' },
    approval: { setPolicy() {} },
    userQuestions: { ask: async () => { throw new Error('unexpected') } },
    workspaceRegistry: {
      create: async (dir, title) => ({ id: 'ws-mcp', cwd: dir, title }),
      archiveSession: async (id) => { archived.push(id) },
    },
    sessionController: {
      create: async () => {
        seq += 1
        const id = `mcp-session-${seq}`
        liveSessions.set(id, { id, header: { cwd: workspace } })
        liveAgents.set(id, { id, status: 'idle' })
        sessionEvents.set(id, [])
        return { sessionId: id }
      },
      resolveAgent: async (id) => ({ agent: liveAgents.get(id) }),
      inspect: async (id) => ({ meta: { id, cwd: workspace }, events: sessionEvents.get(id) || [] }),
      list: async () => ({
        items: [...liveSessions.keys()].map((id) => ({ sessionId: id, title: id, cwd: workspace, updatedAt: Date.now(), running: false })),
      }),
      prompt: async (req) => {
        const list = sessionEvents.get(req.sessionId) || []
        list.push({ type: 'user/message', seq: list.length + 1, data: { source: { kind: 'user' }, content: req.content } })
        list.push({ type: 'assistant/message', seq: list.length + 2, data: { turn: 1, message: { content: [{ type: 'text', text: '收到并执行' }] } } })
        list.push({ type: 'turn/end', seq: list.length + 3, data: { turn: 1, reason: { kind: 'completed' } } })
        sessionEvents.set(req.sessionId, list)
        return { accepted: true }
      },
      cancel: async (id) => { cancelled.push(id) },
    },
  }

  apply(ctx, {
    engine: 'cli',
    claudeCliPath: '',
    dispatchAgentPreset: '',
    supervision: { enabled: true, engine: 'cli', cooldownMs: 0 },
  })

  // Wait briefly for hostHeartbeat to land
  await new Promise((r) => setTimeout(r, 500))

  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, DSH_HOME: root },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = createInterface({ input: child.stdout })
  const pending = new Map()
  let rpcId = 0
  lines.on('line', (line) => {
    const msg = JSON.parse(line)
    if (pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id)
      pending.delete(msg.id)
      resolve(msg)
    }
  })
  const rpc = (method, params) => new Promise((resolve) => {
    const id = ++rpcId
    pending.set(id, { resolve })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  const callTool = async (name, args = {}) => {
    const res = await rpc('tools/call', { name, arguments: args })
    assert.equal(res.error, undefined)
    assert.notEqual(res.result.isError, true, res.result.content?.[0]?.text)
    return JSON.parse(res.result.content[0].text)
  }

  t.after(async () => {
    child.kill()
    for (const d of disposers.reverse()) { try { d() } catch {} }
    await new Promise((r) => setTimeout(r, 60))
    for (const k of envKeys) { if (previous[k] === undefined) delete process.env[k]; else process.env[k] = previous[k] }
    await rm(root, { recursive: true, force: true })
  })

  const init = await rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'antigravity-test', version: '1.0' } })
  assert.equal(init.result.serverInfo.name, 'dsh-control')
  notify('notifications/initialized', {})

  const listed = await rpc('tools/list', {})
  assert.ok(listed.result.tools.length >= 14)

  const status = await callTool('dsh_status')
  assert.equal(status.online, true)

  const dispatched = await callTool('dsh_dispatch', { projectDir: workspace, title: 'MCP Demo', brief: '实现一个示例模块' })
  assert.equal(dispatched.sessionId, 'mcp-session-1')

  const sessions = await callTool('dsh_list_sessions', { projectDir: workspace })
  assert.equal(sessions.items.length, 1)
  assert.equal(sessions.items[0].sessionId, 'mcp-session-1')

  const read = await callTool('dsh_read_session', { sessionId: 'mcp-session-1' })
  assert.equal(read.summary.totalTurns, 1)

  const sent = await callTool('dsh_send_message', { sessionId: 'mcp-session-1', message: '继续补测' })
  assert.equal(sent.accepted, true)

  const createdRun = await callTool('dsh_runs', {
    action: 'create',
    projectDir: workspace,
    title: 'MCP 多阶段队列',
    milestones: [
      { title: '阶段 1', objective: '做内核' },
      { title: '阶段 2', objective: '做测试' },
    ],
  })
  assert.equal(createdRun.run.milestones.length, 2)

  const wf = await callTool('dsh_workflow', { action: 'inspect', projectDir: workspace })
  assert.equal(wf.runs.length, 1)
  assert.ok(wf.summary.sessionCount >= 2)

  await callTool('dsh_cancel_session', { sessionId: 'mcp-session-1' })
  await callTool('dsh_archive_session', { sessionId: 'mcp-session-1' })
  assert.deepEqual(cancelled, ['mcp-session-1'])
  assert.deepEqual(archived, ['mcp-session-1'])
})
