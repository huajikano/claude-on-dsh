import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { attachSupervision } from '../../lib/supervision.js'
import { buildSupervisionPrompt, compactSupervisionSnapshot, migrateWorkflowSettings, ownMessage, supervisionMessage, supervisionSettings, turnSnapshot, validateSupervisionDecision, workflowGates, SUPERVISOR_MARKER, SUPERVISION_PROMPT_MAX_CHARS } from '../../lib/supervision-policy.js'

const decision = (kind = 'continue') => ({ decision: kind, reason: 'src/app.js 与目标比较', message: '继续补齐剩余目标', evidence: ['src/app.js:1-20'], goalSatisfied: kind === 'complete' })
const events = (turn = 1, reason = 'completed', final = '尚未完成，需要继续') => [
  { type: 'user/message', seq: 1, data: { content: '完成项目：实现登录并验证手机端' } },
  { type: 'tool/result', seq: turn * 4, data: { result: `changed-${turn}` } },
  { type: 'assistant/message', seq: turn * 4 + 1, data: { content: final } },
  { type: 'turn/end', seq: turn * 4 + 2, data: { turn, reason: { kind: reason } } },
]
async function harness(fn, opts = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cod-supervision-'))
  const file = path.join(dir, 'state.json')
  const listeners = new Map()
  const records = { sends: [], resumes: [], reviews: [], current: events(), busy: false, meta: { cwd: dir } }
  let settings = { enabled: true, cooldownMs: 0, retryBaseMs: 1000, maxRetries: 0, ...opts.settings }
  if (opts.initial) await writeFile(file, JSON.stringify({ version: 1, sessions: opts.initial }))
  const ctx = {
    on(type, cb, options) { records.registrations ||= []; records.registrations.push({ type, options }); if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(cb); return () => listeners.get(type).delete(cb) },
    effect() {}, agents: { get: () => opts.agent || { id: 's1' } },
  }
  const create = () => attachSupervision({
    ctx, file, getSettings: () => settings, settleMs: 1,
    inspect: async () => {
      if (records.inspectError) throw new Error(records.inspectError)
      return { meta: records.meta, events: records.current, goal: records.goal }
    },
    isBusy: () => records.busy,
    overBudget: async () => Boolean(opts.overBudget),
    review: async (snapshot, request) => { records.reviews.push({ snapshot, request }); return opts.review ? opts.review(snapshot, records, request) : decision() },
    send: async (id, message, requestId) => { records.sends.push({ id, message, requestId }); if (opts.sendError) throw new Error('admission timeout') },
    resumeGoal: async () => { records.resumes.push(true); return opts.resumeGoal === true },
  })
  const monitor = create()
  try { await fn({ monitor, records, file, create, ctx, listeners, setSettings: (value) => { settings = { ...settings, ...value } } }) }
  finally { monitor.dispose(); await monitor.flush(); await rm(dir, { recursive: true, force: true }) }
}

test('sleep mode forces enabled CLI supervision', () => {
  const cfg = supervisionSettings({ sleepMode: true, enabled: false, engine: 'desktop' })
  assert.equal(cfg.sleepMode, true)
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.engine, 'cli')
  assert.equal(supervisionSettings({ enabled: false, engine: 'desktop' }).engine, 'desktop')
})

test('supervision model packet stays within a bounded size', () => {
  const long = 'x'.repeat(20_000)
  const snapshot = {
    sessionId: 's1', turnKey: 's1:1', workspace: 'D:/project', goal: long,
    requirements: Array.from({ length: 30 }, () => long),
    finalText: long, dialogue: Array.from({ length: 12 }, () => ({ role: 'assistant', text: long })),
    calls: Array.from({ length: 24 }, (_, index) => ({ seq: index, type: 'tool/result', data: { message: { content: long } } })),
  }
  const compact = compactSupervisionSnapshot(snapshot, { commands: [], changedFiles: [], git: {} })
  const prompt = buildSupervisionPrompt(snapshot, { commands: [], changedFiles: [], git: {} })
  assert.equal(compact.truncated, true)
  assert.ok(prompt.length <= SUPERVISION_PROMPT_MAX_CHARS + 2_000)
})

test('different sessions can be reviewed concurrently', async () => {
  let active = 0
  let peak = 0
  await harness(async ({ monitor, records }) => {
    await Promise.all([monitor.check('s1'), monitor.check('s2')])
    assert.equal(records.reviews.length, 2)
    assert.equal(peak, 2)
  }, { review: async () => {
    active += 1
    peak = Math.max(peak, active)
    await delay(25)
    active -= 1
    return decision('wait')
  } })
})
test('a continuation message is just the next step, and still recognised as ours', () => {
  const bare = supervisionMessage({ decision: 'continue', reason: '目标未完成', message: '', evidence: [] })
  assert.equal(bare, `${SUPERVISOR_MARKER} 继续`, 'no reason paragraph, just 继续')
  assert.equal(ownMessage({ content: [{ type: 'text', text: bare }] }), true,
    'the marker keeps it from being mistaken for a user message')
  const specific = supervisionMessage({ decision: 'continue', reason: 'x', message: '补齐手机端布局', evidence: [] })
  assert.equal(specific, `${SUPERVISOR_MARKER} 补齐手机端布局`)
  assert.equal(ownMessage({ content: [{ type: 'text', text: '继续' }] }), false,
    'a bare 继续 typed by the user is still a user message')
})

