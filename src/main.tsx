import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { open } from '@tauri-apps/plugin-dialog'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import {
  BrainCircuit,
  Check,
  ChevronDown,
  ChevronsUpDown,
  ClipboardPaste,
  Copy,
  Cpu,
  Folder,
  FolderOpen,
  FolderPlus,
  History,
  LoaderCircle,
  Minus,
  PanelLeft,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  SquareTerminal,
  Trash2,
  X,
  CircleAlert,
  Terminal as Prompt,
  Archive,
  ArchiveRestore,
  Download,
  BookOpen,
  Power,
  Layers,
} from 'lucide-react'
import { studio } from './studio'
import { Accounts, Modal } from './Dialogs'
import {
  basename,
  choose,
  effortNames,
  here,
  type Thread,
  resolved,
  title,
  type Project,
  type Tab,
  type WindowLimit,
  remainingQuota,
} from './protocol'
import { TerminalView, clipboard, focusTerminal } from './TerminalView'
import mark from './mark.svg'
import { Sidebar, useTabDrag } from './Layout'
import './styles.css'

type Dialog =
  | { kind: 'archive'; item: Thread }
  | { kind: 'manual' | 'update' | 'transcript' }
  | { kind: 'accounts' | 'settings' | 'search' | 'quit' | 'running' }
  | { kind: 'remove'; project: Project }
  | { kind: 'close'; tab: Tab }
function shortDate(time: number) {
  const d = new Date(time * 1000)
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}
function Quota({ window: w }: { window: WindowLimit }) {
  const mins = w.windowDurationMins
  const label = !mins
    ? '额度'
    : mins % 1440 === 0
      ? mins / 1440 + ' 天'
      : mins % 60 === 0
        ? mins / 60 + ' 小时'
        : mins + ' 分钟'
  const { left, level } = remainingQuota(w)
  return (
    <div
      className="quota"
      data-quota={level}
      title={w.resetsAt ? '重置时间 ' + new Date(w.resetsAt * 1000).toLocaleString('zh-CN') : label + '剩余'}
    >
      <span>{label}</span>
      <div className="track">
        <div style={{ width: left + '%' }} />
      </div>
      <strong>{left}%</strong>
    </div>
  )
}

