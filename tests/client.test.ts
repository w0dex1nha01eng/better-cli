import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Terminal } from '@xterm/headless'
import {
  basename,
  here,
  remainingQuota,
  resolved,
  prefsDiffer,
  type Model,
  type Packet,
} from '../src/protocol'
import { Studio } from '../src/studio'
const mock = vi.hoisted(() => ({
  invoke: vi.fn(),
  terminal: undefined as undefined | ((e: { payload: object }) => void),
  listener: undefined as undefined | ((e: { payload: Packet }) => void),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mock.invoke, isTauri: () => true }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: (name: string, f: typeof mock.listener) => {
    if (name === 'terminal-state') mock.terminal = f as typeof mock.terminal
    else mock.listener = f
  },
}))
const catalog: Model[] = [
  {
    id: 'a',
    model: 'model-a',
    displayName: 'A',
    isDefault: true,
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: [
      { reasoningEffort: 'medium', description: '' },
      { reasoningEffort: 'high', description: '' },
    ],
  },
]
describe('native terminal contract', () => {
  it('colors remaining quota at both boundaries and clamps the meter', () => {
    expect(remainingQuota({ usedPercent: 59 })).toEqual({ left: 41, level: 'good' })
    expect(remainingQuota({ usedPercent: 60 }).level).toBe('warn')
    expect(remainingQuota({ usedPercent: 85 }).level).toBe('low')
    expect(remainingQuota({ usedPercent: 102 })).toEqual({ left: 0, level: 'low' })
  })
  it('handles Windows and Linux paths', () => {
    expect(basename('F:\\项目\\foo bar')).toBe('foo bar')
    expect(basename('/mnt/用户/项目')).toBe('项目')
  })
  it('respects native defaults and validates saved choices against the account catalog', () => {
    expect(resolved(catalog, { sandbox: 'read-only' })).toEqual({ sandbox: 'read-only' })
    expect(
      resolved(catalog, { model: 'missing', effort: 'xhigh', sandbox: 'workspace-write' }),
    ).toMatchObject({ model: 'model-a', effort: 'medium' })
    expect(resolved([], { model: 'missing', sandbox: 'read-only' })).toEqual({ sandbox: 'read-only' })
  })
  it('decodes split UTF-8 and answers ConPTY cursor position requests', async () => {
    const term = new Terminal({ allowProposedApi: true, cols: 96, rows: 28 })
    const outbound: string[] = []
    term.onData((d) => outbound.push(d))
    const write = (data: Uint8Array) => new Promise<void>((ok) => term.write(data, ok))
    const input = new TextEncoder().encode('\x1b[6n\x1b[32m测试 Codex\x1b[0m')
    for (const byte of input) await write(new Uint8Array([byte]))
    expect(outbound).toContain('\x1b[1;1R')
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe('测试 Codex')
    term.resize(110, 35)
    expect(term.rows).toBe(35)
    term.dispose()
  })
})
describe('switching workspaces without killing the TUI', () => {
  let client: Studio
  beforeEach(async () => {
    const prefs = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => prefs.get(k),
      setItem: (k: string, v: string) => prefs.set(k, v),
    })
    let account = 1,
      project = 5,
      generation = 0
    mock.invoke.mockReset().mockImplementation(async (cmd, args) => {
      if (cmd === 'library') {
        const c = args.change
        if (c.op === 'selectAccount') account = c.id
        if (c.op === 'selectProject') project = c.id
        if (c.op === 'selectPair') {
          account = c.account
          project = c.project
        }
        return {
          activeAccount: account,
          activeProject: project,
          projects: [
            { id: 5, path: '/shared' },
            { id: 6, path: '/work' },
          ],
          accounts: [],
        }
      }
      if (cmd === 'connect') return { generation: ++generation, account }
      if (cmd === 'terminal_input') return
      if (cmd === 'terminal_close') return
      if (cmd === 'transfer')
        return { id: 'new-id', transcript: 'prior context', preview: 'imported', updatedAt: 0 }
      switch (args.method) {
        case 'account/read':
          return { account: { type: 'apiKey' } }
        case 'model/list':
          return { data: catalog }
        case 'thread/archive':
        case 'thread/unarchive':
          return {}
        case 'thread/list':
          return { data: [] }
        default:
          throw Error(args.method)
      }
    })
    client = new Studio()
    await client.start()
  })
  it('opens a terminal automatically in the selected folder', () => {
    const { tabs, activeId } = client.snapshot()
    expect(tabs).toHaveLength(1)
    expect(tabs[0].launch).toMatchObject({ project: '/shared', account: 1 })
    expect(activeId).toBe(tabs[0].id)
  })
  it('switches accounts without changing the project or mixing old events', async () => {
    const first = client.snapshot().activeId
    await client.change({ op: 'selectAccount', id: 2 })
    mock.listener!({ payload: { generation: 1, message: { method: 'studio/disconnected', params: {} } } })
    const { library, tabs, session } = client.snapshot()
    expect(tabs.filter((t) => here(t, library))).toHaveLength(1)
    expect(tabs[1].launch).toMatchObject({ account: 2, project: '/shared' })
    expect(session?.account).toBe(2)
    client.select(first!)
    expect(client.snapshot().activeId).not.toBe(first)
    await client.change({ op: 'selectAccount', id: 1 })
    expect(client.snapshot().activeId).toBe(first)
    expect(mock.invoke).not.toHaveBeenCalledWith('terminal_close', expect.anything())
  })
  it('restores the last tab on project switch and opens a thread only once', async () => {
    const thread = { id: 'uuid', preview: 'previous work', updatedAt: 0 }
    client.create(thread)
    const before = client.snapshot().activeId
    client.create(thread)
    expect(client.snapshot().tabs).toHaveLength(2)
    await client.change({ op: 'selectProject', id: 6 })
    expect(client.snapshot().tabs.at(-1)?.launch.project).toBe('/work')
    await client.change({ op: 'selectPair', account: 1, project: 5 })
    expect(client.snapshot().activeId).toBe(before)
    expect(client.snapshot().tabs.at(1)?.launch.resume).toBe('uuid')
  })
  it('reorders only the visible tabs without changing the active PTY or other accounts', async () => {
    const one = client.snapshot().tabs[0]
    await client.change({ op: 'selectAccount', id: 2 })
    const other = client.snapshot().tabs[1]
    await client.change({ op: 'selectAccount', id: 1 })
    client.create()
    client.create()
    const [, , two, three] = client.snapshot().tabs
    client.moveTab(one.id, three.id)
    expect(client.snapshot().tabs).toEqual([two, other, three, one])
    expect(client.snapshot().tabs[3]).toBe(one)
    expect(client.snapshot().activeId).toBe(three.id)
    client.moveTab(one.id, other.id)
    expect(client.snapshot().tabs[1]).toBe(other)
    client.moveTab(one.id, two.id)
    expect(client.snapshot().tabs).toEqual([one, other, two, three])
    expect(mock.invoke).not.toHaveBeenCalledWith('terminal_close', expect.anything())
  })
  it('sends one lowercase y without a newline only to the selected terminal', async () => {
    client.create()
    const id = client.snapshot().activeId
    await client.quickApprove()
    client.create(undefined, true)
    await client.quickApprove()
    expect(mock.invoke.mock.calls.filter(([cmd]) => cmd === 'terminal_input')).toEqual([
      ['terminal_input', { id, data: 'y' }],
    ])
  })
  it('changes the active thread without remounting its PTY', async () => {
    const { id, launch } = client.snapshot().tabs[0]
    mock.terminal!({ payload: { id, state: { thread: 'open', busy: false } } })
    const picker = vi.fn(async (settings: object, thread: string) => {
      mock.terminal!({ payload: { id, state: { thread, busy: false, settings } } })
    })
    client.registerPicker(id, picker)
    await client.switchModel('model-a', 'high')
    expect(picker).toHaveBeenCalledWith({ model: 'model-a', effort: 'high' }, 'open')
    expect(client.snapshot().tabs[0].launch).toBe(launch)
    expect(client.snapshot().tabs[0]).toMatchObject({ model: 'model-a', effort: 'high' })
    expect(client.snapshot().error).toBe('')
  })
  it('does not overwrite preferences when the TUI never confirms a selection', async () => {
    const { id } = client.snapshot().tabs[0]
    const picker = vi.fn(async () => {})
    client.registerPicker(id, picker)
    mock.terminal!({ payload: { id, state: { thread: 'open', busy: true } } })
    await client.switchModel('model-a', 'high')
    expect(picker).not.toHaveBeenCalled()
    mock.terminal!({ payload: { id, state: { thread: 'open', busy: false } } })
    await client.switchModel('model-a', 'high')
    expect(client.snapshot().error).toContain('没有确认')
    expect(client.snapshot().prefs.model).toBeUndefined()
  })
  it('keeps the source tab and resumes the imported conversation in the target profile', async () => {
    const { id } = client.snapshot().tabs[0]
    mock.terminal!({ payload: { id, state: { thread: 'original', busy: true } } })
    expect(await client.transfer(2)).toBe(false)
    mock.terminal!({ payload: { id, state: { thread: 'original', busy: false } } })
    expect(await client.transfer(2)).toBe(true)
    const { tabs } = client.snapshot()
    expect(tabs[0].id).toBe(id)
    expect(tabs[1].launch).toMatchObject({ account: 2, project: '/shared', resume: 'new-id' })
    expect(tabs[1].transcript).toBe('prior context')
  })
  it('archives and restores the selected conversation, keeping other tabs alive', async () => {
    const original = client.snapshot().activeId
    const item = { id: 'old', preview: 'archive', updatedAt: 0 }
    client.create(item)
    expect(await client.archive(item)).toBe(true)
    expect(client.snapshot().activeId).toBe(original)
    client.setArchiveView()
    expect(await client.archive(item)).toBe(true)
    expect(mock.invoke).toHaveBeenCalledWith('rpc', expect.objectContaining({ method: 'thread/unarchive' }))
  })
  it('runs the updater separately', () => {
    client.create(undefined, true)
    expect(client.snapshot().tabs.map((t) => t.launch.update)).toEqual([false, true])
  })
  it('preserves launch parameters when saving project defaults', () => {
    client.prefs({ model: 'model-a', effort: 'high', sandbox: 'read-only' })
    client.create()
    const [old, next] = client.snapshot().tabs
    expect(prefsDiffer(old.launch, next.launch)).toBe(true)
    expect(old.launch.model).toBeUndefined()
    expect(next.launch.effort).toBe('high')
    expect(next.launch.sandbox).toBe('read-only')
  })
  it('reaps a closed terminal and keeps the other tab active', async () => {
    const first = client.snapshot().activeId
    client.create()
    const second = client.snapshot().activeId!
    await client.close(second)
    expect(mock.invoke).toHaveBeenCalledWith('terminal_close', { id: second })
    expect(client.snapshot().activeId).toBe(first)
    client.ended(first!, 0)
    await client.close(first!)
    expect(client.snapshot().tabs).toHaveLength(0)
  })
})