test('old defaults migrate to disabled acceptance and global monitoring', () => {
  const cfg = migrateWorkflowSettings({ autoPrompt: true, manualAcceptance: true, autoAcceptance: true })
  assert.equal(cfg.autoPrompt, false); assert.equal(cfg.manualAcceptance, false); assert.equal(cfg.autoAcceptance, false)
  assert.equal(cfg.supervision.enabled, true)
  assert.equal(migrateWorkflowSettings({ workflowVersion: 2, autoPrompt: true }).autoPrompt, true)
  assert.equal(migrateWorkflowSettings({ workflowVersion: 2, manualAcceptance: true }).manualAcceptance, true)
  assert.equal(migrateWorkflowSettings({}, { manualAcceptance: true }).manualAcceptance, true)
})
test('an own continue message cannot replace the original goal', () => {
  const list = [...events(), { type: 'user/message', seq: 8, data: { content: `${SUPERVISOR_MARKER}\n继续` } }]
  const snapshot = turnSnapshot('s1', { meta: {}, events: list })
  assert.match(snapshot.goal, /实现登录/); assert.equal(snapshot.subsequentUser, false)
})
test('missing evidence cannot produce the completed action', () => {
  assert.equal(validateSupervisionDecision({ ...decision('complete'), evidence: [] }).decision, 'wait')
  assert.throws(() => validateSupervisionDecision({ decision: 'pass' }))
})
test('workflow gates read tool calls, not the assistant claiming it', () => {
  const calls = [
    { type: 'tool/call', data: { name: 'skill', arguments: '{"name":"superpowers"}' } },
    { type: 'tool/call', data: { name: 'todo_write', arguments: '{"todos":[]}' } },
    { type: 'tool/call', data: { name: 'write', arguments: '{"file_path":"src/app.ts","content":"x"}' } },
    { type: 'tool/call', data: { name: 'pwsh', arguments: '{"command":"npm test"}' } },
  ]
  // Only the statement that ran the check is kept, not the whole setup block.
  assert.deepEqual(workflowGates(calls), { skill: 'superpowers', planned: true, verification: 'npm test', codeChanges: 1 })
  // A read-only command is not verification, and a doc edit is not a code change.
  assert.deepEqual(workflowGates([
    { type: 'tool/call', data: { name: 'pwsh', arguments: '{"command":"Get-ChildItem"}' } },
    { type: 'tool/call', data: { name: 'write', arguments: '{"file_path":"README.md","content":"x"}' } },
  ]), { skill: '', planned: false, verification: '', codeChanges: 0 })
})
test('a completion that changed code without any verification is held', () => {
  const gates = { skill: 'superpowers', planned: true, verification: '', codeChanges: 3 }
  const held = validateSupervisionDecision({ ...decision('complete'), evidence: ['改了三个文件'] }, gates)
  assert.equal(held.decision, 'wait')
  assert.equal(held.goalSatisfied, false)
  assert.match(held.reason, /没有测试\/构建\/lint 命令/)
  // With verification in the log the same judgement stands.
  assert.equal(validateSupervisionDecision({ ...decision('complete'), evidence: ['跑了 npm test'] },
    { ...gates, verification: 'npm test' }).decision, 'complete')
  // A docs-only turn is not gated, and plan mode is read-only by design.
  assert.equal(validateSupervisionDecision({ ...decision('complete'), evidence: ['更新了文档'] },
    { skill: '', planned: false, verification: '', codeChanges: 0 }).decision, 'complete')
})
test('a skill and plan written early in a long turn are still seen', () => {
  // The gate used to run over the last 24 entries only, so a turn that loaded
  // the skill and wrote the plan first reported `skill: ''` and `planned: false`
  // — a false negative that held a correctly finished task.
  const events = [{ type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '优化项目' }] } }]
  let seq = 2
  events.push({ type: 'tool/call', seq: seq++, data: { turn: 1, name: 'skill', arguments: '{"name":"superpowers"}' } })
  events.push({ type: 'tool/call', seq: seq++, data: { turn: 1, name: 'todo_write', arguments: '{"todos":[]}' } })
  for (let i = 0; i < 30; i += 1) events.push({ type: 'tool/call', seq: seq++, data: { turn: 1, name: 'pwsh', arguments: '{"command":"Get-ChildItem"}' } })
  events.push({ type: 'tool/call', seq: seq++, data: { turn: 1, name: 'write', arguments: '{"file_path":"src/a.ts"}' } })
  events.push({ type: 'tool/call', seq: seq++, data: { turn: 1, name: 'pwsh', arguments: '{"command":"npm test"}' } })
  events.push({ type: 'turn/end', seq: seq++, data: { turn: 1, reason: { kind: 'completed' } } })

  const snapshot = turnSnapshot('s1', { meta: { cwd: 'D:/x' }, events })
  assert.deepEqual(snapshot.workflow, { skill: 'superpowers', planned: true, verification: 'npm test', codeChanges: 1 })
  // The array handed to the judge stays bounded even though the scan does not.
  assert.ok(snapshot.calls.length <= 24, 'calls stay bounded')
  assert.match(buildSupervisionPrompt(snapshot, {}), /"skill": "superpowers"/)
})
test('verification from one turn does not vouch for the next', () => {
  const events = [
    { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '优化' }] } },
    { type: 'tool/call', seq: 2, data: { turn: 1, name: 'skill', arguments: '{"name":"superpowers"}' } },
    { type: 'tool/call', seq: 3, data: { turn: 1, name: 'write', arguments: '{"file_path":"a.ts"}' } },
    { type: 'tool/call', seq: 4, data: { turn: 1, name: 'pwsh', arguments: '{"command":"npm test"}' } },
    { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'user/message', seq: 6, data: { content: [{ type: 'text', text: '再改一个' }] } },
    { type: 'tool/call', seq: 7, data: { turn: 2, name: 'write', arguments: '{"file_path":"b.ts"}' } },
    { type: 'turn/end', seq: 8, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const snapshot = turnSnapshot('s1', { meta: { cwd: 'D:/x' }, events })
  assert.equal(snapshot.workflow.verification, '', 'last turn ran no check')
  assert.equal(snapshot.workflow.codeChanges, 1, 'only this turn counts')
  assert.equal(snapshot.workflow.skill, 'superpowers', 'a loaded skill outlives the turn')
})
test('the word "npm test" in prose is not a verification command', () => {
  const run = (command) => workflowGates([{ type: 'tool/call', data: { name: 'pwsh', arguments: JSON.stringify({ command }) } }]).verification
  for (const command of ['npm test', 'cd repo && npm test', 'npm run build', 'pnpm -w test', 'node --test test/x.js', 'go test ./...']) {
    assert.ok(run(command), `${command} should count`)
  }
  for (const command of ['# 稍后运行 npm test', 'Write-Output "npm test"', 'Write-Host "跑 npm test"',
    '$x = "npm test"', 'git status', 'npm install', 'Get-ChildItem', 'echo "记得 npm test"']) {
    assert.equal(run(command), '', `${command} should not count`)
  }
})
test('the PowerShell call operator forms a real DSH session uses are recognised', () => {
  // These are verbatim from session-334644c5. DSH runs Node through an absolute
  // path held in a variable, so `& $node tools/test.mjs` is how a check is
  // actually invoked — accepting only bare `npm test` missed every one of them.
  const run = (command) => workflowGates([{ type: 'tool/call', data: { name: 'pwsh', arguments: JSON.stringify({ command }) } }]).verification
  const nodeVar = '$node = "C:\\Users\\Administrator\\.dsh\\dsh-runtimes\\node\\bin\\node.exe"'
  for (const command of [
    `${nodeVar}\n& $node tools/test.mjs`,
    `${nodeVar}\n& $node tools/check.mjs 2>&1 | Select-Object -First 6`,
    `${nodeVar}\n& $node tools/test.mjs 2>&1 | Select-String -Pattern '^  ✗|failed'`,
    `${nodeVar}\n& $node -e "execFileSync(process.execPath,['tools/test.mjs'],{stdio:'inherit'})"`,
    'if ($LASTEXITCODE -ne 0) { & $node tools/test.mjs; & $node tools/check.mjs }',
    '.\\./tools/check.ps1',
  ]) {
    assert.ok(run(command), `should count: ${command.replace(/\n/g, ' ⏎ ')}`)
  }
  for (const command of [
    `${nodeVar}\n& $node tools/migrate.mjs`,
    `${nodeVar}\n& $node tools/_probe-sparkle.mjs`,
    'Remove-Item tools/_dbg.mjs -Force',
    '$edge = "C:\\Program Files\\Edge\\msedge.exe"\n& $edge --headless --screenshot=review.png',
  ]) {
    assert.equal(run(command), '', `should not count: ${command.replace(/\n/g, ' ⏎ ')}`)
  }
})
test('a large unplanned change is held even when tests were run', () => {
  const complete = { ...decision('complete'), evidence: ['改完了'] }
  assert.equal(validateSupervisionDecision(complete, { skill: 'superpowers', planned: false, verification: 'npm test', codeChanges: 9 }).decision, 'wait')
  assert.equal(validateSupervisionDecision(complete, { skill: '', planned: false, verification: 'npm test', codeChanges: 9 }).decision, 'wait')
  // A small fix is not held, and neither is a run that has no gates at all.
  assert.equal(validateSupervisionDecision(complete, { skill: '', planned: false, verification: 'npm test', codeChanges: 1 }).decision, 'complete')
  assert.equal(validateSupervisionDecision(complete, null).decision, 'complete')
})
test('an open turn is judged on its own calls, not the previous turn', () => {
  // `end` is null while a turn is still running, and the gates used to fall
  // back to the last *closed* turn. That read the previous turn's `npm test`
  // as this turn's verification while ignoring this turn's edits — backwards
  // in both directions.
  const events = [
    { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '第一轮' }] } },
    { type: 'tool/call', seq: 2, data: { turn: 1, name: 'pwsh', arguments: '{"command":"npm test"}' } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'user/message', seq: 4, data: { content: [{ type: 'text', text: '第二轮' }] } },
    { type: 'tool/call', seq: 5, data: { turn: 2, name: 'write', arguments: '{"file_path":"b.ts"}' } },
  ]
  const open = turnSnapshot('s1', { meta: { cwd: 'D:/x' }, events })
  assert.equal(open.workflow.codeChanges, 1, 'this turn edit counts')
  assert.equal(open.workflow.verification, '', 'last turn check does not count')

  // Closing the turn must give the same answer.
  const closed = turnSnapshot('s1', { meta: { cwd: 'D:/x' }, events: [...events, { type: 'turn/end', seq: 6, data: { turn: 2, reason: { kind: 'completed' } } }] })
  assert.equal(closed.workflow.codeChanges, 1)
  assert.equal(closed.workflow.verification, '')
})
test('prompt separates claimed completion from evidence-backed completion', () => {
  const prompt = buildSupervisionPrompt({ goal: '实现登录', finalText: '全部完成' })
  assert.match(prompt, /decision=wait/); assert.match(prompt, /goalSatisfied=true/)
})
test('a root conversation not created by the plugin is monitored', async () => {
  await harness(async ({ monitor, records }) => {
    await monitor.check('s1')
    assert.equal(records.reviews.length, 1); assert.equal(records.sends.length, 1)
    assert.match(records.sends[0].message, /继续补齐/)
  })
})
test('same terminal turn is processed and sent only once', async () => {
  await harness(async ({ monitor, records }) => {
    await Promise.all([monitor.check('s1'), monitor.check('s1'), monitor.check('s1')])
    assert.equal(records.reviews.length, 1); assert.equal(records.sends.length, 1)
  })
})
test('success notifies once, persists completion and disarms future turns', async () => {
  await harness(async ({ monitor, records, create }) => {
    await monitor.check('s1')
    assert.match(records.sends[0].message, /验收合格/)
    records.current = events(2)
    await monitor.check('s1'); assert.equal(records.sends.length, 1)
    monitor.dispose(); const restored = create()
    await restored.check('s1'); assert.equal(records.sends.length, 1)
    restored.dispose(); await restored.flush()
  }, { review: () => decision('complete') })
})
test('claimed completion with wait does not send continue', async () => {
  await harness(async ({ monitor, records }) => {
    records.current = events(1, 'completed', '项目已全部完成')
    await monitor.check('s1')
    assert.equal(records.reviews[0].snapshot.claimedComplete, true)
    assert.equal(records.sends.length, 0)
  }, { review: () => decision('wait') })
})
test('interruption is sent to Claude before continuation', async () => {
  await harness(async ({ monitor, records }) => {
    records.current = events(1, 'token_limit')
    await monitor.check('s1')
    assert.equal(records.reviews[0].snapshot.interrupted, true)
    assert.equal(records.sends.length, 1)
  })
})
test('paused native goal is resumed without a duplicate continue', async () => {
  await harness(async ({ monitor, records }) => {
    records.goal = { id: 'g1', revision: 1, objective: '实现登录', phase: 'paused' }
    await monitor.check('s1')
    assert.equal(records.resumes.length, 1); assert.equal(records.sends.length, 0)
  }, { resumeGoal: true })
})
test('explicit user stop prevents a Claude query or continuation', async () => {
  await harness(async ({ monitor, records }) => {
    records.current[0].data.content = '不要再继续，暂停监工'
    await monitor.check('s1')
    assert.equal(records.reviews.length, 0); assert.equal(records.sends.length, 0)
    assert.equal(monitor.list().items[0].phase, 'paused')
  })
})
test('user instruction arriving during inspection invalidates the old decision', async () => {
  await harness(async ({ monitor, records }) => {
    await monitor.check('s1'); assert.equal(records.sends.length, 0)
  }, { review: (_snapshot, records) => {
    records.current.push({ type: 'user/message', seq: 99, data: { content: '改为只做报告' } }); return decision()
  } })
})
test('a concurrent native goal revision invalidates a desktop or CLI decision', async () => {
  await harness(async ({ monitor, records }) => {
    records.goal = { id: 'g1', revision: 1, objective: '登录', phase: 'paused' }
    await monitor.check('s1'); assert.equal(records.sends.length, 0)
  }, { review: (_snapshot, records) => { records.goal.revision += 1; return decision() } })
})
test('busy sessions and child agents are not reviewed', async () => {
  await harness(async ({ monitor, records }) => {
    records.busy = true; await monitor.check('s1'); assert.equal(records.reviews.length, 0)
  })
  await harness(async ({ monitor, records }) => { await monitor.check('s1'); assert.equal(records.reviews.length, 0) }, { agent: { id: 's1', parentId: 'parent' } })
})
test('internal planning session exclusion is respected', async () => {
  await harness(async ({ monitor, records }) => { monitor.exclude('s1'); await monitor.check('s1'); assert.equal(records.reviews.length, 0) })
})
test('review failures are never translated into continue', async () => {
  await harness(async ({ monitor, records }) => {
    await monitor.check('s1'); assert.equal(records.sends.length, 0)
    assert.equal(monitor.list().items[0].phase, 'paused')
  }, { review: () => { throw new Error('402 insufficient balance') } })
})
test('uncertain admission is held instead of resubmitted after restart', async () => {
  await harness(async ({ monitor, records, create }) => {
    await monitor.check('s1'); assert.equal(monitor.list().items[0].phase, 'attention')
    monitor.dispose(); const restored = create(); await restored.check('s1')
    assert.equal(records.sends.length, 1); restored.dispose(); await restored.flush()
  }, { sendError: true })
})
test('persisted sending state is held after crash', async () => {
  await harness(async ({ monitor, records }) => { await monitor.check('s1'); assert.equal(records.sends.length, 0); assert.equal(monitor.list().items[0].phase, 'attention') }, {
    initial: [{ sessionId: 's1', phase: 'sending' }],
  })
})
test('no-progress loop pauses after bounded continuation attempts', async () => {
  await harness(async ({ monitor, records }) => {
    await monitor.check('s1')
    records.current.at(-1).seq += 1; await monitor.check('s1')
    records.current.at(-1).seq += 1; await monitor.check('s1')
    assert.equal(records.sends.length, 2); assert.equal(monitor.list().items[0].phase, 'paused')
  }, { settings: { maxNoProgress: 2 } })
})
test('desktop mode waits for an actual response and never silently falls back', async () => {
  await harness(async ({ monitor, records }) => {
    await monitor.check('s1')
    const row = monitor.list().items[0]
    assert.equal(row.phase, 'awaiting-desktop'); assert.equal(records.sends.length, 0)
    await assert.rejects(() => monitor.submitDesktop('s1', 'stale-request', decision()))
    await monitor.submitDesktop('s1', row.pending.id, decision('complete'))
    assert.equal(records.sends.length, 1); assert.equal(monitor.list().items[0].phase, 'complete')
    await assert.rejects(() => monitor.submitDesktop('s1', row.pending.id, decision()))
  }, { review: () => ({ pendingDesktop: true, prompt: '待审项目提示词' }), settings: { engine: 'desktop' } })
})
test('desktop response from an older turn cannot continue a newer one', async () => {
  await harness(async ({ monitor, records }) => {
    await monitor.check('s1'); const pending = monitor.list().items[0].pending
    records.current = events(2)
    await monitor.submitDesktop('s1', pending.id, decision())
    assert.equal(records.sends.length, 0)
  }, { review: () => ({ pendingDesktop: true, prompt: 'review' }), settings: { engine: 'desktop' } })
})
test('turn is durably reserved before admitting a message', async () => {
  await harness(async ({ monitor, file }) => {
    await monitor.check('s1')
    const saved = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(saved.sessions[0].action.state, 'sent')
    assert.equal(saved.sessions[0].lastTurnKey.length > 0, true)
  })
})
test('budget exhaustion pauses monitoring without generating any message', async () => {
  await harness(async ({ monitor, records }) => { await monitor.check('s1'); assert.equal(records.sends.length, 0); assert.equal(records.reviews.length, 0) }, { overBudget: true })
})

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
test('idle and disposal signals coalesce without an explicit arm call', async () => {
  await harness(async ({ monitor, records, listeners }) => {
    for (const listener of listeners.get('agent/status')) listener({ agent: { id: 's1' }, status: 'running' })
    for (const listener of listeners.get('agent/status')) listener({ agent: { id: 's1' }, status: 'idle' })
    for (const listener of listeners.get('agent/disposed')) listener({ agent: { id: 's1' } })
    await delay(30); await monitor.flush()
    assert.equal(records.reviews.length, 1); assert.equal(records.sends.length, 1)
  })
})

