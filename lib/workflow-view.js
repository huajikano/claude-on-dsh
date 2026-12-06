import path from 'node:path'
import { eventText } from './acceptance/facts.js'
import { extractContextHealth, goalFromEvents } from './supervision-policy.js'

const MAX_SESSIONS_PER_PROJECT = 16
const MAX_TURNS_PER_SESSION = 25

function normDir(value) {
  return String(value || '').trim().replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase()
}

function clip(value, max = 240) {
  const str = String(value ?? '').replace(/\s+/g, ' ').trim()
  return str.length > max ? `${str.slice(0, max - 1)}…` : str
}

function positive(value) {
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? num : 0
}

/**
 * Pure, zero-token projection of a single DSH session's event stream into a
 * compact timeline suitable for visualizing both P3 Runs and historical sessions.
 */
export function summarizeSessionEvents(events = [], meta = {}) {
  const source = Array.isArray(events) ? events : []
  let title = typeof meta.title === 'string' ? meta.title.trim() : ''
  let contextWindow = 0
  let lastStopReason = ''
  const compactions = []
  const goals = []
  let todos = []
  const turns = []

  let currentTurn = null
  const ensureTurn = (num) => {
    if (!currentTurn || (Number.isFinite(num) && currentTurn.turn !== num)) {
      currentTurn = {
        turn: Number.isFinite(num) ? num : turns.length + 1,
        stopReason: 'running',
        interrupted: false,
        toolCalls: 0,
        contextUsedPercent: 0,
        compacted: false,
        prunedCount: 0,
        changedFilesCount: 0,
        assistantSnippet: '',
      }
      turns.push(currentTurn)
    }
    return currentTurn
  }

  for (const event of source) {
    if (!event || typeof event !== 'object') continue
    const data = event.data && typeof event.data === 'object' ? event.data : {}
    if (event.type === 'session/title') {
      const nextTitle = clip(data.title || eventText(data), 120)
      if (nextTitle) title = nextTitle
    } else if (event.type === 'request/context') {
      const win = positive(data.contextWindow)
      if (win) contextWindow = win
    } else if (event.type === 'turn/start') {
      ensureTurn(Number.isFinite(data.turn) ? data.turn : turns.length + 1)
    } else if (event.type === 'tool/call') {
      ensureTurn(data.turn).toolCalls += 1
    } else if (event.type === 'workspace/changes') {
      const files = Array.isArray(data.files) ? data.files.length : Array.isArray(data.changes) ? data.changes.length : 1
      ensureTurn(data.turn).changedFilesCount += files
    } else if (event.type === 'compaction/prune') {
      ensureTurn(data.turn).prunedCount += 1
    } else if (event.type === 'compaction/summary') {
      const t = ensureTurn(data.turn)
      t.compacted = true
      compactions.push({
        turn: Number.isFinite(data.turn) ? data.turn : t.turn,
        shadowedTokenCount: positive(data.shadowedTokenCount),
        summary: clip(eventText(data.summary || data), 400),
      })
    } else if (event.type === 'compaction/end') {
      ensureTurn(data.turn).compacted = true
    } else if (event.type === 'assistant/message') {
      const t = ensureTurn(data.turn)
      const usage = data.usage || data.message?.usage
      if (usage && typeof usage === 'object' && contextWindow > 0) {
        const used = positive(usage.inputTokens) + positive(usage.cacheReadTokens)
        if (used > 0) t.contextUsedPercent = Math.round((used / contextWindow) * 1000) / 10
      }
      const snippet = clip(eventText(data), 180)
      if (snippet) t.assistantSnippet = snippet
    } else if (event.type === 'turn/end') {
      const t = ensureTurn(data.turn)
      const kind = typeof data.reason === 'object' ? data.reason?.kind : data.reason
      const detail = data.reason && typeof data.reason === 'object' ? (data.reason.message || data.reason.code || '') : ''
      const stopReason = String(kind || data.status || 'completed') + (detail ? `: ${clip(detail, 120)}` : '')
      t.stopReason = stopReason
      t.interrupted = /cancel|interrupt|stop|abort|limit|quota|budget|timeout|error|fail|截|超限|中断/i.test(stopReason)
      lastStopReason = stopReason
      currentTurn = null
    } else if (event.type === 'todo/write') {
      const items = Array.isArray(data.todos) ? data.todos : Array.isArray(data.items) ? data.items : []
      if (items.length) {
        todos = items.slice(0, 15).map((item) => ({
          content: clip(item?.content || item?.text || item?.title || '', 160),
          status: String(item?.status || 'pending'),
        })).filter((item) => item.content)
      }
    } else if (event.type === 'goal/change') {
      const g = data.goal && typeof data.goal === 'object' ? data.goal : {}
      goals.push({
        operation: String(data.operation || ''),
        phase: String(g.phase || ''),
        objective: clip(g.objective || '', 160),
      })
    }
  }

  const goal = clip(goalFromEvents(source), 260)
  const health = extractContextHealth(source, lastStopReason)
  const trimmedTurns = turns.length > MAX_TURNS_PER_SESSION ? turns.slice(-MAX_TURNS_PER_SESSION) : turns

  // Split turns into human-readable execution segments separated by compaction
  // milestones so even a single long historical session renders as a clear
  // multi-module vertical workflow (Work -> Memory Compaction -> Work -> ...).
  const compByTurn = new Map()
  for (const c of compactions) compByTurn.set(c.turn, c)
  const segments = []
  let bucket = null
  const flushBucket = (comp = null) => {
    if (!bucket) return
    if (comp) bucket.compactionAfter = comp
    segments.push(bucket)
    bucket = null
  }
  for (const t of turns) {
    if (!bucket) {
      bucket = {
        index: segments.length + 1,
        fromTurn: t.turn,
        toTurn: t.turn,
        turnCount: 0,
        toolCalls: 0,
        changedFilesCount: 0,
        interruptedCount: 0,
        peakContextPercent: 0,
        lastSnippet: '',
        compactionAfter: null,
      }
    }
    bucket.toTurn = t.turn
    bucket.turnCount += 1
    bucket.toolCalls += t.toolCalls || 0
    bucket.changedFilesCount += t.changedFilesCount || 0
    if (t.interrupted) bucket.interruptedCount += 1
    if ((t.contextUsedPercent || 0) > bucket.peakContextPercent) bucket.peakContextPercent = t.contextUsedPercent
    if (t.assistantSnippet) bucket.lastSnippet = t.assistantSnippet
    if (t.compacted) {
      flushBucket(compByTurn.get(t.turn) || { turn: t.turn, shadowedTokenCount: 0, summary: '系统自动整理了较早的对话记忆以释放空间。' })
    }
  }
  flushBucket(null)

  return {
    title: title || clip(goal, 80),
    goal,
    parentSessionId: String(meta.forkedFrom || meta.parentSessionId || '').trim(),
    createdAt: Number(meta.createdAt || 0) || 0,
    updatedAt: Number(meta.updatedAt || meta.createdAt || 0) || 0,
    totalTurns: turns.length,
    turnsTruncated: turns.length > MAX_TURNS_PER_SESSION,
    turns: trimmedTurns,
    segments: segments.slice(-12),
    compactions: compactions.slice(-10),
    todos,
    goals: goals.slice(-8),
    contextHealth: {
      provider: health.provider,
      model: health.model,
      contextWindow: health.contextWindow,
      contextUsedTokens: health.contextUsedTokens,
      contextUsedPercent: health.contextUsedPercent,
      compactionCount: health.compactionCount,
      pruneCount: health.pruneCount,
      requestCount: health.requestCount,
      requestLimitHit: health.requestLimitHit,
      shouldRotate: health.shouldRotate,
    },
  }
}

