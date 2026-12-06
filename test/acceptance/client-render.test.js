import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

// Load the browser bundle without a DOM or React install. The fake createElement
// invokes function components recursively, so a broken render path throws here.
let snapshot = null
globalThis.window = {
  __ModuleLoader__: {
    load(module) {
      globalThis.__capturedModule = module
    },
  },
  sessionStorage: {
    getItem: () => snapshot,
    setItem: () => {},
  },
  location: { hash: '', pathname: '', origin: 'http://127.0.0.1:65136' },
}
globalThis.document = {
  querySelector: () => null,
  createElement: () => ({ dataset: {}, remove() {} }),
  head: { appendChild() {} },
}

const source = await readFile(new URL('../../client.js', import.meta.url), 'utf8')
await import('../../client.js')

const components = new Map()
let hookState = null
let hookIndex = 0
const FakeFragment = Symbol('Fragment')
function createElement(type, props, ...children) {
  if (type === FakeFragment) return children
  const merged = { ...(props || {}), children }
  if (typeof type === 'function') {
    components.set(type.name, { type, props: merged })
    return type(merged)
  }
  return { type, props: merged }
}
const React = {
  Fragment: FakeFragment,
  createElement,
  useCallback: (fn) => fn,
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useRef: (value) => ({ current: value }),
  useState(initial) {
    if (!hookState) return [typeof initial === 'function' ? initial() : initial, () => {}]
    const state = hookState
    const index = hookIndex++
    if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial
    return [state[index], (value) => { state[index] = typeof value === 'function' ? value(state[index]) : value }]
  },
}

const module = globalThis.__capturedModule.factory((name) => {
  assert.equal(name, 'react')
  return React
})

const dictionaries = {}
let panel = null
let mainOptions = null
const ctx = {
  effect(callback) {
    const disposer = callback()
    return typeof disposer === 'function' ? disposer : () => {}
  },
  locale: {
    register(namespace, value) {
      dictionaries[namespace] = value
      return () => {}
    },
    bind(namespace) {
      return (key) => (dictionaries[namespace] && dictionaries[namespace].zh[key]) || key
    },
  },
  slots: {
    inject(name, callback) {
      callback()
    },
    register(options, component) {
      if (options.name === 'main') {
        panel = component
        mainOptions = options
      }
      return () => {}
    },
  },
  sessions: {},
  uiWorkspace: {},
}
module.apply(ctx)
assert.ok(panel, 'main panel was registered')

const props = {
  panelId: 'claude-on-dsh',
  t: (key) => key,
  pickDirectory: async () => null,
  refreshSessions: async () => {},
  openSession: () => {},
  dispatchTask: async () => ({}),
  archiveTask: async () => {},
  dispatchAcceptance: async () => ({}),
  runClaudeAcceptance: async () => ({}),
  askFirstQuestion: async () => ({}),
  sendFirstQuestion: async () => ({}),
  listSessions: async () => ({ items: [] }),
  currentSessionId: () => 'session-current',
}

function contains(node, text) {
  if (node === null || node === undefined) return false
  if (typeof node === 'string') return node.includes(text)
  if (Array.isArray(node)) return node.some((child) => contains(child, text))
  if (typeof node === 'object') {
    if (Array.isArray(node.children) && node.children.some((child) => contains(child, text))) return true
    if (node.props && Array.isArray(node.props.children)) {
      return node.props.children.some((child) => contains(child, text))
    }
  }
  return false
}

function render(snapshotValue) {
  snapshot = snapshotValue === null ? null : JSON.stringify(snapshotValue)
  return panel(props)
}