test('terminal trigger is retried if Host still reports the session busy', async () => {
  await harness(async ({ monitor, records, listeners }) => {
    records.busy = true
    for (const listener of listeners.get('agent/status')) listener({ agent: { id: 's1' }, status: 'running' })
    for (const listener of listeners.get('agent/status')) listener({ agent: { id: 's1' }, status: 'idle' })
    setTimeout(() => { records.busy = false }, 30)
    await delay(1100)
    await monitor.flush()
    assert.equal(records.reviews.length, 1)
    assert.equal(records.sends.length, 1)
  })
})

test('agent error signal schedules a review even without a new turn-end event', async () => {
  await harness(async ({ monitor, records, listeners }) => {
    for (const listener of listeners.get('agent/error')) listener({ agent: { id: 's1' }, turn: 1, step: 2, error: new Error('transport disconnected') })
    await delay(30); await monitor.flush()
    assert.equal(records.reviews.length, 1)
    assert.equal(records.sends.length, 1)
  })
})

test('api-session errors retain nested error details and schedule monitoring', async () => {
  await harness(async ({ monitor, records, listeners }) => {
    await monitor.bind('s1', { objective: '实现目标', workspace: 'D:/project' })
    for (const listener of listeners.get('api-session/error')) listener('s1', { message: 'session transport failed' })
    const row = monitor.list().items[0]
    assert.match(row.error, /session transport failed/)
    await delay(30); await monitor.flush()
    assert.equal(records.reviews.length, 1)
  })
})

