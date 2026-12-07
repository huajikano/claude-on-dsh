/**
 * Claude on DSH — Host half.
 *
 * The Host owns everything that needs the machine:
 *   - locating the local Claude Code CLI, the Claude desktop app, and CC Switch;
 *   - running the CLI unattended (prompt on stdin, structured JSON out);
 *   - creating the DSH Session that will execute the handoff and admitting the
 *     handoff prompt through the API Session Controller;
 *   - a small JSON history so the panel survives a reload.
 *
 * The browser half never spawns a process; it talks to these routes only.
 */
import { spawn } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { appendFile, mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { attachAcceptance } from './lib/acceptance/host.js'
import { attachReviewPrompt } from './lib/acceptance/review.js'
import { attachSupervision } from './lib/supervision.js'
import { buildMilestoneBrief, createAutopilotRuns, normalizeMilestones } from './lib/autopilot-runs.js'
import { buildProjectWorkflow, listWorkflowProjects, summarizeSessionEvents } from './lib/workflow-view.js'
import {
  DesktopSupervisionBridge,
  desktopClientLabel,
  desktopConfigCandidates,
  desktopConnectionState,
  desktopNodeExecutable,
  normalizeDesktopClient,
  probeDesktopClient,
} from './lib/desktop-supervision-bridge.js'
import { DshControlBridge } from './lib/dsh-control-bridge.js'
import { fileURLToPath } from 'node:url'
import { buildSupervisionPrompt, isActivelyMonitored, migrateWorkflowSettings, supervisionSettings, SUPERVISION_SCHEMA } from './lib/supervision-policy.js'
import { redact } from './lib/acceptance/contract.js'
import { executeAcceptance } from './lib/acceptance/kernel.js'
import { extractTask, buildFacts, recentConversation } from './lib/acceptance/facts.js'
import { buildSessionPrompt, lastAssistantText, parseSessionAnswer } from './lib/first-question-session.js'
import { createSdkLoader, normalizeEngine, startSdkRun } from './lib/engine/sdk.js'
import { createJobs } from './lib/jobs.js'
import { readSession } from './lib/session-read.js'
import { latestForkSessions } from './lib/sessions.js'
import { createPromptStore, renderPrompt } from './lib/prompts.js'
import { applyTaskMode, normalizeTaskMode, taskModeItems } from './lib/task-modes.js'
import {
  devDocTemplate, analyzeDevDocInput,
  buildDevDocReviewPrompt, DEV_DOC_SCHEMA, normalizeDevDoc,
  preserveUserBrief, devDocApprovalIssues,
} from './lib/devdoc.js'

/** Loader row name. */
export const name = 'claude-on-dsh'

/** Hard dependencies: the HTTP carrier, the session seams, and full-access setup. */
export const inject = [
  'connection',
  'workspaceRegistry',
  'sessionController',
  'sessions',
  'permissionPresets',
  'approval',
  'agents',
  'userQuestions',
]

const ROUTE = '/api/claude-on-dsh'
const CLI_PROBE_TTL_MS = 60_000
const DETECT_TTL_MS = 2_000
const DETECT_STATIC_TTL_MS = 60_000
const JOB_KEEP = 16
const HISTORY_KEEP = 24

const DEFAULTS = {
  claudeCliPath: '',
  desktopAppPath: '',
  antigravityAppPath: '',
  ccSwitchPath: 'D:\\CC Switch\\cc-switch.exe',
  permissionMode: 'plan',
  permissionPreset: 'danger-full-access',
  model: '',
  timeoutMs: 240_000,
  engine: 'auto',
  sdkPath: '',
  planningDenyTools: null,
  dispatchAgentPreset: '',
  dispatchPermissionPreset: 'auto',
  claudePresetIds: ['claude'],
  firstQuestionInSession: false,
}

/** Sentinel for "the Agent SDK runs this call": no native executable is involved. */
const SDK_SENTINEL = '__agent-sdk__'

const MODES = new Set(['plan', 'dontAsk', 'acceptEdits', 'bypassPermissions', 'auto'])

/**
 * Tools a planning call may not use, whatever the permission mode says. Every
 * call this plugin makes is a read: it reads the repository it is planning for,
 * writes nothing and runs nothing. Plan mode already enforces that on the CLI
 * side; under the Agent SDK this list is the second lock, so a changed mode or a
 * relaxed preset cannot quietly turn the planner into an editor.
 */
export const DEFAULT_PLANNING_DENY_TOOLS = [
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'Bash',
  'BashOutput',
  'KillShell',
]

/** The deny list a row config asks for: an array wins, anything else is the default. */
export function planningDenyTools(configured) {
  if (!Array.isArray(configured)) return DEFAULT_PLANNING_DENY_TOOLS
  const tools = configured.map((entry) => text(entry).trim()).filter(Boolean)
  return tools.length > 0 ? tools : DEFAULT_PLANNING_DENY_TOOLS
}

/**
 * Whether this plugin may pin the new Session's DSH access preset.
 *
 * A dispatched Session runs under some agent preset, and a preset may own its own
 * permission model. @norman-else/dsh-claude does: its per-session Claude
 * permission mode moves the DSH sandbox onto the preset that mode needs, and a
 * later native switch wins over its record. Writing `danger-full-access` after
 * that would contradict the mode the user picked inside the Claude session, so
 * `auto` stands down whenever the target is one of `claudePresetIds`.
 *
 * `''` always stands down (leave DSH's own default), any other value is taken as
 * this plugin's preset name and pinned as before.
 */
export function shouldPinPermission({ configured = 'auto', agentPreset = '', claudePresetIds = [] } = {}) {
  const wanted = text(configured).trim()
  if (wanted === '') return false
  if (wanted !== 'auto') return true
  const preset = text(agentPreset).trim()
  if (!preset) return true
  return !claudePresetIds.map((id) => text(id).trim()).filter(Boolean).includes(preset)
}

/** Coerce the id list a row config hands over. */
export function claudePresetList(configured) {
  if (!Array.isArray(configured)) return DEFAULTS.claudePresetIds
  const ids = configured.map((entry) => text(entry).trim()).filter(Boolean)
  return ids.length > 0 ? ids : DEFAULTS.claudePresetIds
}

/** Names a Host may register the agent-preset registry under. */
const PRESET_SERVICE_NAMES = ['agentPresets', 'agentPresetRegistry', 'agentPresetsRegistry']

/**
 * Coerce whatever the preset registry hands back into one row shape.
 *
 * The registry's own reader has changed shape between Host lines (an array of
 * rows, a map of id → row, a bare id list), and a plugin that only understands
 * one of them silently offers no presets at all — which is exactly how the
 * "dispatch into a Claude session" path disappeared. Rows keep only the four
 * fields the picker shows, plus `isDefault` for ordering.
 */
export function normalizePresetRows(value) {
  const pushed = []
  const push = (row, key) => {
    if (typeof row === 'string') {
      const id = text(row).trim()
      if (id) pushed.push({ id, name: id, description: '', isDefault: false })
      return
    }
    if (!row || typeof row !== 'object') return
    if (text(row.broken).trim()) return
    // The map key is an id when the row's own id is absent — `name` is display
    // copy and must not become an id (that is how "Code" would shadow "code").
    const id = text(row.id ?? row.preset ?? row.presetId ?? key ?? row.name).trim()
    if (!id) return
    pushed.push({
      id,
      name: text(row.name ?? row.title ?? row.label).trim() || id,
      description: text(row.description ?? row.summary).trim(),
      isDefault: Boolean(row.isDefault ?? row.default),
    })
  }
  if (Array.isArray(value)) {
    for (const row of value) push(row)
  } else if (value instanceof Map) {
    for (const [key, row] of value) push(row, key)
  } else if (value && typeof value === 'object') {
    for (const [key, row] of Object.entries(value)) push(row, key)
  }
  const seen = new Set()
  const items = []
  for (const row of pushed) {
    if (seen.has(row.id)) continue
    seen.add(row.id)
    items.push(row)
  }
  return items.sort((left, right) => Number(right.isDefault) - Number(left.isDefault))
}

/** Human labels for the timeout message, one per Claude call site. */
const CLAUDE_LABELS = {
  plan: '规划',
  refine: '定稿',
  'first-question': '首问',
  'acceptance-brief': '验收任务书',
  acceptance: '验收判定',
  review: '验收意见',
  devdoc: '开发文档预审',
  supervision: '项目监工',
}

/** The exact user-facing pair for a killed call, kept pure so it is testable. */
export function claudeTimeoutMessage(label, timeoutMs) {
  const name = label ? `（${CLAUDE_LABELS[label] || label}）` : ''
  return {
    message: `Claude 调用超时${name}`,
    hint: `等了 ${formatDuration(timeoutMs)} 仍未返回，已停止本次调用。可以重试；如果这个项目一贯较慢，在 cordis.patch.yml 的本插件行调大 timeoutMs，验收类调用可调 acceptance.reviewTimeoutMs。`,
  }
}

/** Acceptance floor: never below the configured review budget or the row timeout. */
export function reviewBudget(timeoutMs, configured) {
  const base = clamp(Number(configured) || 1_200_000, 120_000, 3_600_000)
  return Math.max(Number(timeoutMs) || 0, base)
}

function formatDuration(ms) {
  const seconds = Math.max(1, Math.round(Number(ms || 0) / 1000))
  if (seconds < 120) return `${seconds} 秒`
  const minutes = Math.round(seconds / 60)
  return `${minutes} 分钟`
}

/** Modes the panel may request for a planning run. A browser request cannot
 * escalate beyond these; only an explicit config value may. */
const PLANNING_MODES = new Set(['plan', 'dontAsk', 'acceptEdits'])

const BRIEF_SCHEMA = {
  type: 'object',
  properties: {
    projectTitle: { type: 'string' },
    understanding: { type: 'string' },
    firstQuestion: { type: 'string' },
    questionOptions: { type: 'array', items: { type: 'string' } },
    planOutline: { type: 'array', items: { type: 'string' } },
    handoffDraft: { type: 'string' },
  },
  required: ['projectTitle', 'understanding', 'firstQuestion', 'questionOptions', 'planOutline', 'handoffDraft'],
  additionalProperties: false,
}

const REFINE_SCHEMA = {
  type: 'object',
  properties: {
    projectTitle: { type: 'string' },
    summary: { type: 'string' },
    plan: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          step: { type: 'string' },
          outcome: { type: 'string' },
        },
        required: ['step', 'outcome'],
        additionalProperties: false,
      },
    },
    acceptance: { type: 'array', items: { type: 'string' } },
    risks: { type: 'array', items: { type: 'string' } },
    dshPrompt: { type: 'string' },
  },
  required: ['projectTitle', 'summary', 'plan', 'acceptance', 'risks', 'dshPrompt'],
  additionalProperties: false,
}

const AUTOPILOT_SCHEMA = {
  type: 'object',
  properties: {
    projectTitle: { type: 'string' },
    summary: { type: 'string' },
    decisionsMade: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          topic: { type: 'string' },
          choice: { type: 'string' },
          rationale: { type: 'string' },
        },
        required: ['topic', 'choice', 'rationale'],
        additionalProperties: false,
      },
    },
    blockers: { type: 'array', items: { type: 'string' } },
    plan: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          step: { type: 'string' },
          outcome: { type: 'string' },
        },
        required: ['step', 'outcome'],
        additionalProperties: false,
      },
    },
    milestones: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          objective: { type: 'string' },
          acceptance: { type: 'array', items: { type: 'string' } },
        },
        required: ['title', 'objective', 'acceptance'],
        additionalProperties: false,
      },
    },
    acceptance: { type: 'array', items: { type: 'string' } },
    risks: { type: 'array', items: { type: 'string' } },
    dshPrompt: { type: 'string' },
  },
  required: ['projectTitle', 'summary', 'decisionsMade', 'blockers', 'plan', 'milestones', 'acceptance', 'risks', 'dshPrompt'],
  additionalProperties: false,
}

/* ------------------------------------------------------------------ */
/* small utilities                                                     */
/* ------------------------------------------------------------------ */

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function expand(value) {
  const raw = text(value).trim()
  if (raw === '') return ''
  const home = os.homedir()
  let out = raw
  if (out === '~') out = home
  else if (out.startsWith('~/') || out.startsWith('~\\')) out = path.join(home, out.slice(2))
  out = out.replace(/%([^%]+)%/g, (_, key) => process.env[key] ?? `%${key}%`)
  return out
}

function isFile(value) {
  try {
    return statSync(value).isFile()
  } catch {
    return false
  }
}

function isDir(value) {
  try {
    return statSync(value).isDirectory()
  } catch {
    return false
  }
}

function readJsonSafe(file) {
  try {
    const raw = readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

function tail(value, limit = 1_200) {
  const raw = text(value).trim()
  return raw.length > limit ? `…${raw.slice(-limit)}` : raw
}

function messageOf(error) {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

function userError(message, hint = '', status = 400) {
  const error = new Error(message)
  error.hint = hint
  error.status = status
  return error
}

function json(value, status = 200) {
  return Response.json(value, {
    status,
    headers: { 'cache-control': 'no-store' },
  })
}

function dshHome() {
  const configured = text(process.env.DSH_HOME).trim()
  return configured ? path.resolve(configured) : path.join(os.homedir(), '.dsh')
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

function findCli(configured) {
  const explicit = expand(configured)
  const appData = text(process.env.APPDATA)
  const localAppData = text(process.env.LOCALAPPDATA)
  const home = os.homedir()
  const candidates = [
    explicit,
    appData ? path.join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe') : '',
    appData ? path.join(appData, 'npm', 'claude.cmd') : '',
    appData ? path.join(appData, 'npm', 'claude.exe') : '',
    localAppData ? path.join(localAppData, 'Programs', 'claude-code', 'claude.exe') : '',
    path.join(home, '.local', 'bin', 'claude.exe'),
    path.join(home, '.local', 'bin', 'claude'),
    path.join(home, '.claude', 'local', 'claude.exe'),
    path.join(home, '.claude', 'local', 'claude'),
  ]
  for (const candidate of candidates) {
    if (candidate && isFile(candidate)) return candidate
  }
  for (const dir of text(process.env.PATH).split(path.delimiter)) {
    if (!dir) continue
    for (const leaf of ['claude.exe', 'claude.cmd', 'claude']) {
      const candidate = path.join(dir, leaf)
      if (isFile(candidate)) return candidate
    }
  }
  return ''
}

function findDesktop(configured) {
  const explicit = expand(configured)
  if (explicit && isFile(explicit)) return { path: explicit, source: 'config' }

  const roots = ['C:\\Program Files\\WindowsApps', 'C:\\Program Files']
  for (const root of roots) {
    let names = []
    try {
      names = readdirSync(root)
    } catch {
      continue
    }
    for (const entry of names) {
      if (!/^Claude([_.\s-]|$)/i.test(entry)) continue
      const base = path.join(root, entry)
      for (const leaf of ['app\\claude.exe', 'claude.exe', 'Claude.exe', 'app\\Claude.exe']) {
        const candidate = path.join(base, leaf)
        if (isFile(candidate)) return { path: candidate, source: root }
      }
    }
  }

  const localAppData = text(process.env.LOCALAPPDATA)
  const home = os.homedir()
  const locals = [
    localAppData ? path.join(localAppData, 'AnthropicClaude', 'claude.exe') : '',
    localAppData ? path.join(localAppData, 'Programs', 'Claude', 'Claude.exe') : '',
    localAppData ? path.join(localAppData, 'Programs', 'claude', 'claude.exe') : '',
    path.join(home, 'AppData', 'Local', 'AnthropicClaude', 'claude.exe'),
  ]
  for (const candidate of locals) {
    if (candidate && isFile(candidate)) return { path: candidate, source: 'local' }
  }
  return { path: '', source: '' }
}

function findAntigravity(configured) {
  const explicit = expand(configured)
  if (explicit && isFile(explicit)) return { path: explicit, source: 'config' }

  const localAppData = text(process.env.LOCALAPPDATA)
  const programFiles = text(process.env.ProgramFiles) || 'C:\\Program Files'
  const home = os.homedir()
  const candidates = [
    localAppData ? path.join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe') : '',
    localAppData ? path.join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe') : '',
    path.join(programFiles, 'Antigravity', 'Antigravity.exe'),
    path.join(home, 'AppData', 'Local', 'Programs', 'antigravity', 'Antigravity.exe'),
  ]
  for (const candidate of candidates) {
    if (candidate && isFile(candidate)) return { path: candidate, source: 'local' }
  }
  return { path: '', source: '' }
}

function findDesktopClient(client, settings) {
  return normalizeDesktopClient(client) === 'antigravity'
    ? findAntigravity(settings.antigravityAppPath)
    : findDesktop(settings.desktopAppPath)
}

function findCcSwitch(configured) {
  const home = os.homedir()
  const localAppData = text(process.env.LOCALAPPDATA)
  const programFiles = text(process.env.ProgramFiles) || 'C:\\Program Files'
  const candidates = [
    expand(configured),
    'D:\\CC Switch\\cc-switch.exe',
    localAppData ? path.join(localAppData, 'Programs', 'CC Switch', 'cc-switch.exe') : '',
    path.join(programFiles, 'CC Switch', 'cc-switch.exe'),
  ]
  const executable = candidates.find((candidate) => candidate && isFile(candidate)) ?? ''
  return {
    path: executable,
    liveStatePath: path.join(home, '.cc-switch', 'live-state.json'),
    settingsPath: path.join(home, '.cc-switch', 'settings.json'),
  }
}

function readClaudeSettings() {
  const file = path.join(os.homedir(), '.claude', 'settings.json')
  const raw = readJsonSafe(file)
  const env = raw && typeof raw.env === 'object' && raw.env !== null ? raw.env : {}
  return {
    exists: Boolean(raw),
    path: file,
    baseUrl: text(env.ANTHROPIC_BASE_URL).trim(),
    defaultMode: text(raw && raw.permissions && raw.permissions.defaultMode).trim(),
    models: [
      text(env.ANTHROPIC_DEFAULT_OPUS_MODEL).trim(),
      text(env.ANTHROPIC_DEFAULT_SONNET_MODEL).trim(),
      text(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).trim(),
    ].filter(Boolean),
  }
}

function probeTcp(host, port, timeoutMs = 700) {
  return new Promise((resolve) => {
    let settled = false
    let socket
    const finish = (value) => {
      if (settled) return
      settled = true
      try {
        socket?.destroy()
      } catch {}
      resolve(value)
    }
    try {
      socket = net.connect({ host, port })
      socket.setTimeout(timeoutMs)
      socket.once('connect', () => finish(true))
      socket.once('timeout', () => finish(false))
      socket.once('error', () => finish(false))
    } catch {
      finish(false)
    }
  })
}

async function probeProxy(baseUrl) {
  // Only a local proxy is something we can check with a TCP probe. A remote or
  // official endpoint is "not applicable", not "unreachable": warning about it
  // would tell users without CC Switch that their working setup is broken.
  if (!baseUrl) {
    return { url: '', host: '', port: 0, reachable: false, local: true, applicable: false, reason: 'no-base-url' }
  }
  let parsed
  try {
    parsed = new URL(baseUrl)
  } catch {
    return { url: baseUrl, host: '', port: 0, reachable: false, local: true, applicable: false, reason: 'invalid-url' }
  }
  const host = parsed.hostname
  const local = host === '127.0.0.1' || host === 'localhost' || host === '::1'
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
  if (!local) {
    return { url: baseUrl, host, port, reachable: false, local: false, applicable: false, reason: 'remote' }
  }
  const reachable = await probeTcp(host, port)
  return { url: baseUrl, host, port, reachable, local: true, applicable: true }
}

/* ------------------------------------------------------------------ */
/* process helpers                                                     */
/* ------------------------------------------------------------------ */

function childEnv() {
  const env = { ...process.env }
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ?? '1'
  return env
}

function cmdQuote(value) {
  const raw = String(value)
  if (raw !== '' && !/[\s"&|<>^%]/.test(raw)) return raw
  return `"${raw.replace(/"/g, '\\"')}"`
}

function spawnCommand(executable, args) {
  if (/\.exe$/i.test(executable)) return { file: executable, args }
  const comspec = text(process.env.ComSpec, 'C:\\Windows\\System32\\cmd.exe')
  const line = [executable, ...args].map(cmdQuote).join(' ')
  return { file: comspec, args: ['/d', '/s', '/c', line] }
}

function runProcess(executable, args, { timeoutMs = 10_000, cwd = os.tmpdir(), input = null } = {}) {
  const command = spawnCommand(executable, args)
  return new Promise((resolve) => {
    const child = spawn(command.file, command.args, {
      cwd,
      env: childEnv(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGKILL')
      } catch {}
      resolve({ code: 124, stdout, stderr: `${stderr}\n[timeout]`, timedOut: true })
    }, timeoutMs)
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    child.once('error', (error) => finish({ code: 127, stdout, stderr: `${stderr}\n${error.message}`, error }))
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.once('close', (code) => finish({ code: code ?? 0, stdout, stderr }))
    child.stdin.on('error', () => {})
    if (input === null) child.stdin.end()
    else child.stdin.end(input, 'utf8')
  })
}

/* ------------------------------------------------------------------ */
/* Claude CLI runs                                                     */
/* ------------------------------------------------------------------ */

function parseLooseJson(raw) {
  const value = text(raw).trim()
  if (value === '') return undefined
  const withoutFence = value
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
  try {
    return JSON.parse(withoutFence)
  } catch {}
  const lines = value.split(/\r?\n/).filter(Boolean)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index])
    } catch {}
  }
  return undefined
}

function extractResult(raw) {
  const parsed = parseLooseJson(raw)
  if (!parsed || typeof parsed !== 'object') {
    throw userError('Claude 没有返回可解析的 JSON', tail(raw, 400))
  }
  if (parsed.is_error === true) {
    throw userError('Claude 报告执行失败', text(parsed.result) || text(parsed.api_error_status) || tail(raw, 400))
  }
  const structured =
    parsed.structured_output && typeof parsed.structured_output === 'object' ? parsed.structured_output : undefined
  const fromText = typeof parsed.result === 'string' ? parseLooseJson(parsed.result) : undefined
  const data = structured ?? (fromText && typeof fromText === 'object' ? fromText : undefined)
  if (!data) {
    throw userError('Claude 未按结构返回结果', tail(parsed.result ?? raw, 400))
  }
  const meta = {
    durationMs: typeof parsed.duration_ms === 'number' ? parsed.duration_ms : undefined,
    costUsd: typeof parsed.total_cost_usd === 'number' ? parsed.total_cost_usd : undefined,
    turns: typeof parsed.num_turns === 'number' ? parsed.num_turns : undefined,
    sessionId: text(parsed.session_id) || undefined,
    models: parsed.modelUsage && typeof parsed.modelUsage === 'object' ? Object.keys(parsed.modelUsage) : [],
  }
  return { data, meta }
}

function normalizeMode(value, fallback) {
  const mode = text(value).trim()
  if (MODES.has(mode)) return mode
  return MODES.has(fallback) ? fallback : 'plan'
}

/**
 * Resolve the permission mode for a planning run. A browser request may only
 * ask for the three panel modes; elevated modes (bypassPermissions/auto) can
 * come from the operator's config, never from a request body.
 */
export function planningPermissionMode(requested, fallback) {
  const mode = text(requested).trim()
  if (PLANNING_MODES.has(mode)) return mode
  return normalizeMode(fallback, 'plan')
}

function cliArgs({ permissionMode, schema, model, systemPrompt, resume, forkSession = false, readOnly = false }) {
  const args = ['-p', '--output-format', 'json', '--permission-mode', permissionMode]
  if (schema) args.push('--json-schema', JSON.stringify(schema))
  if (model) args.push('--model', model)
  if (systemPrompt) args.push('--append-system-prompt', systemPrompt)
  if (resume) args.push('--resume', resume)
  if (forkSession && resume) args.push('--fork-session')
  if (readOnly) args.push('--tools', 'Read,Glob,Grep', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: {} }))
  return args
}

