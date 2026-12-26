import type { Choice } from './modelMacro'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import {
  basename,
  here,
  resolved,
  title,
  type Library,
  type Account,
  type Session,
  type Model,
  type Limits,
  type Prefs,
  type Thread,
  type Tab,
  type Packet,
} from './protocol'

type Page<T> = { data: T[]; nextCursor?: string }
type State = {
  library: Library
  session?: Session
  account?: Account
  models: Model[]
  limits?: Limits
  connecting: boolean
  error: string
  prefs: Prefs
  loginId?: string
  archived?: boolean
  changing?: boolean
  loading: boolean
  threads: Thread[]
  next?: string
  tabs: Tab[]
  activeId?: string
}
const empty: Library = { projects: [], accounts: [], activeProject: null, activeAccount: 1 }
const defaults: Prefs = { sandbox: 'workspace-write' }
const key = (lib: Library) => 'project.v1.' + (lib.activeProject ?? 'none')
function readPrefs(lib: Library): Prefs {
  if (import.meta.env.MODE === 'smoke') return defaults
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(key(lib)) || '{}') }
  } catch {
    return defaults
  }
}

export class Studio {
  private state: State = {
    library: empty,
    models: [],
    threads: [],
    connecting: true,
    loading: false,
    error: '',
    prefs: defaults,
    tabs: [],
  }
  private pickers = new Map<string, (choice: Choice, thread: string) => Promise<void>>()
  registerPicker(id: string, pick: (choice: Choice, thread: string) => Promise<void>) {
    this.pickers.set(id, pick)
    return () => {
      if (this.pickers.get(id) === pick) this.pickers.delete(id)
    }
  }
  private subscribers = new Set<() => void>()
  private epoch = 0
  private serial = 0
  private seq = 0
  private lastTabs = new Map<string, string>()
  private refreshing = 0
  snapshot = () => this.state
  subscribe = (fn: () => void) => {
    this.subscribers.add(fn)
    return () => {
      this.subscribers.delete(fn)
    }
  }
  private set(patch: Partial<State>) {
    this.state = { ...this.state, ...patch }
    for (const fn of this.subscribers) fn()
  }
  fail = (err: unknown) => this.set({ error: String(err) })
  prefs = (change: Partial<Prefs>) => {
    const prefs = { ...this.state.prefs, ...change }
    this.set({ prefs })
    if (import.meta.env.MODE !== 'smoke') localStorage.setItem(key(this.state.library), JSON.stringify(prefs))
  }
  private async call<T>(method: string, params: object = {}): Promise<T> {
    const generation = this.state.session?.generation
    if (!generation) throw new Error('请先连接 Codex CLI')
    const lib = this.state.library
    const project = lib.projects.find((p) => p.id === lib.activeProject)?.path
    const result = await invoke<T>('rpc', { generation, method, params: { ...params, project } })
    if (generation !== this.state.session?.generation) throw new Error('连接已切换')
    return result
  }