test('a disconnected session is probed and recovers on its own when readable again', async () => {
  await harness(async ({ monitor, records, listeners }) => {
    await monitor.bind('s1', { objective: '实现目标', workspace: 'D:/project' })
    records.inspectError = 'session store unavailable'
    for (const listener of listeners.get('api-session/removed')) listener('s1')
    await monitor.flush()
    assert.equal(monitor.list().items[0].disconnected, true)
    assert.equal(monitor.list().items[0].phase, 'retrying')

    // Still unreadable: stays disconnected, records why, and retries later
    // instead of waiting forever for an api-session/added that may never come.
    await monitor.check('s1')
    await monitor.flush()
    let row = monitor.list().items[0]
    assert.equal(row.disconnected, true)
    assert.match(row.error, /正在重连/)
    assert.equal(records.reviews.length, 0)

    // Readable again: the probe reconnects without needing an external event.
    delete records.inspectError
    await monitor.check('s1')
    await monitor.flush()
    row = monitor.list().items[0]
    assert.equal(row.disconnected, false)
    assert.equal(records.reviews.length, 1)
    assert.equal(records.sends.length, 1)
  })
})

test('session re-addition also clears the disconnected state', async () => {
  await harness(async ({ monitor, records, listeners }) => {
    await monitor.bind('s1', { objective: '实现目标', workspace: 'D:/project' })
    for (const listener of listeners.get('api-session/removed')) listener('s1')
    await monitor.flush()
    assert.equal(monitor.list().items[0].disconnected, true)

    for (const listener of listeners.get('api-session/added')) listener({ sessionId: 's1', agentAvailable: true, running: false, blank: false, updatedAt: Date.now() })
    await delay(30); await monitor.flush()
    assert.equal(monitor.list().items[0].disconnected, false)
    assert.equal(records.reviews.length, 1)
  })
})