test('every tt() key exists in both dictionaries', () => {
  const zh = Object.keys(dictionaries['claude-on-dsh'].zh)
  const en = Object.keys(dictionaries['claude-on-dsh'].en)
  assert.deepEqual([...zh].sort(), [...en].sort(), 'zh and en dictionaries must have the same keys')
  const keys = new Set([...source.matchAll(/tt\('([^']+)'/g)].map((match) => match[1]))
  keys.add('stepSetup')
  keys.add('stepAsk')
  keys.add('stepHandoff')
  for (const key of keys) {
    assert.ok(zh.includes(key), `missing zh key: ${key}`)
    assert.ok(en.includes(key), `missing en key: ${key}`)
  }
})

test('setup phase renders', () => {
  const tree = render(null)
  assert.ok(contains(tree, '从一个目标开始'))
  assert.ok(contains(tree, '继续会话'))
  assert.ok(contains(tree, '项目目录'))
  assert.ok(contains(tree, '项目名称'))
})

function findNodes(node, predicate) {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap((child) => findNodes(child, predicate))
  return [
    ...(predicate(node) ? [node] : []),
    ...findNodes(node.props?.children, predicate),
  ]
}

function renderPicker(sessions, query = '', onSelect = () => {}) {
  render({ v: 1, savedAt: Date.now(), activeWorkspace: 'continue' })
  const picker = components.get('SessionPicker')
  assert.ok(picker, 'continue workspace renders the session picker')
  return createElement(picker.type, { ...picker.props, sessions, query, onSelect })
}

test('continue picker distinguishes sessions in one workspace by title and keeps directory context', () => {
  const cwd = 'D:\\new\\new2'
  const sessions = [
    { sessionId: 'session-first', title: '项目调研与优化准备', cwd },
    { sessionId: 'session-second', title: 'CC-dsh', cwd },
    { sessionId: 'session-third', title: '   ', cwd },
    { sessionId: 'session-fourth', cwd: '' },
  ]
  let selected
  const tree = renderPicker(sessions, '', (item) => { selected = item })
  const buttons = findNodes(tree, (node) => node.props?.className === 'cc-sessionPick')
  assert.equal(buttons.length, 4)
  const titles = buttons.map((button) => findNodes(button, (node) => node.props?.className === 'cc-recordTitle')[0].props.children[0])
  assert.deepEqual(titles, ['项目调研与优化准备', 'CC-dsh', 'new2', 'session-fourth'])
  assert.ok(contains(buttons[0], cwd))
  buttons[1].props.onClick()
  assert.equal(selected, sessions[1])
})

test('continue picker searches session title, directory and id', () => {
  const sessions = [
    { sessionId: 'session-first', title: '项目调研与优化准备', cwd: 'D:\\new\\new2' },
    { sessionId: 'session-second', title: 'CC-dsh', cwd: 'D:\\other' },
  ]
  for (const query of [' 优化 ', 'new2', 'FIRST']) {
    const tree = renderPicker(sessions, query)
    const buttons = findNodes(tree, (node) => node.props?.className === 'cc-sessionPick')
    assert.equal(buttons.length, 1)
    assert.ok(contains(buttons[0], '项目调研与优化准备'))
  }
  assert.equal(findNodes(renderPicker(sessions, 'missing'), (node) => node.props?.className === 'cc-sessionPick').length, 0)
})

test('a current ancestor resolves to the latest fork when opening the first-question picker', async () => {
  const latest = { sessionId: 'session-latest', title: 'Latest continuation', cwd: 'D:\\artra', forkSessionIds: ['session-root', 'session-latest'] }
  const ancestor = { sessionId: 'session-root', title: 'Earlier segment', cwd: latest.cwd }
  let listCalls = 0
  const listSessions = async () => ({ items: [++listCalls === 1 ? ancestor : latest] })
  const state = []
  const renderState = () => {
    hookState = state
    hookIndex = 0
    snapshot = null
    try {
      return panel({ ...props, listSessions, currentSessionId: () => 'session-root' })
    } finally { hookState = null }
  }
  let tree = renderState()
  const continueTab = findNodes(tree, (node) => node.props?.role === 'tab' && contains(node, '继续会话'))[0]
  continueTab.props.onClick()
  await Promise.resolve()
  tree = renderState()
  const button = findNodes(tree, (node) => node.props?.className === 'cc-sessionPick')[0]
  assert.ok(contains(button, 'Earlier segment'))
  button.props.onClick()
  await Promise.resolve()
  tree = renderState()
  const select = findNodes(tree, (node) => node.type === 'select' && node.props.value === 'session-latest')[0]
  assert.ok(select, 'first-question picker selects the latest fork')
  const options = findNodes(select, (node) => node.type === 'option')
  assert.equal(options.some((node) => node.props.value === 'session-root'), false)
  assert.ok(contains(select, '[当前]'))
})

test('refined phase focuses on the handoff and folds the setup away', () => {
  const tree = render({
    v: 1,
    savedAt: Date.now(),
    phase: 'refined',
    refined: {
      projectTitle: 'Refined Project',
      summary: 'summary',
      plan: [],
      acceptance: [],
      risks: [],
      dshPrompt: 'prompt',
    },
    promptText: 'prompt',
  })
  assert.ok(contains(tree, 'Refined Project'))
  assert.ok(contains(tree, '项目设定'))
  assert.ok(contains(tree, '派发给 DSH 执行'))
})

test('dispatched phase does not bring back the deleted acceptance section', () => {
  const tree = render({
    v: 1,
    savedAt: Date.now(),
    phase: 'dispatched',
    dispatch: { state: 'done', sessionId: 'session-x', title: 'Done Project', permission: 'danger-full-access' },
  })
  assert.ok(contains(tree, '已派发，DSH 开始执行'))
  assert.ok(contains(tree, 'DSH 会话已创建'))
  assert.ok(contains(tree, '打开会话'))
  assert.ok(!contains(tree, 'Claude 验收（可选，展开查看）'))
  assert.ok(!contains(tree, '立即验收'))
})

test('prompt editor loads current text, preserves drafts on errors, saves and restores defaults', async () => {
  render(null)
  const editor = components.get('PromptEditor').type
  const state = []
  const originalFetch = globalThis.fetch
  let current = { id: 'brief', title: '新项目首问', description: 'Description', variables: ['goal'], required: ['goal'], value: 'DEFAULT {{goal}}', defaultValue: 'DEFAULT {{goal}}', customized: false }
  let failure = false
  const writes = []
  globalThis.fetch = async (_url, options) => {
    if (options.method === 'POST') {
      const body = JSON.parse(options.body)
      writes.push(body)
      if (failure) return { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: '请保留必需占位符：{{goal}}' } }) }
      current = { ...current, value: body.reset ? current.defaultValue : body.value, customized: !body.reset }
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ items: [current] }) }
  }
  const renderEditor = () => {
    hookState = state; hookIndex = 0
    try { return createElement(editor, { ids: ['brief'], tt: (key) => dictionaries['claude-on-dsh'].zh[key] || key }) }
    finally { hookState = null }
  }
  const textArea = (tree) => findNodes(tree, (node) => node.type === 'textarea')[0]
  const button = (tree, label) => findNodes(tree, (node) => node.type === 'button' && contains(node, label))[0]
  try {
    let tree = renderEditor()
    await tree.props.onToggle({ currentTarget: { open: true } })
    tree = renderEditor()
    assert.equal(textArea(tree).props.value, 'DEFAULT {{goal}}')
    assert.ok(contains(tree, '{{goal}}'))
    assert.ok(contains(tree, '(必需)'))
    textArea(tree).props.onChange({ target: { value: 'CUSTOM {{goal}}' } })
    tree = renderEditor()
    assert.ok(contains(tree, '有未保存修改'))
    failure = true
    await button(tree, '保存提示词').props.onClick()
    tree = renderEditor()
    assert.equal(textArea(tree).props.value, 'CUSTOM {{goal}}')
    assert.ok(contains(tree, '请保留必需占位符'))
    failure = false
    await button(tree, '保存提示词').props.onClick()
    tree = renderEditor()
    assert.equal(writes.at(-1).value, 'CUSTOM {{goal}}')
    assert.ok(contains(tree, '已自定义'))
    assert.ok(contains(tree, '已保存，下次生成生效'))
    await button(tree, '恢复默认').props.onClick()
    tree = renderEditor()
    assert.deepEqual(writes.at(-1), { id: 'brief', reset: true })
    assert.equal(textArea(tree).props.value, 'DEFAULT {{goal}}')
    assert.equal(button(tree, '保存提示词').props.disabled, true)
  } finally { globalThis.fetch = originalFetch }
})