  // A change in selection never tears down a terminal. Every tab keeps its
  // original process, account, directory and terminal buffer.
  private key() {
    const lib = this.state.library
    return lib.activeAccount + '-' + lib.activeProject
  }
  create = (thread?: Thread, update = false) => {
    const { library, models, prefs, tabs } = this.state
    const path = library.projects.find((p) => p.id === library.activeProject)?.path
    if (!path) return
    if (thread) {
      const open = tabs.find(
        (t) => here(t, library) && t.ended === undefined && (t.thread ?? t.launch.resume) === thread.id,
      )
      if (open) {
        this.select(open.id)
        return
      }
    }
    const launch = {
      ...resolved(models, prefs),
      project: path,
      account: library.activeAccount,
      resume: thread?.id,
      update,
    }
    const count = tabs.filter((t) => here(t, library)).length
    const id = Date.now().toString(36) + '-' + ++this.seq
    const tab = {
      id,
      launch,
      transcript: thread?.transcript,
      title: update
        ? '更新 CLI'
        : thread
          ? title(thread)
          : basename(path) + (count ? ' · ' + (count + 1) : ''),
    }
    this.set({ tabs: [...tabs, tab], error: '' })
    this.select(id)
  }
  select = (id: string) => {
    if (!this.state.tabs.some((t) => t.id === id && here(t, this.state.library))) return
    this.lastTabs.set(this.key(), id)
    this.set({ activeId: id })
  }
  moveTab = (id: string, target: string) => {
    const { tabs, library } = this.state
    const visible = tabs.filter((t) => here(t, library))
    const from = visible.findIndex((t) => t.id === id)
    const to = visible.findIndex((t) => t.id === target)
    if (from < 0 || to < 0 || from === to) return
    visible.splice(to, 0, visible.splice(from, 1)[0])
    let index = 0
    this.set({ tabs: tabs.map((t) => (here(t, library) ? visible[index++] : t)) })
  }
  private restore() {
    const tabs = this.state.tabs.filter((t) => here(t, this.state.library) && t.ended === undefined)
    const tab = tabs.find((t) => t.id === this.lastTabs.get(this.key())) ?? tabs.at(-1)
    if (tab) this.select(tab.id)
    else this.create()
  }
  ended = (id: string, code: number, failure?: string) => {
    this.set({ tabs: this.state.tabs.map((t) => (t.id === id ? { ...t, ended: code, failure } : t)) })
    if (this.state.activeId === id) {
      void this.history()
      void this.refreshAccount()
    }
  }
  close = async (id: string) => {
    const tab = this.state.tabs.find((t) => t.id === id)
    if (!tab) return
    try {
      if (tab.ended === undefined) await invoke('terminal_close', { id })
      const { tabs, activeId, library } = this.state
      const rest = tabs.filter((t) => t.id !== id)
      const active = activeId === id ? rest.filter((t) => here(t, library)).at(-1)?.id : activeId
      this.set({ tabs: rest, activeId: active })
      if (active) this.lastTabs.set(this.key(), active)
    } catch (e) {
      this.fail(e)
    }
  }
  async start() {
    if (!isTauri()) {
      this.set({ connecting: false, error: '终端需要桌面运行环境。请启动 better-cli。' })
      return
    }
    try {
      await listen<{
        id: string
        state: {
          thread: string
          busy: boolean
          routed?: string
          settings?: { model: string; effort?: string }
        }
      }>('terminal-state', (e) => {
        const { id, state: v } = e.payload
        if (!v.busy && this.state.tabs.some((t) => t.id === id && t.busy && here(t, this.state.library)))
          void this.history()
        this.set({
          tabs: this.state.tabs.map((t) =>
            t.id === id
              ? {
                  ...t,
                  thread: v.thread,
                  busy: v.busy,
                  routed:
                    v.routed ??
                    ((v.busy && !t.busy) || v.thread !== t.thread || v.settings ? undefined : t.routed),
                  model: v.settings?.model ?? t.model,
                  effort: v.settings ? (v.settings.effort ?? undefined) : t.effort,
                }
              : t,
          ),
        })
      })
      await listen<Packet>('codex-event', (ev) => this.event(ev.payload))
      await this.change({ op: 'load' })
    } catch (e) {
      this.set({ connecting: false, error: String(e) })
    }
  }
  change = async (change: Record<string, unknown>, incoming?: Thread) => {
    if (this.state.loading || this.state.loginId || (this.state.connecting && change.op !== 'load'))
      return false
    this.set({ loading: true, error: '' })
    try {
      const prev = this.state.library
      const library = await invoke<Library>('library', { change })
      const changed =
        library.activeProject !== prev.activeProject ||
        library.activeAccount !== prev.activeAccount ||
        change.op === 'load'
      if (!changed) {
        this.set({ library })
        return true
      }
      this.epoch++
      const prefs = readPrefs(library)
      this.set({ library, prefs, archived: false, activeId: undefined, threads: [], next: undefined })
      if (library.activeAccount !== prev.activeAccount || change.op === 'load') {
        const connect = this.reconnect()
        if (prefs.model || prefs.effort) {
          await Promise.race([connect, new Promise((resolve) => setTimeout(resolve, 3000))])
        }
        if (incoming) this.create(incoming)
        else this.restore()
        await connect
      } else {
        this.restore()
        void this.history()
      }
      return true
    } catch (e) {
      this.set({ connecting: false, error: String(e) })
      return false
    } finally {
      this.set({ loading: false })
    }
  }
  reconnect = async () => {
    const epoch = ++this.epoch
    this.set({
      session: undefined,
      connecting: true,
      models: [],
      account: undefined,
      limits: undefined,
      loginId: undefined,
      error: '',
      threads: [],
      next: undefined,
    })
    try {
      const session = await invoke<Session>('connect')
      if (epoch !== this.epoch) return
      if (session.account !== this.state.library.activeAccount) throw new Error('账号已变更，请重新载入')
      this.set({ session })
      void this.history()
      await this.identify()
    } catch (e) {
      if (epoch === this.epoch) this.fail(e)
    } finally {
      if (epoch === this.epoch) this.set({ connecting: false })
    }
  }
  refreshAccount = async () => {
    if (!this.state.session || this.state.connecting) return
    try {
      const { account } = await this.call<{ account: Account | null }>('account/read')
      if (
        (account?.email ?? '') !== (this.state.account?.email ?? '') ||
        account?.type !== this.state.account?.type
      )
        await this.identify()
      else if (account?.type === 'chatgpt') {
        const { rateLimits } = await this.call<{ rateLimits: Limits }>('account/rateLimits/read')
        this.set({ limits: rateLimits })
      }
    } catch {
      /* Sidebar refresh is optional. The terminal stays usable offline. */
    }
  }
  identify = async () => {
    const n = ++this.refreshing
    const generation = this.state.session?.generation
    const valid = () => n === this.refreshing && generation === this.state.session?.generation
    try {
      const { account, requiresOpenaiAuth } = await this.call<{
        account: Account | null
        requiresOpenaiAuth: boolean
      }>('account/read')
      if (!valid()) return
      this.set({
        account: account ?? (requiresOpenaiAuth === false ? { type: 'CLI 自定义提供商' } : undefined),
        limits: undefined,
      })
      if (account?.type === 'chatgpt') {
        void this.call<{ rateLimits: Limits }>('account/rateLimits/read')
          .then((r) => {
            if (valid()) this.set({ limits: r.rateLimits })
          })
          .catch(() => {})
      }
      const models: Model[] = []
      let cursor: string | undefined
      do {
        const page: Page<Model> = await this.call('model/list', { cursor })
        models.push(...page.data)
        cursor = page.nextCursor
      } while (cursor && valid() && models.length < 500)
      if (valid()) this.set({ models })
    } catch (e) {
      if (valid()) this.fail(e)
    }
  }