test('an unreadable snapshot is reported instead of silently dropped', async () => {
  await harness(async ({ monitor, records }) => {
    records.meta = {}                                  // no cwd → no workspace
    await monitor.check('s1')
    await monitor.flush()
    const row = monitor.list().items[0]
    assert.match(row.error, /工作目录/, 'the reason is recorded, not swallowed')
    assert.equal(row.phase, 'retrying', 'and it retries instead of pretending to wait')
    assert.equal(records.reviews.length, 0)
  }, { settings: { maxRetries: 3 } })
})

test('a session with no goal yet is noted without burning retries', async () => {
  await harness(async ({ monitor, records }) => {
    records.current = [{ type: 'assistant/message', seq: 1, data: { content: '你好' } }]
    await monitor.check('s1')
    await monitor.flush()
    const row = monitor.list().items[0]
    assert.match(row.note, /还没有可判断的目标/)
    assert.equal(row.failures || 0, 0)
    assert.equal(records.reviews.length, 0)
  })
})

test('a running Agent clears disconnected state without starting a check mid-turn', async () => {
  await harness(async ({ monitor, records, listeners }) => {
    await monitor.bind('s1', { objective: '实现目标', workspace: 'D:/project' })
    for (const listener of listeners.get('api-session/removed')) listener('s1')
    await monitor.flush()
    for (const listener of listeners.get('agent/status')) listener({ agent: { id: 's1' }, status: 'running' })
    await monitor.flush()
    assert.equal(monitor.list().items[0].disconnected, false)
    assert.equal(monitor.list().items[0].phase, 'watching')
    assert.equal(records.reviews.length, 0)
  })
})