test('prompt editors are available in new-project, continue and development-document steps', () => {
  for (const activeWorkspace of ['new', 'continue', 'devdoc']) {
    const tree = render({ v: 1, savedAt: Date.now(), activeWorkspace })
    assert.ok(findNodes(tree, (node) => node.props?.className === 'cc-promptDetails').length >= 1)
  }
})

test('requests carry a timeout signal and map aborts to a readable error', async () => {
  const originalFetch = globalThis.fetch
  let init
  globalThis.fetch = async (_url, options) => {
    init = options
    return { ok: true, status: 200, text: async () => '{"ok":true}' }
  }
  try {
    await mainOptions.inject().dispatchTask({ brief: 'x' })
    assert.ok(init.signal)
    assert.equal(typeof init.signal.aborted, 'boolean')
    globalThis.fetch = async () => {
      throw Object.assign(new Error('aborted'), { name: 'TimeoutError' })
    }
    await assert.rejects(() => mainOptions.inject().archiveTask('session-x'), /请求超时/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

function monitorHarness(activeWorkspace = 'new', extraProps = {}) {
  const state = []
  const draw = () => {
    hookState = state
    hookIndex = 0
    try { return renderWithState() } finally { hookState = null }
  }
  function renderWithState() {
    snapshot = JSON.stringify({ v: 1, savedAt: Date.now(), activeWorkspace })
    return panel({ ...props, ...extraProps })
  }
  draw()
  return { draw, state, setStatus: (status) => { state[state.findIndex((value) => value && Array.isArray(value.items) && !('total' in value))] = status } }
}
const monitorButton = (tree, label) => findNodes(tree, (node) => node.type === 'button' && contains(node, label))[0]

test('Claude status card marks a matching running job as active', () => {
  const h = monitorHarness()
  h.state[1] = {
    cli: { found: true, runnable: true, path: 'C:\\bin\\claude.exe', version: '2.1.0' },
    desktop: { found: false },
    proxy: { applicable: false },
    ccSwitch: { found: false },
    agentEngine: { requested: 'cli', active: 'cli', sdk: { available: false } },
  }
  h.state[3] = { ...h.state[3], projectDir: 'D:\\Projects\\status-demo' }
  h.state[5] = [{
    id: 'job-status',
    kind: 'brief',
    state: 'running',
    phase: 'Claude 正在理解需求',
    startedAt: Date.now(),
    projectDir: 'D:\\Projects\\status-demo',
  }]
  const tree = h.draw()
  assert.ok(contains(tree, '插件调用中'))
  assert.ok(contains(tree, 'Claude 正在理解需求'))
})

test('stale failed jobs do not pile up in the top strip', () => {
  const h = monitorHarness()
  const long = 60 * 60 * 1000
  h.state[5] = [
    { id: 'old-1', kind: 'brief-session', state: 'error', phase: '结束', error: 'DSH 会话模式不存在', startedAt: Date.now() - long, finishedAt: Date.now() - long },
    { id: 'old-2', kind: 'brief-session', state: 'error', phase: '结束', error: 'DSH 会话模式不存在', startedAt: Date.now() - long, finishedAt: Date.now() - long },
    { id: 'old-3', kind: 'brief-session', state: 'error', phase: '结束', error: 'DSH 会话模式不存在', startedAt: Date.now() - long, finishedAt: Date.now() - long },
  ]
  const tree = h.draw()
  assert.equal(findNodes(tree, (node) => node.props?.className === 'cc-backgroundJob').length, 0,
    'failures from an hour ago are not shown as live work')
})

test('a recent failure is still visible and can be removed', () => {
  const h = monitorHarness()
  h.state[5] = [
    { id: 'fresh-1', kind: 'brief-session', state: 'error', phase: '结束', error: 'boom', startedAt: Date.now(), finishedAt: Date.now() },
  ]
  const tree = h.draw()
  assert.equal(findNodes(tree, (node) => node.props?.className === 'cc-backgroundJob').length, 1)
  assert.ok(contains(tree, '移除'), 'offers an explicit remove action')
})

test('Claude status refresh reloads jobs as well as detection and sessions', async (t) => {
  const requests = []
  let sessionsCalled = false
  t.mock.method(globalThis, 'fetch', async (url) => {
    const pathname = new URL(url).pathname
    requests.push(pathname)
    if (pathname.endsWith('/detect')) {
      return new Response(JSON.stringify({
        cli: { found: true, runnable: true, path: 'C:\\bin\\claude.exe', version: '2.1.0' },
        desktop: { found: false },
        proxy: { applicable: false },
        ccSwitch: { found: false },
        agentEngine: { requested: 'cli', active: 'cli', sdk: { available: false } },
      }))
    }
    if (pathname.endsWith('/jobs/list')) return new Response(JSON.stringify({ jobs: [] }))
    if (pathname.endsWith('/task-modes')) return new Response(JSON.stringify({ active: 'execute', items: [] }))
    return new Response(JSON.stringify({}))
  })
  const h = monitorHarness('new', {
    listClaudeSessions: async () => {
      sessionsCalled = true
      return { items: [] }
    },
  })
  await monitorButton(h.draw(), '刷新状态').props.onClick()
  assert.ok(requests.some((path) => path.endsWith('/jobs/list')), `refresh reads the job list: ${JSON.stringify(requests)}`)
  assert.equal(sessionsCalled, true, 'refresh reads the session mapping')
  assert.ok(contains(h.draw(), 'Claude 状态已刷新'))
})


test('home has one compact monitor entry; optional acceptance is off in monitor settings', () => {
  const home = monitorHarness()
  home.setStatus({ enabled: true, stats: { executions: 12 }, items: [] })
  const tree = home.draw()
  const entry = findNodes(tree, (node) => node.props?.role === 'tab' && contains(node, 'Claude 全局监工'))
  assert.equal(entry.length, 1)
  assert.equal(entry[0].props.title, '累计执行: 12')
  assert.equal(contains(tree, '全局自动监工'), false)
  assert.equal(findNodes(tree, (node) => node.props?.className === 'cc-supervisionPage').length, 0)
  const monitor = monitorHarness('supervision')
  monitorButton(monitor.draw(), '监工设置').props.onClick()
  const settings = monitor.draw()
  assert.ok(contains(settings, '全局自动监工'))
  const manual = findNodes(settings, (node) => node.type === 'label' && contains(node, '显示手动验收入口'))[0]
  assert.equal(findNodes(manual, (node) => node.type === 'input')[0].props.checked, false)
})

test('monitor settings wait for explicit save and convert seconds once', async (t) => {
  const patches = []
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ items: [] })))
  const h = monitorHarness('supervision', { saveSettings: async (patch) => { patches.push(patch); return {} } })
  monitorButton(h.draw(), '监工设置').props.onClick()
  const tree = h.draw()
  const field = findNodes(tree, (node) => node.type === 'label' && contains(node, '续跑间隔（秒）'))[0]
  const input = findNodes(field, (node) => node.type === 'input')[0]
  assert.equal(input.props.value, 30)
  input.props.onChange({ target: { value: '15.125' } })
  assert.deepEqual(patches, [])
  const form = findNodes(h.draw(), (node) => node.props?.className === 'cc-monitorForm')[0]
  await form.props.onSubmit({ preventDefault() {} })
  assert.deepEqual(patches, [{ supervision: { cooldownMs: 15125 } }])
})

