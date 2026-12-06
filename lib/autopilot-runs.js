import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { redact } from './acceptance/contract.js'

const MAX_RUNS = 80
const MAX_MILESTONES = 20

const clip = (value, max = 4000) => redact(String(value ?? '').trim()).slice(0, max)

export function normalizeMilestones(items, fallback = {}) {
  const source = Array.isArray(items) ? items : []
  const cleaned = source
    .filter((item) => item && typeof item === 'object')
    .slice(0, MAX_MILESTONES)
    .map((item, index) => {
      const title = clip(item.title || `阶段 ${index + 1}`, 240)
      const objective = clip(item.objective || item.description || item.title || '', 6000)
      const acceptance = Array.isArray(item.acceptance)
        ? item.acceptance.map((entry) => clip(entry, 500)).filter(Boolean).slice(0, 12)
        : []
      return {
        id: `m${index + 1}-${randomUUID().slice(0, 6)}`,
        title,
        objective,
        acceptance,
        status: 'pending',
        sessionIds: [],
        activeSessionId: '',
        startedAt: 0,
        finishedAt: 0,
        completionReason: '',
        evidence: [],
      }
    })
    .filter((item) => item.objective)

  if (cleaned.length > 0) return cleaned
  const fallbackObjective = clip(fallback.objective || fallback.goal || '', 6000)
  if (!fallbackObjective) return []
  return [{
    id: `m1-${randomUUID().slice(0, 6)}`,
    title: clip(fallback.title || '阶段 1：完整实现与验证', 240),
    objective: fallbackObjective,
    acceptance: Array.isArray(fallback.acceptance)
      ? fallback.acceptance.map((entry) => clip(entry, 500)).filter(Boolean).slice(0, 12)
      : [],
    status: 'pending',
    sessionIds: [],
    activeSessionId: '',
    startedAt: 0,
    finishedAt: 0,
    completionReason: '',
    evidence: [],
  }]
}

/**
 * Craft a self-contained handoff brief for one Milestone in a fresh DSH session.
 * Intentionally does NOT start with SUPERVISOR_MARKER so Turn 1 is judged normally.
 */
export function buildMilestoneBrief(run, milestone, { decisionsExcerpt = '' } = {}) {
  const milestones = Array.isArray(run?.milestones) ? run.milestones : []
  const index = milestones.findIndex((item) => item.id === milestone.id)
  const stepNum = index >= 0 ? index + 1 : 1
  const total = milestones.length || 1
  const completed = milestones.filter((item) => item.status === 'completed')
  const roadmap = milestones.map((item, idx) => {
    const tag = item.id === milestone.id
      ? '【当前执行】'
      : item.status === 'completed'
        ? '【已完成】'
        : item.status === 'skipped'
          ? '【已跳过】'
          : '【后续待做】'
    return `${idx + 1}. ${tag} ${item.title}`
  }).join('\n')

  const sections = [
    `# 项目阶段任务：${run.title || '项目'}（第 ${stepNum}/${total} 阶段：${milestone.title}）`,
    total > 1
      ? '> 本任务由 Claude on DSH 多阶段全自动编排器派发到全新干净会话。请专注完成并验证**当前阶段**；验收通过后系统会自动新开干净会话进入下一阶段，无需在当前会话提前做后续阶段。'
      : '> 本任务由 Claude on DSH 全自动编排器派发。请直接开始执行并完成实测验证；仅遇到外部凭据、付费或不可逆高风险操作才停下来询问。',
    run.goal ? `## 总体项目目标\n${clip(run.goal, 4000)}` : '',
    total > 1 ? `## 阶段总览\n${roadmap}` : '',
    completed.length
      ? `## 前置已完成阶段摘要\n${completed.map((item) => {
          const ev = Array.isArray(item.evidence) && item.evidence.length
            ? `（证据：${item.evidence.slice(0, 3).join('；')}）`
            : ''
          return `- **${item.title}**：${item.completionReason || '已验收通过'}${ev}`
        }).join('\n')}`
      : '',
    decisionsExcerpt
      ? `## 已记录的自主工程决策（摘录）\n${clip(decisionsExcerpt, 2000)}`
      : '',
    `## 本阶段目标（必须完成）\n${milestone.objective}`,
    Array.isArray(milestone.acceptance) && milestone.acceptance.length
      ? `## 本阶段验收标准\n${milestone.acceptance.map((item, idx) => `${idx + 1}. ${item}`).join('\n')}`
      : '',
    '请先核对当前工作区文件与 git 状态，再直接完成本阶段目标；完成后务必实际运行测试/构建/检查命令并给出真实输出证据。',
  ]
  return sections.filter(Boolean).join('\n\n')
}

