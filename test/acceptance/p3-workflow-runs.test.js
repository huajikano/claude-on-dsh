import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../../index.js'
import { buildMilestoneBrief, createAutopilotRuns } from '../../lib/autopilot-runs.js'
import { buildProjectWorkflow, listWorkflowProjects, summarizeSessionEvents } from '../../lib/workflow-view.js'
import { ownMessage } from '../../lib/supervision-policy.js'

const userEv = (seq, text) => ({ type: 'user/message', seq, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
const assistantEv = (seq, text, usage = null, turn = 1) => ({
  type: 'assistant/message',
  seq,
  data: { turn, ...(usage ? { usage } : {}), message: { content: [{ type: 'text', text }] } },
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

test('P3 runs store: persists milestones, tracks rotations, advances, appends, skips, and reloads cleanly', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cod-p3-runs-'))
  const file = path.join(dir, 'autopilot-runs.json')
  try {
    const store = createAutopilotRuns({ file })
    const run = await store.createRun({
      title: '多阶段示例',
      workspace: 'D:/demo',
      goal: '构建完整模块并测试',
      milestones: [
        { title: '阶段一：数据层', objective: '实现持久化与 schema', acceptance: ['A1: 数据层单测通过'] },
        { title: '阶段二：接口层', objective: '暴露路由并写集成测试', acceptance: ['A2: 路由测试通过'] },
      ],
    })
    assert.equal(run.milestones.length, 2)
    assert.equal(run.status, 'running')

    const brief1 = buildMilestoneBrief(run, run.milestones[0], { decisionsExcerpt: '- 零依赖' })
    assert.equal(ownMessage({ content: [{ type: 'text', text: brief1 }] }), false)
    assert.match(brief1, /第 1\/2 阶段/)
    assert.match(brief1, /A1: 数据层单测通过/)

    await store.startMilestone(run.id, run.milestones[0].id, 's-m1-a')
    await store.recordRotation('s-m1-a', 's-m1-b')
    const afterRot = store.get(run.id)
    assert.deepEqual(afterRot.milestones[0].sessionIds, ['s-m1-a', 's-m1-b'])
    assert.equal(afterRot.milestones[0].activeSessionId, 's-m1-b')

    // Complete milestone 1 -> returns milestone 2
    const p1 = await store.completeSessionMilestone('s-m1-b', { reason: '单测全绿', evidence: ['test:1'] })
    assert.equal(p1.completedMilestone.status, 'completed')
    assert.equal(p1.nextMilestone.id, run.milestones[1].id)
    assert.equal(p1.run.status, 'running')

    // Complete milestone 2 -> run completes
    await store.startMilestone(run.id, run.milestones[1].id, 's-m2-a')
    const p2 = await store.completeSessionMilestone('s-m2-a', { reason: '集成通过', evidence: ['test:2'] })
    assert.equal(p2.nextMilestone, null)
    assert.equal(p2.run.status, 'completed')

    // Append milestone 3 to completed run -> reactivates & requests immediate launch
    const added = await store.appendMilestone(run.id, { title: '阶段三：文档', objective: '补齐 README' })
    assert.equal(added.shouldLaunchImmediately, true)
    assert.equal(added.run.status, 'running')
    assert.equal(added.run.milestones.length, 3)

    // Skip milestone 3 -> run completes again
    const skipped = await store.controlRun(run.id, 'skip', { milestoneId: added.milestone.id })
    assert.equal(skipped.run.milestones[2].status, 'skipped')
    assert.equal(skipped.run.status, 'completed')

    // Reload from disk verifies persistence
    await store.flush()
    const reloaded = createAutopilotRuns({ file })
    assert.equal(reloaded.list().length, 1)
    assert.equal(reloaded.get(run.id).milestones.length, 3)
    assert.deepEqual(reloaded.get(run.id).milestones[0].sessionIds, ['s-m1-a', 's-m1-b'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('P3 workflow view: summarizes historical sessions, compactions, todos and groups fork/rotation chains with 0 LLM calls', async () => {
  const histEvents = [
    { type: 'session/title', seq: 1, data: { title: '历史会话一' } },
    userEv(2, '优化旧模块性能'),
    { type: 'request/context', seq: 3, data: { provider: 'xingchiapi', model: 'gpt-6.1-sol', contextWindow: 100000 } },
    { type: 'turn/start', seq: 4, data: { turn: 1 } },
    { type: 'tool/call', seq: 5, data: { turn: 1, name: 'read', arguments: '{}' } },
    { type: 'workspace/changes', seq: 6, data: { turn: 1, files: ['a.js', 'b.js'] } },
    { type: 'compaction/prune', seq: 7, data: { turn: 1, shadowedTokenCount: 2500 } },
    { type: 'compaction/summary', seq: 8, data: { turn: 1, shadowedTokenCount: 18000, summary: [{ type: 'text', text: '已优化缓存层' }] } },
    { type: 'todo/write', seq: 9, data: { todos: [{ content: '跑基准测试', status: 'completed' }] } },
    assistantEv(10, '第一轮已完成并触发压缩', { inputTokens: 15000, cacheReadTokens: 55000, outputTokens: 400 }, 1),
    endEv(11, 1, { kind: 'completed' }),
  ]

  const summary = summarizeSessionEvents(histEvents, { cwd: 'D:\\Legacy\\App' })
  assert.equal(summary.title, '历史会话一')
  assert.equal(summary.totalTurns, 1)
  assert.equal(summary.turns[0].compacted, true)
  assert.equal(summary.turns[0].prunedCount, 1)
  assert.equal(summary.turns[0].changedFilesCount, 2)
  assert.equal(summary.turns[0].contextUsedPercent, 70)
  assert.equal(summary.compactions.length, 1)
  assert.equal(summary.compactions[0].shadowedTokenCount, 18000)
  assert.equal(summary.todos[0].content, '跑基准测试')

  const projects = listWorkflowProjects({
    runs: [{ workspace: 'D:\\Legacy\\App', title: 'App', updatedAt: 200, milestones: [] }],
    sessions: [
      { sessionId: 'h1', cwd: 'd:/legacy/app/', updatedAt: 100 },
      { sessionId: 'h2', cwd: 'D:\\Legacy\\App', updatedAt: 150 },
      { sessionId: 'sub1', cwd: 'D:\\Legacy\\App', origin: 'subagent', updatedAt: 300 },
    ],
  })
  assert.equal(projects.length, 1, 'case/slash variants collapse into one project and subagents are excluded')
  assert.equal(projects[0].sessionCount, 2)
  assert.equal(projects[0].runCount, 1)

  const workflow = await buildProjectWorkflow({
    projectDir: 'D:\\Legacy\\App',
    runs: [],
    supervisionItems: [
      { sessionId: 'h1', workspace: 'D:\\Legacy\\App', phase: 'rotated', rotatedTo: 'h2', updatedAt: 100 },
      { sessionId: 'h2', workspace: 'D:\\Legacy\\App', phase: 'complete', rotatedFrom: 'h1', rotationCount: 1, updatedAt: 150 },
    ],
    supervisionHistory: [
      { id: 'a1', sessionId: 'h1', status: 'rotated', decision: 'rotate', reason: '已压缩', rotatedTo: 'h2', startedAt: 100 },
    ],
    sessionMetas: [
      { sessionId: 'h1', cwd: 'D:\\Legacy\\App', updatedAt: 100 },
      { sessionId: 'h2', cwd: 'D:\\Legacy\\App', updatedAt: 150 },
    ],
    readSessionEvents: async (id) => ({ meta: { id, cwd: 'D:\\Legacy\\App' }, events: id === 'h1' ? histEvents : [userEv(1, '接力继续'), endEv(2, 1)] }),
    decisionsMarkdown: '# Decisions\n- test',
  })
  assert.equal(workflow.summary.sessionCount, 2)
  assert.equal(workflow.summary.totalCompactions, 1)
  assert.equal(workflow.summary.totalRotations, 1)
  assert.equal(workflow.standaloneChains.length, 1, 'rotated sessions h1 -> h2 merge into one visual chain')
  assert.deepEqual(workflow.standaloneChains[0].sessions.map((s) => s.sessionId), ['h1', 'h2'])
  assert.match(workflow.decisionsMarkdown, /Decisions/)
})

test('P3 end-to-end host: multi-milestone autopilot auto-advances across clean sessions, rotates mid-stage, appends stage, and serves workflow API', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cod-p3-e2e-'))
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
  await writeFile(path.join(sdk, 'package.json'), JSON.stringify({ type: 'module', main: 'sdk.mjs' }))
  await writeFile(path.join(sdk, 'sdk.mjs'), `export async function* query({ prompt }) {
    if (prompt.includes('全自动总指挥')) {
      yield { type: 'result', subtype: 'success', structured_output: {
        projectTitle: '多阶段全自动项目',
        summary: '拆成两个独立干净阶段',
        decisionsMade: [{ topic: '架构', choice: '分两阶段交付', rationale: '防止上下文膨胀' }],
        blockers: [],
        plan: [{ step: '阶段一', outcome: '内核就绪' }, { step: '阶段二', outcome: '接口就绪' }],
        milestones: [
          { title: '阶段一：核心内核', objective: '实现核心算法并单测', acceptance: ['A1: 内核单测通过'] },
          { title: '阶段二：接口联调', objective: '接入路由并回归验证', acceptance: ['A2: 路由测试通过'] },
        ],
        acceptance: ['A1', 'A2'],
        risks: [],
        dshPrompt: '综合任务书',
      }, session_id: 'plan-1', total_cost_usd: 0.01 };
      return;
    }
    if (prompt.includes('ROTATE_ME')) {
      yield { type: 'result', subtype: 'success', structured_output: {
        decision: 'rotate',
        reason: '上下文已压缩，换干净会话收尾',
        message: '继续收尾',
        handoff: '阶段二接口已写完，请在新会话里补测并收尾。',
        evidence: ['src/route.js:1'],
        decisionsMade: [],
        goalSatisfied: false,
      }, session_id: 'sup-rot', total_cost_usd: 0.01 };
      return;
    }
    yield { type: 'result', subtype: 'success', structured_output: {
      decision: 'complete',
      reason: '本阶段目标与测试全部验证通过',
      message: '',
      handoff: '',
      evidence: ['npm test passed'],
      decisionsMade: [],
      goalSatisfied: true,
    }, session_id: 'sup-done', total_cost_usd: 0.01 };
  }`)

  const routes = new Map()
  const listeners = new Map()
  const disposers = []
  const createdSessions = []
  const liveSessions = new Map()
  const liveAgents = new Map()
  const sessionEvents = new Map()

  // Seed one pre-existing historical session in the same project!
  liveSessions.set('legacy-session-0', { id: 'legacy-session-0', header: { cwd: workspace } })
  liveAgents.set('legacy-session-0', { id: 'legacy-session-0', status: 'idle' })
  sessionEvents.set('legacy-session-0', [
    { type: 'session/title', seq: 1, data: { title: '早期的手动探索会话' } },
    userEv(2, '早期调研项目需求'),
    assistantEv(3, '调研完成'),
    endEv(4, 1),
  ])

  let seq = 0
  const ctx = {
    logger: { info() {}, warn() {} },
    on(event, fn, options) {
      if (!listeners.has(event)) listeners.set(event, [])
      const item = { fn, options }
      listeners.get(event).push(item)
      return () => { const rows = listeners.get(event); const idx = rows.indexOf(item); if (idx >= 0) rows.splice(idx, 1) }
    },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
    get() { return undefined },
    connection: { fetch: { register(r) { for (const m of r.methods) routes.set(`${m} ${r.path}`, r.fetch); return () => {} } } },
    sessions: { get: (id) => liveSessions.get(id) },
    agents: { get: (id) => liveAgents.get(id) },
    permissionPresets: { set() {}, current: () => 'danger-full-access' },
    approval: { setPolicy() {} },
    userQuestions: { ask: async () => { throw new Error('unexpected') } },
    workspaceRegistry: { create: async (dir, title) => ({ id: 'ws-1', cwd: dir, title }) },
    sessionController: {
      create: async () => {
        seq += 1
        const id = `s-stage-${seq}`
        createdSessions.push(id)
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
        list.push(userEv(list.length + 1, req.content[0].text))
        sessionEvents.set(req.sessionId, list)
        return { accepted: true }
      },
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
    supervision: { enabled: true, engine: 'cli', cooldownMs: 0, keepMonitoring: true, autonomousDecisions: true, autoRotate: true },
  })

  const invoke = async (method, pathname, body) => {
    const url = new URL(pathname, 'http://localhost')
    const res = await routes.get(`${method} /api/claude-on-dsh${url.pathname}`)(new Request(url, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }))
    return { status: res.status, body: await res.json() }
  }
  const finishTurn = (id, assistantText = '本阶段已完成') => {
    const evs = sessionEvents.get(id)
    evs.push(assistantEv(evs.length + 1, assistantText))
    evs.push(endEv(evs.length + 1, 1))
    for (const row of listeners.get('session/event') || []) row.fn({ id, header: { cwd: workspace } }, evs.at(-1))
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

  // 1) Start multi-milestone autopilot -> launches s-stage-1 for Milestone 1
  const started = await invoke('POST', '/jobs', { kind: 'autopilot', projectDir: workspace, goal: '实现多阶段全自动项目' })
  const doneJob = await waitFor(async () => {
    const r = await invoke('GET', `/jobs?id=${encodeURIComponent(started.body.job.id)}`)
    return r.body.job.state === 'done' ? r.body.job : null
  })
  const runId = doneJob.result.run.id
  assert.equal(doneJob.result.run.milestones.length, 2)
  assert.deepEqual(createdSessions, ['s-stage-1'])

  // 2) Finish Milestone 1 -> auto-advances to Milestone 2 in fresh session s-stage-2!
  finishTurn('s-stage-1', '内核已完成并通过单测')
  await waitFor(() => createdSessions.length === 2)
  assert.equal(createdSessions[1], 's-stage-2')
  // Old Milestone 1 row settles cleanly as `complete` even though keepMonitoring=true
  const supAfterM1 = (await invoke('GET', '/supervision')).body
  assert.equal(supAfterM1.items.find((r) => r.sessionId === 's-stage-1').phase, 'complete')

  // 3) Mid-Milestone 2 triggers P2 rotation -> fresh s-stage-3 linked under Milestone 2!
  finishTurn('s-stage-2', 'ROTATE_ME 上下文压缩了')
  await waitFor(() => createdSessions.length === 3)
  assert.equal(createdSessions[2], 's-stage-3')

  // 4) Finish Milestone 2 on s-stage-3 -> Run transitions to completed!
  finishTurn('s-stage-3', '阶段二全部通过')
  await waitFor(async () => {
    const runsRes = (await invoke('GET', `/runs?projectDir=${encodeURIComponent(workspace)}`)).body
    return runsRes.runs[0]?.status === 'completed' ? runsRes.runs[0] : null
  })

  // 5) Append Milestone 3 on completed run -> immediately launches s-stage-4!
  const appended = await invoke('POST', '/runs', {
    action: 'append',
    runId,
    title: '阶段三：发布文档',
    objective: '编写使用说明',
  })
  assert.equal(appended.status, 200)
  assert.equal(createdSessions.length, 4)
  assert.equal(appended.body.dispatched.sessionId, 's-stage-4')

  // 6) Zero-token Workflow API returns BOTH the multi-stage Run AND the historical legacy session!
  const projects = (await invoke('GET', '/workflow/projects')).body.projects
  assert.equal(projects.length, 1)
  const wf = (await invoke('GET', `/workflow?projectDir=${encodeURIComponent(workspace)}`)).body
  assert.equal(wf.runs.length, 1)
  assert.equal(wf.runs[0].milestones.length, 3)
  assert.deepEqual(wf.runs[0].milestones[1].sessionIds, ['s-stage-2', 's-stage-3'])
  assert.equal(wf.standaloneChains.length, 1)
  assert.equal(wf.standaloneChains[0].sessions[0].sessionId, 'legacy-session-0')
  assert.match(wf.decisionsMarkdown, /分两阶段交付/)
})