test('supervision overview shows disconnected session status', () => {
  const h = monitorHarness('supervision')
  h.setStatus({ enabled: true, items: [{ sessionId: 'session-a', phase: 'retrying', disconnected: true, objective: '检查项目', note: '会话已断开，等待重连。' }] })
  assert.ok(contains(h.draw(), 'DSH 会话已断开，等待重新连接。'))
})

test('resume stays clickable when global monitoring is off, and explains why', async (t) => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = new URL(url).pathname
    calls.push(`${init?.method || 'GET'} ${path}`)
    return new Response(JSON.stringify({ active: 'execute', items: [] }))
  })
  const h = monitorHarness('supervision')
  h.setStatus({ enabled: false, items: [{ sessionId: 'session-p', phase: 'paused', objective: '继续项目' }] })
  const tree = h.draw()
  assert.ok(contains(tree, '全局监工当前已关闭'), 'the reason is visible instead of a silent dead button')
  const resume = monitorButton(tree, '恢复监工')
  assert.equal(resume.props.disabled, false, 'the operator can still ask to resume')
  await resume.props.onClick()
  assert.ok(calls.some((call) => call.startsWith('POST') && call.endsWith('/task-modes')),
    'it switches to Execute mode first so scheduling is not a no-op')
})

test('a row does not claim to be watching when global monitoring is off', () => {
  const h = monitorHarness('supervision')
  h.setStatus({ enabled: false, items: [{ sessionId: 'session-z', phase: 'watching', objective: '待办项目' }] })
  const tree = h.draw()
  assert.ok(contains(tree, '未在监工'), 'says it is not monitored instead of 等待下轮')
  assert.equal(contains(tree, '等待下轮'), false)
})