function App() {
  const s = useSyncExternalStore(studio.subscribe, studio.snapshot)
  const lib = s.library
  const project = lib.projects.find((p) => p.id === lib.activeProject)
  const profile = lib.accounts.find((a) => a.id === lib.activeAccount)
  const visibleTabs = s.tabs.filter((t) => here(t, lib))
  const active = visibleTabs.find((t) => t.id === s.activeId)
  const live = s.tabs.filter((t) => t.ended == null)
  const liveModel = active?.ended == null ? active?.model : undefined
  const selection = {
    ...s.prefs,
    ...(liveModel && active ? { model: active.model, effort: active.effort } : {}),
  }
  const { current, efforts } = choose(s.models, selection)
  const prefs = resolved(s.models, selection)
  const [dialog, setDialog] = useState<Dialog>()
  const [filter, setFilter] = useState('')
  const [collapsed, setCollapsed] = useState(
    import.meta.env.MODE !== 'smoke' && localStorage.getItem('fold') === 'yes',
  )
  const [font, setFont] = useState(Number(localStorage.getItem('fontSize')) || 15)
  const drag = useTabDrag(studio.moveTab, focusTerminal)
  const activeRef = useRef<HTMLDivElement>(null)
  const locked = s.changing || s.loading || s.connecting || !!s.loginId
  const close = () => {
    setDialog(undefined)
    requestAnimationFrame(focusTerminal)
  }
  const add = async () => {
    if (locked) return
    try {
      const path = await open({ directory: true, multiple: false, title: '选择工作目录' })
      if (path) await studio.change({ op: 'project', path })
    } catch (e) {
      studio.fail(e)
    }
  }
  const create = () => {
    if (project) studio.create()
    else void add()
  }
  const showSearch = () => {
    setFilter('')
    setDialog({ kind: 'search' })
  }
  const toggle = () => {
    setCollapsed((v) => {
      localStorage.setItem('fold', v ? 'no' : 'yes')
      return !v
    })
    requestAnimationFrame(focusTerminal)
  }
  const resize = (delta: number) => {
    setFont((old) => {
      const next = delta === 0 ? 15 : Math.min(26, Math.max(11, old + delta))
      localStorage.setItem('fontSize', String(next))
      return next
    })
    if (!dialog) requestAnimationFrame(focusTerminal)
  }
  const closeTab = (tab: Tab) => {
    if (tab.ended != null) void studio.close(tab.id)
    else setDialog({ kind: 'close', tab })
  }
  const refresh = () => {
    void studio.refreshAccount()
    void studio.history()
  }
  useEffect(() => {
    if (!isTauri()) return
    const unsub = listen('ask-quit', () => setDialog({ kind: 'quit' }))
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') refresh()
    }, 60000)
    const onFocus = () => {
      refresh()
      focusTerminal()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      void unsub.then((fn) => fn())
      clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [])
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (dialog || !e.ctrlKey || e.altKey || e.metaKey) return
      const k = e.key.toLowerCase()
      if (e.shiftKey && k === 'b') {
        e.preventDefault()
        toggle()
      } else if (e.shiftKey && k === 't') {
        e.preventDefault()
        if (!locked) create()
      } else if (['+', '=', '0', '-'].includes(k)) {
        e.preventDefault()
        resize(k === '-' ? -1 : k === '0' ? 0 : 1)
      }
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  })
  useEffect(() => {
    const tab = activeRef.current
    focusTerminal()
    if (!tab?.parentElement) return
    const reveal = () => tab.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(tab.parentElement)
    return () => observer.disconnect()
  }, [s.activeId])
  const history = (search: string) => {
    const threads = s.threads.filter((t) => title(t).toLowerCase().includes(search.toLowerCase()))
    return (
      <>
        {threads.map((t) => (
          <div className="history-line" key={t.id}>
            <button
              className="history-item"
              disabled={locked}
              title={title(t) + ' · 在终端中恢复'}
              onClick={() => {
                close()
                if (s.archived) {
                  setDialog({ kind: 'archive', item: t })
                  return
                }
                studio.create(t)
              }}
            >
              <History />
              <span className="truncate">{title(t)}</span>
              <time>{shortDate(t.updatedAt)}</time>
            </button>
            <button
              className="icon close-history"
              title={s.archived ? '恢复会话' : '关闭并归档会话'}
              onClick={() => setDialog({ kind: 'archive', item: t })}
            >
              {s.archived ? <ArchiveRestore /> : <X />}
            </button>
          </div>
        ))}
        {!threads.length && (
          <div className="muted empty-history">
            {search
              ? '未找到匹配的会话'
              : !project
                ? '先选择项目'
                : s.connecting
                  ? '正在加载…'
                  : '此项目暂无会话'}
          </div>
        )}
        {s.next && (
          <button className="quiet more" onClick={() => studio.history(true)}>
            加载更多
          </button>
        )}
      </>
    )
  }
  const openTab = async (t: Tab) => {
    if (locked) return
    const p = lib.projects.find((p) => p.path === t.launch.project)
    if (!p) return
    close()
    if (p.id !== lib.activeProject || t.launch.account !== lib.activeAccount) {
      if (!(await studio.change({ op: 'selectPair', project: p.id, account: t.launch.account }))) return
    }
    studio.select(t.id)
    focusTerminal()
  }
  const backend = s.session?.client.match(/\/(\d+\.\d+\.\d+[^ ]*)/)?.[1]
  const accountSummary = s.account?.email || s.account?.type || (s.connecting ? '连接中…' : '管理账号与登录')
  return (
    <div className="workspace">
      {!collapsed && (
        <Sidebar>
          <div className="brand">
            <button
              className="manual-link"
              title="打开使用手册"
              onClick={() => setDialog({ kind: 'manual' })}
            >
              <img width={31} src={mark} />
              better-cli
            </button>
            <button className="icon" onClick={toggle} title="收起侧栏  Ctrl+Shift+B">
              <PanelLeft />
            </button>
          </div>
          <button className="primary launch" disabled={locked} onClick={create}>
            <Plus />
            新建终端<kbd>Ctrl ⇧ T</kbd>
          </button>
          <section className="projects">
            <div className="caption">
              项目
              <button className="icon" disabled={locked} title="添加项目" onClick={add}>
                <FolderPlus />
              </button>
            </div>
            <div className="scroll">
              {lib.projects.map((p) => {
                const count = live.filter(
                  (t) => t.launch.project === p.path && t.launch.account === lib.activeAccount,
                ).length
                return (
                  <div className={'project ' + (project?.id === p.id ? 'selected' : '')} key={p.id}>
                    <button
                      className="project-name"
                      title={p.path}
                      disabled={locked}
                      onClick={() => {
                        if (p.id !== lib.activeProject) void studio.change({ op: 'selectProject', id: p.id })
                        else if (!active) studio.create()
                        else focusTerminal()
                      }}
                    >
                      {project?.id === p.id ? <FolderOpen /> : <Folder />}
                      <span className="truncate">{basename(p.path)}</span>
                    </button>
                    {!!count && (
                      <span className="count" title={count + ' 个运行中的终端'}>
                        {count}
                      </span>
                    )}
                    <button
                      title="移出项目列表"
                      disabled={locked}
                      className="icon remove"
                      onClick={() => setDialog({ kind: 'remove', project: p })}
                    >
                      <Trash2 />
                    </button>
                  </div>
                )
              })}
              {!lib.projects.length && (
                <button className="quiet" onClick={add}>
                  <FolderPlus />
                  选择项目
                </button>
              )}
            </div>
          </section>
          <section className="history">
            <div className="caption">
              {s.archived ? '归档会话' : '最近会话'}
              <div>
                <button
                  className="icon"
                  title={s.archived ? '返回最近会话' : '查看已归档会话'}
                  onClick={studio.setArchiveView}
                >
                  {s.archived ? <History /> : <Archive />}
                </button>
                <button className="icon" title="搜索最近会话" onClick={showSearch}>
                  <Search />
                </button>
                <button className="icon" title="刷新会话和额度" onClick={refresh} disabled={locked}>
                  <RefreshCw />
                </button>
              </div>
            </div>
            <div className="scroll">{history('')}</div>
          </section>
          <section className="launch-settings">
            <div className="caption">
              会话设置
              <button
                className="icon"
                title="刷新模型列表"
                disabled={!s.session || locked}
                onClick={studio.identify}
              >
                <RefreshCw />
              </button>
            </div>
            <label>
              <Cpu />
              模型
              <span className="select">
                <select
                  aria-label="模型"
                  disabled={locked || !!active?.launch.update}
                  value={liveModel ?? prefs.model ?? ''}
                  title={liveModel ?? prefs.model ?? 'CLI 默认'}
                  onChange={(e) => void studio.switchModel(e.target.value)}
                >
                  <option value="">CLI 默认</option>
                  {liveModel && !s.models.some((m) => m.model === liveModel) && (
                    <option value={liveModel}>{liveModel}</option>
                  )}
                  {s.models.map((m) => (
                    <option key={m.id} value={m.model} title={m.model}>
                      {m.displayName || m.model}
                    </option>
                  ))}
                </select>
                <ChevronDown />
              </span>
            </label>
            <label>
              <BrainCircuit />
              推理
              <span className="select">
                <select
                  aria-label="推理强度"
                  disabled={locked || !!active?.launch.update || !efforts.length}
                  value={prefs.effort ?? ''}
                  onChange={(e) => void studio.switchModel(prefs.model ?? current?.model, e.target.value)}
                >
                  <option value="">默认</option>
                  {efforts.map((e) => (
                    <option key={e.reasoningEffort} value={e.reasoningEffort}>
                      {effortNames[e.reasoningEffort] || e.reasoningEffort}
                    </option>
                  ))}
                </select>
                <ChevronDown />
              </span>
            </label>
            <label title="新终端权限">
              <ShieldCheck />
              <span className="permission-label">
                <span>新终端</span>权限
              </span>
              <span className="select">
                <select
                  aria-label="权限"
                  value={prefs.sandbox}
                  onChange={(e) =>
                    studio.prefs({
                      sandbox: e.target.value === 'read-only' ? 'read-only' : 'workspace-write',
                    })
                  }
                >
                  <option value="workspace-write">工作区可写</option>
                  <option value="read-only">只读</option>
                </select>
                <ChevronDown />
              </span>
            </label>
          </section>
          <div className="account">
            <button
              className="profile"
              title="账号管理与切换"
              onClick={() => setDialog({ kind: 'accounts' })}
            >
              <span className="avatar">{(s.account?.email || profile?.label || 'C')[0].toUpperCase()}</span>
              <div className="truncate">
                {profile?.label || '账号管理'}{' '}
                {s.account?.planType && <em>{s.account.planType.toUpperCase()}</em>}
                <small>{accountSummary}</small>
              </div>
              <ChevronsUpDown />
            </button>
            {(s.limits?.primary || s.limits?.secondary) && (
              <div className="meters">
                <span className="quota-label">剩余额度</span>
                {s.limits?.primary && <Quota window={s.limits.primary} />}
                {s.limits?.secondary && <Quota window={s.limits.secondary} />}
              </div>
            )}
          </div>
        </Sidebar>
      )}
      <main>
        <header>
          {collapsed && (
            <button className="icon" title="展开侧栏  Ctrl+Shift+B" onClick={toggle}>
              <PanelLeft />
            </button>
          )}
          <div
            className="tabs"
            onWheel={(e) => {
              if (!e.deltaX && !e.ctrlKey && !e.shiftKey) e.currentTarget.scrollLeft += e.deltaY
            }}
          >
            {visibleTabs.map((t) => (
              <div
                className={'tab ' + (t.id === active?.id ? 'current' : '')}
                key={t.id}
                data-id={t.id}
                ref={t.id === active?.id ? activeRef : undefined}
              >
                <button
                  className="tab-title"
                  onPointerDown={drag.start}
                  onKeyDown={(e) => {
                    if (!e.altKey || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return
                    e.preventDefault()
                    const index = visibleTabs.indexOf(t) + (e.key === 'ArrowLeft' ? -1 : 1)
                    if (visibleTabs[index]) {
                      studio.moveTab(t.id, visibleTabs[index].id)
                      const button = e.currentTarget
                      requestAnimationFrame(() =>
                        button.scrollIntoView({ block: 'nearest', inline: 'nearest' }),
                      )
                    }
                  }}
                  title={t.title + ' · ' + (t.model ?? t.launch.model ?? 'CLI 默认')}
                  onClick={(e) => {
                    if (e.detail && drag.suppressClick.current) return
                    studio.select(t.id)
                    focusTerminal()
                  }}
                >
                  <SquareTerminal />
                  <span className="truncate">{t.title}</span>
                  {t.ended != null && <small>已退出</small>}
                </button>
                <button className="icon" title="关闭终端" onClick={() => closeTab(t)}>
                  <X />
                </button>
              </div>
            ))}
          </div>
          <button className="icon" title="新建终端  Ctrl+Shift+T" onClick={create} disabled={locked}>
            <Plus />
          </button>
          <div className="tools">
            <button
              className="quick-approve"
              title="快速审批，仅发送小写 y，不按回车"
              disabled={s.changing || !active || active.ended != null || active.launch.update}
              onClick={async () => {
                await studio.quickApprove()
                focusTerminal()
              }}
            >
              <Check />
              审批 <kbd>Y</kbd>
            </button>
            <span className="divider" />
            <button className="icon" title="复制选区" disabled={!active} onClick={() => clipboard('copy')}>
              <Copy />
            </button>
            <button
              className="icon"
              title="粘贴到终端"
              disabled={!active || active.ended != null}
              onClick={() => clipboard('paste')}
            >
              <ClipboardPaste />
            </button>
            <span className="divider" />
            <button
              className="icon"
              title="打开项目目录"
              disabled={!project}
              onClick={() => invoke('show_project').catch(studio.fail)}
            >
              <FolderOpen />
            </button>
            {active?.transcript && (
              <button className="icon" title="查看接续记录" onClick={() => setDialog({ kind: 'transcript' })}>
                <BookOpen />
              </button>
            )}
            <button
              className="icon"
              title="更新 Codex CLI"
              disabled={locked || !project}
              onClick={() => setDialog({ kind: 'update' })}
            >
              <Download />
            </button>
            <button className="icon" title="终端设置" onClick={() => setDialog({ kind: 'settings' })}>
              <Settings2 />
            </button>
          </div>
        </header>
        {s.error && (
          <div role="alert" className="alert">
            <CircleAlert />
            <span>{s.error}</span>
            <button disabled={locked} onClick={() => studio.change({ op: 'load' })}>
              重新连接
            </button>
            <button className="icon" title="关闭" onClick={() => studio.fail('')}>
              <X />
            </button>
          </div>
        )}
        <div className="terminal-area">
          {s.tabs.map((t) => (
            <TerminalView key={t.id} tab={t} visible={active?.id === t.id} fontSize={font} />
          ))}
          {!active && (
            <div className="placeholder">
              {locked ? (
                <>
                  <LoaderCircle className="spin" />
                  正在准备终端…
                </>
              ) : (
                <>
                  <Prompt size={34} />
                  <strong>{project ? '当前项目没有打开的终端' : '选择 Codex 工作目录'}</strong>
                  <button className="primary" onClick={create}>
                    {project ? <Plus /> : <FolderPlus />}
                    {project ? '新建终端' : '选择项目文件夹'}
                  </button>
                </>
              )}
            </div>
          )}
        </div>
        <footer>
          <button onClick={() => setDialog({ kind: 'running' })} title="查看全部账号和项目的运行终端">
            <i className={active && active.ended == null ? 'live' : ''} />
            {active && active.ended == null ? 'Codex CLI' : '终端'}
            {backend && ' ' + backend}
            {live.length > 1 && (
              <>
                <Layers />
                {live.length}
              </>
            )}
          </button>
          <span className="divider" />
          <span className="path truncate" title={project?.path}>
            {project?.path || '未选择项目'}
          </span>
          {liveModel && (
            <span className="model-status truncate" role="status" title={active?.routed || liveModel}>
              {s.changing
                ? '切换中…'
                : active?.routed
                  ? '本轮改用 ' + active.routed
                  : liveModel + (active?.effort ? ' · ' + (effortNames[active.effort] ?? active.effort) : '')}
            </span>
          )}
          <button className="foot-account" onClick={() => setDialog({ kind: 'accounts' })}>
            {profile?.label}
            <ChevronsUpDown />
          </button>
          <span className="divider" />
          <button className="icon" title="缩小字号" onClick={() => resize(-1)}>
            <Minus />
          </button>
          <button title="恢复默认字号" onClick={() => resize(0)}>
            {font}px
          </button>
          <button className="icon" title="放大字号" onClick={() => resize(1)}>
            <Plus />
          </button>
        </footer>
      </main>
      {dialog?.kind === 'manual' && (
        <Modal title="better-cli 使用手册" close={close}>
          <article className="guide">
            <h3>项目与终端</h3>
            <p>
              选择本地目录后，应用会启动官方 Codex
              CLI。拖动侧栏右边缘可调整宽度，双击恢复默认。拖动顶部标签可调整顺序，标签获得焦点时也可按 Alt +
              左右方向键移动。点击底部状态可查看所有后台终端。
            </p>
            <h3>快速审批</h3>
            <p>
              看到 CLI 的审批提示后，点击顶部「审批 Y」向当前终端发送一次小写
              y。不会发送回车。在普通输入框中使用时会输入字母 y。
            </p>
            <h3>模型与推理</h3>
            <p>
              在空白输入框中，侧栏会通过原生 /model
              命令切换模型和推理强度。右侧确认后，新终端也会沿用所选偏好。任务执行中、有草稿或菜单打开时请先处理，再切换。权限选项只用于新终端。
            </p>
            <h3>换账号继续</h3>
            <p>
              先在账号管理中添加并登录另一个账号。返回原对话，等当前轮次结束，点击目标账号旁的「接续」。确认后会创建独立会话并带入已保存的对话、命令和文件变更。点击右上角书本图标可查看本次接续内容。原账号终端保留。
            </p>
            <p>
              直接点击账号只切换工作区视图。附件原件、运行中的命令、内部推理和账号专属状态不会迁移。超长会话受模型上下文限制。
            </p>
            <h3>关闭与恢复</h3>
            <p>
              标签的 × 结束进程。最近会话的 ×
              归档记录，点击归档图标可恢复。关窗口会隐藏到后台。再次启动应用或点托盘可返回，彻底退出请用设置里的「退出应用」。系统注销或重启将结束进程。
            </p>
            <h3>更新与快捷键</h3>
            <p>顶部下载按钮会在单独的终端启动官方 codex update。按 CLI 提示操作，更新后重开终端。</p>
            <p>
              Ctrl+Shift+B 折叠侧栏 · Ctrl+Shift+T 新建终端
              <br />
              Ctrl+Shift+C 复制选区 · Ctrl+Shift+V 粘贴
            </p>
          </article>
        </Modal>
      )}
      {dialog?.kind === 'transcript' && (
        <Modal title="本次接续记录" close={close}>
          <pre className="transcript">{active?.transcript}</pre>
        </Modal>
      )}
      {dialog?.kind === 'update' && (
        <Modal title="更新 Codex CLI" close={close}>
          <p className="subtle">
            在独立终端中启动官方 <code>codex update</code>。正在运行的终端将继续使用原版本。
          </p>
          <p className="subtle">{s.session?.cli}</p>
          <div className="actions">
            <button className="quiet" onClick={close}>
              取消
            </button>
            <button
              className="primary"
              onClick={() => {
                close()
                studio.create(undefined, true)
              }}
            >
              <Download />
              开始更新
            </button>
          </div>
        </Modal>
      )}
      {dialog?.kind === 'archive' && (
        <Modal title={s.archived ? '恢复这条会话？' : '关闭并归档这条会话？'} close={close}>
          <p className="subtle">{title(dialog.item)}</p>
          <p>
            {s.archived
              ? '恢复到最近会话列表。'
              : '这会关闭对应的终端并收起记录。未发送的输入会丢失，已保存的对话可以从归档恢复。'}
          </p>
          <div className="actions">
            <button className="quiet" onClick={close}>
              取消
            </button>
            <button
              disabled={locked}
              className="primary"
              onClick={async () => {
                await studio.archive(dialog.item)
                close()
              }}
            >
              {s.archived ? '恢复会话' : '关闭并归档'}
            </button>
          </div>
        </Modal>
      )}
      {dialog?.kind === 'accounts' && <Accounts s={s} close={close} />}
      {dialog?.kind === 'settings' && (
        <Modal title="终端设置" close={close}>
          <div className="line setting">
            终端字号
            <div className="line">
              <button className="icon" onClick={() => resize(-1)}>
                <Minus />
              </button>
              {font} px
              <button className="icon" onClick={() => resize(1)}>
                <Plus />
              </button>
            </div>
          </div>
          <div className="line setting">
            辅助服务
            <button
              className="quiet"
              disabled={locked}
              onClick={() => {
                close()
                void studio.reconnect()
              }}
            >
              <RefreshCw />
              {s.session ? '已连接 · 刷新' : '重新连接'}
            </button>
          </div>
          <p className="subtle">{s.session?.cli || '请检查 PATH 或 CODEX_STUDIO_CLI。'}</p>
          <div className="line setting">
            <button className="quiet" onClick={() => setDialog({ kind: 'manual' })}>
              <BookOpen />
              使用手册
            </button>
            <button className="quiet" disabled={!project} onClick={() => setDialog({ kind: 'update' })}>
              <Download />
              更新 CLI
            </button>
          </div>
          <p className="subtle">
            Ctrl+Shift+C 复制选区，Ctrl+Shift+V 粘贴。无选区时，Ctrl+C 交给 Codex 处理。
          </p>
          <button className="quiet" onClick={() => setDialog({ kind: 'running' })}>
            <Layers />
            查看运行中的终端 ({live.length})
          </button>
          <div className="line setting">
            <small>better-cli 0.3.0 · {s.session?.platform}</small>
            <button className="danger" onClick={() => setDialog({ kind: 'quit' })}>
              <Power />
              退出应用
            </button>
          </div>
        </Modal>
      )}
      {dialog?.kind === 'search' && (
        <Modal title="搜索最近会话" close={close}>
          <input
            autoFocus
            value={filter}
            placeholder="搜索当前项目已加载的会话"
            onChange={(e) => setFilter(e.target.value)}
          />
          <div className="results">{history(filter)}</div>
        </Modal>
      )}
      {dialog?.kind === 'running' && (
        <Modal title="运行中的终端" close={close}>
          {!live.length && <p className="subtle">没有运行中的终端。</p>}
          {live.map((t) => (
            <div className="line running" key={t.id}>
              <button disabled={locked} onClick={() => openTab(t)}>
                <SquareTerminal />
                <span className="truncate">
                  {t.title}
                  <small>
                    {lib.accounts.find((a) => a.id === t.launch.account)?.label} · {t.launch.project}
                  </small>
                </span>
                {t.id === s.activeId && <Check />}
              </button>
              <button className="icon" onClick={() => closeTab(t)} title="关闭终端">
                <X />
              </button>
            </div>
          ))}
        </Modal>
      )}
      {dialog?.kind === 'remove' && (
        <Modal title="移出共享项目列表？" close={close}>
          <p className="subtle">{dialog.project.path}</p>
          {live.some((t) => t.launch.project === dialog.project.path) ? (
            <>
              <p>请先关闭这个项目在各账号下运行的终端。</p>
              <button className="quiet" onClick={() => setDialog({ kind: 'running' })}>
                查看终端
              </button>
            </>
          ) : (
            <>
              <p>所有账号都将移除此列表项，磁盘文件会保留。</p>
              <div className="actions">
                <button className="quiet" onClick={close}>
                  取消
                </button>
                <button
                  className="danger"
                  onClick={() => {
                    void studio.change({ op: 'forgetProject', id: dialog.project.id })
                    close()
                  }}
                >
                  移除
                </button>
              </div>
            </>
          )}
        </Modal>
      )}
      {(dialog?.kind === 'close' || dialog?.kind === 'quit') && (
        <Modal title={dialog.kind === 'close' ? '关闭当前终端？' : '退出 better-cli？'} close={close}>
          <p className="subtle">
            {dialog.kind === 'close'
              ? dialog.tab.title
              : '共 ' + live.length + ' 个终端，包含后台运行的项目和账号。'}
            <br />
            关闭会中断其中正在执行的任务，未发送的输入会丢失。
          </p>
          <div className="actions">
            <button className="quiet" onClick={close}>
              取消
            </button>
            <button
              className="danger"
              onClick={() => {
                if (dialog.kind === 'quit') void getCurrentWindow().destroy().catch(studio.fail)
                else if (dialog.kind === 'close') {
                  void studio.close(dialog.tab.id)
                  close()
                }
              }}
            >
              {dialog.kind === 'quit' ? '关闭全部并退出' : '关闭终端'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
void studio.start()