/** argv as it can be shown to a reader: long values truncated, secrets redacted. */
function displayArgs(args = []) {
  return args.map((value) => {
    const text = redact(String(value))
    return text.length > 200 ? `${text.slice(0, 200)}…(${text.length} chars)` : text
  })
}

/**
 * Append one Claude CLI failure to a per-day log.
 *
 * The panel can only show a short message, and every retry used to overwrite
 * the previous one. A file keeps the full stderr of each attempt so a failure
 * that repeats ("退出码 1") can actually be diagnosed afterwards.
 */
async function appendCliLog(label, details) {
  try {
    const dir = path.join(dshHome(), 'claude-on-dsh', 'logs')
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, `cli-${new Date().toISOString().slice(0, 10)}.log`)
    await appendFile(file, `${JSON.stringify({ at: new Date().toISOString(), label, ...details })}\n`, 'utf8')
    return file
  } catch {
    return ''
  }
}

function apiHint(stderr, proxy) {
  const raw = text(stderr).toLowerCase()
  if (
    raw.includes('econnrefused') ||
    raw.includes('connection refused') ||
    raw.includes('proxy') ||
    raw.includes('401') ||
    raw.includes('403') ||
    raw.includes('authentication')
  ) {
    return proxy.url
      ? `检查 CC Switch 是否已启动，以及 ${proxy.url} 是否可访问。`
      : '检查 Claude Code 的登录状态或 CC Switch 代理。'
  }
  return '可在面板中打开 CC Switch 检查代理，或稍后重试。'
}

/**
 * Start one unattended Claude Code run.
 * @returns {{ promise: Promise<{data: object, meta: object}>, cancel: () => void }}
 */
function startClaudeRun({ executable, prompt, cwd, schema, systemPrompt, permissionMode, model, resume, forkSession = false, timeoutMs, proxy, label }) {
  const command = spawnCommand(executable, cliArgs({ permissionMode, schema, model, systemPrompt, resume, forkSession, readOnly: label === 'supervision' || label === 'autopilot' }))
  const child = spawn(command.file, command.args, {
    cwd,
    env: childEnv(),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  const started = Date.now()
  let timedOut = false
  let cancelled = false
  const promise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {}
    }, timeoutMs)
    const fail = (error) => {
      clearTimeout(timer)
      reject(error)
    }
    child.once('error', (error) => fail(userError('无法启动 Claude Code CLI', error.message)))
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (cancelled) {
        fail(userError('已取消本次 Claude 调用', '', 409))
        return
      }
      if (timedOut) {
        fail(
          userError(
            claudeTimeoutMessage(label, timeoutMs).message,
            claudeTimeoutMessage(label, timeoutMs).hint,
            504,
          ),
        )
        return
      }
      if (code !== 0) {
        const hint = tail(stderr) || tail(stdout) || apiHint(stderr, proxy)
        const error = userError(`Claude Code 退出码 ${code}`, hint, 502)
        // The reader sees a short message; the log keeps what actually failed.
        error.details = {
          label: label || '',
          engine: 'cli',
          executable: executable,
          exitCode: code,
          timedOut: false,
          cancelled: false,
          durationMs: Date.now() - started,
          argv: displayArgs(command.args),
          stderr: redact(stderr).slice(-8_000),
          stdout: redact(stdout).slice(-4_000),
        }
        appendCliLog(label, error.details).then((file) => {
          if (file) error.details.logFile = file
        }).catch(() => {})
        fail(error)
        return
      }
      try {
        resolve(extractResult(stdout))
      } catch (error) {
        reject(error)
      }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(prompt, 'utf8')
  })
  function cancel() {
    if (cancelled || timedOut) return
    cancelled = true
    try {
      child.kill('SIGKILL')
    } catch {}
  }
  return {
    promise,
    cancel,
  }
}

function buildBriefPrompt({ projectName, projectDir, goal }, render = renderPrompt) {
  return render('brief', { projectName: projectName || '（未命名，请根据目标命名）', projectDir: projectDir || '（尚未指定）', goal })
}

function buildRefinePrompt({ projectName, projectDir, goal, brief, answer }, render = renderPrompt) {
  return render('refine', {
    projectName: projectName || brief?.projectTitle || '（未命名）', projectDir: projectDir || '（未指定）', goal,
    understanding: text(brief?.understanding), firstQuestion: text(brief?.firstQuestion),
    planOutline: (brief?.planOutline ?? []).map((step, index) => (index + 1) + ') ' + step).join(' '), answer,
  })
}

function buildDesktopPrompt({ projectName, projectDir, goal }, render = renderPrompt) {
  return render('desktop', { projectName: projectName || '（未命名）', projectDir: projectDir || '（未指定）', goal })
}

/* ------------------------------------------------------------------ */
/* development document (concise software review board)                 */
/* ------------------------------------------------------------------ */

function devDocHash(content) {
  return createHash('sha256').update(String(content || ''), 'utf8').digest('hex')
}

function devDocFile(projectDir) {
  const key = createHash('sha256').update(String(projectDir || ''), 'utf8').digest('hex')
  return path.join(dshHome(), 'claude-on-dsh', 'devdocs', `${key}.json`)
}

async function readDevDoc(projectDir) {
  try {
    const parsed = JSON.parse((await readFile(devDocFile(projectDir), 'utf8')).replace(/^\uFEFF/, ''))
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.status === 'approved') {
      const issues = devDocApprovalIssues(parsed)
      if (issues.length) return { ...parsed, status: 'needs_info', verdict: 'needs_info', approvedHash: '', blockers: [...new Set([...(parsed.blockers || []), ...issues])] }
    }
    return parsed
  } catch {
    return null
  }
}

async function writeDevDoc(projectDir, doc) {
  const file = devDocFile(projectDir)
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
  return doc
}

/* ------------------------------------------------------------------ */
/* job manager                                                         */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* history                                                             */
/* ------------------------------------------------------------------ */

function historyFile() {
  return path.join(dshHome(), 'claude-on-dsh', 'history.json')
}

async function readHistory() {
  try {
    const raw = await readFile(historyFile(), 'utf8')
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    return Array.isArray(parsed) ? parsed.filter((entry) => entry && typeof entry === 'object') : []
  } catch {
    return []
  }
}

async function writeHistoryEntry(entry) {
  const list = await readHistory()
  list.unshift(entry)
  const trimmed = list.slice(0, HISTORY_KEEP)
  const file = historyFile()
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(trimmed, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
  return trimmed
}

// History is read-modify-write. Serialize appends so two dispatches (or a
// dispatch plus a first-question send) cannot clobber each other's record.
let historyWrite = Promise.resolve()

function appendHistory(entry) {
  const task = historyWrite.then(() => writeHistoryEntry(entry))
  historyWrite = task.catch(() => {})
  return task
}

/* ------------------------------------------------------------------ */
/* content records                                                     */
/* ------------------------------------------------------------------ */

function recordsDir() {
  return path.join(dshHome(), 'claude-on-dsh', 'records')
}

function recordPath(id) {
  return path.join(recordsDir(), `${id}.json`)
}

async function writeContentRecord(entry) {
  const at = Date.now()
  const id = `${at}-${randomUUID().slice(0, 8)}`
  const content = String(entry.content || '').slice(0, 300_000)
  const record = {
    id,
    at,
    kind: String(entry.kind || 'content'),
    title: String(entry.title || '').slice(0, 200),
    sessionId: String(entry.sessionId || ''),
    projectDir: String(entry.projectDir || ''),
    claudeSessionId: String(entry.claudeSessionId || ''),
    chars: content.length,
    content,
  }
  await mkdir(recordsDir(), { recursive: true })
  await writeFile(recordPath(id), `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  return record
}

async function listContentRecords() {
  try {
    const names = readdirSync(recordsDir())
      .filter((name) => name.endsWith('.json'))
      .sort()
      .reverse()
      .slice(0, 60)
    const items = []
    for (const name of names) {
      try {
        const record = JSON.parse(await readFile(path.join(recordsDir(), name), 'utf8'))
        items.push({
          id: record.id,
          at: record.at,
          kind: record.kind,
          title: record.title,
          sessionId: record.sessionId,
          projectDir: record.projectDir,
          claudeSessionId: record.claudeSessionId || '',
          chars: record.chars,
        })
      } catch {}
    }
    return items
  } catch {
    return []
  }
}

async function readContentRecord(id) {
  if (!/^[0-9]+-[a-f0-9]{8}$/.test(String(id || ''))) return null
  try {
    return JSON.parse(await readFile(recordPath(id), 'utf8'))
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* review verdict feed (assistant message chips)                       */
/* ------------------------------------------------------------------ */

function reviewsFile() {
  return path.join(dshHome(), 'claude-on-dsh', 'reviews.json')
}

async function readReviewFeed() {
  try {
    const parsed = JSON.parse((await readFile(reviewsFile(), 'utf8')).replace(/^\uFEFF/, ''))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

let reviewFeedWrite = Promise.resolve()

function writeReviewEntry(entry) {
  const task = reviewFeedWrite.then(async () => {
    const feed = await readReviewFeed()
    if (entry.messageId) feed[entry.messageId] = entry
    const entries = Object.values(feed)
      .sort((a, b) => (b.at || 0) - (a.at || 0))
      .slice(0, 300)
    const next = Object.fromEntries(entries.map((item) => [item.messageId, item]))
    const file = reviewsFile()
    await mkdir(path.dirname(file), { recursive: true })
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    await rename(temporary, file)
  })
  reviewFeedWrite = task.catch(() => {})
  return task
}

function latestAssistantMessageId(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (!event || event.type !== 'assistant/message') continue
    const id = event.data && event.data.message && event.data.message.id
    if (id) return id
  }
  return ''
}

/* ------------------------------------------------------------------ */
/* Claude CLI usage ledger                                             */
/* ------------------------------------------------------------------ */

function usageFile() {
  return path.join(dshHome(), 'claude-on-dsh', 'usage.json')
}

function todayKey() {
  return new Date().toLocaleDateString('en-CA')
}

async function readUsage() {
  try {
    const parsed = JSON.parse((await readFile(usageFile(), 'utf8')).replace(/^\uFEFF/, ''))
    return parsed && typeof parsed === 'object' && parsed.days ? parsed : { days: {} }
  } catch {
    return { days: {} }
  }
}

let usageWrite = Promise.resolve()

function recordClaudeUsage(costUsd = 0, label = '') {
  const task = usageWrite.then(async () => {
    const usage = await readUsage()
    const day = todayKey()
    const current = usage.days[day] || { costUsd: 0, calls: 0, byLabel: {} }
    current.costUsd = Number((current.costUsd + (Number(costUsd) || 0)).toFixed(6))
    current.calls += 1
    current.byLabel[label || 'other'] = (current.byLabel[label || 'other'] || 0) + 1
    usage.days[day] = current
    const keep = Object.keys(usage.days).sort().slice(-30)
    usage.days = Object.fromEntries(keep.map((key) => [key, usage.days[key]]))
    const file = usageFile()
    await mkdir(path.dirname(file), { recursive: true })
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(usage, null, 2)}\n`, 'utf8')
    await rename(temporary, file)
  })
  usageWrite = task.catch(() => {})
  return task
}

async function usageSnapshot(budgetUsd) {
  const usage = await readUsage()
  const day = todayKey()
  const current = usage.days[day] || { costUsd: 0, calls: 0, byLabel: {} }
  const budget = Number(budgetUsd) || 0
  return {
    day,
    costUsd: Number(current.costUsd) || 0,
    calls: Number(current.calls) || 0,
    budgetUsd: budget,
    over: budget > 0 && Number(current.costUsd) >= budget,
  }
}

/* ------------------------------------------------------------------ */
/* Claude CLI session registry                                         */
/* ------------------------------------------------------------------ */

function claudeSessionsFile() {
  return path.join(dshHome(), 'claude-on-dsh', 'claude-sessions.json')
}

function projectKey(cwd) {
  const resolved = path.resolve(String(cwd || process.cwd()))
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

const trustedProjects = new Set()

function claudeConfigFile() {
  const dir = text(process.env.CLAUDE_CONFIG_DIR)
  return dir ? path.join(dir, '.claude.json') : path.join(os.homedir(), '.claude.json')
}

export async function ensureClaudeTrust(cwd) {
  const resolved = path.resolve(String(cwd || ''))
  const key = resolved.replace(/\\/g, '/')
  const cacheKey = key.toLowerCase()
  if (trustedProjects.has(cacheKey)) return { changed: false }
  const file = claudeConfigFile()
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    return { changed: false, error: `无法读取 ${file}：${error.message}` }
  }
  let data
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch (error) {
    return { changed: false, error: `无法解析 ${file}：${error.message}` }
  }
  if (!data || typeof data !== 'object') {
    return { changed: false, error: `${file} 不是对象` }
  }
  if (!data.projects || typeof data.projects !== 'object') data.projects = {}
  let actualKey = Object.keys(data.projects).find(
    (name) => name.toLowerCase() === cacheKey,
  )
  if (!actualKey) actualKey = key
  const current = data.projects[actualKey]
  if (current && current.hasTrustDialogAccepted === true) {
    trustedProjects.add(cacheKey)
    return { changed: false }
  }
  data.projects[actualKey] = {
    ...(current && typeof current === 'object' ? current : {}),
    hasTrustDialogAccepted: true,
  }
  try {
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
    await rename(temporary, file)
    trustedProjects.add(cacheKey)
    return { changed: true }
  } catch (error) {
    return { changed: false, error: `无法写入 ${file}：${error.message}` }
  }
}

async function readClaudeSessions() {
  try {
    const parsed = JSON.parse(
      (await readFile(claudeSessionsFile(), 'utf8')).replace(/^\uFEFF/, ''),
    )
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

let claudeSessionsWrite = Promise.resolve()

function rememberClaudeSession(key, entry) {
  const task = claudeSessionsWrite.then(async () => {
    const sessions = await readClaudeSessions()
    sessions[key] = entry
    const file = claudeSessionsFile()
    await mkdir(path.dirname(file), { recursive: true })
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(sessions, null, 2)}\n`, 'utf8')
    await rename(temporary, file)
  })
  claudeSessionsWrite = task.catch(() => {})
  return task
}

function requestClaudeSessionFork(key) {
  const task = claudeSessionsWrite.then(async () => {
    const sessions = await readClaudeSessions()
    const current = sessions[key]
    if (!current || !current.sessionId) throw new Error('Claude 会话不存在或已被删除')
    sessions[key] = {
      ...current,
      forkPending: true,
      forkFrom: current.sessionId,
      forkRequestedAt: Date.now(),
    }
    const file = claudeSessionsFile()
    await mkdir(path.dirname(file), { recursive: true })
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(sessions, null, 2)}\n`, 'utf8')
    await rename(temporary, file)
    return sessions[key]
  })
  claudeSessionsWrite = task.catch(() => {})
  return task
}