export function listWorkflowProjects({ runs = [], supervisionItems = [], history = [], sessions = [] } = {}) {
  const byKey = new Map()
  const touch = (dir, { title = '', at = 0, run = false, sessionId = '' } = {}) => {
    const raw = String(dir || '').trim()
    const key = normDir(raw)
    if (!key) return
    if (!byKey.has(key)) {
      byKey.set(key, {
        projectDir: raw,
        title: title || path.basename(raw) || raw,
        runCount: 0,
        sessionIds: new Set(),
        lastActiveAt: 0,
      })
    }
    const row = byKey.get(key)
    if (title && (!row.title || row.title === path.basename(raw))) row.title = title
    if (at > row.lastActiveAt) row.lastActiveAt = at
    if (run) row.runCount += 1
    if (sessionId) row.sessionIds.add(sessionId)
  }

  for (const run of Array.isArray(runs) ? runs : []) {
    touch(run.workspace, { title: run.title, at: Number(run.updatedAt || run.createdAt || 0), run: true })
    for (const ms of Array.isArray(run.milestones) ? run.milestones : []) {
      for (const sid of Array.isArray(ms.sessionIds) ? ms.sessionIds : []) {
        touch(run.workspace, { sessionId: sid })
      }
    }
  }
  for (const item of Array.isArray(supervisionItems) ? supervisionItems : []) {
    touch(item.workspace, { at: Number(item.updatedAt || 0), sessionId: item.sessionId })
  }
  for (const item of Array.isArray(history) ? history : []) {
    touch(item.projectDir, { title: item.title, at: Number(item.at || 0), sessionId: item.sessionId })
  }
  for (const item of Array.isArray(sessions) ? sessions : []) {
    if (item?.origin === 'subagent' || item?.isSubagent) continue
    touch(item.cwd, { at: Number(item.updatedAt || item.createdAt || 0), sessionId: item.sessionId })
  }

  return [...byKey.values()]
    .map(({ sessionIds, ...rest }) => ({ ...rest, sessionCount: sessionIds.size }))
    .sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0))
}