export function createAutopilotRuns({ file, now = Date.now, logger = () => {} } = {}) {
  const runs = new Map()
  let writes = Promise.resolve()
  let diskError = ''

  try {
    const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    if (raw && raw.version === 1 && Array.isArray(raw.runs)) {
      for (const item of raw.runs) {
        if (item && typeof item.id === 'string' && Array.isArray(item.milestones)) {
          runs.set(item.id, item)
        }
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') diskError = redact(String(error.message || error))
  }

  function trim() {
    if (runs.size <= MAX_RUNS) return
    const removable = [...runs.values()]
      .filter((run) => run.status === 'completed' || run.status === 'blocked')
      .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
    while (runs.size > MAX_RUNS && removable.length) {
      runs.delete(removable.shift().id)
    }
  }

  function persist() {
    if (!file || diskError) return Promise.resolve()
    trim()
    const payload = JSON.stringify(
      { version: 1, runs: [...runs.values()] },
      (_key, value) => (typeof value === 'string' ? redact(value) : value),
      2,
    ) + '\n'
    const task = writes.then(async () => {
      await mkdir(path.dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 })
        await rename(tmp, file)
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {})
        throw error
      }
    })
    writes = task.catch((error) => {
      diskError = `多阶段任务状态无法保存：${redact(String(error.message || error))}`
      logger(`[claude-on-dsh:runs] ${diskError}`)
    })
    return task
  }

  const clone = (run) => (run ? JSON.parse(JSON.stringify(run)) : null)

  function findBySession(sessionId) {
    if (!sessionId) return null
    for (const run of runs.values()) {
      const milestone = run.milestones.find((item) => item.activeSessionId === sessionId || item.sessionIds?.includes(sessionId))
      if (milestone) return { run, milestone }
    }
    return null
  }

  async function createRun({ title, workspace, agentPreset = '', goal = '', summary = '', milestones = [] }) {
    const normalized = normalizeMilestones(milestones, { title, goal, objective: goal })
    if (!normalized.length) throw new Error('至少需要一个可执行阶段')
    const ts = now()
    const run = {
      id: `run-${randomUUID().slice(0, 12)}`,
      title: clip(title || path.basename(workspace || 'project'), 200),
      workspace: String(workspace || '').trim(),
      agentPreset: String(agentPreset || '').trim(),
      goal: clip(goal, 8000),
      summary: clip(summary, 2000),
      status: 'running',
      currentMilestoneIndex: 0,
      milestones: normalized,
      createdAt: ts,
      updatedAt: ts,
      finishedAt: 0,
    }
    runs.set(run.id, run)
    await persist()
    return clone(run)
  }

  async function startMilestone(runId, milestoneId, sessionId) {
    const run = runs.get(runId)
    if (!run) throw new Error('找不到对应的多阶段任务')
    const index = run.milestones.findIndex((item) => item.id === milestoneId)
    if (index < 0) throw new Error('找不到对应的阶段')
    const milestone = run.milestones[index]
    milestone.status = 'running'
    milestone.activeSessionId = sessionId
    if (!Array.isArray(milestone.sessionIds)) milestone.sessionIds = []
    if (sessionId && !milestone.sessionIds.includes(sessionId)) milestone.sessionIds.push(sessionId)
    if (!milestone.startedAt) milestone.startedAt = now()
    run.currentMilestoneIndex = index
    run.status = 'running'
    run.updatedAt = now()
    await persist()
    return { run: clone(run), milestone: clone(milestone) }
  }

  async function recordRotation(fromSessionId, toSessionId) {
    if (!fromSessionId || !toSessionId) return null
    const match = findBySession(fromSessionId)
    if (!match) return null
    const { run, milestone } = match
    if (!Array.isArray(milestone.sessionIds)) milestone.sessionIds = []
    if (!milestone.sessionIds.includes(toSessionId)) milestone.sessionIds.push(toSessionId)
    milestone.activeSessionId = toSessionId
    run.updatedAt = now()
    await persist()
    return { run: clone(run), milestone: clone(milestone) }
  }

  async function completeSessionMilestone(sessionId, { reason = '', evidence = [] } = {}) {
    if (!sessionId) return null
    const match = findBySession(sessionId)
    if (!match) return null
    const { run, milestone } = match
    if (milestone.status !== 'running' || milestone.activeSessionId !== sessionId) return null
    const ts = now()
    milestone.status = 'completed'
    milestone.finishedAt = ts
    milestone.completionReason = clip(reason, 1200)
    milestone.evidence = Array.isArray(evidence) ? evidence.map((e) => clip(e, 400)).filter(Boolean).slice(0, 8) : []
    run.updatedAt = ts

    const nextIndex = run.milestones.findIndex((item) => item.status === 'pending')
    const nextMilestone = nextIndex >= 0 ? run.milestones[nextIndex] : null
    if (!nextMilestone) {
      run.status = 'completed'
      run.finishedAt = ts
    }
    await persist()
    return {
      run: clone(run),
      completedMilestone: clone(milestone),
      nextMilestone: run.status === 'running' ? clone(nextMilestone) : null,
    }
  }

  async function appendMilestone(runId, { title = '', objective = '', acceptance = [] } = {}) {
    const run = runs.get(runId)
    if (!run) throw new Error('找不到对应的多阶段任务')
    if (run.milestones.length >= MAX_MILESTONES) throw new Error(`单个任务最多支持 ${MAX_MILESTONES} 个阶段`)
    const cleanObjective = clip(objective, 6000)
    if (!cleanObjective) throw new Error('请填写新增阶段的目标')
    const nextNum = run.milestones.length + 1
    const milestone = {
      id: `m${nextNum}-${randomUUID().slice(0, 6)}`,
      title: clip(title || `阶段 ${nextNum}`, 240),
      objective: cleanObjective,
      acceptance: Array.isArray(acceptance) ? acceptance.map((e) => clip(e, 500)).filter(Boolean).slice(0, 12) : [],
      status: 'pending',
      sessionIds: [],
      activeSessionId: '',
      startedAt: 0,
      finishedAt: 0,
      completionReason: '',
      evidence: [],
    }
    run.milestones.push(milestone)
    const wasCompleted = run.status === 'completed'
    const hasRunning = run.milestones.some((item) => item.status === 'running')
    if (wasCompleted) {
      run.status = 'running'
      run.finishedAt = 0
    }
    run.updatedAt = now()
    await persist()
    return {
      run: clone(run),
      milestone: clone(milestone),
      shouldLaunchImmediately: run.status === 'running' && !hasRunning,
    }
  }

  async function controlRun(runId, action, { milestoneId = '' } = {}) {
    const run = runs.get(runId)
    if (!run) throw new Error('找不到对应的多阶段任务')
    const ts = now()
    if (action === 'delete') {
      runs.delete(runId)
      await persist()
      return { deleted: true, runId }
    }
    if (action === 'pause') {
      run.status = 'paused'
      run.updatedAt = ts
      const runningMs = run.milestones.find((item) => item.status === 'running')
      await persist()
      return { run: clone(run), activeSessionId: runningMs?.activeSessionId || '' }
    }
    if (action === 'resume') {
      run.status = 'running'
      run.finishedAt = 0
      run.updatedAt = ts
      const runningMs = run.milestones.find((item) => item.status === 'running')
      const nextPending = !runningMs ? run.milestones.find((item) => item.status === 'pending') : null
      if (!runningMs && !nextPending) run.status = 'completed'
      await persist()
      return {
        run: clone(run),
        activeSessionId: runningMs?.activeSessionId || '',
        nextPendingMilestone: clone(nextPending),
      }
    }
    if (action === 'skip') {
      const target = milestoneId
        ? run.milestones.find((item) => item.id === milestoneId)
        : (run.milestones.find((item) => item.status === 'running') || run.milestones.find((item) => item.status === 'pending'))
      if (!target) throw new Error('没有可跳过的阶段')
      if (target.status === 'completed' || target.status === 'skipped') throw new Error('该阶段已经结束')
      const skippedSessionId = target.status === 'running' ? target.activeSessionId : ''
      target.status = 'skipped'
      target.finishedAt = ts
      const hasRunning = run.milestones.some((item) => item.status === 'running')
      const nextPending = !hasRunning ? run.milestones.find((item) => item.status === 'pending') : null
      if (!hasRunning && !nextPending) {
        run.status = 'completed'
        run.finishedAt = ts
      }
      run.updatedAt = ts
      await persist()
      return {
        run: clone(run),
        skippedSessionId,
        nextPendingMilestone: run.status === 'running' ? clone(nextPending) : null,
      }
    }
    throw new Error('无效的多阶段任务操作')
  }

  function list({ workspace = '' } = {}) {
    const filter = String(workspace || '').trim().toLowerCase()
    return [...runs.values()]
      .filter((run) => !filter || String(run.workspace || '').trim().toLowerCase() === filter)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map(clone)
  }

  return {
    createRun,
    startMilestone,
    recordRotation,
    completeSessionMilestone,
    appendMilestone,
    controlRun,
    findBySession: (id) => {
      const match = findBySession(id)
      return match ? { run: clone(match.run), milestone: clone(match.milestone) } : null
    },
    get: (id) => clone(runs.get(id)),
    list,
    error: () => diskError,
    flush: async () => { await writes },
  }
}
