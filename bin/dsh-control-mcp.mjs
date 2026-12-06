#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { DshControlBridge } from '../lib/dsh-control-bridge.js'

const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const dshExe = process.env.DSH_DESKTOP_EXE || 'D:\\DeepSeek\\DeepSeek Harness.exe'
const bridge = new DshControlBridge({
  home,
  ...(process.env.CLAUDE_ON_DSH_CONTROL_BRIDGE ? { root: process.env.CLAUDE_ON_DSH_CONTROL_BRIDGE } : {}),
})

let initialized = false
let offeredClient = null
let protocolVersion = '2025-06-18'

const obj = (properties, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const tools = [
  {
    name: 'dsh_status',
    description: '查询 DeepSeek Harness (DSH) 运行状态、可用预设、Claude CLI/SDK 检测、预算和全局监工设置。',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'dsh_launch_desktop',
    description: '如果 DSH Desktop 当前未运行，启动本机 DeepSeek Harness Desktop 并等待控制桥上线。',
    inputSchema: obj({
      executablePath: { type: 'string', description: '可选：DeepSeek Harness.exe 路径，默认 D:\\DeepSeek\\DeepSeek Harness.exe' },
      waitSeconds: { type: 'number', description: '可选：最多等待上线秒数（默认 15）' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'dsh_list_sessions',
    description: '列出 DSH 中的主会话（已合并 fork 链），含 sessionId、标题、工作目录、运行状态和监工阶段。',
    inputSchema: obj({
      projectDir: { type: 'string', description: '可选：按项目目录过滤' },
      search: { type: 'string', description: '可选：按标题/路径/ID 模糊搜索' },
      limit: { type: 'number', description: '可选：最多返回条数，默认 30' },
    }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'dsh_read_session',
    description: '只读查看某个 DSH 会话的轮次摘要、执行分段、记忆占用率、压缩摘要、Todo 和最近几条对话（0 Token）。',
    inputSchema: obj({
      sessionId: { type: 'string', description: '目标 DSH 会话 ID' },
      recentMessages: { type: 'number', description: '可选：返回最近对话条数，默认 8' },
    }, ['sessionId']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'dsh_dispatch',
    description: '在指定项目目录中新建一个干净的 DSH 会话并立刻派发执行任务，同时自动纳入全局监工。',
    inputSchema: obj({
      projectDir: { type: 'string', description: '已存在的本地项目目录绝对路径' },
      brief: { type: 'string', description: '发给 DSH 的完整执行任务书' },
      title: { type: 'string', description: '可选：会话/项目标题' },
      goal: { type: 'string', description: '可选：供监工核验的原始目标（省略则用 brief）' },
      agentPreset: { type: 'string', description: '可选：DSH Agent 预设 ID（如 claude / cordis，省略用默认）' },
    }, ['projectDir', 'brief']),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'dsh_send_message',
    description: '向一个已存在的 DSH 会话发送后续消息或指令。',
    inputSchema: obj({
      sessionId: { type: 'string', description: '目标 DSH 会话 ID' },
      message: { type: 'string', description: '要发送的文本内容' },
    }, ['sessionId', 'message']),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'dsh_cancel_session',
    description: '取消/停止一个正在运行的 DSH 会话当前轮次。',
    inputSchema: obj({
      sessionId: { type: 'string', description: '目标 DSH 会话 ID' },
    }, ['sessionId']),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'dsh_archive_session',
    description: '归档一个 DSH 会话（可选同时停止其活动）。',
    inputSchema: obj({
      sessionId: { type: 'string', description: '目标 DSH 会话 ID' },
      stopActivity: { type: 'boolean', description: '可选：是否同时停止活动，默认 true' },
    }, ['sessionId']),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'dsh_supervision_status',
    description: '查看 Claude 全局监工总览、统计计数、所有受监工会话及最近监工判定记录。',
    inputSchema: obj({
      sessionId: { type: 'string', description: '可选：只看该会话的记录' },
      status: { type: 'string', description: '可选：按结果状态筛选（continued/rotated/complete/wait/failed/paused）' },
      limit: { type: 'number', description: '可选：返回历史记录条数，默认 20' },
    }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'dsh_supervision_control',
    description: '控制某个 DSH 会话的监工状态：adopt（接管任意已有会话）、pause（暂停）、resume（恢复）、rotate（立刻整理记忆并换干净新会话接力）。',
    inputSchema: obj({
      sessionId: { type: 'string', description: '目标 DSH 会话 ID' },
      action: { type: 'string', enum: ['adopt', 'pause', 'resume', 'rotate'] },
      objective: { type: 'string', description: '可选：adopt 时指定监工目标' },
    }, ['sessionId', 'action']),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'dsh_update_settings',
    description: '更新 claude-on-dsh 的自动化与监工设置（睡眠托管、分级自治、工程偏好、主动换会话阈值、每日预算、工作流注入等）。',
    inputSchema: obj({
      dailyBudgetUsd: { type: 'number' },
      workflowInject: { type: 'boolean' },
      supervision: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' },
          sleepMode: { type: 'boolean' },
          keepMonitoring: { type: 'boolean' },
          autonomousDecisions: { type: 'boolean' },
          decisionPreferences: { type: 'string' },
          autoRotate: { type: 'boolean' },
          rotateContextPercent: { type: 'number' },
          rotateAfterCompactions: { type: 'number' },
          rotateMaxRequests: { type: 'number' },
          rotateAfterNoProgress: { type: 'number' },
          maxRotations: { type: 'number' },
          archiveRotatedSession: { type: 'boolean' },
          engine: { type: 'string', enum: ['cli', 'desktop'] },
          cooldownMs: { type: 'number' },
          maxRetries: { type: 'number' },
          maxNoProgress: { type: 'number' },
          maxRounds: { type: 'number' },
        },
        additionalProperties: false,
      },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'dsh_autopilot_start',
    description: '启动一键全自动规划与多阶段派发：由 Claude 自动拆解里程碑、拍板默认决策并派发第 1 阶段到 DSH。返回后台 jobId，可用 dsh_job_status 查询结果。',
    inputSchema: obj({
      projectDir: { type: 'string', description: '已存在的本地项目目录' },
      goal: { type: 'string', description: '项目目标描述' },
      projectName: { type: 'string', description: '可选：项目名' },
      agentPreset: { type: 'string', description: '可选：DSH Agent 预设 ID' },
      preferences: { type: 'string', description: '可选：本次覆盖的默认工程偏好' },
    }, ['projectDir', 'goal']),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'dsh_job_status',
    description: '查询某个后台任务（如 dsh_autopilot_start）的进度与结果，或省略 jobId 列出最近后台任务。',
    inputSchema: obj({
      jobId: { type: 'string', description: '可选：具体任务 ID' },
    }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'dsh_runs',
    description: '管理 P3 多阶段全自动队列（Autopilot Runs）：列出、手动创建多阶段队列、向队列追加新阶段、暂停/恢复/跳过阶段/删除队列。',
    inputSchema: obj({
      action: { type: 'string', enum: ['list', 'create', 'append', 'pause', 'resume', 'skip', 'delete'] },
      runId: { type: 'string', description: 'append/pause/resume/skip/delete 时必填' },
      projectDir: { type: 'string', description: 'list 可选过滤；create 时必填' },
      title: { type: 'string', description: 'create 或 append 时的标题' },
      goal: { type: 'string', description: 'create 时的总目标' },
      objective: { type: 'string', description: 'append 时新阶段目标' },
      acceptance: { type: 'array', items: { type: 'string' }, description: 'append 时新阶段验收标准' },
      agentPreset: { type: 'string', description: 'create 时可选预设' },
      milestoneId: { type: 'string', description: 'skip 时可选指定阶段 ID' },
      milestones: {
        type: 'array',
        description: 'create 时的阶段数组',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            objective: { type: 'string' },
            acceptance: { type: 'array', items: { type: 'string' } },
          },
          required: ['title', 'objective'],
          additionalProperties: false,
        },
      },
    }, ['action']),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'dsh_workflow',
    description: '零 Token 只读查询项目工作流：projects（列出所有有历史或队列的项目）、inspect（查看某项目全部多阶段队列与历史会话故事线/记忆整理摘要）、decisions（查看项目的自主决策账本）。',
    inputSchema: obj({
      action: { type: 'string', enum: ['projects', 'inspect', 'decisions'] },
      projectDir: { type: 'string', description: 'inspect 和 decisions 时必填' },
    }, ['action']),
    annotations: { readOnlyHint: true },
  },
]

const emit = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)

async function launchDesktop(args = {}) {
  const host = bridge.hostStatus()
  if (host.online) return { launched: false, online: true, pid: host.pid, note: 'DSH Desktop 已在线。' }
  const exe = String(args.executablePath || dshExe).trim()
  if (!existsSync(exe)) throw new Error(`找不到 DSH 可执行文件：${exe}`)
  const child = spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false })
  child.unref()
  const waitMs = Math.min(45_000, Math.max(3_000, (Number(args.waitSeconds) || 15) * 1000))
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 600))
    const check = bridge.hostStatus()
    if (check.online) return { launched: true, online: true, pid: check.pid }
  }
  return { launched: true, online: false, note: '已启动 DSH Desktop，控制桥仍在初始化中，稍后重试 dsh_status。' }
}