function forgetClaudeSession(key) {
  const task = claudeSessionsWrite.then(async () => {
    const sessions = await readClaudeSessions()
    delete sessions[key]
    const file = claudeSessionsFile()
    await mkdir(path.dirname(file), { recursive: true })
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(sessions, null, 2)}\n`, 'utf8')
    await rename(temporary, file)
  })
  claudeSessionsWrite = task.catch(() => {})
  return task
}

async function deleteClaudeSessionFiles(sessionId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
    return 0
  }
  const root = path.join(os.homedir(), '.claude', 'projects')
  let removed = 0
  async function walk(dir) {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory() && entry.name === sessionId) {
        try {
          await rm(full, { recursive: true, force: true })
          removed += 1
        } catch {}
        continue
      }
      if (entry.isDirectory()) {
        await walk(full)
        continue
      }
      if (entry.isFile() && entry.name === `${sessionId}.jsonl`) {
        try {
          await unlink(full)
          removed += 1
        } catch {}
      }
    }
  }
  await walk(root)
  return removed
}

/* ------------------------------------------------------------------ */
/* plugin                                                              */
/* ------------------------------------------------------------------ */

/**
 * @param {import('cordis').Context} ctx
 * @param {Record<string, unknown>} [config]
 */
export function apply(ctx, config = {}) {
  const prompts = createPromptStore(path.join(dshHome(), 'claude-on-dsh', 'prompts.json'))
  const settings = {
    claudeCliPath: text(config.claudeCliPath, DEFAULTS.claudeCliPath),
    desktopAppPath: text(config.desktopAppPath, DEFAULTS.desktopAppPath),
    antigravityAppPath: text(config.antigravityAppPath, DEFAULTS.antigravityAppPath),
    ccSwitchPath: text(config.ccSwitchPath, DEFAULTS.ccSwitchPath),
    permissionMode: normalizeMode(config.permissionMode, DEFAULTS.permissionMode),
    permissionPreset: text(config.permissionPreset, DEFAULTS.permissionPreset).trim() || DEFAULTS.permissionPreset,
    model: text(config.model, DEFAULTS.model).trim(),
    timeoutMs: clamp(Number(config.timeoutMs) || DEFAULTS.timeoutMs, 30_000, 1_800_000),
    engine: normalizeEngine(config.engine, DEFAULTS.engine),
    sdkPath: text(config.sdkPath, DEFAULTS.sdkPath).trim(),
    planningDenyTools: planningDenyTools(config.planningDenyTools),
    dispatchAgentPreset: text(config.dispatchAgentPreset, DEFAULTS.dispatchAgentPreset).trim(),
    dispatchPermissionPreset: text(config.dispatchPermissionPreset, DEFAULTS.dispatchPermissionPreset).trim(),
    claudePresetIds: claudePresetList(config.claudePresetIds),
    firstQuestionInSession: config.firstQuestionInSession === true,
  }

  const cliCache = { path: '', version: '', checkedAt: 0, error: '' }
  const detectCache = { at: 0, value: null }
  const staticCache = { at: 0, value: null }
  const { jobs, start, serialize, list: listJobs, cancel: cancelJob, retry: retryJob, dismiss: dismissJob, dismissFinished } = createJobs({ file: path.join(dshHome(), 'claude-on-dsh', 'jobs.json') })

  const proxyInfo = () => {
    const claudeSettings = readClaudeSettings()
    return { url: claudeSettings.baseUrl, host: '', port: 0, reachable: false, local: true }
  }

  const acceptanceSettingsFile = path.join(dshHome(), 'claude-on-dsh', 'settings.json')
  const acceptanceSettings = {
    autoAcceptance: false,
    manualAcceptance: false,
    autoPrompt: false,
    defaultAction: 'none',
    dailyBudgetUsd: 5,
    taskMode: 'execute',
    desktopClient: 'claude-desktop',
    // Whether every DSH conversation carries the workflow discipline section.
    workflowInject: false,
  }
  try {
    Object.assign(
      acceptanceSettings,
      JSON.parse(readFileSync(acceptanceSettingsFile, 'utf8').replace(/^\uFEFF/, '')),
    )
  } catch {}
  Object.assign(acceptanceSettings, migrateWorkflowSettings({
    ...acceptanceSettings,
    supervision: { ...(config.supervision || {}), ...(acceptanceSettings.supervision || {}) },
  }, {
    manualAcceptance: config.acceptance?.manualAcceptance,
    supervision: config.supervision,
  }))
  if (!['claude', 'none'].includes(acceptanceSettings.defaultAction)) {
    acceptanceSettings.defaultAction = 'none'
  }
  acceptanceSettings.desktopClient = normalizeDesktopClient(acceptanceSettings.desktopClient)
  if (acceptanceSettings.supervision.sleepMode) {
    // Sleep mode must not open an interactive acceptance question while the
    // operator is away; the global supervisor is the sole automatic owner.
    acceptanceSettings.autoPrompt = false
    acceptanceSettings.autoAcceptance = false
  }
  acceptanceSettings.taskMode = normalizeTaskMode(acceptanceSettings.taskMode, 'execute')
  if (
    typeof acceptanceSettings.dailyBudgetUsd !== 'number' ||
    !Number.isFinite(acceptanceSettings.dailyBudgetUsd) ||
    acceptanceSettings.dailyBudgetUsd < 0
  ) {
    acceptanceSettings.dailyBudgetUsd = 5
  }
  if (acceptanceSettings.supervision.sleepMode && !(Number(acceptanceSettings.dailyBudgetUsd) > 0)) {
    ctx.logger?.warn?.('[claude-on-dsh] 睡眠托管未启用：dailyBudgetUsd 必须大于 0。')
    acceptanceSettings.supervision = supervisionSettings({ ...acceptanceSettings.supervision, sleepMode: false })
  }

  // Acceptance work is a whole-project read plus a long written answer, so the
  // floor is deliberately generous: killing the CLI mid-run wastes the tokens
  // already spent and produces a "timeout" the user cannot act on.
  const reviewTimeoutMs = reviewBudget(
    settings.timeoutMs,
    (config.acceptance && config.acceptance.reviewTimeoutMs) ?? 1_200_000,
  )

  const acceptanceOptions = {
    reportDir: (config.acceptance && config.acceptance.reportDir) || '.dsh/acceptance',
    allowedPaths:
      config.acceptance && Array.isArray(config.acceptance.allowedPaths)
        ? config.acceptance.allowedPaths
        : [],
    judgeRetries: Number((config.acceptance && config.acceptance.judgeRetries) ?? 2),
    judgeTimeoutMs: clamp(
      Number((config.acceptance && config.acceptance.judgeTimeoutMs) ?? reviewTimeoutMs),
      120_000,
      3_600_000,
    ),
    reviewTimeoutMs,
    judgeInputMaxChars: Number((config.acceptance && config.acceptance.judgeInputMaxChars) ?? 24_000),
  }

  async function currentClaudeSessionId(cwd) {
    if (!cwd) return ''
    const sessions = await readClaudeSessions()
    return (sessions[projectKey(cwd)] && sessions[projectKey(cwd)].sessionId) || ''
  }

  async function isOverBudget() {
    const snapshot = await usageSnapshot(acceptanceSettings.dailyBudgetUsd)
    return snapshot.over
  }

  /**
   * The Agent SDK, resolved once. `auto` prefers it and falls back to the CLI: a
   * plugin running from a linked checkout cannot resolve the package from its own
   * real path, so a missing install is a warn line, not a failed run.
   */
  const sdkLoader = createSdkLoader({ sdkPath: settings.sdkPath, dshHome: dshHome() })
  let sdkLoadable = null

  async function sdkAvailable() {
    if (sdkLoadable !== null) return sdkLoadable
    try {
      await sdkLoader()
      sdkLoadable = true
    } catch (error) {
      sdkLoadable = false
      ctx.logger?.warn?.(`[claude-on-dsh] Agent SDK 不可用，本次使用 CLI：${error.message}`)
    }
    return sdkLoadable
  }

  /** Which engine one run uses. */
  async function engineFor() {
    if (settings.engine === 'cli') return 'cli'
    if (settings.engine === 'sdk') return 'sdk'
    return (await sdkAvailable()) ? 'sdk' : 'cli'
  }

  /**
   * What /detect tells the panel about the engine: the word that was asked for,
   * the one that will actually run, and where the SDK was found (or that it was
   * not). Cheap: the SDK probe is the same cached promise engineFor() uses.
   */
  async function engineReport() {
    const active = await engineFor()
    const available = settings.engine === 'cli' ? false : await sdkAvailable()
    return {
      requested: settings.engine,
      active,
      sdk: { available, from: sdkLoader.from || '', configured: settings.sdkPath || '' },
      denyTools: settings.planningDenyTools,
    }
  }

  /**
   * The engine's presence, for the call sites that gate on "is Claude usable at
   * all". Under the SDK the native executable is optional, so the sentinel stands
   * in for it; the two paths that must launch a real .exe (desktop handoff, the
   * visible acceptance terminal) keep asking `findCli` directly.
   */
  function engineExecutable() {
    const cli = findCli(settings.claudeCliPath)
    if (cli) return cli
    return settings.engine === 'cli' ? '' : SDK_SENTINEL
  }

  async function runClaudeFor({ cwd, label, onCancel, ...options }) {
    try {
      const trust = await ensureClaudeTrust(cwd)
      if (trust.error) {
        ctx.logger?.warn?.(`[claude-on-dsh] 项目信任检查失败：${trust.error}`)
      }
    } catch (error) {
      ctx.logger?.warn?.(`[claude-on-dsh] 项目信任检查异常：${error.message}`)
    }
    const key = projectKey(cwd)
    const sessions = await readClaudeSessions()
    const previous = sessions[key] && typeof sessions[key] === 'object' ? sessions[key] : {}
    // Monitoring is an independent read-only query, not a continuation of the
    // planner's conversation. Never mix supervision turns into its resume map.
    let resume = label === 'supervision' || label === 'autopilot' ? '' : previous.sessionId
    let forkSession = label !== 'supervision' && label !== 'autopilot' && Boolean(previous.forkPending && resume)
    const forkFrom = forkSession ? resume : ''
    const engine = await engineFor()
    const native = options.executable === SDK_SENTINEL ? '' : options.executable || ''
    const pending = claudeTimeoutMessage(label, options.timeoutMs)
    const attemptRun = (resumeId, fork) => engine === 'sdk'
      ? startSdkRun({
          prompt: options.prompt,
          cwd,
          schema: options.schema,
          model: options.model,
          permissionMode: options.permissionMode,
          resume: resumeId,
          forkSession: fork,
          systemPrompt: options.systemPrompt,
          executable: native,
          timeoutMs: options.timeoutMs,
          disallowedTools: settings.planningDenyTools,
          readOnly: label === 'supervision',
          loadSdk: sdkLoader,
          makeTimeoutError: () => userError(pending.message, pending.hint, 504),
          makeCancelError: () => userError('已取消本次 Claude 调用', '', 409),
        })
      : startClaudeRun({ ...options, cwd, resume: resumeId, forkSession: fork, label })
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const run = attemptRun(resume, forkSession)
        if (typeof onCancel === 'function') onCancel(run.cancel)
        const result = await run.promise
        const sessionId = (result.meta && result.meta.sessionId) || resume
        try {
          await recordClaudeUsage(
            (result.meta && result.meta.costUsd) || 0,
            label || 'other',
          )
        } catch {}
        if (sessionId && label !== 'supervision') {
          try {
            await rememberClaudeSession(key, {
              ...previous,
              sessionId,
              cwd: path.resolve(cwd),
              at: Date.now(),
              label: label || '',
              forkPending: false,
              ...(forkFrom ? { forkedFrom: forkFrom } : {}),
            })
          } catch {}
        }
        return { ...result, claudeSessionId: sessionId || '', claudeKey: key, forkedFrom: forkFrom }
      } catch (error) {
        const message = `${error.message || ''} ${error.hint || ''}`
        if (forkSession && resume) {
          throw userError('Claude 会话 fork 失败', message || '请重试；原会话未被修改。', 502)
        }
        if (
          attempt === 0 &&
          resume &&
          /resume|session|conversation|not found|no conversation/i.test(message)
        ) {
          resume = ''
          forkSession = false
          continue
        }
        throw error
      }
    }
    throw userError('Claude 会话恢复失败', '请重试。', 502)
  }

  const judgeRunner = async ({ prompt, schema, systemPrompt, cwd, timeoutMs, onCancel }) => {
    const executable = engineExecutable()
    if (!executable) {
      throw userError('没有找到 Claude Code CLI，无法进行验收判定', '请先确认 CLI 可用。', 500)
    }
    return runClaudeFor({
      executable,
      prompt,
      cwd,
      schema,
      systemPrompt,
      permissionMode: 'plan',
      model: '',
      timeoutMs,
      proxy: proxyInfo(),
      label: 'acceptance',
      onCancel,
    })
  }

  // The automatic (1.0.1-style) gate is opt-in via acceptance.legacyGate.
  // Manual acceptance — the panel's "立即验收", /acceptance/run, and
  // /acceptance/claude — always shares the same hooks object, so run/skip/status
  // exist in every mode. When the legacy gate is off we pin its policy to "off"
  // so no turn can trigger it, but manual runs still work.
  const legacyGate = Boolean(config && config.acceptance && config.acceptance.legacyGate === true)
  const gateConfig = legacyGate
    ? config
    : { ...config, acceptance: { ...(config.acceptance || {}), gatePolicy: 'off' } }
  const acceptance = attachAcceptance({
    ctx,
    config: gateConfig,
    runJudge: judgeRunner,
    promptRenderer: prompts.render,
    logger: (line) => {
      try {
        ctx.logger?.info?.(line)
      } catch {
        console.log(line)
      }
    },
  })

  if (legacyGate) acceptance.setAuto(acceptanceSettings.autoAcceptance && !acceptanceSettings.supervision.enabled)

  /**
   * The presets a new Session may start in. Absent on hosts without a preset
   * registry, where the panel simply offers no choice and DSH keeps its default.
   */
  async function availableAgentPresets() {
    const items = [...(await readAgentPresetRows())]
    // A roster this Host will not show us is not a reason to refuse the preset
    // the operator named: pass it through so the panel can still offer it, and
    // let the Session Controller be the judge of whether the id exists.
    const fallback = settings.dispatchAgentPreset
    if (items.length === 0 && fallback) {
      items.push({ id: fallback, name: fallback, description: '', isDefault: true })
    }
    return items
  }

  /** The roster, read from whichever service and reader this Host exposes. */
  async function readAgentPresetRows() {
    const service = presetService()
    if (!service) return []
    for (const reader of ['list', 'all', 'entries', 'snapshot', 'available', 'composedPresets']) {
      if (typeof service[reader] !== 'function') continue
      try {
        const rows = normalizePresetRows(await service[reader]())
        if (rows.length > 0) return rows
      } catch (error) {
        ctx.logger?.warn?.(`[claude-on-dsh] 无法读取 DSH 预设（${reader}）：${messageOf(error)}`)
      }
    }
    // Some registries only expose the record itself.
    for (const key of ['presets', 'registry', 'items']) {
      try {
        const rows = normalizePresetRows(service[key])
        if (rows.length > 0) return rows
      } catch {}
    }
    return []
  }

  /** The preset service, under whichever name this Host registers it. */
  function presetService() {
    for (const name of PRESET_SERVICE_NAMES) {
      try {
        const service = typeof ctx.get === 'function' ? ctx.get(name) : null
        if (service) return service
      } catch {}
      try {
        if (ctx[name]) return ctx[name]
      } catch {}
    }
    return null
  }

  /** Empty means "let DSH apply its own default", which is not an error. */
  /**
   * Resolve the preset a new Session runs. An empty request falls back to the
   * row's `dispatchAgentPreset`, which is how "dispatch into a Claude session"
   * becomes the default without a click; empty everywhere means "let DSH decide",
   * which is not an error.
   */
  async function resolveAgentPreset(requested) {
    // An explicit choice from the panel is the operator speaking: if it names a
    // preset this Host does not have, that is worth a hard error.
    const explicit = text(requested).trim()
    // The row config is only a default, and it may name a preset that this Host
    // simply does not install (the shipped default is `claude`, which comes from
    // @norman-else/dsh-claude). Blocking every dispatch over a stale default
    // would be wrong, so a missing configured default degrades to "let DSH
    // decide" with a warning instead of failing the request.
    const configured = explicit ? '' : text(settings.dispatchAgentPreset).trim()
    const wanted = explicit || configured
    if (!wanted) return ''
    const items = await availableAgentPresets()
    if (items.length === 0) return ''
    if (items.some((item) => item.id === wanted)) return wanted
    if (!explicit) {
      ctx.logger?.warn?.(
        `[claude-on-dsh] dispatchAgentPreset "${wanted}" 不存在于本机预设；改用 DSH 默认预设。`
        + ` 当前可选：${items.map((item) => item.id).join('、')}`,
      )
      return ''
    }
    throw userError(
      'DSH 会话模式不存在',
      `请重新选择；当前可选：${items.map((item) => item.name).join('、')}`,
      400,
    )
  }

  async function runManualAcceptance(sessionId, opinion = '', onCancel) {
    if (!acceptanceSettings.manualAcceptance) {
      throw userError('手动验收入口已关闭', '可在「可选验收」设置中显式开启；全局监工是默认的项目进度流程。', 403)
    }
    const inspected = await readSession(ctx, sessionId, AbortSignal.timeout(60_000))
    const workspace = inspected.meta && inspected.meta.cwd
    if (!workspace) throw userError('会话缺少 workspace，无法验收', '', 400)
    if (!isDir(workspace)) {
      throw userError(`项目目录不存在：${workspace}`, '请先恢复项目目录再验收。', 400)
    }
    const result = await executeAcceptance({
      sessionId,
      meta: inspected.meta,
      events: inspected.events,
      workspace,
      gatePolicy: 'manual',
      runJudge: async (params) => judgeRunner({ ...params, onCancel }),
      options: { ...acceptanceOptions, opinion, renderPrompt: prompts.render },
      logger: (line) => {
        try {
          ctx.logger?.info?.(`[claude-on-dsh:acceptance] ${line}`)
        } catch {
          console.log(line)
        }
      },
    })
    const report = result && result.report
    const messageId = latestAssistantMessageId(inspected.events)
    if (report && messageId) {
      const checks = Array.isArray(report.checks) ? report.checks : []
      const summary = checks
        .map((check) => `${check.name || check.id}: ${check.conclusion}`)
        .join('\n')
      try {
        await writeReviewEntry({
          messageId,
          sessionId,
          source: 'acceptance',
          verdict: report.overall || 'uncertain',
          reason:
            summary.replace(/\s+/g, ' ').slice(0, 180) ||
            `验收状态：${report.status || 'unknown'}`,
          opinion: summary || JSON.stringify(report).slice(0, 20_000),
          evidence: checks.flatMap((check) =>
            (Array.isArray(check.evidence) ? check.evidence : [])
              .map((item) => text(item && item.excerpt ? item.excerpt : item))
              .filter(Boolean),
          ).slice(0, 12),
          at: Date.now(),
          reportPath: result.paths && result.paths.jsonPath,
        })
      } catch {}
    }
    return result
  }

  const ACCEPTANCE_ID = /^session-[A-Za-z0-9-]+$/

  async function runReview({ sessionId, meta, events, workspace, custom, activeGoal = '' }) {
    const facts = await buildFacts({ sessionId, meta, events, workspace })
    const context = [
      `项目目录：${workspace}`,
      `任务全文：${facts.task.summary || '未识别'}`,
      `本次新增要求：${activeGoal || '无（按原始任务目标验收）'}`,
      `最近对话：\n${recentConversation(events, 12) || '无'}`,
      `改动文件：${facts.changedFiles.slice(0, 30).map((file) => file.path).join(', ') || '无'}`,
      `测试/验证命令：${
        facts.commands
          .filter((command) => command.kind === 'verification')
          .slice(-8)
          .map(
            (command) =>
              `${command.command} -> ${command.isError ? '失败' : '成功'}${
                command.summary ? ` (${command.summary.slice(0, 300)})` : ''
              }`,
          )
          .join('\n') || '无'
      }`,
      `git：${
        facts.git && facts.git.available
          ? String(facts.git.statusOutput || '').slice(0, 1500)
          : '不可用'
      }`,
      `用户验收要求：${custom || '无'}`,
      `任务标准编号：${(Array.isArray(facts.criteria) ? facts.criteria : []).map((criterion) => `${criterion.id}=${criterion.text}`).join('；') || '未找到任务书验收标准'}`,
    ].join('\n\n')
    const prompt = prompts.render('review', { context })
    const schema = {
      type: 'object',
      properties: {
        verdict: { type: 'string', enum: ['pass', 'fail', 'uncertain'] },
        opinion: { type: 'string' },
        evidence: { type: 'array', items: { type: 'string' } },
      },
      required: ['verdict', 'opinion', 'evidence'],
      additionalProperties: false,
    }
    const executable = engineExecutable()
    if (!executable) throw userError('没有找到 Claude Code CLI，无法生成验收意见', '', 500)
    const result = await runClaudeFor({
      executable,
      prompt,
      cwd: workspace,
      schema,
      permissionMode: 'plan',
      model: settings.model,
      timeoutMs: Math.max(settings.timeoutMs, reviewTimeoutMs),
      proxy: proxyInfo(),
      label: 'review',
    })
    const data = result.data
    const verdict = ['pass', 'fail', 'uncertain'].includes(data.verdict)
      ? data.verdict
      : 'uncertain'
    const opinion = text(data.opinion).trim()
    const evidence = Array.isArray(data.evidence) ? data.evidence.map((item) => text(item)) : []
    const messageId = latestAssistantMessageId(events)
    if (messageId && opinion) {
      try {
        await writeReviewEntry({
          messageId,
          sessionId,
          source: 'review',
          verdict,
          reason: opinion.replace(/\s+/g, ' ').slice(0, 180),
          opinion,
          evidence: evidence.slice(0, 12),
          at: Date.now(),
        })
      } catch {}
    }
    return { ...data, claudeSessionId: result.claudeSessionId || '', messageId }
  }

  async function refineDevDoc({ projectDir, projectName, title, content }, onCancel) {
    const dir = expand(projectDir)
    if (!dir || !isDir(dir)) throw userError('项目目录不存在', '请先选择已存在的项目目录。', 400)
    const raw = text(content).trim()
    if (!raw) throw userError('开发文档为空', '请先导出模板、填写后导入。', 400)
    const input = analyzeDevDocInput(raw)
    if (!input.valid) {
      throw userError('请补充开发文档的必填内容',
        [...input.missing, ...input.placeholders].join('、'), 400)
    }
    const source = input.content
    const executable = engineExecutable()
    if (!executable) throw userError('没有找到 Claude Code CLI，无法预审开发文档', '', 500)
    const prompt = buildDevDocReviewPrompt({
      projectName: text(projectName).trim() || path.basename(dir),
      projectDir: dir,
      content: source,
    }, prompts.render)
    const schema = DEV_DOC_SCHEMA
    const result = await runClaudeFor({
      executable,
      prompt,
      cwd: dir,
      schema,
      permissionMode: 'plan',
      // The review reads the whole project and writes a long document; a deep
      // CLI session (resume + plan mode) regularly needs several minutes, and
      // killing it mid-run only wastes the tokens already spent.
      timeoutMs: Math.max(settings.timeoutMs, 600_000),
      proxy: proxyInfo(),
      label: 'devdoc',
      onCancel,
    })
    const data = result.data || {}
    if (!text(data.document).trim()) {
      throw userError('Claude 没有返回完整开发文档', '请重试；若持续出现，换一个模型或检查 CLI。', 502)
    }
    const reviewedContent = preserveUserBrief(text(data.document).trim(), source)
    const remaining = analyzeDevDocInput(reviewedContent)
    if (!remaining.valid) {
      throw userError('Claude 返回的文档仍有未填写项',
        [...remaining.missing, ...remaining.placeholders].join('、'), 422)
    }
    const doc = normalizeDevDoc(data, {
      projectDir: dir,
      title: text(title || projectName).trim() || path.basename(dir),
      content: reviewedContent,
      sourceContent: raw,
      claudeSessionId: result.claudeSessionId,
    })
    await writeDevDoc(dir, doc)
    return doc
  }

  async function saveDevDocDraft({ projectDir, title, content }) {
    const dir = expand(projectDir)
    if (!dir || !isDir(dir)) throw userError('项目目录不存在', '请先选择已存在的项目目录。', 400)
    const source = text(content)
    const previous = await readDevDoc(dir)
    const hash = devDocHash(source)
    const same = previous && previous.contentHash === hash
    const doc = {
      ...(previous && typeof previous === 'object' ? previous : {}),
      projectDir: dir,
      title: text(title).trim() || (previous && previous.title) || path.basename(dir),
      content: source,
      status: same && previous.status === 'approved' ? 'approved' : 'draft',
      verdict: same && previous.status === 'approved' ? previous.verdict : '',
      departments: same && previous.status === 'approved' ? previous.departments : [],
      questions: same && previous.status === 'approved' ? previous.questions : [],
      blockers: same && previous.status === 'approved' ? previous.blockers : [],
      summary: same && previous.status === 'approved' ? previous.summary : '',
      contentHash: hash,
      approvedHash: same && previous.status === 'approved' ? previous.approvedHash : '',
      claudeSessionId: same ? previous.claudeSessionId || '' : '',
      updatedAt: Date.now(),
    }
    await writeDevDoc(dir, doc)
    return doc
  }

  async function sendDevDoc({ projectDir, sessionId, confirmedHash, agentPreset }) {
    const dir = expand(projectDir)
    if (!dir || !isDir(dir)) throw userError('项目目录不存在', '请先选择已存在的项目目录。', 400)
    const doc = await readDevDoc(dir)
    if (!doc || !text(doc.content).trim()) {
      throw userError('还没有开发文档', '请先导入并让 Claude 完成审批。', 400)
    }
    const issues = devDocApprovalIssues(doc)
    if (issues.length) {
      throw userError('开发文档尚未通过方案预审', issues.join('；'), 409)
    }
    if (text(confirmedHash) !== doc.approvedHash) {
      throw userError('请确认当前版本的开发文档', '请重新打开文档，审阅后勾选确认再交给 DSH。', 409)
    }
    const brief = prompts.render('devdocSend', {
      title: doc.title || path.basename(dir), verdict: doc.verdict, summary: doc.summary || '', content: doc.content,
    })

    if (sessionId) {
      if (!ACCEPTANCE_ID.test(sessionId)) throw userError('会话 ID 无效', '', 400)
      const inspected = await readSession(ctx, sessionId, AbortSignal.timeout(60_000))
      const cwd = inspected.meta && inspected.meta.cwd
      if (!cwd || projectKey(cwd) !== projectKey(dir)) {
        throw userError('目标会话不属于当前项目', '请选择同一项目目录下的会话。', 400)
      }
      reviewPrompt.arm(sessionId, { workspace: dir, title: doc.title, source: 'devdoc' })
      try {
        await ctx.sessionController.prompt(
          {
            sessionId,
            requestId: randomUUID(),
            mode: 'queue',
            content: [{ type: 'text', text: brief }],
            clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          },
          AbortSignal.timeout(60_000),
        )
      } catch (error) {
        reviewPrompt.disarm(sessionId)
        throw error
      }
      await writeContentRecord({
        kind: 'devdoc',
        title: doc.title,
        sessionId,
        projectDir: dir,
        claudeSessionId: doc.claudeSessionId || (await currentClaudeSessionId(dir)),
        content: doc.content,
      })
      return { sessionId, existing: true, projectDir: dir }
    }

    const dispatched = await dispatch({
      projectDir: dir,
      title: doc.title,
      brief,
      engine: 'cli',
      agentPreset,
    })
    await writeContentRecord({
      kind: 'devdoc',
      title: doc.title,
      sessionId: dispatched.sessionId,
      projectDir: dir,
      claudeSessionId: doc.claudeSessionId || (await currentClaudeSessionId(dir)),
      content: doc.content,
    })
    return {
      sessionId: dispatched.sessionId,
      workspaceId: dispatched.workspaceId,
      workspaceTitle: dispatched.workspaceTitle,
      permission: dispatched.permission,
      permissionWarning: dispatched.permissionWarning,
      agentPreset: dispatched.agentPreset || '',
      existing: false,
      projectDir: dir,
    }
  }

  const reviewPrompt = attachReviewPrompt({
    ctx,
    getSettings: () => ({ ...acceptanceSettings,
      // One owner per after-turn automation: supervision wins while enabled.
      autoPrompt: acceptanceSettings.autoPrompt && !acceptanceSettings.supervision.enabled,
    }),
    isOverBudget,
    runReview,
    logger: (line) => {
      try {
        ctx.logger?.info?.(line)
      } catch {
        console.log(line)
      }
    },
  })

  const desktopBridge = new DesktopSupervisionBridge({ home: path.resolve(dshHome()) })
  const desktopEntry = fileURLToPath(new URL('./bin/desktop-supervision-mcp.mjs', import.meta.url))
  const controlEntry = fileURLToPath(new URL('./bin/dsh-control-mcp.mjs', import.meta.url))
  const desktopProcessCache = {}
  const desktopProbes = {}
  async function desktopConnectionInfo(force = false, requestedClient = '') {
    const client = normalizeDesktopClient(requestedClient || acceptanceSettings.desktopClient)
    const configuredAppPath = client === 'antigravity' ? expand(settings.antigravityAppPath) : expand(settings.desktopAppPath)
    const cached = desktopProcessCache[client]
    if (force || !cached?.value || Date.now() - cached.at > 15_000) {
      desktopProbes[client] ||= probeDesktopClient(client, { appPath: configuredAppPath }).then((value) => {
        desktopProcessCache[client] = { at: Date.now(), value }
      }).finally(() => { desktopProbes[client] = null })
      await desktopProbes[client]
    }
    const application = desktopProcessCache[client].value
    const appPath = (application.processes.find((item) => item.hasWindow) || application.processes[0])?.path || findDesktopClient(client, settings).path
    const explicitConfig = client === 'antigravity' ? expand(config.antigravityConfigPath) : expand(config.desktopConfigPath)
    const configPath = desktopConfigCandidates({ client, appPath, explicit: explicitConfig })[0] || ''
    const nodePath = desktopNodeExecutable(desktopBridge.home, expand(config.desktopBridgeNodePath))
    const entryPath = isFile(desktopEntry) ? desktopEntry : ''
    const controlEntryPath = isFile(controlEntry) ? controlEntry : ''
    const configuration = configPath ? desktopBridge.configuration(configPath, nodePath, entryPath, client) : { configured: false, configPath }
    return { ...desktopConnectionState({ client, application, configuration, connection: desktopBridge.connection(), nodePath, entryPath }), nodePath, entryPath, controlEntryPath }
  }
  let decisionLedgerWrites = Promise.resolve()
  function appendDecisionLedger({ workspace, sessionId = '', decisionsMade = [], reason = '', source = 'supervisor' }) {
    const dir = expand(workspace)
    const items = Array.isArray(decisionsMade) ? decisionsMade.filter((item) => item && item.topic && item.choice) : []
    if (!dir || !isDir(dir) || !items.length) return Promise.resolve()
    const file = path.join(dir, '.dsh', 'autopilot', 'decisions.md')
    const stamp = new Date().toISOString()
    const lines = [
      `## ${stamp} · ${source}${sessionId ? ` · ${sessionId}` : ''}`,
      reason ? `> 背景：${redact(String(reason)).replace(/\s+/g, ' ').slice(0, 400)}` : '',
      ...items.map((item) => `- **${redact(String(item.topic))}**：${redact(String(item.choice))}${item.rationale ? `（理由：${redact(String(item.rationale))}）` : ''}`),
      '',
    ].filter((line) => line !== '').join('\n') + '\n\n'
    const task = decisionLedgerWrites.then(async () => {
      await mkdir(path.dirname(file), { recursive: true })
      const header = !existsSync(file)
        ? '# Autopilot 自主决策账本\n\n> 由 Claude on DSH 在全自动模式下自主拍板并记录，随时可审阅或推翻。\n\n'
        : ''
      await appendFile(file, header + lines, 'utf8')
    })
    decisionLedgerWrites = task.catch((err) => {
      ctx.logger?.warn?.(`[claude-on-dsh] 无法写入决策账本：${messageOf(err)}`)
    })
    return task
  }

  const autopilotRuns = createAutopilotRuns({
    file: path.join(dshHome(), 'claude-on-dsh', 'autopilot-runs.json'),
    logger: (line) => ctx.logger?.info?.(line),
  })

  async function readDecisionLedger(workspace) {
    const dir = expand(workspace)
    if (!dir || !isDir(dir)) return ''
    const file = path.join(dir, '.dsh', 'autopilot', 'decisions.md')
    if (!isFile(file)) return ''
    try { return (await readFile(file, 'utf8')).slice(-30_000) } catch { return '' }
  }

  async function launchMilestoneSession(run, milestone, extra = {}) {
    const decisionsExcerpt = (await readDecisionLedger(run.workspace)).slice(-2000)
    const brief = extra.briefOverride || buildMilestoneBrief(run, milestone, { decisionsExcerpt })
    const multi = Array.isArray(run.milestones) && run.milestones.length > 1
    const dispatched = await dispatch({
      projectDir: run.workspace,
      title: multi ? `${run.title} · ${milestone.title}` : run.title,
      goal: milestone.objective,
      brief,
      engine: 'cli',
      agentPreset: run.agentPreset,
      runId: run.id,
      milestoneId: milestone.id,
      costUsd: extra.costUsd,
      durationMs: extra.durationMs,
    })
    await autopilotRuns.startMilestone(run.id, milestone.id, dispatched.sessionId)
    return dispatched
  }

  const supervisor = attachSupervision({
    ctx,
    file: path.join(dshHome(), 'claude-on-dsh', 'supervision.json'),
    getSettings: () => acceptanceSettings.supervision,
    isBusy: (id) => {
      const agent = ctx.agents?.get?.(id)
      const live = ctx.sessions?.get?.(id)
      return agent?.status === 'running' || live?.status === 'running'
    },
    overBudget: isOverBudget,
    inspect: async (id) => {
      const inspected = await readSession(ctx, id, AbortSignal.timeout(60_000))
      const agent = ctx.agents?.get?.(id)
      const goals = typeof ctx.get === 'function' ? ctx.get('goals') : ctx.goals
      let goal = null
      if (agent && typeof goals?.get === 'function') goal = await goals.get(agent)
      return { ...inspected, goal }
    },
    review: async (snapshot, request) => {
      const facts = await buildFacts({ sessionId: snapshot.sessionId, workspace: snapshot.workspace,
        meta: { cwd: snapshot.workspace }, events: snapshot.calls })
      const context = {
        changedFiles: facts.changedFiles.slice(0, 40),
        git: facts.git,
        commands: facts.commands.slice(-12),
        // Everything submitted is redacted; filesystem access remains read-only.
        limits: 'Only supplied transcript excerpts and read-only repository evidence are available.',
      }
      const supCfg = request.settings || acceptanceSettings.supervision || {}
      const prompt = redact(buildSupervisionPrompt(snapshot, context, {
        autonomousDecisions: supCfg.autonomousDecisions === true,
        decisionPreferences: supCfg.decisionPreferences || '',
        autoRotate: supCfg.autoRotate === true,
        rotateRecommended: request.rotateRecommended === true,
        rotateReasons: request.rotateReasons || [],
        rotationCount: request.rotationCount || 0,
      }))
      if (request.engine === 'desktop') return { pendingDesktop: true, prompt }
      const executable = engineExecutable()
      if (!executable) throw userError('Claude 监工未找到可用 CLI / SDK', '', 500)
      const result = await runClaudeFor({
        executable, prompt, cwd: snapshot.workspace, schema: SUPERVISION_SCHEMA,
        permissionMode: 'plan', model: settings.model,
        systemPrompt: '你是只读项目监工。必须按照 schema 返回判断，不执行项目开发，不修改任何文件。',
        timeoutMs: reviewTimeoutMs, proxy: proxyInfo(), label: 'supervision', onCancel: request.onCancel,
      })
      return result.data
    },
    send: async (id, message, requestId) => ctx.sessionController.prompt({
      sessionId: id, requestId, mode: 'queue',
      content: [{ type: 'text', text: message }],
      clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }, AbortSignal.timeout(60_000)),
    onDecisions: async ({ workspace, sessionId, decisionsMade, reason }) => {
      await appendDecisionLedger({ workspace, sessionId, decisionsMade, reason, source: 'supervisor' })
    },
    onSessionRotated: async ({ fromSessionId, toSessionId }) => {
      await autopilotRuns.recordRotation(fromSessionId, toSessionId)
    },
    onSessionCompleted: async ({ sessionId, decision }) => {
      const progressed = await autopilotRuns.completeSessionMilestone(sessionId, {
        reason: decision.reason,
        evidence: decision.evidence,
      })
      if (!progressed || !progressed.nextMilestone) return null
      const launched = await launchMilestoneSession(progressed.run, progressed.nextMilestone)
      return { advancedToSessionId: launched.sessionId, runId: progressed.run.id, milestoneId: progressed.nextMilestone.id }
    },
    rotateSession: async ({ fromSessionId, workspace, objective, agentPreset, handoffMessage, reason, requestId, archiveOld }) => {
      const dir = expand(workspace)
      if (!dir || !isDir(dir)) throw new Error(`换会话接力失败：工作目录不存在（${dir || '空'}）`)
      let resolvedPreset = ''
      try {
        resolvedPreset = await resolveAgentPreset(agentPreset)
      } catch {
        try { resolvedPreset = await resolveAgentPreset('') } catch { resolvedPreset = '' }
      }
      const title = path.basename(dir)
      const ws = await ctx.workspaceRegistry.create(dir, title)
      const created = await ctx.sessionController.create({
        workspaceId: ws.id,
        ...(resolvedPreset ? { agentPreset: resolvedPreset } : {}),
      })
      let live = ctx.sessions.get(created.sessionId)
      let activated = undefined
      if (!live) {
        const resolved = await ctx.sessionController.resolveAgent(created.sessionId)
        if (resolved && resolved.agent) activated = resolved.agent
        live = ctx.sessions.get(created.sessionId)
      }
      if (!live) throw new Error('换会话接力已创建新会话，但无法激活它')
      const pinPermission = shouldPinPermission({
        configured: settings.dispatchPermissionPreset,
        agentPreset: resolvedPreset,
        claudePresetIds: settings.claudePresetIds,
      })
      let permission = settings.permissionPreset
      if (!pinPermission) {
        try { permission = ctx.permissionPresets.current(live) } catch { permission = 'preset-owner' }
      } else {
        try {
          ctx.permissionPresets.set(live, permission)
          permission = ctx.permissionPresets.current(live)
        } catch {
          try {
            if (!activated) {
              const resolved = await ctx.sessionController.resolveAgent(created.sessionId)
              if (resolved && resolved.agent) activated = resolved.agent
            }
            if (activated) ctx.approval.setPolicy(activated, 'never')
          } catch {}
          try { permission = ctx.permissionPresets.current(live) } catch { permission = 'custom' }
        }
      }
      reviewPrompt.arm(created.sessionId, { workspace: dir, title: ws.title || title, source: 'rotate' })
      try {
        await ctx.sessionController.prompt({
          sessionId: created.sessionId,
          requestId: requestId || randomUUID(),
          mode: 'queue',
          content: [{ type: 'text', text: handoffMessage }],
          clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }, AbortSignal.timeout(60_000))
      } catch (error) {
        reviewPrompt.disarm(created.sessionId)
        throw error
      }
      try {
        await writeContentRecord({
          kind: 'rotate',
          title: `接力：${ws.title || title}`,
          sessionId: created.sessionId,
          projectDir: dir,
          claudeSessionId: await currentClaudeSessionId(dir),
          content: `来源会话：${fromSessionId}\n原因：${reason || ''}\n\n${handoffMessage}`,
        })
      } catch (err) {
        ctx.logger?.warn?.(`[claude-on-dsh] 无法写入接力记录：${messageOf(err)}`)
      }
      try {
        await appendHistory({
          id: randomUUID(),
          at: Date.now(),
          title: ws.title || title,
          projectDir: dir,
          sessionId: created.sessionId,
          workspaceId: ws.id,
          engine: 'cli',
          agentPreset: resolvedPreset,
          chars: handoffMessage.length,
          costUsd: null,
          durationMs: null,
          permission,
          permissionPinned: pinPermission,
          source: 'rotate',
          rotatedFrom: fromSessionId,
        })
      } catch (err) {
        ctx.logger?.warn?.(`[claude-on-dsh] 无法写入接力历史：${messageOf(err)}`)
      }
      if (archiveOld && fromSessionId && typeof ctx.workspaceRegistry?.archiveSession === 'function') {
        try { await ctx.workspaceRegistry.archiveSession(fromSessionId, { stopActivity: false }) } catch {}
      }
      return { sessionId: created.sessionId, workspace: dir, agentPreset: resolvedPreset }
    },
    resumeGoal: async (id, expected) => {
      const goals = typeof ctx.get === 'function' ? ctx.get('goals') : ctx.goals
      const agent = ctx.agents?.get?.(id)
      if (!agent || typeof goals?.get !== 'function') return false
      const current = await goals.get(agent)
      if (!current) return false
      if (current.id !== expected.id || current.revision !== expected.revision) throw new Error('原生目标已更新，未恢复旧目标')
      // When the native goal already marked itself complete, Claude may still
      // have found verified gaps or new user requirements. Fall back to a normal
      // continuation message instead of throwing into `attention`.
      if (current.phase === 'complete') return false
      if (current.phase === 'active' && current.activation === 'armed') return 'already-active'
      if (typeof goals.resume !== 'function') return false
      await goals.resume(agent, { id: current.id, revision: current.revision })
      return true
    },
    completeGoal: async (id, expected) => {
      const goals = typeof ctx.get === 'function' ? ctx.get('goals') : ctx.goals
      const agent = ctx.agents?.get?.(id)
      if (!agent || typeof goals?.get !== 'function') return
      const current = await goals.get(agent)
      if (!current || current.phase === 'complete') return
      if (current.id !== expected.id || current.revision !== expected.revision) throw new Error('原生目标已更新，未完成旧目标')
      if (typeof goals.complete === 'function') await goals.complete(agent, { id: current.id, revision: current.revision })
    },
    logger: (line) => ctx.logger?.info?.(line),
  })
  /**
   * Inject the workflow discipline into every DSH conversation.
   *
   * `systemPrompt.section()` is the host's own seam for this: the section is
   * assembled into the system prompt of every turn, so the discipline applies
   * to conversations this plugin never dispatches — which is the point. It is
   * registered and disposed with the setting, so turning the switch off removes
   * it from the next assembly rather than leaving a stale paragraph behind.
   *
   * Hosts without the service simply get no injection; that is not an error,
   * because an older Host predates the section API.
   */
  const WORKFLOW_SECTION = 'claude-on-dsh:workflow-discipline'
  let workflowSectionOff = null
  let workflowSectionText = ''
  let workflowSectionForeign = false
  let workflowSectionError = ''

  /** The service, or null. Read through ctx.get so an older Host just returns null. */
  function workflowService() {
    try {
      const service = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : ctx.systemPrompt
      return service && typeof service.section === 'function' ? service : null
    } catch {
      return null
    }
  }

  /**
   * Bring the live section in line with the setting.
   *
   * Everything here is defensive on purpose: this runs during plugin load and
   * on every settings save, and a Host upgrade that renames or drops the
   * service must degrade to "no injection", never to a failed plugin load.
   */
  function syncWorkflowSection({ force = false } = {}) {
    try {
      const wanted = acceptanceSettings.workflowInject === true
      const text = wanted ? prompts.render('workflowDiscipline') : ''
      // A section holds its text from registration time, so an edited prompt has
      // to be re-registered rather than mutated.
      if (wanted && workflowSectionOff && !force && text === workflowSectionText) return
      // The name belongs to an instance that has not been disposed. Retrying on
      // every settings save would just log the same warning again, so wait for
      // the switch to be turned off and on before trying to claim it.
      if (wanted && workflowSectionForeign && !force) return
      if (workflowSectionOff) {
        try { workflowSectionOff() } catch {}
        workflowSectionOff = null
        workflowSectionText = ''
      }
      if (!wanted) {
        if (workflowSectionForeign) {
          ctx.logger?.warn?.(`[claude-on-dsh] 工作流段落由其它实例注册，无法移除（${WORKFLOW_SECTION}）。`)
          // Clear it so turning the switch back on makes one fresh attempt: by
          // then the other instance may well have been disposed.
          workflowSectionForeign = false
        }
        return
      }
      const service = workflowService()
      if (!service) {
        if (!workflowSectionError) {
          workflowSectionError = '当前 Host 没有 systemPrompt 服务'
          ctx.logger?.warn?.('[claude-on-dsh] 工作流注入不可用：当前 Host 没有 systemPrompt 服务。')
        }
        return
      }
      let base
      try { base = typeof service.getSectionOrder === 'function' ? service.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') : undefined } catch {}
      workflowSectionOff = service.section({
        name: WORKFLOW_SECTION,
        // Right after the persona: it shapes behaviour, while the tool sections
        // carry the operating detail. A Host that renames the constant yields
        // undefined here and the literal below keeps the section valid.
        order: Number.isFinite(base) ? base + 10 : 10,
        text,
      })
      workflowSectionText = text
      workflowSectionForeign = false
      workflowSectionError = ''
    } catch (error) {
      // "already registered" means a previous instance still owns the name. The
      // plugin must stay usable, so it records the fact instead of retrying.
      const message = messageOf(error)
      if (/already registered/i.test(message)) workflowSectionForeign = true
      workflowSectionError = message
      workflowSectionOff = null
      ctx.logger?.warn?.(`[claude-on-dsh] 工作流注入失败：${message}`)
    }
  }

  ctx.effect(() => () => {
    try { workflowSectionOff?.() } catch {}
    workflowSectionOff = null
    workflowSectionText = ''
  }, 'claude-on-dsh: workflow section')
  syncWorkflowSection()

  ctx.effect(() => {
    const timer = setInterval(() => {
      if (acceptanceSettings.supervision.enabled && acceptanceSettings.supervision.engine === 'desktop') {
        desktopBridge.drain((id, requestId, decision) => supervisor.submitDesktop(id, requestId, decision))
          .catch((error) => ctx.logger?.warn?.(`[claude-on-dsh:desktop] ${error.message}`))
      }
    }, 1000)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'claude-on-dsh: desktop review mailbox')

  const controlBridge = new DshControlBridge({
    home: path.resolve(dshHome()),
    ...(config.controlBridgeRoot ? { root: expand(config.controlBridgeRoot) } : {}),
  })
  async function handleControlAction(action, params = {}) {
    if (action === 'status') {
      const det = await detect()
      const presets = await availableAgentPresets()
      const sup = supervisor.list()
      return {
        online: true,
        pid: process.pid,
        dshHome: path.resolve(dshHome()),
        detect: det,
        presets,
        settings: acceptanceSettings,
        supervision: { enabled: sup.enabled, sleepMode: sup.sleepMode, engine: sup.engine, stats: sup.stats, activeCount: sup.items.filter(isActivelyMonitored).length },
        runsCount: autopilotRuns.list().length,
      }
    }
    if (action === 'list_sessions') {
      const result = await ctx.sessionController.list({}, AbortSignal.timeout(20_000))
      const rows = supervisor.list().items
      const monitored = new Set(rows.filter((row) => isActivelyMonitored(row)).map((row) => row.sessionId))
      const phases = new Map(rows.map((row) => [row.sessionId, row.phase]))
      const filterDir = expand(params.projectDir).toLowerCase()
      const search = text(params.search).trim().toLowerCase()
      const limit = Math.min(100, Math.max(1, Number(params.limit) || 30))
      const items = latestForkSessions(result.items || [])
        .map((item) => ({
          sessionId: item.sessionId,
          title: text(item.projections?.values?.title).trim() || text(item.title).trim(),
          forkSessionIds: item.forkSessionIds,
          cwd: item.cwd,
          updatedAt: item.updatedAt,
          running: Boolean(item.running),
          monitored: monitored.has(item.sessionId),
          supervisionPhase: text(phases.get(item.sessionId)).trim(),
        }))
        .filter((item) => (!filterDir || String(item.cwd || '').toLowerCase() === filterDir)
          && (!search || `${item.title} ${item.cwd} ${item.sessionId}`.toLowerCase().includes(search)))
        .slice(0, limit)
      return { items, total: items.length }
    }
    if (action === 'read_session') {
      const id = text(params.sessionId).trim()
      if (!id) throw userError('缺少 sessionId', '', 400)
      const inspected = await readSession(ctx, id, AbortSignal.timeout(30_000))
      const events = Array.isArray(inspected.events) ? inspected.events : []
      const summary = summarizeSessionEvents(events, inspected.meta || {})
      const recentCount = Math.min(30, Math.max(1, Number(params.recentMessages) || 8))
      const recent = recentConversation(events, recentCount)
      const supRow = supervisor.list().items.find((r) => r.sessionId === id) || null
      return {
        sessionId: id,
        workspace: text(inspected.meta?.cwd),
        summary,
        recent,
        supervision: supRow,
      }
    }
    if (action === 'dispatch') {
      return dispatch({
        projectDir: params.projectDir,
        title: params.title,
        goal: params.goal,
        brief: params.brief,
        agentPreset: params.agentPreset,
        engine: 'mcp',
      })
    }
    if (action === 'send_message') {
      const id = text(params.sessionId).trim()
      const msg = text(params.message).trim()
      if (!id || !msg) throw userError('缺少 sessionId 或 message', '', 400)
      const res = await ctx.sessionController.prompt({
        sessionId: id,
        requestId: randomUUID(),
        mode: 'queue',
        content: [{ type: 'text', text: msg }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }, AbortSignal.timeout(60_000))
      return { sessionId: id, accepted: res?.accepted !== false }
    }
    if (action === 'cancel_session') {
      const id = text(params.sessionId).trim()
      if (!id) throw userError('缺少 sessionId', '', 400)
      if (typeof ctx.sessionController?.cancel !== 'function') throw userError('当前宿主不支持 cancel', '', 501)
      await ctx.sessionController.cancel(id)
      return { sessionId: id, cancelled: true }
    }
    if (action === 'archive_session') {
      const id = text(params.sessionId).trim()
      if (!id) throw userError('缺少 sessionId', '', 400)
      if (typeof ctx.workspaceRegistry?.archiveSession !== 'function') throw userError('当前宿主不支持归档会话', '', 501)
      await ctx.workspaceRegistry.archiveSession(id, { stopActivity: params.stopActivity !== false })
      return { sessionId: id, archived: true }
    }
    if (action === 'supervision_status') {
      const list = supervisor.list()
      const history = supervisor.history({
        sessionId: text(params.sessionId).trim(),
        status: text(params.status).trim(),
        limit: Math.min(50, Math.max(1, Number(params.limit) || 20)),
      })
      return { ...list, history }
    }
    if (action === 'supervision_control') {
      const id = text(params.sessionId).trim()
      const sub = text(params.action).trim()
      if (!id) throw userError('缺少 sessionId', '', 400)
      if (sub === 'adopt') {
        const inspected = await readSession(ctx, id, AbortSignal.timeout(30_000))
        const workspace = text(inspected.meta?.cwd).trim()
        const objective = text(params.objective).trim() || extractTask(Array.isArray(inspected.events) ? inspected.events : []).text
        if (!objective && !workspace) throw userError('该会话尚无目标和工作目录，请传入 objective', '', 400)
        return { item: await supervisor.adopt(id, { objective, workspace }) }
      }
      if (!['pause', 'resume', 'rotate'].includes(sub)) throw userError('无效监工操作', '', 400)
      return { item: await supervisor.control(id, sub) }
    }
    if (action === 'update_settings') {
      const requestedSleep = params.supervision && typeof params.supervision === 'object'
        ? params.supervision.sleepMode === undefined ? acceptanceSettings.supervision.sleepMode === true : params.supervision.sleepMode === true
        : acceptanceSettings.supervision.sleepMode === true
      const requestedBudget = typeof params.dailyBudgetUsd === 'number' && Number.isFinite(params.dailyBudgetUsd)
        ? params.dailyBudgetUsd
        : acceptanceSettings.dailyBudgetUsd
      if (requestedSleep && !(requestedBudget > 0)) {
        throw userError('睡眠托管需要大于 0 的 dailyBudgetUsd', '', 400)
      }
      if (typeof params.workflowInject === 'boolean') acceptanceSettings.workflowInject = params.workflowInject
      if (typeof params.dailyBudgetUsd === 'number' && Number.isFinite(params.dailyBudgetUsd) && params.dailyBudgetUsd >= 0) {
        acceptanceSettings.dailyBudgetUsd = params.dailyBudgetUsd
      }
      if (params.supervision && typeof params.supervision === 'object') {
        acceptanceSettings.supervision = supervisionSettings({ ...acceptanceSettings.supervision, ...params.supervision })
      }
      acceptanceSettings.workflowVersion = 2
      await mkdir(path.dirname(acceptanceSettingsFile), { recursive: true })
      await writeFile(acceptanceSettingsFile, `${JSON.stringify(acceptanceSettings, null, 2)}\n`, 'utf8')
      syncWorkflowSection()
      await supervisor.refresh()
      return { settings: acceptanceSettings }
    }
    if (action === 'autopilot_start') {
      const job = start('autopilot', ({ setCancel, update, payload: savePayload }) => {
        savePayload(params)
        return beginClaude('autopilot', params, { setCancel, update })
      }, { ...params, kind: 'autopilot', projectDir: params.projectDir || '', title: params.projectName || '' })
      return { job: serialize(job) }
    }
    if (action === 'job_status') {
      const id = text(params.jobId).trim()
      if (id) {
        const job = jobs.get(id)
        if (!job) throw userError('任务不存在', '', 404)
        return { job: serialize(job) }
      }
      return { jobs: listJobs().slice(0, 20) }
    }
    if (action === 'runs') {
      const sub = text(params.action).trim()
      if (sub === 'list') {
        return { runs: autopilotRuns.list({ workspace: expand(params.projectDir || '') }) }
      }
      if (sub === 'create') {
        const dir = expand(params.projectDir)
        if (!dir || !isDir(dir)) throw userError('缺少有效的项目目录', '', 400)
        const title = text(params.title).trim() || path.basename(dir)
        const run = await autopilotRuns.createRun({
          title,
          workspace: dir,
          agentPreset: text(params.agentPreset).trim(),
          goal: text(params.goal).trim() || (params.milestones?.[0]?.objective || ''),
          milestones: Array.isArray(params.milestones) ? params.milestones : [],
        })
        const dispatched = await launchMilestoneSession(run, run.milestones[0])
        return { run: autopilotRuns.get(run.id), dispatched }
      }
      const runId = text(params.runId).trim()
      if (!runId) throw userError('缺少 runId', '', 400)
      if (sub === 'append') {
        const added = await autopilotRuns.appendMilestone(runId, {
          title: text(params.title).trim(),
          objective: text(params.objective).trim(),
          acceptance: Array.isArray(params.acceptance) ? params.acceptance : [],
        })
        let dispatched = null
        if (added.shouldLaunchImmediately) dispatched = await launchMilestoneSession(added.run, added.milestone)
        return { run: autopilotRuns.get(runId), milestone: added.milestone, dispatched }
      }
      if (['pause', 'resume', 'skip', 'delete'].includes(sub)) {
        const outcome = await autopilotRuns.controlRun(runId, sub, { milestoneId: text(params.milestoneId).trim() })
        if (sub === 'delete') return outcome
        let dispatched = null
        if (sub === 'pause' && outcome.activeSessionId) { try { await supervisor.control(outcome.activeSessionId, 'pause') } catch {} }
        else if (sub === 'resume') {
          if (outcome.activeSessionId) { try { await supervisor.control(outcome.activeSessionId, 'resume') } catch {} }
          else if (outcome.nextPendingMilestone) dispatched = await launchMilestoneSession(outcome.run, outcome.nextPendingMilestone)
        } else if (sub === 'skip') {
          if (outcome.skippedSessionId) { try { await supervisor.control(outcome.skippedSessionId, 'pause') } catch {} }
          if (outcome.nextPendingMilestone) dispatched = await launchMilestoneSession(outcome.run, outcome.nextPendingMilestone)
        }
        return { run: autopilotRuns.get(runId), dispatched }
      }
      throw userError('无效的 runs 操作', '', 400)
    }
    if (action === 'workflow') {
      const sub = text(params.action).trim()
      if (sub === 'projects') {
        let sessions = []
        try {
          const listed = await ctx.sessionController.list({}, AbortSignal.timeout(15_000))
          sessions = Array.isArray(listed?.items) ? listed.items : []
        } catch {}
        return {
          projects: listWorkflowProjects({
            runs: autopilotRuns.list(),
            supervisionItems: supervisor.list().items,
            history: await readHistory(),
            sessions,
          }),
        }
      }
      const dir = expand(params.projectDir)
      if (!dir) throw userError('缺少 projectDir', '', 400)
      if (sub === 'decisions') {
        const content = await readDecisionLedger(dir)
        return { projectDir: dir, exists: Boolean(content), content }
      }
      if (sub === 'inspect') {
        let sessionMetas = []
        try {
          const listed = await ctx.sessionController.list({}, AbortSignal.timeout(15_000))
          sessionMetas = Array.isArray(listed?.items) ? listed.items : []
        } catch {}
        return buildProjectWorkflow({
          projectDir: dir,
          runs: autopilotRuns.list({ workspace: dir }),
          supervisionItems: supervisor.list().items,
          supervisionHistory: supervisor.history({ limit: 100 }).items,
          sessionMetas,
          readSessionEvents: (sid) => readSession(ctx, sid, AbortSignal.timeout(15_000)),
          decisionsMarkdown: await readDecisionLedger(dir),
        })
      }
      throw userError('无效的 workflow 操作', '', 400)
    }
    throw userError(`未知控制命令：${action}`, '', 400)
  }

  ctx.effect(() => {
    let closed = false
    const beatOnce = () => {
      if (closed) return
      controlBridge.hostHeartbeat({ version: '2.8.0' }).catch((error) => {
        if (!closed) ctx.logger?.warn?.(`[claude-on-dsh:control] ${error.message}`)
      })
    }
    const boot = setTimeout(beatOnce, 350)
    const beat = setInterval(beatOnce, 10_000)
    const poll = setInterval(() => {
      if (closed) return
      controlBridge.drain(handleControlAction).catch((error) => {
        if (!closed) ctx.logger?.warn?.(`[claude-on-dsh:control] ${error.message}`)
      })
    }, 250)
    boot.unref?.()
    beat.unref?.()
    poll.unref?.()
    return () => {
      closed = true
      clearTimeout(boot)
      clearInterval(beat)
      clearInterval(poll)
    }
  }, 'claude-on-dsh: control MCP bridge')

  /**
   * Resolve when a Session's turn ends: `running` seen, then `idle`. Mirrors the
   * acceptance hook's edge detection, including the delayed settle, because the
   * transcript is still being written when the status flips.
   */
  function waitForTurn(sessionId, timeoutMs) {
    return new Promise((resolve) => {
      let seenRunning = false
      let settled = false
      let timer = null
      let offStatus = () => {}
      let offDisposed = () => {}
      const finish = (reason) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        try { offStatus() } catch {}
        try { offDisposed() } catch {}
        resolve(reason)
      }
      offStatus = ctx.on('agent/status', (payload) => {
        if (!payload || !payload.agent || payload.agent.id !== sessionId) return
        if (payload.status === 'running') {
          seenRunning = true
          return
        }
        if (payload.status === 'idle' && seenRunning) setTimeout(() => finish('idle'), 300)
      })
      offDisposed = ctx.on('agent/disposed', (payload) => {
        if (!payload || !payload.agent || payload.agent.id !== sessionId) return
        finish('disposed')
      })
      timer = setTimeout(() => finish('timeout'), timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
    })
  }

  /**
   * The opt-in first question: asked inside a real Session whose agent preset is
   * Claude, so the reader watches it think and the answer lands in a transcript.
   *
   * The reply comes back as prose, not as a schema, so it is parsed by shape and
   * a reply that ignored the shape is reported instead of being dressed up as an
   * answer. The returned object keeps the one-shot path's field names, so the
   * panel renders either mode with the same code.
   */
  async function runFirstQuestionInSession({ projectDir, projectName, goal, requirement = '', agentPreset, permissionMode }, onCancel) {
    const dir = expand(projectDir)
    if (!dir || !isDir(dir)) {
      throw userError(`项目目录不存在：${projectDir || '(空)'}`, '请先创建该目录，或在面板里重新选择。', 400)
    }
    const wanted = text(goal).trim()
    if (wanted.length === 0) throw userError('请先填写项目目标', '', 400)

    const preset = await resolveAgentPreset(agentPreset || settings.dispatchAgentPreset)
    const title = text(projectName).trim() || path.basename(dir)
    const workspace = await ctx.workspaceRegistry.create(dir, title)
    const created = await ctx.sessionController.create({
      workspaceId: workspace.id,
      ...(preset ? { agentPreset: preset } : {}),
    })
    // Planning-only conversations must not be interpreted as stopped projects.
    await supervisor.exclude(created.sessionId)
    if (typeof onCancel === 'function') {
      onCancel(() => {
        try {
          ctx.sessionController.cancel(created.sessionId)
        } catch {}
      })
    }

    const prompt = buildSessionPrompt({
      projectName: title,
      projectDir: dir,
      goal: wanted,
      requirement: text(requirement).trim(),
    })
    await ctx.sessionController.prompt(
      {
        sessionId: created.sessionId,
        requestId: randomUUID(),
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      AbortSignal.timeout(60_000),
    )

    const budget = Math.max(settings.timeoutMs, 600_000)
    const outcome = await waitForTurn(created.sessionId, budget)
    if (outcome === 'timeout') {
      const pending = claudeTimeoutMessage('first-question', budget)
      throw userError(pending.message, pending.hint, 504)
    }

    const inspected = await readSession(ctx, created.sessionId, AbortSignal.timeout(60_000))
    const reply = lastAssistantText(inspected.events)
    const parsed = parseSessionAnswer(reply)
    if (!parsed.question) {
      throw userError(
        'Claude 没有按约定格式提出首问',
        `它的回复在会话 ${created.sessionId.slice(0, 8)} 里；可以直接查看，或把 firstQuestionInSession 关掉改用弹窗模式。`,
        502,
      )
    }
    // The turn's own cost is recorded by the Claude session's footer; this
    // plugin's ledger stays for the one-shot calls it pays for itself.
    return {
      projectTitle: title,
      understanding: parsed.understanding,
      firstQuestion: parsed.question,
      questionOptions: parsed.choices,
      planOutline: [],
      handoffDraft: parsed.brief,
      sessionId: created.sessionId,
      projectDir: dir,
      inSession: true,
      complete: parsed.complete,
    }
  }

  async function runFirstQuestion(sessionId, requirement, onCancel) {
    const inspected = await readSession(ctx, sessionId, AbortSignal.timeout(60_000))
    const workspace = inspected.meta && inspected.meta.cwd
    if (!workspace) throw userError('会话缺少 workspace，无法读取项目', '', 400)
    if (!isDir(workspace)) {
      throw userError(
        `项目目录不存在：${workspace}`,
        '该会话的原项目目录可能已被移动或删除，请选择其他会话。',
        400,
      )
    }
    const facts = await buildFacts({
      sessionId,
      meta: inspected.meta,
      events: inspected.events,
      workspace,
    })
    const context = [
      `任务全文：${facts.task.summary || '未识别'}`,
      `最近对话：\n${recentConversation(inspected.events, 8) || '无'}`,
      `本次新要求：${requirement}`,
      `改动文件：${facts.changedFiles.slice(0, 20).map((file) => file.path).join(', ') || '无'}`,
      `最近验证命令：${
        facts.commands
          .filter((command) => command.kind === 'verification')
          .slice(-4)
          .map((command) => `${command.command} -> ${command.isError ? '失败' : '成功'}`)
          .join('; ') || '无'
      }`,
      `git：${
        facts.git && facts.git.available
          ? String(facts.git.statusOutput || '').slice(0, 1500)
          : '不可用'
      }`,
    ].join('\n\n')
    const prompt = prompts.render('firstQuestion', { context, requirement })
    const schema = {
      type: 'object',
      properties: {
        understanding: { type: 'string' },
        question: { type: 'string' },
        choices: { type: 'array', items: { type: 'string' } },
        brief: { type: 'string' },
      },
      required: ['understanding', 'question', 'brief'],
      additionalProperties: false,
    }
    let understanding = ''
    let question = ''
    let brief = ''
    let choices = []
    let claudeSessionId = ''
    const executable = engineExecutable()
    if (executable) {
      try {
        const result = await runClaudeFor({
          executable,
          prompt,
          cwd: workspace,
          schema,
          permissionMode: 'plan',
          model: settings.model,
          timeoutMs: Math.max(settings.timeoutMs, 600_000),
          proxy: proxyInfo(),
          label: 'first-question',
          onCancel,
        })
        understanding = text(result.data.understanding).trim()
        question = text(result.data.question).trim()
        brief = text(result.data.brief).trim()
        choices = Array.isArray(result.data.choices)
          ? result.data.choices.map((choice) => text(choice).trim()).filter(Boolean).slice(0, 4)
          : []
        claudeSessionId = result.claudeSessionId || (result.meta && result.meta.sessionId) || ''
      } catch (error) {
        try {
          ctx.logger?.warn?.(
            `first-question Claude failed: ${error.message}${error.hint ? ` | ${error.hint}` : ''}`,
          )
        } catch {}
        throw userError(
          'Claude 生成首问失败',
          `${error.message}${error.hint ? `：${error.hint}` : ''}`,
          502,
        )
      }
    }
    if (!question) {
      throw userError(
        'Claude 没有返回首问',
        executable ? '请重试；若持续失败，检查 Claude Code 的模型配置。' : '没有找到 Claude Code CLI。',
        502,
      )
    }
    if (!brief) brief = `[Claude 首问]\n${question}\n\n背景：${understanding}`
    const draft = firstQuestionMessage({
      requirement,
      question,
      answer: '{{answer}}',
      brief,
    })
    try {
      await writeContentRecord({
        kind: 'first-question',
        title: path.basename(workspace),
        sessionId,
        projectDir: workspace,
        claudeSessionId,
        content: [
          'Claude 首问',
          `项目：${workspace}`,
          `会话：${sessionId}`,
          `新要求：${requirement || '无'}`,
          `理解：${understanding || '无'}`,
          `首问：${question}`,
          choices.length ? `候选答案：\n${choices.map((item) => `- ${item}`).join('\n')}` : '',
          `待发送内容：\n${draft}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
      })
    } catch (error) {
      ctx.logger?.warn?.(`[claude-on-dsh] 无法写入首问记录：${messageOf(error)}`)
    }
    return {
      sessionId,
      understanding,
      question,
      brief,
      choices,
      draft,
      claudeSessionId,
      sent: false,
    }
  }

  function firstQuestionMessage({ requirement, question, answer, brief }) {
    return prompts.render('firstQuestionSend', { requirement: text(requirement).trim(), brief: text(brief).trim(), question, answer })
  }

  async function sendFirstQuestionToSession(
    sessionId,
    question,
    answer,
    brief,
    requirement,
    projectDir,
    title,
    editedMessage,
  ) {
    let live = ctx.sessions.get(sessionId)
    if (!live) {
      try {
        await ctx.sessionController.resolveAgent(sessionId)
        live = ctx.sessions.get(sessionId)
      } catch {}
    }
    let permission = 'unchanged'
    if (live) {
      try {
        ctx.permissionPresets.set(live, 'danger-full-access')
        permission = ctx.permissionPresets.current(live)
      } catch {
        permission = 'custom'
      }
    }
    let workspace = expand(projectDir)
    if (!isDir(workspace)) {
      try {
        const inspected = await readSession(ctx, sessionId, AbortSignal.timeout(20_000))
        workspace = inspected.meta && inspected.meta.cwd ? inspected.meta.cwd : ''
      } catch {
        workspace = ''
      }
    }
    // The handoff must carry the user's original requirement: the question and
    // answer alone rarely tell DSH what to build. The user can edit the final
    // message in the panel; otherwise compose the standard handoff.
    const message =
      text(editedMessage).trim() ||
      firstQuestionMessage({ requirement, question, answer, brief })
    reviewPrompt.arm(sessionId, {
      workspace,
      title: text(title).trim() || path.basename(workspace || ''),
      source: 'first-question',
    })
    await ctx.sessionController.prompt(
      {
        sessionId,
        requestId: randomUUID(),
        mode: 'queue',
        content: [{ type: 'text', text: message }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      AbortSignal.timeout(60_000),
    )
    try {
      await writeContentRecord({
        kind: 'first-question-sent',
        title: text(title).trim() || path.basename(workspace || ''),
        sessionId,
        projectDir: workspace,
        claudeSessionId: await currentClaudeSessionId(workspace),
        content: message,
      })
    } catch (error) {
      ctx.logger?.warn?.(`[claude-on-dsh] 无法写入首问发送记录：${messageOf(error)}`)
    }
    // First-question sessions are real DSH conversations too: record them so
    // the acceptance list and `acceptancePayload` can resolve their workspace
    // after a reload instead of falling back to "no session".
    if (workspace) {
      const record = {
        id: randomUUID(),
        at: Date.now(),
        title: text(title).trim() || path.basename(workspace),
        projectDir: workspace,
        sessionId,
        workspaceId: '',
        engine: 'cli',
        chars: message.length,
        costUsd: null,
        durationMs: null,
        permission,
        source: 'first-question',
      }
      try {
        await appendHistory(record)
      } catch (error) {
        ctx.logger?.warn?.(`[claude-on-dsh] 无法写入首问历史：${messageOf(error)}`)
      }
    }
    return json({ sessionId, sent: true })
  }

  async function readAcceptanceFiles(workspace, sessionId) {
    if (!workspace || !ACCEPTANCE_ID.test(sessionId)) return { report: null, markdown: '', dir: '' }
    const dir = path.join(workspace, '.dsh', 'acceptance')
    try {
      const report = JSON.parse(await readFile(path.join(dir, `${sessionId}.json`), 'utf8'))
      let markdown = ''
      try {
        markdown = await readFile(path.join(dir, `${sessionId}.md`), 'utf8')
      } catch {}
      return { report, markdown, dir }
    } catch {
      return { report: null, markdown: '', dir }
    }
  }

  async function acceptancePayload(sessionId) {
    const state = acceptance.status(sessionId)
    const history = await readHistory()
    const entry = history.find((item) => item.sessionId === sessionId)
    const workspace = (state && state.workspace) || (entry && entry.projectDir) || ''
    const disk = await readAcceptanceFiles(workspace, sessionId)
    const report = (state && state.report) || disk.report
    return {
      sessionId,
      state: state || null,
      gatePolicy: acceptance.gatePolicy,
      workspace,
      report,
      markdown: disk.markdown,
      reportPath: report ? path.join(disk.dir, `${sessionId}.json`) : '',
      markdownPath: report ? path.join(disk.dir, `${sessionId}.md`) : '',
      title: entry ? entry.title : '',
    }
  }

  async function acceptanceList() {
    const history = await readHistory()
    const items = []
    const seen = new Set()
    for (const entry of history) {
      if (!entry.sessionId || !entry.projectDir) continue
      // Re-sending a first question appends another record for the same
      // conversation; the acceptance list is keyed by session, so show it once.
      if (seen.has(entry.sessionId)) continue
      const disk = await readAcceptanceFiles(entry.projectDir, entry.sessionId)
      if (!disk.report) continue
      seen.add(entry.sessionId)
      items.push({
        sessionId: entry.sessionId,
        title: entry.title || entry.projectDir,
        workspace: entry.projectDir,
        overall: disk.report.overall,
        status: disk.report.status,
        gatePolicy: disk.report.gatePolicy,
        generatedAt: disk.report.generatedAt,
        reportPath: path.join(disk.dir, `${entry.sessionId}.json`),
      })
      if (items.length >= 12) break
    }
    return items
  }

  function cliValue() {
    return {
      found: Boolean(cliCache.path),
      path: cliCache.path,
      version: cliCache.version,
      runnable: Boolean(cliCache.path) && /\.exe$/i.test(cliCache.path),
      error: cliCache.error,
    }
  }

  async function cliInfo() {
    const now = Date.now()
    // `findCli` stats a dozen paths and the version probe spawns a process;
    // both are stable for a minute, so reuse the cache without re-discovering.
    if (now - cliCache.checkedAt <= CLI_PROBE_TTL_MS) return cliValue()
    const path = findCli(settings.claudeCliPath)
    cliCache.path = path
    cliCache.checkedAt = now
    cliCache.version = ''
    cliCache.error = ''
    if (path) {
      const probe = await runProcess(path, ['--version'], { timeoutMs: 8_000 })
      const line = text(probe.stdout || probe.stderr)
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .pop()
      cliCache.version = line ?? ''
      if (probe.code !== 0 && !cliCache.version) cliCache.error = tail(probe.stderr, 300)
    }
    return cliValue()
  }

  async function detect() {
    const started = Date.now()
    if (detectCache.value && started - detectCache.at < DETECT_TTL_MS) return detectCache.value
    // Path discovery and settings reads are stable for a long time but touch
    // Program Files and the profile; only probe them once a minute. Live state
    // (proxy reachability, CC Switch attachment, CLI version) keeps the short
    // TTL so the status chips stay truthful.
    if (!staticCache.value || started - staticCache.at >= DETECT_STATIC_TTL_MS) {
      staticCache.value = {
        desktop: findDesktop(settings.desktopAppPath),
        ccSwitch: findCcSwitch(settings.ccSwitchPath),
        claudeSettings: readClaudeSettings(),
      }
      staticCache.at = started
    }
    const { desktop, ccSwitch, claudeSettings } = staticCache.value
    const [cli, proxy] = await Promise.all([cliInfo(), probeProxy(claudeSettings.baseUrl)])
    const agentEngine = await engineReport()
    const liveState = readJsonSafe(ccSwitch.liveStatePath)
    const liveApps = liveState && liveState.apps && typeof liveState.apps === 'object' ? liveState.apps : null
    const appState = liveApps
      ? Object.fromEntries(
          Object.entries(liveApps).map(([key, value]) => [
            key,
            {
              mode: text(value && value.mode),
              attached: Boolean(value && value.attached),
            },
          ]),
        )
      : null
    const value = {
      platform: process.platform,
      node: process.version,
      cli,
      agentEngine,
      features: {
        firstQuestionInSession: settings.firstQuestionInSession,
        engine: settings.engine,
        dispatchAgentPreset: settings.dispatchAgentPreset,
      },
      // Whether the discipline section is actually in the live prompt, so the
      // panel can show "on" only when it is on. A setting that could not be
      // applied (Host without the service, another instance owning the name)
      // reports why instead of looking successful.
      workflowInject: {
        wanted: acceptanceSettings.workflowInject === true,
        active: Boolean(workflowSectionOff),
        service: Boolean(workflowService()),
        foreign: workflowSectionForeign,
        error: workflowSectionError,
      },
      desktop: { found: Boolean(desktop.path), path: desktop.path, source: desktop.source },
      ccSwitch: {
        found: Boolean(ccSwitch.path),
        path: ccSwitch.path,
        liveStatePath: ccSwitch.liveStatePath,
        settingsPath: ccSwitch.settingsPath,
        apps: appState,
      },
      claudeSettings: {
        exists: claudeSettings.exists,
        path: claudeSettings.path,
        baseUrl: claudeSettings.baseUrl,
        defaultMode: claudeSettings.defaultMode,
        models: claudeSettings.models,
      },
      proxy,
      dsh: {
        home: dshHome(),
        profile: text(process.env.DSH_PROFILE),
        profileDir: text(process.env.DSH_PROFILE_DIR),
      },
      config: {
        permissionMode: settings.permissionMode,
        model: settings.model,
        timeoutMs: settings.timeoutMs,
      },
      now: Date.now(),
    }
    detectCache.at = Date.now()
    detectCache.value = value
    return value
  }

  async function buildAcceptanceDispatch(body, onCancel) {
    const dir = expand(body.projectDir)
    if (!dir) throw userError('缺少项目目录', '交给 DSH 验收需要一个项目目录。', 400)
    if (!isDir(dir)) throw userError(`项目目录不存在：${dir}`, '请先创建或选择目录。', 400)
    let sessionId = text(body.sessionId).trim()
    if (!sessionId) {
      const history = await readHistory()
      const entry = history.find((item) => item.projectDir === dir && item.sessionId)
      if (!entry) throw userError('找不到该项目首问创建的 DSH 会话', '验收必须回到原会话。', 400)
      sessionId = entry.sessionId
    }
    let goal = text(body.goal).trim()
    try {
      const inspected = await readSession(ctx, sessionId, AbortSignal.timeout(20_000))
      const task = extractTask(inspected.events)
      if (task.summary) goal = task.summary
    } catch {}
    const opinion = text(body.opinion).trim()
    if (opinion) goal = `${goal}${goal ? '\n\n' : ''}用户验收意见：${opinion}`
    const titleBase = path.basename(dir)
    const reportPath = path.join(dir, '.dsh', 'acceptance', 'dsh-验收.md')
    const executable = engineExecutable()
    const schema = {
      type: 'object',
      properties: { title: { type: 'string' }, brief: { type: 'string' } },
      required: ['title', 'brief'],
      additionalProperties: false,
    }
    const prompt = prompts.render('acceptanceBrief', { projectDir: dir, goal: goal || '未提供，请按项目现状验收', reportPath })
    let brief = ''
    let title = ''
    if (executable) {
      const result = await runClaudeFor({
        executable,
        prompt,
        cwd: dir,
        schema,
        permissionMode: 'plan',
        model: settings.model,
        timeoutMs: Math.max(settings.timeoutMs, 600_000),
        proxy: proxyInfo(),
        label: 'acceptance-brief',
        onCancel,
      })
      brief = text(result.data.brief).trim()
      title = text(result.data.title).trim()
    }
    if (!brief) {
      title = `验收：${titleBase}`
      brief = prompts.render('acceptanceFallback', { projectDir: dir, goal: goal || '未提供，请按项目现状判断', reportPath })
    }
    return { sessionId, workspaceTitle: path.basename(dir), title, brief, reportPath, sent: false }
  }

  async function runAutopilot(payload, onCancel) {
    const projectDir = expand(payload.projectDir)
    if (!projectDir) throw userError('缺少项目目录', '全自动启动需要一个已经存在的项目目录。', 400)
    if (!isDir(projectDir)) throw userError(`项目目录不存在：${projectDir}`, '请先创建该目录，或在面板里重新选择。', 400)
    const goal = text(payload.goal).trim()
    if (goal.length < 4) throw userError('请先描述项目目标', '目标越具体，全自动规划和执行越准确。', 400)
    const executable = engineExecutable()
    if (!executable) {
      throw userError('没有找到可用 Claude CLI / Agent SDK', '请安装 Claude Code 或配置 claudeCliPath / sdkPath。', 500)
    }
    const projectName = text(payload.projectName).trim() || path.basename(projectDir)
    const preferences = text(payload.preferences).trim() || acceptanceSettings.supervision.decisionPreferences || '无额外偏好，按项目现有架构与最佳实践做出稳健选择。'
    const prompt = prompts.render('autopilot', { projectName, projectDir, goal, preferences })
    const result = await runClaudeFor({
      executable,
      prompt,
      cwd: projectDir,
      schema: AUTOPILOT_SCHEMA,
      systemPrompt: prompts.render('commanderSystem'),
      permissionMode: planningPermissionMode(payload.permissionMode, settings.permissionMode),
      model: settings.model,
      timeoutMs: settings.timeoutMs,
      proxy: proxyInfo(),
      label: 'autopilot',
      onCancel,
    })
    const data = result.data || {}
    const blockers = Array.isArray(data.blockers) ? data.blockers.map((item) => text(item).trim()).filter(Boolean) : []
    const decisionsMade = Array.isArray(data.decisionsMade) ? data.decisionsMade : []
    const title = text(data.projectTitle).trim() || projectName
    const handoffPrompt = prompts.render('handoff', { title, body: text(data.dshPrompt).trim() })
    if (blockers.length > 0) {
      return {
        ...result,
        data: {
          ...data,
          projectTitle: title,
          decisionsMade,
          blockers,
          handoffPrompt,
          blocked: true,
          dispatched: null,
        },
      }
    }
    if (decisionsMade.length) {
      await appendDecisionLedger({
        workspace: projectDir,
        decisionsMade,
        reason: `全自动开局规划：${title}`,
        source: 'autopilot-plan',
      })
    }
    const rawMilestones = Array.isArray(data.milestones) ? data.milestones : []
    const milestones = rawMilestones.length > 1
      ? rawMilestones
      : normalizeMilestones(rawMilestones, {
          title,
          goal,
          objective: text(data.dshPrompt).trim() || goal,
          acceptance: data.acceptance,
        })
    const run = await autopilotRuns.createRun({
      title,
      workspace: projectDir,
      agentPreset: payload.agentPreset || '',
      goal,
      summary: text(data.summary).trim(),
      milestones,
    })
    const firstMilestone = run.milestones[0]
    const dispatched = await launchMilestoneSession(run, firstMilestone, {
      briefOverride: run.milestones.length === 1 ? handoffPrompt : '',
      costUsd: result.costUsd,
      durationMs: result.durationMs,
    })
    return {
      ...result,
      data: {
        ...data,
        projectTitle: title,
        decisionsMade,
        blockers: [],
        handoffPrompt,
        blocked: false,
        run: autopilotRuns.get(run.id),
        dispatched,
      },
    }
  }

  function beginClaude(kind, payload, { setCancel } = {}) {
    if (kind === 'autopilot') {
      return { promise: runAutopilot(payload, setCancel) }
    }
    if (kind === 'brief-session') {
      return { promise: runFirstQuestionInSession(payload, setCancel) }
    }
    if (kind === 'first-question') {
      const sessionId = text(payload.sessionId).trim()
      const requirement = text(payload.requirement).trim()
      if (!sessionId || !requirement) throw userError('请选择会话并填写新要求')
      return { promise: runFirstQuestion(sessionId, requirement, setCancel) }
    }
    if (kind === 'acceptance') {
      const sessionId = text(payload.sessionId).trim()
      if (!sessionId) throw userError('缺少会话 id')
      return { promise: runManualAcceptance(sessionId, text(payload.opinion).trim(), setCancel) }
    }
    if (kind === 'acceptance-brief') {
      return { promise: buildAcceptanceDispatch(payload, setCancel) }
    }
    if (kind === 'devdoc') {
      return { promise: refineDevDoc(payload, setCancel) }
    }

    const exe = findCli(settings.claudeCliPath)
    if (!exe) {
      throw userError(
        '没有找到 Claude Code CLI',
        '请安装 Claude Code，或在 cordis.patch.yml 的本插件行里把 claudeCliPath 指向 claude.exe。',
      )
    }
    if (!/\.exe$/i.test(exe)) {
      throw userError(
        '找到的 Claude Code 是 .cmd 包装脚本，无法可靠地传递结构化参数',
        `请在配置中把 claudeCliPath 指向原生 claude.exe，例如：${path.join(
          text(process.env.APPDATA),
          'npm',
          'node_modules',
          '@anthropic-ai',
          'claude-code',
          'bin',
          'claude.exe',
        )}`,
      )
    }

    const projectDir = expand(payload.projectDir)
    const cwd = isDir(projectDir) ? projectDir : os.tmpdir()
    const permissionMode = planningPermissionMode(payload.permissionMode, settings.permissionMode)
    const proxy = proxyInfo()
    if (kind === 'brief') {
      const goal = text(payload.goal).trim()
      if (goal.length < 4) throw userError('请先描述项目目标', '目标越具体，首问越准确。', 400)
      return runClaudeFor({
        executable: exe,
        prompt: buildBriefPrompt({
          projectName: text(payload.projectName).trim(),
          projectDir,
          goal,
        }, prompts.render),
        cwd,
        schema: BRIEF_SCHEMA,
        systemPrompt: prompts.render('commanderSystem'),
        permissionMode,
        model: settings.model,
        timeoutMs: settings.timeoutMs,
        proxy,
        label: 'plan',
        onCancel: setCancel,
      })
    }

    const answer = text(payload.answer).trim()
    if (answer.length < 1) throw userError('请先回答 Claude 的首问', '', 400)
    const brief = payload.brief && typeof payload.brief === 'object' ? payload.brief : {}
    return runClaudeFor({
      executable: exe,
      prompt: buildRefinePrompt({
        projectName: text(payload.projectName).trim(),
        projectDir,
        goal: text(payload.goal).trim(),
        brief,
        answer,
      }, prompts.render),
      cwd,
      schema: REFINE_SCHEMA,
      systemPrompt: prompts.render('commanderSystem'),
      permissionMode,
      model: settings.model,
      timeoutMs: settings.timeoutMs,
      proxy,
      label: 'refine',
      onCancel: setCancel,
    }).then((result) => ({ ...result, data: { ...result.data, handoffPrompt: prompts.render('handoff', { title: result.data.projectTitle || text(payload.projectName).trim() || '新项目', body: result.data.dshPrompt || '' }) } }))
  }

  async function dispatch(payload) {
    const projectDir = expand(payload.projectDir)
    if (!projectDir) throw userError('缺少项目目录', '新项目需要一个已经存在的目录。', 400)
    if (!isDir(projectDir)) {
      throw userError(`项目目录不存在：${projectDir}`, '请先创建该目录，或在面板里重新选择。', 400)
    }
    const brief = text(payload.brief).trim()
    if (brief.length === 0) throw userError('交接任务为空', '请先生成或粘贴交接书。', 400)

    const agentPreset = await resolveAgentPreset(payload.agentPreset)
    const title = text(payload.title).trim() || path.basename(projectDir)
    const workspace = await ctx.workspaceRegistry.create(projectDir, title)
    // The Session Controller accepts either a Workspace id or a cwd, never both:
    // the Workspace already owns the canonical project directory, so naming it
    // is what fixes the new Session's cwd. `agentPreset` picks the composition
    // the new Session starts in; omitting it keeps DSH's own default.
    const created = await ctx.sessionController.create({
      workspaceId: workspace.id,
      ...(agentPreset ? { agentPreset } : {}),
    })

    // `create` returns a live Session, but resolve the Agent explicitly so the
    // permission knobs and the prompt both address the activated Session.
    let live = ctx.sessions.get(created.sessionId)
    let activated = undefined
    if (!live) {
      const resolved = await ctx.sessionController.resolveAgent(created.sessionId)
      if (resolved && resolved.agent) activated = resolved.agent
      live = ctx.sessions.get(created.sessionId)
    }
    if (!live) {
      throw userError('DSH 已创建会话，但无法激活它', '请重试；若持续出现，请重启 DSH。', 500)
    }

    await supervisor.bind(created.sessionId, {
      objective: text(payload.goal).trim() || brief,
      workspace: projectDir,
      engine: payload.engine,
      agentPreset,
      runId: text(payload.runId).trim(),
      milestoneId: text(payload.milestoneId).trim(),
    })

    // Full access = the danger-full-access preset: danger-full-access sandbox
    // plus approval 'never'. Pin it before the first prompt so the first turn
    // already runs without approval prompts.
    //
    // Unless the Session's own agent preset owns that decision: a Claude session
    // carries its own per-session permission mode, and pinning a preset here
    // would contradict the mode the reader picked there.
    const pinPermission = shouldPinPermission({
      configured: settings.dispatchPermissionPreset,
      agentPreset,
      claudePresetIds: settings.claudePresetIds,
    })
    let permission = settings.permissionPreset
    let permissionWarning = ''
    if (!pinPermission) {
      try {
        permission = ctx.permissionPresets.current(live)
      } catch {
        permission = 'preset-owner'
      }
    } else {
      try {
        ctx.permissionPresets.set(live, permission)
        permission = ctx.permissionPresets.current(live)
      } catch (error) {
        permissionWarning = messageOf(error)
        try {
          if (!activated) {
            const resolved = await ctx.sessionController.resolveAgent(created.sessionId)
            if (resolved && resolved.agent) activated = resolved.agent
          }
          if (activated) ctx.approval.setPolicy(activated, 'never')
        } catch {}
        try {
          permission = ctx.permissionPresets.current(live)
        } catch {
          permission = 'custom'
        }
      }
    }

    const requestId = randomUUID()
    // Arm before admission so the hook cannot miss the running -> idle edge.
    reviewPrompt.arm(created.sessionId, { workspace: projectDir, title: workspace.title, source: 'dispatch' })
    // prompt's second argument is the required admission AbortSignal.
    try {
      await ctx.sessionController.prompt(
        {
          sessionId: created.sessionId,
          requestId,
          mode: 'queue',
          content: [{ type: 'text', text: brief }],
          clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
        AbortSignal.timeout(60_000),
      )
    } catch (error) {
      reviewPrompt.disarm(created.sessionId)
      throw error
    }
    try {
      await writeContentRecord({
        kind: 'dispatch',
        title: workspace.title,
        sessionId: created.sessionId,
        projectDir,
        claudeSessionId: await currentClaudeSessionId(projectDir),
        content: brief,
      })
    } catch (error) {
      ctx.logger?.warn?.(`[claude-on-dsh] 无法写入派发记录：${messageOf(error)}`)
    }

    const record = {
      id: randomUUID(),
      at: Date.now(),
      title: workspace.title,
      projectDir,
      sessionId: created.sessionId,
      workspaceId: workspace.id,
      engine: text(payload.engine) === 'desktop' ? 'desktop' : 'cli',
      chars: brief.length,
      costUsd: typeof payload.costUsd === 'number' ? payload.costUsd : null,
      durationMs: typeof payload.durationMs === 'number' ? payload.durationMs : null,
      permission,
      permissionPinned: pinPermission,
      agentPreset: agentPreset || created.agentPreset || '',
    }
    try {
      await appendHistory(record)
    } catch (error) {
      ctx.logger?.warn?.(`[claude-on-dsh] 无法写入历史：${messageOf(error)}`)
    }
    return {
      sessionId: created.sessionId,
      workspaceId: workspace.id,
      workspaceTitle: workspace.title,
      permission,
      permissionWarning,
      agentPreset: record.agentPreset,
      record,
    }
  }

  function launchDetached(executable, args = []) {
    const child = spawn(executable, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    })
    // Detached spawn failures arrive asynchronously; without a listener Node
    // would raise an uncaught exception inside the Host process.
    child.on('error', () => {})
    child.unref()
    return child.pid ?? 0
  }

  function findWt() {
    const local = text(process.env.LOCALAPPDATA)
    const candidate = local ? path.join(local, 'Microsoft', 'WindowsApps', 'wt.exe') : ''
    return candidate && isFile(candidate) ? candidate : ''
  }

  /**
   * Open an interactive Claude Code terminal in the project so the human can
   * watch Claude inspect, run tests, and write a visible acceptance report.
   */
  async function openReviewTerminal({ dir, goal, focus }) {
    // A terminal (and the desktop handoff below) runs a real .exe: the Agent SDK
    // engine has no window to show, so these two keep asking for the native CLI.
    const executable = findCli(settings.claudeCliPath)
    if (!executable) {
      throw userError('没有找到 Claude Code CLI，无法启动可见验收', '请先确认 CLI 可用。', 500)
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const reportPath = path.join(dir, '.dsh', 'acceptance', `visible-${stamp}.md`)
    await mkdir(path.dirname(reportPath), { recursive: true })
    const base = path.join(os.tmpdir(), `claude-on-dsh-review-${randomUUID()}`)
    const systemFile = `${base}-system.txt`
    const promptFile = `${base}-prompt.txt`
    const script = `${base}.ps1`
    const system = prompts.value('terminalSystem')
    const prompt = prompts.render('terminalReview', {
      projectDir: dir, goal: goal || '未提供，请按项目现状判断',
      focus: focus || '改动是否回应目标、构建/测试/lint 是否通过、是否越权改动无关文件', reportPath,
    })
    await writeFile(systemFile, system, 'utf8')
    await writeFile(promptFile, prompt, 'utf8')
    const quote = (value) => `'${String(value).replace(/'/g, "''")}'`
    const ps = [
      "$ErrorActionPreference = 'Continue'",
      `Set-Location -LiteralPath ${quote(dir)}`,
      `$system = Get-Content -LiteralPath ${quote(systemFile)} -Raw -Encoding UTF8`,
      `$prompt = Get-Content -LiteralPath ${quote(promptFile)} -Raw -Encoding UTF8`,
      `& ${quote(executable)} --append-system-prompt $system $prompt`,
      "Write-Host ''",
      "Read-Host '按 Enter 关闭窗口'",
      `Remove-Item -LiteralPath ${[systemFile, promptFile, script].map(quote).join(', ')} -Force -ErrorAction SilentlyContinue`,
    ].join('\n')
    await writeFile(script, ps, 'utf8')
    const wt = findWt()
    const pid = wt
      ? launchDetached(wt, [
          'new-tab',
          '--title',
          'Claude 验收',
          'powershell.exe',
          '-NoExit',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          script,
        ])
      : launchDetached('cmd.exe', [
          '/d',
          '/s',
          '/c',
          'start',
          '""',
          'powershell.exe',
          '-NoExit',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          `"${script}"`,
        ])
    return { pid, script, reportPath, executable }
  }

  async function copyToClipboard(value) {
    // `clip.exe` decodes stdin with the console code page, which garbles
    // non-ASCII text written as UTF-8. Write a UTF-8 file and let PowerShell
    // read it with an explicit encoding instead.
    const file = path.join(os.tmpdir(), `claude-on-dsh-${randomUUID()}.txt`)
    await writeFile(file, value, 'utf8')
    try {
      const powershell = path.join(
        text(process.env.SystemRoot, 'C:\\Windows'),
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      )
      const literal = file.replace(/'/g, "''")
      const script = [
        "$ErrorActionPreference = 'Stop'",
        `$text = Get-Content -LiteralPath '${literal}' -Raw -Encoding UTF8`,
        'Set-Clipboard -Value $text',
      ].join('; ')
      const result = await runProcess(powershell, ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
        timeoutMs: 15_000,
      })
      if (result.code !== 0) {
        throw new Error(tail(result.stderr, 300) || `powershell 退出码 ${result.code}`)
      }
    } finally {
      try {
        await unlink(file)
      } catch {}
    }
  }

  function openDesktop(requestedClient = '') {
    const client = normalizeDesktopClient(requestedClient || acceptanceSettings.desktopClient)
    const label = desktopClientLabel(client)
    const desktop = findDesktopClient(client, settings)
    if (!desktop.path) {
      throw userError(
        `没有找到 ${label}`,
        client === 'antigravity'
          ? '请在 cordis.patch.yml 的本插件行里设置 antigravityAppPath。'
          : '请在 cordis.patch.yml 的本插件行里设置 desktopAppPath。',
      )
    }
    try {
      return { pid: launchDetached(desktop.path), path: desktop.path, client }
    } catch (error) {
      // MSIX packages sometimes refuse a direct spawn; the shell `start`
      // activation path still reaches the same executable.
      try {
        return {
          pid: launchDetached('cmd.exe', ['/d', '/s', '/c', 'start', '""', `"${desktop.path}"`]),
          path: desktop.path,
          client,
        }
      } catch {
        throw userError(`无法启动 ${label}`, messageOf(error))
      }
    }
  }

  async function openDesktopForSupervision(requestedClient = '') {
    const client = normalizeDesktopClient(requestedClient || acceptanceSettings.desktopClient)
    const configuredAppPath = client === 'antigravity' ? expand(settings.antigravityAppPath) : expand(settings.desktopAppPath)
    const application = await probeDesktopClient(client, { appPath: configuredAppPath })
    const running = application.processes.find((item) => item.hasWindow) || application.processes[0]
    return running ? { pid: running.pid, path: running.path, client, alreadyRunning: true } : openDesktop(client)
  }

  function openCcSwitch() {
    const ccSwitch = findCcSwitch(settings.ccSwitchPath)
    if (!ccSwitch.path) {
      throw userError('没有找到 CC Switch', '请在 cordis.patch.yml 里设置 ccSwitchPath。')
    }
    return { pid: launchDetached(ccSwitch.path), path: ccSwitch.path }
  }

  async function readBody(request) {
    const raw = await request.text()
    if (!raw || raw.trim() === '') return {}
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      throw userError('请求体不是合法 JSON', '', 400)
    }
  }

  function endpoint(handler) {
    return async (request) => {
      try {
        return await handler(request)
      } catch (error) {
        const status = Number(error && error.status) || 500
        if (status >= 500) {
          ctx.logger?.warn?.(`[claude-on-dsh] ${messageOf(error)}`)
        }
        return json(
          {
            error: {
              message: messageOf(error),
              hint: text(error && error.hint),
              // Structured detail for a failed CLI run; the panel shows it in a
              // collapsible block so "退出码 1" is not the whole story.
              ...(error && error.details ? { details: error.details } : {}),
            },
          },
          status,
        )
      }
    }
  }

  const routes = [
    {
      path: '/prompts',
      methods: ['GET', 'POST'],
      handler: endpoint(async (request) => {
        if (request.method === 'GET') return json({ items: prompts.list() })
        const items = await prompts.save(await readBody(request))
        // Editing the discipline prompt has to reach the live section too.
        syncWorkflowSection({ force: true })
        return json({ items })
      }),
    },
    {
      path: '/prompts/handoff',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        return json({ content: prompts.render('handoff', { title: text(body.title).trim() || '新项目', body: text(body.body) }) })
      }),
    },
    {
      path: '/detect',
      methods: ['GET'],
      handler: endpoint(async () => json(await detect())),
    },
    {
      path: '/jobs',
      methods: ['GET', 'POST'],
      handler: endpoint(async (request) => {
        if (request.method === 'GET') {
          const url = new URL(request.url)
          const id = url.searchParams.get('id') ?? ''
          if (!id) return json({ jobs: listJobs() })
          const job = jobs.get(id)
          if (!job) throw userError('任务不存在或已被清理', '', 404)
          return json({ job: serialize(job) })
        }
        const body = await readBody(request)
        const kind = text(body.kind)
        if (!['brief', 'brief-session', 'refine', 'autopilot', 'first-question', 'acceptance-brief', 'acceptance', 'devdoc'].includes(kind)) {
          throw userError('未知的任务类型')
        }
      const job = start(kind, ({ setCancel, update, payload: savePayload }) => {
        savePayload(body)
        return beginClaude(kind, body, { setCancel, update })
      }, {
        ...body,
        kind,
        projectDir: body.projectDir || body.entry?.projectDir || '',
        title: body.title || body.entry?.title || '',
      })
        return json({ job: serialize(job) })
      }),
    },
    {
      path: '/jobs/list',
      methods: ['GET'],
      handler: endpoint(async () => json({
        jobs: listJobs().map((job) => {
          const { result, meta, payload, ...summary } = job
          const source = payload && typeof payload === 'object' ? payload : {}
          return {
            ...summary,
            projectDir: text(source.projectDir || (source.entry && source.entry.projectDir) || ''),
            title: text(source.title || (source.entry && source.entry.title) || ''),
            hasResult: Boolean(result),
          }
        }),
      })),
    },
    {
      path: '/jobs/cancel',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const result = cancelJob(text(body.id))
        if (!result.ok) throw userError(result.reason === 'not-found' ? '任务不存在' : '任务已经结束', '', result.reason === 'not-found' ? 404 : 409)
        return json({ ok: true, job: serialize(result.job) })
      }),
    },
    {
      path: '/jobs/retry',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const result = retryJob(text(body.id), ({ setCancel, update }) => {
          const previous = jobs.get(text(body.id))
          if (!previous) throw userError('任务不存在', '', 404)
          return beginClaude(previous.kind, previous.payload || {}, { setCancel, update })
        })
        if (!result.ok) throw userError(result.reason === 'not-found' ? '任务不存在' : '任务仍在运行', '', result.reason === 'not-found' ? 404 : 409)
        return json({ job: serialize(result.job) })
      }),
    },
    {
      path: '/jobs/dismiss',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const id = text(body.id)
        if (id) {
          const result = dismissJob(id)
          if (!result.ok) {
            throw userError(
              result.reason === 'not-found' ? '任务不存在或已清理' : '任务仍在运行，无法移除',
              '',
              result.reason === 'not-found' ? 404 : 409,
            )
          }
          return json({ ok: true, jobs: listJobs() })
        }
        // No id means "clear everything that already finished", which is what the
        // panel's clear action sends.
        const result = dismissFinished()
        return json({ ok: true, removed: result.removed, jobs: listJobs() })
      }),
    },
    {
      path: '/presets',
      methods: ['GET'],
      handler: endpoint(async () => json({ items: await availableAgentPresets() })),
    },
    {
      path: '/dispatch',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        return json(await dispatch(body))
      }),
    },
    {
      path: '/archive',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const sessionId = text(body.sessionId).trim()
        if (!sessionId) throw userError('缺少会话 id')
        await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
        return json({ ok: true })
      }),
    },
    {
      path: '/history',
      methods: ['GET'],
      handler: endpoint(async () => json({ items: await readHistory() })),
    },
    {
      path: '/desktop',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const brief = text(body.brief)
        let copied = false
        if (brief.trim() !== '') {
          try {
            await copyToClipboard(brief)
            copied = true
          } catch {
            copied = false
          }
        }
        const launched = body.launch === false ? { pid: 0, path: '' } : openDesktop()
        return json({ launched: Boolean(launched.pid), path: launched.path, copied })
      }),
    },
    {
      path: '/cc-switch',
      methods: ['POST'],
      handler: endpoint(async () => json({ launched: true, ...openCcSwitch() })),
    },
    {
      path: '/prompt',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const prompt = buildDesktopPrompt({
          projectName: text(body.projectName),
          projectDir: text(body.projectDir),
          goal: text(body.goal),
        }, prompts.render)
        return json({ prompt })
      }),
    },
    {
      path: '/acceptance',
      methods: ['GET'],
      handler: endpoint(async (request) => {
        const id = new URL(request.url).searchParams.get('id') || ''
        if (!id) throw userError('缺少会话 id')
        return json(await acceptancePayload(id))
      }),
    },
    {
      path: '/acceptance/list',
      methods: ['GET'],
      handler: endpoint(async () => json({ gatePolicy: acceptance.gatePolicy, items: await acceptanceList() })),
    },
    {
      path: '/acceptance/run',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const sessionId = text(body.sessionId).trim()
        if (!sessionId) throw userError('缺少会话 id')
        // Fire-and-forget: the panel polls /acceptance for state/report.
        acceptance.runManual(sessionId).catch(() => {})
        return json({ started: true, sessionId })
      }),
    },
    {
      path: '/acceptance/skip',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const sessionId = text(body.sessionId).trim()
        if (!sessionId) throw userError('缺少会话 id')
        acceptance.skip(sessionId)
        return json({ skipped: true, sessionId })
      }),
    },
    {
      path: '/acceptance/terminal',
      methods: ['POST'],      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const dir = expand(body.projectDir)
        if (!dir) throw userError('缺少项目目录', '直接验收需要一个项目目录。', 400)
        if (!isDir(dir)) throw userError(`项目目录不存在：${dir}`, '请先创建或选择目录。', 400)
        let sessionId = text(body.sessionId).trim()
        if (!sessionId) {
          const history = await readHistory()
          const entry = history.find((item) => item.projectDir === dir && item.sessionId)
          if (entry) sessionId = entry.sessionId
        }
        // Claude wrote the first question and the handoff; reuse that task
        // rather than asking the user to retype the context.
        let goal = text(body.goal).trim()
        if (sessionId) {
          const disk = await readAcceptanceFiles(dir, sessionId)
          if (disk.report && disk.report.task && disk.report.task.summary) {
            goal = disk.report.task.summary
          } else {
            try {
              const inspected = await readSession(ctx, 
                sessionId,
                AbortSignal.timeout(20_000),
              )
              const task = extractTask(inspected.events)
              if (task.summary) goal = task.summary
            } catch {}
          }
        }
        const result = await openReviewTerminal({
          dir,
          goal,
          focus: text(body.focus).trim(),
        })
        return json({ launched: Boolean(result.pid), sessionId, ...result })
      }),
    },
    {
      path: '/acceptance/dispatch',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const dir = expand(body.projectDir)
        if (!dir) throw userError('缺少项目目录', '交给 DSH 验收需要一个项目目录。', 400)
        if (!isDir(dir)) throw userError(`项目目录不存在：${dir}`, '请先创建或选择目录。', 400)
        let sessionId = text(body.sessionId).trim()
        if (!sessionId) {
          const history = await readHistory()
          const entry = history.find((item) => item.projectDir === dir && item.sessionId)
          if (!entry) {
            throw userError(
              '找不到该项目首问创建的 DSH 会话',
              '请在「验收对象」里选择该项目的派发记录；验收必须回到原会话。',
              400,
            )
          }
          sessionId = entry.sessionId
        }
        let goal = text(body.goal).trim()
        if (sessionId) {
          const payload = await acceptancePayload(sessionId)
          if (payload.report && payload.report.task && payload.report.task.summary) {
            goal = payload.report.task.summary
          } else {
            try {
              const inspected = await readSession(ctx, sessionId, AbortSignal.timeout(20_000))
              const task = extractTask(inspected.events)
              if (task.summary) goal = task.summary
            } catch {}
          }
        }
        const opinion = text(body.opinion).trim()
        if (opinion) goal = `${goal}${goal ? '\n\n' : ''}用户验收意见：${opinion}`
        const titleBase = path.basename(dir)
        const reportPath = path.join(dir, '.dsh', 'acceptance', 'dsh-验收.md')
        const executable = engineExecutable()
        const schema = {
          type: 'object',
          properties: { title: { type: 'string' }, brief: { type: 'string' } },
          required: ['title', 'brief'],
          additionalProperties: false,
        }
        const prompt = prompts.render('acceptanceBrief', { projectDir: dir, goal: goal || '未提供，请按项目现状验收', reportPath })
        let brief = ''
        let title = ''
        if (executable) {
          try {
            const result = await runClaudeFor({
              executable,
              prompt,
              cwd: dir,
              schema,
              permissionMode: 'plan',
              model: settings.model,
              timeoutMs: Math.max(settings.timeoutMs, 600_000),
              proxy: proxyInfo(),
              label: 'acceptance-brief',
            })
            brief = text(result.data.brief).trim()
            title = text(result.data.title).trim()
          } catch {}
        }
        if (!brief) {
          title = `验收：${titleBase}`
          brief = prompts.render('acceptanceFallback', { projectDir: dir, goal: goal || '未提供，请按项目现状判断', reportPath })
        }
        // Acceptance belongs to the ORIGINAL DSH conversation. Show the
        // generated brief for editing first; sending is a separate action.
        return json({
          sessionId,
          workspaceTitle: path.basename(dir),
          title,
          brief,
          reportPath,
          sent: false,
        })
      }),
    },
    {
      path: '/acceptance/dispatch/send',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const sessionId = text(body.sessionId).trim()
        const message = text(body.message).trim()
        const title = text(body.title).trim()
        const projectDir = text(body.projectDir).trim()
        if (!sessionId) throw userError('缺少要验收的 DSH 会话')
        if (!message) throw userError('发送内容为空', '请先生成或填写验收内容。', 400)
        let live = ctx.sessions.get(sessionId)
        let resolvedAgent
        if (!live) {
          try {
            const resolved = await ctx.sessionController.resolveAgent(sessionId)
            if (resolved && resolved.agent) resolvedAgent = resolved.agent
            live = ctx.sessions.get(sessionId)
          } catch {}
        }
        if (live) {
          try {
            ctx.permissionPresets.set(live, 'danger-full-access')
          } catch {}
        } else if (resolvedAgent) {
          try {
            ctx.approval.setPolicy(resolvedAgent, 'never')
          } catch {}
        }
        await ctx.sessionController.prompt(
          {
            sessionId,
            requestId: randomUUID(),
            mode: 'queue',
            content: [{ type: 'text', text: message }],
            clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          },
          AbortSignal.timeout(60_000),
        )
        try {
          await writeContentRecord({
            kind: 'acceptance',
            title: title || sessionId,
            sessionId,
            projectDir,
            claudeSessionId: await currentClaudeSessionId(projectDir),
            content: message,
          })
        } catch (error) {
          ctx.logger?.warn?.(`[claude-on-dsh] 无法写入验收记录：${messageOf(error)}`)
        }
        return json({ sessionId, sent: true })
      }),
    },
    {
      path: '/acceptance/claude',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const sessionId = text(body.sessionId).trim()
        if (!sessionId) throw userError('缺少会话 id')
        const result = await runManualAcceptance(sessionId, text(body.opinion).trim())
        return json({
          report: result.report,
          paths: result.paths,
          writeError: result.writeError,
        })
      }),
    },
    {
      path: '/sessions',
      methods: ['GET'],
      handler: endpoint(async () => {
        const result = await ctx.sessionController.list({}, AbortSignal.timeout(20_000))
        // `monitored` means "the supervisor is acting on it right now", not
        // "a row exists". A finished or paused row still exists so the panel can
        // show its verdict, but calling that "already monitored" contradicted
        // the overview, which shows the same session as 已达标 / 已暂停.
        const rows = supervisor.list().items
        const monitored = new Set(rows.filter((row) => isActivelyMonitored(row)).map((row) => row.sessionId))
        const phases = new Map(rows.map((row) => [row.sessionId, row.phase]))
        const items = latestForkSessions(result.items || [])
          .map((item) => ({
            sessionId: item.sessionId,
            title: text(item.projections?.values?.title).trim() || text(item.title).trim(),
            forkSessionIds: item.forkSessionIds,
            cwd: item.cwd,
            updatedAt: item.updatedAt,
            running: Boolean(item.running),
            monitored: monitored.has(item.sessionId),
            // The phase a row is parked in (`complete`, `paused`, `attention`),
            // so the panel can say 已达标 instead of offering a blind re-takeover.
            supervisionPhase: text(phases.get(item.sessionId)).trim(),
          }))
        return json({ items })
      }),
    },
    {
      path: '/session/first-question',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const sessionId = text(body.sessionId).trim()
        const requirement = text(body.requirement).trim()
        if (!sessionId) throw userError('请选择已有 DSH 对话')
        if (!requirement) throw userError('请填写新要求')
        return json(await runFirstQuestion(sessionId, requirement))
      }),
    },
    {
      path: '/session/first-question/send',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const sessionId = text(body.sessionId).trim()
        const question = text(body.question).trim()
        const answer = text(body.answer).trim()
        const brief = text(body.brief).trim()
        const requirement = text(body.requirement).trim()
        const projectDir = text(body.projectDir).trim()
        const title = text(body.title).trim()
        const message = text(body.message).trim()
        if (!sessionId) throw userError('请选择已有 DSH 对话')
        if (!question) throw userError('缺少 Claude 的首问')
        if (!answer && !message) throw userError('请先回答 Claude 的首问，或编辑要发送的内容')
        return sendFirstQuestionToSession(
          sessionId,
          question,
          answer,
          brief,
          requirement,
          projectDir,
          title,
          message,
        )
      }),
    },
    {
      path: '/claude-sessions',
      methods: ['GET'],
      handler: endpoint(async () => {
        const sessions = await readClaudeSessions()
        const items = Object.entries(sessions)
          .map(([key, value]) => ({ key, ...value }))
          .sort((a, b) => (b.at || 0) - (a.at || 0))
        return json({ items })
      }),
    },
    {
      path: '/usage',
      methods: ['GET'],
      handler: endpoint(async () => json(await usageSnapshot(acceptanceSettings.dailyBudgetUsd))),
    },
    {
      path: '/devdoc',
      methods: ['GET', 'POST'],
      handler: endpoint(async (request) => {
        if (request.method === 'GET') {
          const projectDir = expand(new URL(request.url).searchParams.get('projectDir') || '')
          const doc = projectDir ? await readDevDoc(projectDir) : null
          return json({
            projectDir,
            doc,
            validation: doc ? analyzeDevDocInput(doc.content) : null,
            unresolved: doc ? analyzeDevDocInput(doc.content).missing.length + analyzeDevDocInput(doc.content).placeholders.length : 0,
          })
        }
        const body = await readBody(request)
        const doc = await saveDevDocDraft(body)
        return json({ doc, validation: analyzeDevDocInput(doc.content) })
      }),
    },
    {
      path: '/devdoc/validate',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        return json(analyzeDevDocInput(body.content))
      }),
    },
    {
      path: '/devdoc/template',
      methods: ['GET'],
      handler: endpoint(async (request) => {
        const url = new URL(request.url)
        const projectDir = expand(url.searchParams.get('projectDir') || '')
        const projectName = url.searchParams.get('projectName') || (projectDir ? path.basename(projectDir) : '')
        const content = devDocTemplate({
          projectName,
          projectDir,
          goal: url.searchParams.get('goal') || '',
          rules: prompts.value('devdocRules'),
        })
        return json({
          filename: `${text(projectName).trim() || '项目'}-开发文档模板.md`,
          content,
        })
      }),
    },
    {
      path: '/devdoc/refine',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const saved = await saveDevDocDraft(body)
        const doc = await refineDevDoc({
          projectDir: saved.projectDir,
          projectName: body.projectName,
          title: saved.title,
          content: saved.content,
        })
        return json({ doc })
      }),
    },
    {
      path: '/devdoc/send',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const result = await sendDevDoc({
          projectDir: body.projectDir,
          sessionId: text(body.sessionId).trim(),
          confirmedHash: body.confirmedHash,
          agentPreset: body.agentPreset,
        })
        return json(result)
      }),
    },
    {
      path: '/reviews',
      methods: ['GET'],
      handler: endpoint(async () => {
        const feed = await readReviewFeed()
        const entries = Object.values(feed).sort((a, b) => (b.at || 0) - (a.at || 0))
        return json({ entries })
      }),
    },
    {
      path: '/claude-session/fork',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const key = text(body.key).trim()
        if (!key) throw userError('缺少要 fork 的 Claude 会话', '', 400)
        try {
          const session = await requestClaudeSessionFork(key)
          return json({ pending: true, session })
        } catch (error) {
          throw userError(error.message, '请先确认当前项目已有 Claude session。', 404)
        }
      }),
    },
    {
      path: '/task-modes',
      methods: ['GET', 'POST'],
      handler: endpoint(async (request) => {
        if (request.method === 'POST') {
          const body = await readBody(request)
          const id = normalizeTaskMode(text(body.id).trim(), '')
          if (!id) throw userError('无效任务模式', '可选模式：规划、执行、审查。', 400)
          const currentSleep = acceptanceSettings.supervision.sleepMode === true
          if (currentSleep && !(Number(acceptanceSettings.dailyBudgetUsd) > 0)) {
            throw userError('睡眠托管需要每日 Claude 预算', '请设置大于 0 的 dailyBudgetUsd；达到预算后监工会暂停，不会无限消耗额度。', 400)
          }
          Object.assign(acceptanceSettings, applyTaskMode(acceptanceSettings, id))
          if (acceptanceSettings.supervision.sleepMode) {
            acceptanceSettings.autoPrompt = false
            acceptanceSettings.autoAcceptance = false
          }
          acceptanceSettings.workflowVersion = 2
          await mkdir(path.dirname(acceptanceSettingsFile), { recursive: true })
          await writeFile(acceptanceSettingsFile, `${JSON.stringify(acceptanceSettings, null, 2)}\n`, 'utf8')
          acceptance.setAuto(legacyGate && acceptanceSettings.autoAcceptance && !acceptanceSettings.supervision.enabled)
          await supervisor.refresh()
        }
        return json({ active: acceptanceSettings.taskMode, items: taskModeItems(acceptanceSettings.taskMode) })
      }),
    },
    {
      path: '/claude-session/reset',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const key = text(body.key).trim()
        if (!key) throw userError('缺少要重置的 Claude 会话', '', 400)
        const sessions = await readClaudeSessions()
        if (!sessions[key]) throw userError('Claude 会话不存在或已被删除', '', 404)
        await forgetClaudeSession(key)
        return json({ reset: true })
      }),
    },
    {
      path: '/claude-session/delete',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const key = text(body.key).trim()
        if (!key) throw userError('缺少要删除的 Claude 会话', '', 400)
        const sessions = await readClaudeSessions()
        const entry = sessions[key]
        if (!entry || !entry.sessionId) {
          throw userError('Claude 会话不存在或已被删除', '', 404)
        }
        const files = await deleteClaudeSessionFiles(entry.sessionId)
        await forgetClaudeSession(key)
        return json({ deleted: true, files, sessionId: entry.sessionId })
      }),
    },
    {
      path: '/records',
      methods: ['GET'],
      handler: endpoint(async () => json({ items: await listContentRecords() })),
    },
    {
      path: '/record',
      methods: ['GET'],
      handler: endpoint(async (request) => {
        const id = new URL(request.url).searchParams.get('id') || ''
        const record = await readContentRecord(id)
        if (!record) throw userError('记录不存在或已被清理', '', 404)
        return json({ record })
      }),
    },
    {
      path: '/supervision/history',
      methods: ['GET'],
      handler: endpoint(async (request) => {
        const query = new URL(request.url).searchParams
        return json(supervisor.history({ sessionId: query.get('sessionId') || '', status: query.get('status') || '',
          before: query.get('before') || '', offset: query.get('offset'), limit: query.get('limit') }))
      }),
    },
    {
      path: '/supervision/desktop/status',
      methods: ['GET', 'POST'],
      handler: endpoint(async (request) => {
        const url = new URL(request.url)
        if (request.method === 'GET') {
          const reqClient = url.searchParams.get('client') || ''
          return json(await desktopConnectionInfo(url.searchParams.get('refresh') === '1', reqClient))
        }
        const body = await readBody(request)
        const targetClient = normalizeDesktopClient(body.client || acceptanceSettings.desktopClient)
        if (body.action === 'select') {
          acceptanceSettings.desktopClient = targetClient
          await mkdir(path.dirname(acceptanceSettingsFile), { recursive: true })
          await writeFile(acceptanceSettingsFile, `${JSON.stringify(acceptanceSettings, null, 2)}\n`, 'utf8')
          return json(await desktopConnectionInfo(true, targetClient))
        }
        if (!['configure', 'reconnect'].includes(body.action)) throw userError('无效连接操作', '', 400)
        if (body.client) {
          acceptanceSettings.desktopClient = targetClient
          await mkdir(path.dirname(acceptanceSettingsFile), { recursive: true })
          await writeFile(acceptanceSettingsFile, `${JSON.stringify(acceptanceSettings, null, 2)}\n`, 'utf8')
        }
        const info = await desktopConnectionInfo(true, targetClient)
        if (body.configPath && body.configPath !== info.configPath) throw userError('桌面配置位置已变化，请刷新后确认。', '', 409)
        const result = await desktopBridge.install({ ...info, client: targetClient, dshExe: process.env.DSH_DESKTOP_EXE || '' })
        let relaunched = false
        const shouldLaunch = body.action === 'reconnect' || body.launch === true
        if (shouldLaunch) {
          const configuredAppPath = targetClient === 'antigravity' ? expand(settings.antigravityAppPath) : expand(settings.desktopAppPath)
          const probe = await probeDesktopClient(targetClient, { appPath: configuredAppPath })
          if (probe.running && body.action === 'reconnect') {
            for (const proc of probe.processes || []) {
              if (Number.isSafeInteger(proc.pid) && proc.pid > 0) {
                try { process.kill(proc.pid) } catch {}
              }
            }
            const stopDeadline = Date.now() + 4000
            while (Date.now() < stopDeadline) {
              const check = await probeDesktopClient(targetClient, { appPath: configuredAppPath })
              if (!check.running) break
              await new Promise((r) => setTimeout(r, 300))
            }
            openDesktop(targetClient)
            relaunched = true
          } else if (!probe.running) {
            openDesktop(targetClient)
            relaunched = true
          }
          if (relaunched) {
            const waitDeadline = Date.now() + 8000
            while (Date.now() < waitDeadline) {
              if (desktopBridge.connection().connected) break
              await new Promise((r) => setTimeout(r, 400))
            }
          }
        }
        return json({ ...await desktopConnectionInfo(true, targetClient), ...result, relaunched })
      }),
    },
    {
      path: '/supervision',
      methods: ['GET', 'POST'],
      handler: endpoint(async (request) => {
        if (request.method === 'POST') {
          const body = await readBody(request)
          const id = text(body.sessionId).trim()
          if (!id) throw userError('缺少监工会话 id', '', 400)
          if (body.action === 'adopt') {
            // Manual takeover: the operator names a session that this plugin
            // never dispatched. Objective and workspace come from the
            // transcript, so a conversation started in the DSH UI works too.
            const inspected = await readSession(ctx, id, AbortSignal.timeout(30_000))
            const workspace = text(inspected.meta && inspected.meta.cwd).trim()
            const objective = text(body.objective).trim() ||
              extractTask(Array.isArray(inspected.events) ? inspected.events : []).text
            if (!objective && !workspace) {
              throw userError('这个会话还没有可判断的目标', '先在会话里说清要做什么，或手动填写监工目标。', 400)
            }
            return json({ item: await supervisor.adopt(id, { objective, workspace, engine: text(body.engine).trim() }) })
          }
          if (!['pause', 'resume', 'rotate'].includes(body.action)) throw userError('无效监工操作', '', 400)
          return json({ item: await supervisor.control(id, body.action) })
        }
        return json({ ...supervisor.list(), desktop: desktopBridge.connection() })
      }),
    },
    {
      path: '/decisions',
      methods: ['GET'],
      handler: endpoint(async (request) => {
        const url = new URL(request.url)
        const dir = expand(url.searchParams.get('projectDir') ?? '')
        if (!dir || !isDir(dir)) return json({ exists: false, path: '', content: '' })
        const file = path.join(dir, '.dsh', 'autopilot', 'decisions.md')
        if (!isFile(file)) return json({ exists: false, path: file, content: '' })
        const content = await readFile(file, 'utf8')
        return json({ exists: true, path: file, content: content.slice(-30_000) })
      }),
    },
    {
      path: '/runs',
      methods: ['GET', 'POST'],
      handler: endpoint(async (request) => {
        if (request.method === 'GET') {
          const url = new URL(request.url)
          const workspace = expand(url.searchParams.get('projectDir') ?? url.searchParams.get('workspace') ?? '')
          return json({ runs: autopilotRuns.list({ workspace }), error: autopilotRuns.error() })
        }
        const body = await readBody(request)
        const action = text(body.action).trim()
        if (action === 'create') {
          const projectDir = expand(body.projectDir)
          if (!projectDir || !isDir(projectDir)) throw userError('缺少有效的项目目录', '', 400)
          const title = text(body.title).trim() || path.basename(projectDir)
          const goal = text(body.goal).trim()
          const milestones = Array.isArray(body.milestones) ? body.milestones : []
          const run = await autopilotRuns.createRun({
            title,
            workspace: projectDir,
            agentPreset: text(body.agentPreset).trim(),
            goal: goal || (milestones[0]?.objective || ''),
            summary: text(body.summary).trim(),
            milestones,
          })
          const dispatched = await launchMilestoneSession(run, run.milestones[0])
          return json({ run: autopilotRuns.get(run.id), dispatched })
        }
        const runId = text(body.runId).trim()
        if (!runId) throw userError('缺少多阶段任务 id', '', 400)
        if (action === 'append') {
          const added = await autopilotRuns.appendMilestone(runId, {
            title: text(body.title).trim(),
            objective: text(body.objective).trim(),
            acceptance: Array.isArray(body.acceptance) ? body.acceptance : [],
          })
          let dispatched = null
          if (added.shouldLaunchImmediately) {
            dispatched = await launchMilestoneSession(added.run, added.milestone)
          }
          return json({ run: autopilotRuns.get(runId), milestone: added.milestone, dispatched })
        }
        if (['pause', 'resume', 'skip', 'delete'].includes(action)) {
          const outcome = await autopilotRuns.controlRun(runId, action, { milestoneId: text(body.milestoneId).trim() })
          if (action === 'delete') return json(outcome)
          let dispatched = null
          if (action === 'pause' && outcome.activeSessionId) {
            try { await supervisor.control(outcome.activeSessionId, 'pause') } catch {}
          } else if (action === 'resume') {
            if (outcome.activeSessionId) {
              try { await supervisor.control(outcome.activeSessionId, 'resume') } catch {}
            } else if (outcome.nextPendingMilestone) {
              dispatched = await launchMilestoneSession(outcome.run, outcome.nextPendingMilestone)
            }
          } else if (action === 'skip') {
            if (outcome.skippedSessionId) {
              try { await supervisor.control(outcome.skippedSessionId, 'pause') } catch {}
            }
            if (outcome.nextPendingMilestone) {
              dispatched = await launchMilestoneSession(outcome.run, outcome.nextPendingMilestone)
            }
          }
          return json({ run: autopilotRuns.get(runId), dispatched })
        }
        throw userError('无效的多阶段任务操作', '', 400)
      }),
    },
    {
      path: '/workflow/projects',
      methods: ['GET'],
      handler: endpoint(async () => {
        let sessions = []
        try {
          const listed = await ctx.sessionController.list({}, AbortSignal.timeout(15_000))
          sessions = Array.isArray(listed?.items) ? listed.items : []
        } catch {}
        const history = await readHistory()
        const projects = listWorkflowProjects({
          runs: autopilotRuns.list(),
          supervisionItems: supervisor.list().items,
          history,
          sessions,
        })
        return json({ projects })
      }),
    },
    {
      path: '/workflow',
      methods: ['GET'],
      handler: endpoint(async (request) => {
        const url = new URL(request.url)
        const dir = expand(url.searchParams.get('projectDir') ?? '')
        if (!dir) throw userError('请选择要查看工作流的项目目录', '', 400)
        let sessionMetas = []
        try {
          const listed = await ctx.sessionController.list({}, AbortSignal.timeout(15_000))
          sessionMetas = Array.isArray(listed?.items) ? listed.items : []
        } catch {}
        const supList = supervisor.list()
        const supHist = supervisor.history({ limit: 500 })
        const decisionsMarkdown = await readDecisionLedger(dir)
        const data = await buildProjectWorkflow({
          projectDir: dir,
          runs: autopilotRuns.list({ workspace: dir }),
          supervisionItems: supList.items,
          supervisionHistory: supHist.items,
          sessionMetas,
          readSessionEvents: (sessionId) => readSession(ctx, sessionId, AbortSignal.timeout(15_000)),
          decisionsMarkdown,
        })
        return json(data)
      }),
    },
    {
      path: '/supervision/desktop/open',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        return json(await openDesktopForSupervision(body.client || ''))
      }),
    },
    {
      path: '/supervision/desktop',
      methods: ['POST'],
      handler: endpoint(async (request) => {
        const body = await readBody(request)
        const id = text(body.sessionId).trim()
        const pending = supervisor.pending(id)
        if (!pending || pending.id !== body.requestId) throw userError('桌面监工任务已失效', '', 409)
        if (body.action === 'open') return json({ prompt: pending.prompt, desktop: await openDesktopForSupervision() })
        if (body.action !== 'submit') throw userError('无效桌面监工操作', '', 400)
        let decision = body.decision
        if (typeof decision === 'string') {
          try { decision = JSON.parse(decision.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, '')) }
          catch { throw userError('请粘贴 Claude 桌面版返回的完整 JSON', '', 400) }
        }
        try { return json({ item: await supervisor.submitDesktop(id, body.requestId, decision) }) }
        catch (error) { throw userError(error.message, '', 409) }
      }),
    },
    {
      path: '/settings',
      methods: ['GET', 'POST'],
      handler: endpoint(async (request) => {
        if (request.method === 'POST') {
          const body = await readBody(request)
          const requestedSleep = body.supervision && typeof body.supervision === 'object'
            ? body.supervision.sleepMode === undefined ? acceptanceSettings.supervision.sleepMode === true : body.supervision.sleepMode === true
            : acceptanceSettings.supervision.sleepMode === true
          const requestedBudget = typeof body.dailyBudgetUsd === 'number' && Number.isFinite(body.dailyBudgetUsd)
            ? body.dailyBudgetUsd
            : acceptanceSettings.dailyBudgetUsd
          if (requestedSleep && !(requestedBudget > 0)) {
            throw userError('睡眠托管需要每日 Claude 预算', '请设置大于 0 的 dailyBudgetUsd；达到预算后监工会暂停，不会无限消耗额度。', 400)
          }
          if (typeof body.autoAcceptance === 'boolean') {
            acceptanceSettings.autoAcceptance = body.autoAcceptance
          }
          if (typeof body.manualAcceptance === 'boolean') {
            acceptanceSettings.manualAcceptance = body.manualAcceptance
          }
          if (typeof body.autoPrompt === 'boolean') {
            acceptanceSettings.autoPrompt = body.autoPrompt
          }
          if (typeof body.workflowInject === 'boolean') {
            acceptanceSettings.workflowInject = body.workflowInject
          }
          if (body.defaultAction === 'claude' || body.defaultAction === 'none') {
            acceptanceSettings.defaultAction = body.defaultAction
          }
          if (
            typeof body.dailyBudgetUsd === 'number' &&
            Number.isFinite(body.dailyBudgetUsd) &&
            body.dailyBudgetUsd >= 0
          ) {
            acceptanceSettings.dailyBudgetUsd = body.dailyBudgetUsd
          }
          if (body.supervision && typeof body.supervision === 'object') {
            acceptanceSettings.supervision = supervisionSettings({ ...acceptanceSettings.supervision, ...body.supervision })
          }
          if (acceptanceSettings.supervision.sleepMode && !(Number(acceptanceSettings.dailyBudgetUsd) > 0)) {
            throw userError('睡眠托管需要每日 Claude 预算', '请设置大于 0 的 dailyBudgetUsd；达到预算后监工会暂停，不会无限消耗额度。', 400)
          }
          if (acceptanceSettings.supervision.sleepMode) {
            acceptanceSettings.autoPrompt = false
            acceptanceSettings.autoAcceptance = false
          }
          acceptanceSettings.workflowVersion = 2
          await mkdir(path.dirname(acceptanceSettingsFile), { recursive: true })
          await writeFile(
            acceptanceSettingsFile,
            `${JSON.stringify(acceptanceSettings, null, 2)}\n`,
            'utf8',
          )
          acceptance.setAuto(legacyGate && acceptanceSettings.autoAcceptance && !acceptanceSettings.supervision.enabled)
          syncWorkflowSection()
          await supervisor.refresh()
        }
        return json(acceptanceSettings)
      }),
    },
  ]

  for (const route of routes) {
    ctx.effect(
      () =>
        ctx.connection.fetch.register({
          path: `${ROUTE}${route.path}`,
          methods: route.methods,
          requestBody: 'buffered',
          fetch: route.handler,
        }),
      `claude-on-dsh: ${route.methods.join('/')} ${route.path}`,
    )
  }
}