function buildChains(nodes) {
  const byId = new Map(nodes.map((node) => [node.sessionId, node]))
  const children = new Map()
  const roots = []

  for (const node of nodes) {
    const parentId = node.rotatedFrom && byId.has(node.rotatedFrom)
      ? node.rotatedFrom
      : (node.parentSessionId && byId.has(node.parentSessionId) ? node.parentSessionId : '')
    if (parentId && parentId !== node.sessionId) {
      if (!children.has(parentId)) children.set(parentId, [])
      children.get(parentId).push(node)
    } else {
      roots.push(node)
    }
  }

  const visited = new Set()
  const chains = []
  const walk = (node, list) => {
    if (visited.has(node.sessionId)) return
    visited.add(node.sessionId)
    list.push(node)
    const nexts = (children.get(node.sessionId) || []).slice().sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
    for (const child of nexts) walk(child, list)
  }

  roots.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  for (const root of roots) {
    const list = []
    walk(root, list)
    if (list.length) {
      chains.push({
        id: root.chainId || root.sessionId,
        title: root.title || root.goal || root.sessionId,
        updatedAt: Math.max(...list.map((n) => n.updatedAt || 0)),
        sessions: list,
      })
    }
  }
  for (const node of nodes) {
    if (!visited.has(node.sessionId)) {
      const list = []
      walk(node, list)
      if (list.length) {
        chains.push({
          id: node.chainId || node.sessionId,
          title: node.title || node.goal || node.sessionId,
          updatedAt: Math.max(...list.map((n) => n.updatedAt || 0)),
          sessions: list,
        })
      }
    }
  }
  return chains.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
}

/**
 * Lazy on-demand project workflow timeline builder.
 * Strictly read-only, 0 LLM tokens, bounded to the latest sessions for fast rendering.
 */