test('global disable prevents passive signals and manual checks', async () => {
  await harness(async ({ monitor, records, listeners }) => {
    for (const listener of listeners.get('agent/status')) listener({ agent: { id: 's1' }, status: 'idle' })
    await delay(10); await monitor.check('s1')
    assert.equal(records.reviews.length, 0); assert.equal(records.sends.length, 0)
  }, { settings: { enabled: false } })
})
test('disabled during a slow Claude query cancels the query and never sends', async () => {
  let release, entered, cancelled = false
  const started = new Promise((resolve) => { entered = resolve })
  const gate = new Promise((resolve) => { release = resolve })
  await harness(async ({ monitor, records, setSettings }) => {
    const running = monitor.check('s1'); await started
    setSettings({ enabled: false }); await monitor.refresh(); release(); await running
    assert.equal(cancelled, true); assert.equal(records.sends.length, 0)
  }, { review: async (_snapshot, _records, request) => { request.onCancel(() => { cancelled = true }); entered(); await gate; return decision() } })
})

test('disposal without a new turn/end examines new tail activity', () => {
  const list = [...events(), { type: 'user/message', seq: 8, data: { content: '继续补齐手机端' } },
    { type: 'tool/result', seq: 9, data: { result: 'new activity before crash' } }]
  const snapshot = turnSnapshot('s1', { meta: {}, events: list }, { stopReason: 'interrupted-disposed' })
  assert.equal(snapshot.interrupted, true); assert.equal(snapshot.subsequentUser, false)
  assert.notEqual(snapshot.turnKey, turnSnapshot('s1', { meta: {}, events: events() }).turnKey)
})
test('negative completion text is not a completed claim', () => {
  const snapshot = turnSnapshot('s1', { meta: {}, events: events(1, 'completed', '项目未完成，尚未验证手机端') })
  assert.equal(snapshot.claimedComplete, false)
})
test('state on disk redacts token-shaped output', async () => {
  await harness(async ({ monitor, records, file }) => {
    records.current[1].data.result = 'sk-123456789012345678901234'
    await monitor.check('s1')
    const raw = await readFile(file, 'utf8')
    assert.equal(raw.includes('sk-123456789012345678901234'), false)
  }, { review: () => ({ pendingDesktop: true, prompt: 'review' }) })
})