  login = async () => {
    if (!this.state.session || this.state.loginId || this.state.account) return
    this.set({ loginId: 'pending', error: '' })
    try {
      const { loginId } = await this.call<{ loginId: string }>('account/login/start')
      if (this.state.loginId === 'pending') this.set({ loginId })
    } catch (e) {
      this.set({ error: String(e), loginId: undefined })
    }
  }
  cancelLogin = async () => {
    const loginId = this.state.loginId
    if (!loginId || loginId === 'pending') return
    try {
      await this.call('account/login/cancel', { loginId })
    } catch (e) {
      this.fail(e)
    } finally {
      this.set({ loginId: undefined })
    }
  }
  logout = async () => {
    if (this.state.library.activeAccount === 1) return
    try {
      this.set({ loading: true, error: '' })
      await this.call('account/logout')
      await this.identify()
    } catch (e) {
      this.fail(e)
    } finally {
      this.set({ loading: false })
    }
  }

  setArchiveView = () => {
    this.set({ archived: !this.state.archived, threads: [], next: undefined })
    void this.history()
  }
  archive = async (t: Thread) => {
    const others = this.state.tabs.filter(
      (tab) =>
        here(tab, this.state.library) && tab.ended == null && (tab.thread ?? tab.launch.resume) === t.id,
    )
    if (others.some((tab) => tab.busy)) {
      this.fail('会话仍在执行，请等待完成或在终端中停止任务。')
      return false
    }
    try {
      this.set({ loading: true, error: '' })
      if (!this.state.archived) {
        for (const tab of others) {
          await this.close(tab.id)
          if (this.state.tabs.some((o) => o.id === tab.id)) return false
        }
      }
      await this.call(this.state.archived ? 'thread/unarchive' : 'thread/archive', { threadId: t.id })
      await this.history()
      return true
    } catch (e) {
      this.fail(e)
      return false
    } finally {
      this.set({ loading: false })
    }
  }
  quickApprove = async () => {
    if (this.state.changing) return
    const t = this.state.tabs.find((t) => t.id === this.state.activeId)
    if (!t || t.ended != null || t.launch.update) return
    try {
      await invoke('terminal_input', { id: t.id, data: 'y' })
    } catch (e) {
      this.fail(e)
    }
  }
  switchModel = async (model: string, effort?: string) => {
    const tab = this.state.tabs.find((t) => t.id === this.state.activeId)
    const info =
      this.state.models.find((m) => m.model === model) ?? this.state.models.find((m) => m.isDefault)
    if (this.state.changing) return
    if (!info || (model && model !== info.model)) {
      this.fail('未找到该模型，请刷新模型列表。')
      return
    }
    const values = { model: info.model, effort: effort || info.defaultReasoningEffort }
    if (!tab || tab.ended != null) {
      this.prefs(values)
      return
    }
    if (!tab.thread || tab.launch.update) {
      this.fail('当前终端尚未进入会话。')
      return
    }
    if (tab.busy) {
      this.fail('请等当前任务结束，再切换模型。')
      return
    }
    const picker = this.pickers.get(tab.id)
    if (!picker) {
      this.fail('终端还未就绪。')
      return
    }
    this.set({ changing: true, error: '' })
    try {
      await picker(values, tab.thread)
      const current = this.state.tabs.find(
        (t) => t.id === tab.id && t.thread === tab.thread && t.ended == null,
      )
      if (!current || current.model !== values.model || current.effort !== values.effort)
        throw Error('终端没有确认模型切换，请检查右侧提示。')
      if (this.state.activeId === tab.id) this.prefs(values)
    } catch (e) {
      this.fail(e)
    } finally {
      this.set({ changing: false })
    }
  }
  transfer = async (target: number) => {
    const { session, tabs, activeId } = this.state
    const tab = tabs.find((t) => t.id === activeId)
    if (!session || !tab?.thread || tab.busy || tab.ended != null) return false
    this.set({ loading: true, error: '' })
    try {
      const incoming = await invoke<Thread>('transfer', {
        generation: session.generation,
        thread: tab.thread,
        target,
        readOnly: tab.launch.sandbox === 'read-only' || this.state.prefs.sandbox === 'read-only',
      })
      this.set({ loading: false })
      return await this.change({ op: 'selectAccount', id: target }, incoming)
    } catch (e) {
      this.fail(e)
      return false
    } finally {
      this.set({ loading: false })
    }
  }
  history = async (more = false) => {
    if (!this.state.library.activeProject || !this.state.session) return
    const epoch = this.epoch
    const serial = ++this.serial
    try {
      const page = await this.call<Page<Thread>>('thread/list', {
        archived: !!this.state.archived,
        cursor: more ? this.state.next : undefined,
      })
      if (epoch !== this.epoch || serial !== this.serial) return
      const all = more ? [...this.state.threads, ...page.data] : page.data
      this.set({ threads: [...new Map(all.map((t) => [t.id, t])).values()], next: page.nextCursor })
    } catch (e) {
      if (epoch === this.epoch) this.fail(e)
    }
  }

  private event({ generation, message }: Packet) {
    if (generation !== this.state.session?.generation) return
    const { method, params: p, id } = message
    if (id != null) {
      void invoke('reply', { generation, id, result: null }).catch(this.fail)
      return
    }
    switch (method) {
      case 'studio/disconnected':
        this.epoch++
        this.set({
          connecting: false,
          session: undefined,
          loginId: undefined,
          error: '侧栏连接已断开。已有终端可继续使用。',
        })
        return
      case 'account/updated':
        void this.identify()
        return
      case 'account/login/completed':
        this.set({ loginId: undefined, error: p.success ? '' : String(p.error || '登录已取消') })
        void this.identify()
        return
      case 'account/rateLimits/updated':
        this.set({ limits: p.rateLimits as Limits })
        return
    }
  }
}
export const studio = new Studio()
export type StudioState = ReturnType<Studio['snapshot']>
