import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../../index.js'
import { attachSupervision } from '../../lib/supervision.js'
import {
  SUPERVISOR_MARKER,
  buildSupervisionPrompt,
  extractContextHealth,
  isHoldingPhase,
  isTrivialChitchat,
  ownCompletionNotice,
  ownMessage,
  rotationMessage,
  supervisionMessage,
  supervisionSettings,
  turnSnapshot,
  validateSupervisionDecision,
} from '../../lib/supervision-policy.js'

const userEv = (seq, text) => ({ type: 'user/message', seq, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
const assistantEv = (seq, text, usage = null) => ({
  type: 'assistant/message',
  seq,
  data: { turn: 1, ...(usage ? { usage } : {}), message: { content: [{ type: 'text', text }] } },
})
const endEv = (seq, turn, reason = { kind: 'completed' }) => ({ type: 'turn/end', seq, data: { turn, reason } })

async function waitFor(fn, timeoutMs = 5000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const result = await fn()
    if (result) return result
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('condition timed out')
}

test('P1: continuation prompt triggers normal next-turn review while completion notice is still skipped', () => {
  const continueTurn = [
    userEv(1, '实现登录和单测'),
    endEv(2, 1),
    userEv(3, `${SUPERVISOR_MARKER} 请补齐单测并运行 npm test`),
    assistantEv(4, '已补齐单测并通过'),
    endEv(5, 2),
  ]
  const snapContinue = turnSnapshot('s1', { meta: { cwd: 'D:/proj' }, events: continueTurn })
  assert.equal(snapContinue.supervisorOnlyTail, false, 'a continuation turn must be judged on turn/end')

  const completeAckTurn = [
    userEv(1, '实现登录和单测'),
    endEv(2, 1),
    userEv(3, `${SUPERVISOR_MARKER} 验收合格\n\n依据：全部通过`),
    assistantEv(4, '收到'),
    endEv(5, 2),
  ]
  const snapAck = turnSnapshot('s1', { meta: { cwd: 'D:/proj' }, events: completeAckTurn })
  assert.equal(ownCompletionNotice(completeAckTurn[2].data), true)
  assert.equal(ownCompletionNotice(continueTurn[2].data), false)
  assert.equal(snapAck.supervisorOnlyTail, true, 'acknowledging 验收合格 is still skipped')
})

test('P1: trivial greetings/chitchat skip Claude supervision with 0 tokens and 0 replies; complete notice stays concise', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cod-chitchat-'))
  try {
    let reviewCalls = 0
    let sends = 0
    const ctx = {
      agents: { get: (id) => ({ id, status: 'idle' }) },
      on() { return () => {} },
      effect() {},
    }
    const greetingEvents = [userEv(1, '你好'), assistantEv(2, '你好！请问有什么可以帮您？'), endEv(3, 1)]
    const realTaskEvents = [userEv(1, '你好，帮我修一下登录校验 bug'), assistantEv(2, '正在检查'), endEv(3, 1)]
    assert.equal(isTrivialChitchat(turnSnapshot('s-hi', { meta: { cwd: dir }, events: greetingEvents })), true)
    assert.equal(isTrivialChitchat(turnSnapshot('s-task', { meta: { cwd: dir }, events: realTaskEvents })), false)

    const monitor = attachSupervision({
      ctx,
      file: path.join(dir, 'supervision.json'),
      getSettings: () => ({ enabled: true, engine: 'cli', cooldownMs: 0 }),
      settleMs: 1,
      inspect: async (id) => ({ meta: { id, cwd: dir }, events: id === 's-hi' ? greetingEvents : realTaskEvents }),
      review: async () => {
        reviewCalls += 1
        return { decision: 'wait', reason: '等待下一步', message: '', handoff: '', evidence: [], decisionsMade: [], goalSatisfied: false }
      },
      send: async () => { sends += 1; return { accepted: true } },
    })

    await monitor.check('s-hi')
    await monitor.flush()
    assert.equal(reviewCalls, 0, 'greeting must not invoke Claude CLI')
    assert.equal(sends, 0, 'greeting must not send any supervisor message')
    assert.match(monitor.list().items.find((r) => r.sessionId === 's-hi').note, /无需监工介入/)

    await monitor.check('s-task')
    await monitor.flush()
    assert.equal(reviewCalls, 1, 'real task starting with 你好 is still reviewed')

    // Concise completion notice (no bloated boilerplate wall of text)
    const notice = supervisionMessage({ decision: 'complete', reason: '单测与构建全部通过', message: '', evidence: ['a', 'b', 'c'] })
    assert.match(notice, /验收合格/)
    assert.ok(notice.length < 220, `expected concise notice, got ${notice.length} chars`)

    monitor.dispose()
    await monitor.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('P1: sleep mode forces autonomousDecisions and autoRotate; autonomous mode auto-remediates unverified complete', () => {
  const sleep = supervisionSettings({ sleepMode: true, autonomousDecisions: false, autoRotate: false })
  assert.equal(sleep.autonomousDecisions, true)
  assert.equal(sleep.autoRotate, true)
  assert.equal(sleep.keepMonitoring, true)

  const gates = { skill: 'superpowers', planned: true, verification: '', codeChanges: 2 }
  const rawComplete = { decision: 'complete', reason: '代码改好了', message: '', evidence: ['src/a.js:1'], goalSatisfied: true }

  // Default (non-autonomous) preserves legacy `wait` behavior
  assert.equal(validateSupervisionDecision(rawComplete, gates, { autonomous: false }).decision, 'wait')

  // Autonomous mode converts unverified complete into an actionable `continue`
  const remediated = validateSupervisionDecision(rawComplete, gates, { autonomous: true })
  assert.equal(remediated.decision, 'continue')
  assert.equal(remediated.goalSatisfied, false)
  assert.match(remediated.message, /测试|构建|lint/)

  // Missing evidence also auto-remediates in autonomous mode
  const noEvidence = validateSupervisionDecision({ ...rawComplete, evidence: [] }, null, { autonomous: true })
  assert.equal(noEvidence.decision, 'continue')
  assert.match(noEvidence.message, /证据|测试/)
})

test('P1 & P2: prompt includes autonomy preferences and rotation recommendation when enabled', () => {
  const snap = turnSnapshot('s1', {
    meta: { cwd: 'D:/proj' },
    events: [
      userEv(1, '重构模块'),
      { type: 'request/context', seq: 2, data: { provider: 'xingchiapi', model: 'gpt-6.1-sol', contextWindow: 100000 } },
      assistantEv(3, '改了一半', { inputTokens: 12000, cacheReadTokens: 60000, outputTokens: 800 }),
      { type: 'compaction/summary', seq: 4, data: { summary: [{ type: 'text', text: 'Compacted summary of earlier work' }] } },
      endEv(5, 1),
    ],
  }, {}, { rotateContextPercent: 65, rotateAfterCompactions: 1, rotateMaxRequests: 70 })

  assert.equal(snap.contextHealth.contextUsedTokens, 72000)
  assert.equal(snap.contextHealth.contextUsedPercent, 72)
  assert.equal(snap.contextHealth.compactionCount, 1)
  assert.equal(snap.contextHealth.shouldRotate, true)
  assert.ok(snap.contextHealth.rotateReasons.length >= 2)

  const prompt = buildSupervisionPrompt(snap, {}, {
    autonomousDecisions: true,
    decisionPreferences: '保持向后兼容，不引入重依赖',
    autoRotate: true,
    rotateRecommended: true,
    rotateReasons: snap.contextHealth.rotateReasons,
  })
  assert.match(prompt, /分级自治已开启/)
  assert.match(prompt, /保持向后兼容，不引入重依赖/)
  assert.match(prompt, /主动换会话接力已开启/)
  assert.match(prompt, /建议立刻换会话接力/)
  assert.match(prompt, /contextHealth/)
})

test('P2: extractContextHealth detects request limits, compaction, prunes, usage and preset', () => {
  const evs = [
    { type: 'agent-preset/selected', seq: 1, data: { presetId: 'claude' } },
    { type: 'request/context', seq: 2, data: { provider: 'xingchiapi', model: 'gpt-6.1-sol', contextWindow: 200000 } },
    ...Array.from({ length: 75 }, (_, i) => ({ type: 'step/start', seq: 10 + i, data: { step: i + 1 } })),
    { type: 'compaction/prune', seq: 90, data: { shadowedTokenCount: 3000 } },
    { type: 'compaction/prune', seq: 91, data: { shadowedTokenCount: 4000 } },
    assistantEv(92, 'partial', { inputTokens: 20000, cacheReadTokens: 120000, outputTokens: 500 }),
  ]
  const health = extractContextHealth(evs, 'error: xingchiapi 400 session_request_limit_exceeded', {
    rotateContextPercent: 65,
    rotateAfterCompactions: 1,
    rotateMaxRequests: 70,
  })
  assert.equal(health.agentPreset, 'claude')
  assert.equal(health.contextUsedPercent, 70)
  assert.equal(health.pruneCount, 2)
  assert.equal(health.requestCount, 75)
  assert.equal(health.requestLimitHit, true)
  assert.equal(health.shouldRotate, true)
  assert.ok(health.rotateReasons.some((r) => /上限/.test(r)))
  assert.ok(health.rotateReasons.some((r) => /70%/.test(r)))
  assert.ok(health.rotateReasons.some((r) => /75 次/.test(r)))
})

test('P2: automatic session rotation hands off to fresh session, binds chain, records decisions, and respects maxRotations', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cod-rotate-unit-'))
  try {
    const rotatedCalls = []
    const decisionLogs = []
    const listeners = new Map()
    const ctx = {
      agents: { get: (id) => ({ id, status: 'idle' }) },
      on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); return () => {} },
      effect() {},
    }
    const baseEvents = [
      userEv(1, '实现多阶段自动化引擎'),
      { type: 'request/context', seq: 2, data: { provider: 'xingchiapi', model: 'm', contextWindow: 100000 } },
      assistantEv(3, '已实现基础框架', { inputTokens: 10000, cacheReadTokens: 70000, outputTokens: 300 }),
      { type: 'compaction/summary', seq: 4, data: { summary: [{ type: 'text', text: '已完成核心结构' }] } },
      endEv(5, 1, { kind: 'error', message: '400 session_request_limit_exceeded' }),
    ]
    let nextCount = 0
    const monitor = attachSupervision({
      ctx,
      file: path.join(dir, 'supervision.json'),
      getSettings: () => ({
        enabled: true,
        engine: 'cli',
        cooldownMs: 0,
        autonomousDecisions: true,
        autoRotate: true,
        rotateContextPercent: 65,
        maxRotations: 1,
      }),
      settleMs: 1,
      inspect: async (id) => ({ meta: { id, cwd: dir }, events: baseEvents }),
      // Even if Claude returns `continue`, hard requestLimitHit auto-upgrades to `rotate`!
      review: async () => ({
        decision: 'continue',
        reason: '请求已达上限，需继续补齐测试',
        message: '补齐自动化回归测试并运行 npm test',
        handoff: '已完成基础结构，下一步请补齐回归测试。',
        evidence: ['index.js:1-20'],
        decisionsMade: [{ topic: '测试框架', choice: '使用 node:test', rationale: '与项目保持一致' }],
        goalSatisfied: false,
      }),
      send: async () => ({ accepted: true }),
      onDecisions: async (payload) => { decisionLogs.push(payload) },
      rotateSession: async (payload) => {
        rotatedCalls.push(payload)
        nextCount += 1
        return { sessionId: `session-fresh-${nextCount}`, workspace: payload.workspace, agentPreset: payload.agentPreset }
      },
    })

    await monitor.check('s-old')
    await monitor.flush()

    assert.equal(rotatedCalls.length, 1)
    assert.equal(rotatedCalls[0].fromSessionId, 's-old')
    // Opening message of the rotated session must NOT start with SUPERVISOR_MARKER so Turn 1 is judged normally
    assert.equal(ownMessage({ content: [{ type: 'text', text: rotatedCalls[0].handoffMessage }] }), false)
    assert.match(rotatedCalls[0].handoffMessage, /会话接力交接书/)
    assert.match(rotatedCalls[0].handoffMessage, /使用 node:test/)
    assert.equal(decisionLogs.length, 1)

    const list = monitor.list()
    assert.equal(list.stats.rotated, 1)
    const oldRow = list.items.find((r) => r.sessionId === 's-old')
    const newRow = list.items.find((r) => r.sessionId === 'session-fresh-1')
    assert.equal(oldRow.phase, 'rotated')
    assert.equal(isHoldingPhase(oldRow), true)
    assert.equal(oldRow.rotatedTo, 'session-fresh-1')
    assert.equal(newRow.phase, 'watching')
    assert.equal(newRow.rotatedFrom, 's-old')
    assert.equal(newRow.rotationCount, 1)
    assert.equal(newRow.chainId, 's-old')

    // Since maxRotations is 1, attempting another rotation on the fresh session pauses safely instead of looping
    await monitor.check('session-fresh-1')
    await monitor.flush()
    assert.equal(rotatedCalls.length, 1, 'maxRotations cap prevented a second rotation')

    monitor.dispose()
    await monitor.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

async function setupHost(t, { sdkBody, nativeGoal = null, saved = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cod-autopilot-host-'))
  const envKeys = ['DSH_HOME', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PATH']
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
  process.env.DSH_HOME = root
  for (const key of envKeys.filter((key) => key !== 'DSH_HOME')) {
    process.env[key] = path.join(root, key.toLowerCase())
    await mkdir(process.env[key], { recursive: true })
  }
  const workspace = path.join(root, 'project')
  const sdk = path.join(root, 'sdk')
  await mkdir(workspace)
  await mkdir(sdk)
  await mkdir(path.join(root, 'claude-on-dsh'))
  await writeFile(path.join(root, 'claude-on-dsh', 'settings.json'), JSON.stringify(saved))
  await writeFile(path.join(sdk, 'package.json'), JSON.stringify({ type: 'module', main: 'sdk.mjs' }))
  await writeFile(path.join(sdk, 'sdk.mjs'), sdkBody)

  const routes = new Map()
  const listeners = new Map()
  const disposers = []
  const sent = []
  const createdSessions = []
  const archivedSessions = []
  const liveSessions = new Map()
  const liveAgents = new Map()
  const sessionEvents = new Map()

  const mainId = 'session-main'
  const mainEvents = [
    userEv(1, '完成核心功能'),
    { type: 'request/context', seq: 2, data: { provider: 'xingchiapi', model: 'gpt-6.1-sol', contextWindow: 100000 } },
    assistantEv(3, '部分完成', { inputTokens: 10000, cacheReadTokens: 60000, outputTokens: 200 }),
    endEv(4, 1),
  ]
  liveSessions.set(mainId, { id: mainId, header: { cwd: workspace, origin: undefined } })
  liveAgents.set(mainId, { id: mainId, status: 'idle' })
  sessionEvents.set(mainId, mainEvents)

  let goal = nativeGoal
  let seqId = 0

  const ctx = {
    logger: { info() {}, warn() {} },
    on(event, fn, options) {
      if (!listeners.has(event)) listeners.set(event, [])
      const item = { fn, options }
      listeners.get(event).push(item)
      return () => {
        const rows = listeners.get(event)
        const idx = rows.indexOf(item)
        if (idx >= 0) rows.splice(idx, 1)
      }
    },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
    get(name) {
      if (name === 'goals' && goal) {
        return {
          get: () => ({ ...goal }),
          resume: () => { throw new Error('should not call resume on completed goal') },
          complete: (_a, ref) => { goal = { ...goal, phase: 'complete', revision: ref.revision + 1 } },
        }
      }
      return undefined
    },
    connection: {
      fetch: {
        register(route) {
          for (const method of route.methods) routes.set(`${method} ${route.path}`, route.fetch)
          return () => {}
        },
      },
    },
    sessions: { get: (id) => liveSessions.get(id) },
    agents: { get: (id) => liveAgents.get(id) },
    permissionPresets: { set() {}, current: () => 'danger-full-access' },
    approval: { setPolicy() {} },
    userQuestions: { ask: async () => { throw new Error('unexpected question') } },
    workspaceRegistry: {
      create: async (dir, title) => ({ id: 'ws-1', cwd: dir, title }),
      archiveSession: async (id) => { archivedSessions.push(id) },
    },
    sessionController: {
      create: async (opts) => {
        seqId += 1
        const id = `session-created-${seqId}`
        createdSessions.push({ sessionId: id, ...opts })
        liveSessions.set(id, { id, header: { cwd: workspace, origin: undefined } })
        liveAgents.set(id, { id, status: 'idle' })
        sessionEvents.set(id, [])
        return { sessionId: id }
      },
      resolveAgent: async (id) => ({ agent: liveAgents.get(id) }),
      inspect: async (id) => ({ meta: { id, cwd: workspace }, events: sessionEvents.get(id) || [] }),
      list: async () => ({
        items: [...liveSessions.keys()].map((id) => ({ sessionId: id, title: id, cwd: workspace, updatedAt: Date.now(), running: false })),
      }),
      prompt: async (req) => { sent.push(req); return { accepted: true } },
    },
  }

  const cli = path.join(root, 'claude.exe')
  await writeFile(cli, '')
  const desktopConfigPath = path.join(root, 'desktop', 'claude_desktop_config.json')
  await mkdir(path.dirname(desktopConfigPath))
  apply(ctx, {
    engine: 'sdk',
    claudeCliPath: cli,
    sdkPath: sdk,
    desktopConfigPath,
    dispatchAgentPreset: '',
    supervision: { enabled: true, engine: 'cli', cooldownMs: 0, autonomousDecisions: true, autoRotate: true },
  })

  const invoke = async (method, pathname, body) => {
    const url = new URL(pathname, 'http://localhost')
    const response = await routes.get(`${method} /api/claude-on-dsh${url.pathname}`)(new Request(url, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }))
    return { status: response.status, body: await response.json() }
  }
  const emitEnd = (id = mainId) => {
    const evs = sessionEvents.get(id) || []
    for (const row of listeners.get('session/event') || []) {
      row.fn({ id, header: { cwd: workspace } }, evs.at(-1))
    }
  }
  t.after(async () => {
    await invoke('POST', '/settings', { supervision: { enabled: false } })
    for (const dispose of disposers.reverse()) dispose()
    await new Promise((resolve) => setTimeout(resolve, 40))
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    await rm(root, { recursive: true, force: true })
  })
  return { invoke, emitEnd, sent, createdSessions, archivedSessions, workspace, mainId }
}

test('P1 bugfix: completed native goal no longer throws into attention when supervisor decides continue', async (t) => {
  const h = await setupHost(t, {
    saved: {
      workflowVersion: 2,
      dailyBudgetUsd: 10,
      supervision: { enabled: true, engine: 'cli', cooldownMs: 0, autonomousDecisions: true, autoRotate: false },
    },
    nativeGoal: { id: 'goal-done', revision: 5, phase: 'complete', activation: 'idle', objective: '旧目标' },
    sdkBody: `export async function* query() {
      yield { type: 'result', subtype: 'success', structured_output: {
        decision: 'continue',
        reason: '新要求尚未完成，且缺少回归测试',
        message: '请补齐回归测试并修复样式',
        handoff: '',
        evidence: ['client.js:10'],
        decisionsMade: [{ topic: '日志路径', choice: '写入 .dsh/autopilot', rationale: '与插件目录结构一致' }],
        goalSatisfied: false,
      }, session_id: 'sup-1', total_cost_usd: 0.01 };
    }`,
  })
  h.emitEnd()
  await waitFor(() => h.sent.length === 1)
  const sup = (await h.invoke('GET', '/supervision')).body
  const row = sup.items.find((r) => r.sessionId === h.mainId)
  assert.equal(row.phase, 'watching', 'must stay watching instead of entering attention')
  assert.match(h.sent[0].content[0].text, /请补齐回归测试并修复样式/)

  // Decision ledger written to workspace and readable via GET /decisions
  const ledger = (await h.invoke('GET', `/decisions?projectDir=${encodeURIComponent(h.workspace)}`)).body
  assert.equal(ledger.exists, true)
  assert.match(ledger.content, /日志路径/)
})

test('P2: context above threshold auto-upgrades stubborn continue into rotate when autoRotate is enabled', async (t) => {
  const h = await setupHost(t, {
    sdkBody: `export async function* query() {
      yield { type: 'result', subtype: 'success', structured_output: {
        decision: 'continue',
        reason: '还差一点收尾',
        message: '继续收尾',
        handoff: '',
        evidence: ['client.js:10'],
        decisionsMade: [],
        goalSatisfied: false,
      }, session_id: 'sup-auto-rot', total_cost_usd: 0.01 };
    }`,
  })
  h.emitEnd()
  const rotated = await waitFor(async () => {
    const sup = (await h.invoke('GET', '/supervision')).body
    return sup.items.find((r) => r.sessionId === h.mainId && r.phase === 'rotated')
  })
  assert.ok(rotated.rotatedTo)
  assert.equal(h.createdSessions.length, 1)
})

test('P1: one-click autopilot job plans, logs decisions, and dispatches automatically (and halts when blocked)', async (t) => {
  const h = await setupHost(t, {
    sdkBody: `let calls = 0;
    export async function* query({ prompt }) {
      calls += 1;
      const blocked = prompt.includes('FORCE_BLOCKER');
      yield { type: 'result', subtype: 'success', structured_output: {
        projectTitle: '自动项目',
        summary: '已完成全自动方案设计',
        decisionsMade: [{ topic: '持久化', choice: 'JSON 原子写入', rationale: '零外部依赖' }],
        blockers: blocked ? ['缺少生产环境数据库密码'] : [],
        plan: [{ step: '实现核心逻辑', outcome: '单测通过' }],
        acceptance: ['A1: npm test 全通过'],
        risks: [],
        dshPrompt: '请直接实现核心逻辑并运行测试。',
      }, session_id: 'auto-' + calls, total_cost_usd: 0.02 };
    }`,
  })

  // 1) Normal autopilot: auto-dispatches without manual first-question step
  const started = await h.invoke('POST', '/jobs', {
    kind: 'autopilot',
    projectDir: h.workspace,
    projectName: 'AutoDemo',
    goal: '帮我实现一个零依赖的配置同步脚本并补齐测试',
  })
  assert.equal(started.status, 200)
  const doneJob = await waitFor(async () => {
    const res = await h.invoke('GET', `/jobs?id=${encodeURIComponent(started.body.job.id)}`)
    return res.body.job.state === 'done' ? res.body.job : null
  })
  assert.equal(doneJob.result.blocked, false)
  assert.equal(h.createdSessions.length, 1)
  assert.equal(doneJob.result.dispatched.sessionId, h.createdSessions[0].sessionId)
  assert.equal(h.sent.length, 1)
  const ledger = await readFile(path.join(h.workspace, '.dsh', 'autopilot', 'decisions.md'), 'utf8')
  assert.match(ledger, /JSON 原子写入/)

  // 2) Blocked autopilot: holds dispatch and surfaces blockers
  const blockedStart = await h.invoke('POST', '/jobs', {
    kind: 'autopilot',
    projectDir: h.workspace,
    goal: 'FORCE_BLOCKER 部署到生产数据库',
  })
  const blockedJob = await waitFor(async () => {
    const res = await h.invoke('GET', `/jobs?id=${encodeURIComponent(blockedStart.body.job.id)}`)
    return res.body.job.state === 'done' ? res.body.job : null
  })
  assert.equal(blockedJob.result.blocked, true)
  assert.deepEqual(blockedJob.result.blockers, ['缺少生产环境数据库密码'])
  assert.equal(h.createdSessions.length, 1, 'blocked autopilot must not create a DSH session')
})

test('P2: manual POST /supervision rotate creates a fresh session, hands off checkpoint, and archives old when configured', async (t) => {
  const h = await setupHost(t, {
    saved: {
      workflowVersion: 2,
      dailyBudgetUsd: 10,
      supervision: { enabled: true, engine: 'cli', cooldownMs: 0, autoRotate: true, archiveRotatedSession: true },
    },
    sdkBody: `export async function* query() {
      yield { type: 'result', subtype: 'success', structured_output: {
        decision: 'rotate',
        reason: '上下文已达 70%，建议换干净会话继续',
        message: '继续运行剩余集成测试',
        handoff: '核心代码已改完，请在新会话里跑集成测试并修复任何失败项。',
        evidence: ['index.js:100'],
        decisionsMade: [],
        goalSatisfied: false,
      }, session_id: 'rot-1', total_cost_usd: 0.01 };
    }`,
  })

  // First adopt with autoRotate off, settle one wait turn, then explicitly invoke manual `action: 'rotate'`
  await h.invoke('POST', '/settings', { supervision: { autoRotate: false, archiveRotatedSession: true } })
  const manual = await h.invoke('POST', '/supervision', { sessionId: h.mainId, action: 'adopt', objective: '完成核心功能' })
  assert.equal(manual.status, 200)
  // Wait for adopt check to settle (with autoRotate=false, rotate decision downgrades to continue)
  await waitFor(() => h.sent.length === 1)
  // Now explicitly trigger manual rotate
  const rotRes = await h.invoke('POST', '/supervision', { sessionId: h.mainId, action: 'rotate' })
  assert.equal(rotRes.status, 200)
  const rotated = await waitFor(async () => {
    const sup = (await h.invoke('GET', '/supervision')).body
    return sup.items.find((r) => r.sessionId === h.mainId && r.phase === 'rotated')
  })
  assert.ok(rotated.rotatedTo)
  assert.equal(h.createdSessions.length, 1)
  assert.equal(h.createdSessions[0].sessionId, rotated.rotatedTo)
  assert.deepEqual(h.archivedSessions, [h.mainId])
  assert.match(h.sent[1].content[0].text, /核心代码已改完/)
})

test('P2: consecutive no-progress turns rotate to a fresh session before maxNoProgress pauses the row', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cod-rotate-noprog-'))
  try {
    const rotatedCalls = []
    const ctx = {
      agents: { get: (id) => ({ id, status: 'idle' }) },
      on() { return () => {} },
      effect() {},
    }
    let turn = 1
    const monitor = attachSupervision({
      ctx,
      file: path.join(dir, 'supervision.json'),
      getSettings: () => ({
        enabled: true,
        engine: 'cli',
        cooldownMs: 0,
        autoRotate: true,
        rotateAfterNoProgress: 2,
        maxNoProgress: 3,
        maxRotations: 4,
      }),
      settleMs: 1,
      inspect: async (id) => ({
        meta: { id, cwd: dir },
        events: [userEv(1, '修好疑难 bug'), assistantEv(2, '还在尝试'), endEv(3 + turn, turn)],
      }),
      review: async () => ({
        decision: 'continue',
        reason: '仍未解决',
        message: '换个思路定位根因',
        handoff: '',
        evidence: ['src/app.js:1'],
        decisionsMade: [],
        goalSatisfied: false,
      }),
      send: async () => ({ accepted: true }),
      rotateSession: async (payload) => {
        rotatedCalls.push(payload)
        return { sessionId: 's-fresh-noprog', workspace: payload.workspace }
      },
    })
    // Turn 1: noProgress = 0 -> continue
    await monitor.check('s1')
    assert.equal(rotatedCalls.length, 0)
    // Turn 2: same progressKey -> noProgress = 1 -> continue
    turn = 2
    await monitor.check('s1')
    assert.equal(rotatedCalls.length, 0)
    // Turn 3: same progressKey -> noProgress = 2 >= rotateAfterNoProgress (2) -> auto rotate!
    turn = 3
    await monitor.check('s1')
    await monitor.flush()
    assert.equal(rotatedCalls.length, 1)
    assert.equal(monitor.list().items.find((r) => r.sessionId === 's1').phase, 'rotated')
    assert.equal(monitor.list().items.find((r) => r.sessionId === 's-fresh-noprog').noProgress, 0)
    monitor.dispose()
    await monitor.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