test('a forked main session remains eligible but a subagent origin does not', async () => {
  await harness(async ({ monitor, records }) => { records.meta.parentSessionId = 'original'; records.meta.isSeeded = true; await monitor.check('s1'); assert.equal(records.reviews.length, 1) })
  await harness(async ({ monitor, records }) => { records.meta.origin = 'subagent'; await monitor.check('s1'); assert.equal(records.reviews.length, 0) })
})
test('native limit details are preserved for backoff and judgment', () => {
  const list = events(1, 'error'); list.at(-1).data.reason.error = { code: 'RATE_LIMIT', message: 'quota exceeded' }
  assert.match(turnSnapshot('s1', { meta: {}, events: list }).stopReason, /RATE_LIMIT/)
})

test('turn counters and transient tool message ids do not count as project progress', () => {
  const one = events(1), two = events(2)
  for (const [turn, list] of [[1, one], [2, two]]) list[1].data = { turn, step: turn, message: { id: 'transient-' + turn, toolCallId: 'call-' + turn, content: [{ type: 'text', text: 'unchanged output' }] } }
  const a = turnSnapshot('s1', { meta: {}, events: one }), b = turnSnapshot('s1', { meta: {}, events: two })
  assert.notEqual(a.turnKey, b.turnKey); assert.equal(a.progressKey, b.progressKey)
})

test('adopting a session starts monitoring it even without a passive signal', async () => {
  await harness(async ({ monitor, records }) => {
    const row = await monitor.adopt('s1', { objective: '实现登录', workspace: 'D:/project' })
    assert.equal(row.phase, 'watching')
    assert.match(row.note, /已由面板接管/)
    await monitor.flush()
    await delay(30)
    await monitor.flush()
    assert.equal(records.reviews.length, 1, 'the adopted session is checked')
  })
})

test('adopting a completed row lets the current turn be judged again', async () => {
  await harness(async ({ monitor, records }) => {
    await monitor.check('s1')
    assert.equal(monitor.list().items[0].phase, 'complete')
    records.current = events(2)
    await monitor.adopt('s1', { objective: '继续目标' })
    await monitor.flush()
    await delay(30)
    await monitor.flush()
    assert.equal(records.reviews.length, 2, 'the new turn is reviewed after adoption')
  }, { review: () => decision('complete') })
})

test('adopting an excluded session re-enables it', async () => {
  await harness(async ({ monitor, records }) => {
    monitor.exclude('s1')
    assert.equal(monitor.list().items.length, 0, 'excluded rows are hidden')
    await monitor.adopt('s1', { objective: '实现登录' })
    const rows = monitor.list().items
    assert.equal(rows.length, 1)
    assert.equal(rows[0].phase, 'watching')
    await monitor.flush()
    await delay(30)
    await monitor.flush()
    assert.equal(records.reviews.length, 1)
  })
})

test('adopting requires an id', async () => {
  await harness(async ({ monitor }) => {
    await assert.rejects(() => monitor.adopt(''))
  })
})