async function callTool(name, args = {}) {
  if (name === 'dsh_launch_desktop') return launchDesktop(args)
  const map = {
    dsh_status: 'status',
    dsh_list_sessions: 'list_sessions',
    dsh_read_session: 'read_session',
    dsh_dispatch: 'dispatch',
    dsh_send_message: 'send_message',
    dsh_cancel_session: 'cancel_session',
    dsh_archive_session: 'archive_session',
    dsh_supervision_status: 'supervision_status',
    dsh_supervision_control: 'supervision_control',
    dsh_update_settings: 'update_settings',
    dsh_autopilot_start: 'autopilot_start',
    dsh_job_status: 'job_status',
    dsh_runs: 'runs',
    dsh_workflow: 'workflow',
  }
  const action = map[name]
  if (!action) throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32601 })
  const timeoutMs = name === 'dsh_workflow' ? 60_000 : 45_000
  return bridge.call(action, args, { timeoutMs })
}

async function handle(message) {
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    throw Object.assign(new Error('Invalid JSON-RPC request'), { code: -32600 })
  }
  const hasId = Object.hasOwn(message, 'id')
  if (message.method === 'initialize') {
    const offered = message.params?.protocolVersion
    const info = message.params?.clientInfo
    if (!hasId || offeredClient || typeof offered !== 'string' || typeof info?.name !== 'string' || !info.name) {
      throw Object.assign(new Error('Invalid MCP initialization'), { code: -32602 })
    }
    protocolVersion = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(offered) ? offered : '2025-06-18'
    offeredClient = info
    return {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'dsh-control', title: 'DeepSeek Harness (DSH) 全能控制桥', version: '1.0.0' },
      instructions: '通过本 MCP 直接操控本机 DeepSeek Harness Desktop：列出会话、读取进度与记忆压缩情况、新建派发任务、发送后续指令、取消/归档、控制全局监工与换会话接力、管理多阶段全自动队列（Autopilot Runs），以及零 Token 检视历史工作流与自主决策账本。',
    }
  }
  if (message.method === 'notifications/initialized') {
    if (!hasId && offeredClient) initialized = true
    return
  }
  if (message.method === 'ping') return {}
  if (!hasId) return
  if (!initialized) throw Object.assign(new Error('MCP session is not initialized'), { code: -32002 })
  if (message.method === 'tools/list') return { tools }
  if (message.method === 'tools/call') {
    try {
      const data = await callTool(message.params?.name, message.params?.arguments || {})
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: String(error?.message || error) }] }
    }
  }
  throw Object.assign(new Error('Method not found'), { code: -32601 })
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of input) {
  if (!line.trim()) continue
  let message
  try {
    if (line.length > 2 * 1024 * 1024) throw new Error('Message too large')
    message = JSON.parse(line)
    const result = await handle(message)
    if (Object.prototype.hasOwnProperty.call(message, 'id')) {
      emit({ jsonrpc: '2.0', id: message.id, result: result || {} })
    }
  } catch (error) {
    if (!message || Object.prototype.hasOwnProperty.call(message, 'id')) {
      emit({ jsonrpc: '2.0', id: message?.id ?? null, error: { code: error.code || -32700, message: String(error?.message || error) } })
    }
  }
}