test('session history requests only the selected session and outcome', async (t) => {
  let query
  t.mock.method(globalThis, 'fetch', async (url) => {
    query = new URL(url).searchParams
    return new Response(JSON.stringify({ items: [{ id: 'audit-1', status: 'failed', objective: '查明构建失败原因', reason: '测试未通过' }], total: 1 }))
  })
  const h = monitorHarness('supervision')
  h.setStatus({ enabled: true, items: [{ sessionId: 'session-a', phase: 'watching', objective: '检查项目' }] })
  const row = findNodes(h.draw(), (node) => node.props?.className === 'cc-sessionMonitor')[0]
  monitorButton(row, '监工记录').props.onClick()
  let tree = h.draw()
  const filter = findNodes(tree, (node) => node.props?.['aria-label'] === '按结果筛选')[0]
  filter.props.onChange({ target: { value: 'failed' } })
  await monitorButton(h.draw(), '刷新记录').props.onClick()
  assert.equal(query.get('sessionId'), 'session-a')
  assert.equal(query.get('status'), 'failed')
  tree = h.draw()
  assert.ok(contains(tree, '测试未通过'))
  assert.ok(contains(tree, '监工记录已刷新'))
})

test('desktop tasks use the pending request id, not the session id, for manual drafts', () => {
  const h = monitorHarness('supervision')
  const row = { sessionId: 'desktop-demo', phase: 'awaiting-desktop', objective: '检查项目进度', pending: { id: 'r1', prompt: 'WAITING DESKTOP PROMPT' } }
  h.setStatus({ enabled: true, engine: 'desktop', items: [row] })
  let tree = h.draw()
  assert.ok(contains(tree, '等待桌面回复'))
  assert.ok(contains(tree, '提交桌面 Claude 判断'))
  const prompt = findNodes(tree, (node) => node.type === 'textarea' && node.props.value === 'WAITING DESKTOP PROMPT')[0]
  assert.equal(prompt.props.readOnly, true)
  findNodes(tree, (node) => node.type === 'textarea' && !node.props.readOnly && typeof node.props.onChange === 'function').at(-1).props.onChange({ target: { value: 'OLD REPLY' } })
  assert.equal(monitorButton(h.draw(), '提交桌面 Claude 判断').props.disabled, false)
  h.setStatus({ enabled: true, engine: 'desktop', items: [{ ...row, pending: { id: 'r2', prompt: 'NEW PROMPT' } }] })
  tree = h.draw()
  assert.equal(monitorButton(tree, '提交桌面 Claude 判断').props.disabled, true)
})