test('plan mode is read from the session log and toggles both ways', () => {
  const base = [
    { type: 'user/message', seq: 1, data: { content: '做一个主页' } },
    { type: 'assistant/message', seq: 3, data: { content: '方案如下' } },
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const on = turnSnapshot('s1', { meta: { cwd: 'D:/x' }, events: [base[0], { type: 'plan/mode', seq: 2, data: { active: true } }, base[1], base[2]] })
  assert.equal(on.planMode, true)
  const off = turnSnapshot('s1', { meta: { cwd: 'D:/x' }, events: [base[0], { type: 'plan/mode', seq: 2, data: { active: true } }, base[1], base[2], { type: 'plan/mode', seq: 5, data: { active: false } }] })
  assert.equal(off.planMode, false, 'turning it off after the turn still counts')
  assert.equal(turnSnapshot('s1', { meta: { cwd: 'D:/x' }, events: base }).planMode, false, 'absent means off')
})

test('the prompt tells the supervisor that plan mode is read-only on purpose', () => {
  const prompt = buildSupervisionPrompt({ goal: '做一个主页', planMode: true }, {})
  assert.match(prompt, /planMode=true/)
  assert.match(prompt, /只读/)
  assert.match(prompt, /"planMode": true/)
})

test('a turn that only answers a supervisor notice is marked as such', () => {
  // Without keepMonitoring this never comes up: the row settles on complete.
  // With it on, the agent acknowledging "验收合格" would otherwise be a turn the
  // supervisor judges — reviewing its own notice, forever.
  const user = (seq, text) => ({ type: 'user/message', seq, data: { content: [{ type: 'text', text }] } })
  const assistant = (seq, text) => ({ type: 'assistant/message', seq, data: { turn: 1, message: { content: [{ type: 'text', text }] } } })
  const end = (seq, turn) => ({ type: 'turn/end', seq, data: { turn, reason: { kind: 'completed' } } })
  const snapshotOf = (events) => turnSnapshot('s', { meta: {}, events })

  // A human turn is never supervisor-only.
  assert.equal(snapshotOf([user(1, '帮我改代码'), assistant(2, '好的'), end(3, 1)]).supervisorOnlyTail, false)

  // The supervisor's notice, then the agent acknowledging it.
  assert.equal(snapshotOf([
    user(1, '帮我改代码'), end(2, 1),
    user(3, `${SUPERVISOR_MARKER} 验收合格\n\n依据：…\n\n无需回复这条监工通知，不要因此启动新任务。`),
    assistant(4, '收到'), end(5, 2),
  ]).supervisorOnlyTail, true)

  // A human speaking after the notice makes it a real turn again.
  assert.equal(snapshotOf([
    user(1, '帮我改代码'), end(2, 1),
    user(3, `${SUPERVISOR_MARKER} 继续`),
    user(4, '再加个功能'), assistant(5, '好'), end(6, 2),
  ]).supervisorOnlyTail, false)

  // An ordinary second turn is not supervisor-only either.
  assert.equal(snapshotOf([
    user(1, '改代码'), end(2, 1),
    user(3, '再改一处'), assistant(4, '好'), end(5, 2),
  ]).supervisorOnlyTail, false)
})
test('keepMonitoring defaults off and sleep mode forces it on', () => {
  assert.equal(supervisionSettings({}).keepMonitoring, false)
  assert.equal(supervisionSettings({ keepMonitoring: true }).keepMonitoring, true)
  // Sleep mode is unattended, so there is nobody to re-adopt by hand.
  assert.equal(supervisionSettings({ sleepMode: true, keepMonitoring: false }).keepMonitoring, true)
})
test('keepMonitoring keeps the row watching after a completion notice', async () => {
  await harness(async ({ monitor, records }) => {
    records.current = [
      ...events().filter((event) => event.type !== 'turn/end'),
      { type: 'turn/end', seq: 7, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    await monitor.check('s1')
    const row = monitor.list().items.find((item) => item.sessionId === 's1')
    assert.equal(records.sends.length, 1, 'the completion notice is still sent once')
    assert.equal(row.phase, 'watching', 'the row stays supervised')
    assert.match(row.note, /继续监工/)
  }, { settings: { keepMonitoring: true }, review: () => ({ ...decision('complete'), evidence: ['证据'] }) })
})
test('without keepMonitoring a completion settles the row', async () => {
  await harness(async ({ monitor, records }) => {
    records.current = [
      ...events().filter((event) => event.type !== 'turn/end'),
      { type: 'turn/end', seq: 7, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    await monitor.check('s1')
    const row = monitor.list().items.find((item) => item.sessionId === 's1')
    assert.equal(row.phase, 'complete')
    assert.match(row.note, /停止本会话监工/)
  }, { settings: { keepMonitoring: false }, review: () => ({ ...decision('complete'), evidence: ['证据'] }) })
})
test('the agent acknowledging a supervisor notice is not judged again', async () => {
  await harness(async ({ monitor, records }) => {
    const supervisor = `${SUPERVISOR_MARKER} 验收合格\n\n依据：…\n\n无需回复这条监工通知，不要因此启动新任务。`
    records.current = [
      { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '帮我改代码' }] } },
      { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'user/message', seq: 3, data: { content: [{ type: 'text', text: supervisor }] } },
      { type: 'assistant/message', seq: 4, data: { turn: 2, message: { content: [{ type: 'text', text: '收到' }] } } },
      { type: 'turn/end', seq: 5, data: { turn: 2, reason: { kind: 'completed' } } },
    ]
    await monitor.check('s1')
    assert.equal(records.reviews.length, 0, 'no review of the acknowledgement')
    const row = monitor.list().items.find((item) => item.sessionId === 's1')
    assert.match(row.note, /无需再次判断/)
  }, { settings: { keepMonitoring: true } })
})
test('the discipline only adds which skill to prefer, not the whole method', async () => {
  const { PROMPT_DEFINITIONS } = await import('../../lib/prompts.js')
  const text = PROMPT_DEFINITIONS.find((entry) => entry.id === 'workflowDiscipline').defaultValue
  // DSH already ships a reminder that says to call the `skill` tool before
  // acting. Restating the methodology here would only compete with the skill
  // text once it is loaded, so this section must stay a preference, not a copy.
  assert.match(text, /skill\(name="superpowers"\)/)
  assert.match(text, /superpowers 作为默认工作流/)
  assert.match(text, /没有 superpowers 时/, 'a Host without the skill needs a fallback')
  assert.match(text, /纯文档整理不加载/, 'non-development requests must stay out')
  assert.ok(text.length < 700, `the section must stay short, got ${text.length} chars`)
  // DSH's own plan-mode section is authoritative while planning. The
  // discipline must defer to it instead of restating session rules.
  assert.match(text, /不覆盖 DSH 的会话模式规则/)
  // Planning-tool orders belong to superpowers (once loaded) and to DSH's plan
  // mode. Duplicating them here is how the two used to contradict each other.
  assert.doesNotMatch(text, /todo_write/)
})