export async function buildProjectWorkflow({
  projectDir,
  runs = [],
  supervisionItems = [],
  supervisionHistory = [],
  sessionMetas = [],
  readSessionEvents,
  decisionsMarkdown = '',
} = {}) {
  const key = normDir(projectDir)
  const matchingRuns = (Array.isArray(runs) ? runs : []).filter((run) => normDir(run.workspace) === key)
  const supById = new Map()
  for (const item of Array.isArray(supervisionItems) ? supervisionItems : []) {
    if (normDir(item.workspace) === key) supById.set(item.sessionId, item)
  }
  const metaById = new Map()
  for (const item of Array.isArray(sessionMetas) ? sessionMetas : []) {
    if (!item?.sessionId || item.origin === 'subagent' || item.isSubagent) continue
    if (normDir(item.cwd) === key) {
      metaById.set(item.sessionId, {
        ...item,
        title: String(item.projections?.values?.title || item.title || '').trim(),
      })
    }
  }

  const runSessionIds = new Set()
  for (const run of matchingRuns) {
    for (const ms of Array.isArray(run.milestones) ? run.milestones : []) {
      for (const sid of Array.isArray(ms.sessionIds) ? ms.sessionIds : []) runSessionIds.add(sid)
    }
  }

  const candidateIds = new Map()
  const addCandidate = (id, updatedAt = 0, priority = 0) => {
    if (!id) return
    const prev = candidateIds.get(id)
    if (!prev || priority > prev.priority || updatedAt > prev.updatedAt) {
      candidateIds.set(id, { id, updatedAt: Math.max(prev?.updatedAt || 0, updatedAt), priority: Math.max(prev?.priority || 0, priority) })
    }
  }
  for (const id of runSessionIds) addCandidate(id, metaById.get(id)?.updatedAt || supById.get(id)?.updatedAt || 0, 2)
  for (const [id, row] of supById) addCandidate(id, row.updatedAt || 0, 1)
  for (const [id, meta] of metaById) addCandidate(id, meta.updatedAt || meta.createdAt || 0, 0)

  const selectedIds = [...candidateIds.values()]
    .sort((a, b) => (b.priority - a.priority) || (b.updatedAt - a.updatedAt))
    .slice(0, MAX_SESSIONS_PER_PROJECT)
    .map((entry) => entry.id)

  const historyBySession = new Map()
  for (const entry of Array.isArray(supervisionHistory) ? supervisionHistory : []) {
    if (!entry?.sessionId) continue
    if (!historyBySession.has(entry.sessionId)) historyBySession.set(entry.sessionId, [])
    historyBySession.get(entry.sessionId).push({
      id: entry.id,
      status: entry.status,
      decision: entry.decision || '',
      reason: clip(entry.reason || entry.note || entry.error || '', 260),
      rotatedTo: entry.rotatedTo || '',
      decisionsMade: Array.isArray(entry.decisionsMade) ? entry.decisionsMade.slice(0, 6) : [],
      startedAt: entry.startedAt || 0,
    })
  }

  const nodeMap = new Map()
  for (const sessionId of selectedIds) {
    const sup = supById.get(sessionId) || null
    const meta = metaById.get(sessionId) || {}
    let inspected = null
    if (typeof readSessionEvents === 'function') {
      try { inspected = await readSessionEvents(sessionId) } catch { inspected = null }
    }
    const events = Array.isArray(inspected?.events) ? inspected.events : []
    const mergedMeta = { ...meta, ...(inspected?.meta || {}) }
    const summary = summarizeSessionEvents(events, mergedMeta)
    const auditEvents = (historyBySession.get(sessionId) || []).slice(-12)
    nodeMap.set(sessionId, {
      sessionId,
      title: summary.title || meta.title || sup?.objective?.slice(0, 80) || sessionId,
      goal: summary.goal || clip(sup?.objective || '', 260),
      parentSessionId: summary.parentSessionId || String(meta.parentSessionId || ''),
      rotatedFrom: sup?.rotatedFrom || '',
      rotatedTo: sup?.rotatedTo || '',
      rotationCount: sup?.rotationCount || 0,
      chainId: sup?.chainId || '',
      supervisionPhase: sup?.phase || '',
      supervisionNote: sup?.note || sup?.error || '',
      updatedAt: Math.max(summary.updatedAt, Number(meta.updatedAt || 0), Number(sup?.updatedAt || 0)),
      totalTurns: summary.totalTurns,
      turnsTruncated: summary.turnsTruncated,
      turns: summary.turns,
      segments: summary.segments,
      compactions: summary.compactions,
      todos: summary.todos,
      goals: summary.goals,
      contextHealth: summary.contextHealth.contextWindow || summary.contextHealth.requestCount || summary.contextHealth.compactionCount
        ? summary.contextHealth
        : (sup?.contextHealth || summary.contextHealth),
      supervisionEvents: auditEvents,
    })
  }

  const enrichedRuns = matchingRuns.map((run) => ({
    ...run,
    milestones: (run.milestones || []).map((ms) => ({
      ...ms,
      sessions: (ms.sessionIds || []).map((sid) => nodeMap.get(sid) || {
        sessionId: sid,
        title: sid,
        goal: '',
        totalTurns: 0,
        turns: [],
        compactions: [],
        todos: [],
        supervisionEvents: historyBySession.get(sid) || [],
        contextHealth: { contextUsedPercent: 0, compactionCount: 0, requestCount: 0 },
      }),
    })),
  }))

  const standaloneNodes = [...nodeMap.values()].filter((node) => !runSessionIds.has(node.sessionId))
  const standaloneChains = buildChains(standaloneNodes)

  const allNodes = [...nodeMap.values()]
  const totalTurns = allNodes.reduce((sum, n) => sum + (n.totalTurns || 0), 0)
  const totalCompactions = allNodes.reduce((sum, n) => sum + (n.contextHealth?.compactionCount || 0), 0)
  const totalRotations = allNodes.filter((n) => Boolean(n.rotatedTo)).length
  const decisionsCount = allNodes.reduce((sum, n) => sum + (n.supervisionEvents || []).reduce((s, e) => s + (e.decisionsMade?.length || 0), 0), 0)

  return {
    projectDir: String(projectDir || '').trim(),
    generatedAt: Date.now(),
    summary: {
      runCount: enrichedRuns.length,
      sessionCount: allNodes.length,
      totalTurns,
      totalCompactions,
      totalRotations,
      decisionsCount,
    },
    runs: enrichedRuns,
    standaloneChains,
    decisionsMarkdown: String(decisionsMarkdown || '').slice(-30_000),
  }
}