test('workflow tab renders multi-stage runs and historical standalone chains on demand', async (t) => {
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/workflow/projects')) {
      return new Response(JSON.stringify({ projects: [{ projectDir: 'D:\\Demo', title: 'Demo', runCount: 1, sessionCount: 2, lastActiveAt: 100 }] }))
    }
    if (url.pathname.endsWith('/workflow')) {
      return new Response(JSON.stringify({
        projectDir: 'D:\\Demo',
        summary: { runCount: 1, sessionCount: 2, totalTurns: 5, totalCompactions: 1, totalRotations: 1, decisionsCount: 1 },
        runs: [{
          id: 'run-1',
          title: '多阶段示例',
          goal: '完成全自动开发',
          status: 'running',
          milestones: [{
            id: 'm1',
            title: '阶段一：核心',
            status: 'running',
            sessions: [{
              sessionId: 's-run-1',
              title: '阶段一会话',
              goal: '核心开发',
              totalTurns: 3,
              turns: [{ turn: 1, stopReason: 'completed', toolCalls: 4, changedFilesCount: 2, contextUsedPercent: 58, compacted: true }],
              segments: [{
                index: 1,
                fromTurn: 1,
                toTurn: 3,
                turnCount: 3,
                toolCalls: 4,
                changedFilesCount: 2,
                interruptedCount: 0,
                peakContextPercent: 58,
                lastSnippet: '核心开发推进完成',
                compactionAfter: { turn: 1, shadowedTokenCount: 12000, summary: '已压缩早期探索' },
              }],
              compactions: [{ turn: 1, shadowedTokenCount: 12000, summary: '已压缩早期探索' }],
              todos: [{ content: '跑测试', status: 'completed' }],
              supervisionEvents: [{ id: 'e1', status: 'continued', decision: 'continue', reason: '继续补测' }],
              contextHealth: { contextWindow: 100000, contextUsedPercent: 58, compactionCount: 1, pruneCount: 3, requestCount: 18 },
            }],
          }],
        }],
        standaloneChains: [{
          id: 'legacy-1',
          title: '早期历史会话',
          sessions: [{
            sessionId: 'legacy-1',
            title: '早期历史会话',
            goal: '旧工作流回放',
            totalTurns: 2,
            turns: [{ turn: 1, stopReason: 'completed', toolCalls: 2 }],
            segments: [{ index: 1, fromTurn: 1, toTurn: 2, turnCount: 2, toolCalls: 2, changedFilesCount: 0, interruptedCount: 0, peakContextPercent: 0, lastSnippet: '旧工作流回放完成', compactionAfter: null }],
            compactions: [],
            todos: [],
            supervisionEvents: [],
            contextHealth: { contextWindow: 0, contextUsedPercent: 0, compactionCount: 0, pruneCount: 0, requestCount: 6 },
          }],
        }],
        decisionsMarkdown: '# Autopilot 自主决策账本\n- 采用零依赖方案',
      }))
    }
    return new Response(JSON.stringify({}))
  })
  const h = monitorHarness('supervision')
  let tree = h.draw()
  monitorButton(tree, '工作流').props.onClick()
  tree = h.draw()
  await monitorButton(tree, '刷新工作流').props.onClick()
  tree = h.draw()
  assert.ok(contains(tree, '多阶段示例'))
  assert.ok(contains(tree, '阶段一：核心'))
  assert.ok(contains(tree, '早期历史会话'))
  assert.ok(contains(tree, '已压缩早期探索'))
  // Vertical modular SVG links exist between step cards
  assert.ok(findNodes(tree, (node) => node.type === 'svg' && node.props?.className === 'cc-wfLinkSvg').length >= 3)
  // Click inline decisions card to expand ledger
  monitorButton(tree, '自主决策账本').props.onClick()
  tree = h.draw()
  assert.ok(contains(tree, '采用零依赖方案'))
  // Switch sidebar to historical chain and confirm story renders
  monitorButton(tree, '早期历史会话').props.onClick()
  tree = h.draw()
  assert.ok(contains(tree, '旧工作流回放完成'))
})
