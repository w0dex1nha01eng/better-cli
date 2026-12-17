import { useEffect, useState, useRef, type ReactNode } from 'react'
import { ArrowUpRight, Check, Loader2, LogOut, Pencil, Plus, RefreshCw, UserRound, X } from 'lucide-react'
import { studio, type StudioState } from './studio'
import { remainingQuota, type WindowLimit } from './protocol'

export function Modal({
  title,
  close,
  children,
}: {
  title: string
  close?: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current!
    d.showModal()
    return () => d.close()
  }, [])
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        close?.()
      }}
      onClick={(e) => {
        if (e.target === ref.current) close?.()
      }}
    >
      <div className="dialog-inner">
        <div className="line modal-heading">
          <h2>{title}</h2>
          {close && (
            <button className="icon" aria-label="关闭" onClick={close}>
              <X />
            </button>
          )}
        </div>
        {children}
      </div>
    </dialog>
  )
}

function Meter({ limit }: { limit: WindowLimit }) {
  const mins = limit.windowDurationMins
  const label = !mins
    ? '用量'
    : mins % 1440 === 0
      ? mins / 1440 + ' 天'
      : mins % 60 === 0
        ? mins / 60 + ' 小时'
        : mins + ' 分钟'
  const { left, level } = remainingQuota(limit)
  return (
    <div className="meter" data-quota={level}>
      <div className="line">
        <span>{label}额度剩余</span>
        <strong>{left}%</strong>
      </div>
      <div className="track">
        <div style={{ width: left + '%' }} />
      </div>
      {limit.resetsAt && (
        <small>
          {new Date(limit.resetsAt * 1000).toLocaleString('zh-CN', {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          })}{' '}
          重置
        </small>
      )}
    </div>
  )
}

export function Accounts({ s, close }: { s: StudioState; close: () => void }) {
  const [edit, setEdit] = useState<number | null>(null)
  const [label, setLabel] = useState('')
  const [transfer, setTransfer] = useState<number>()
  const tab = s.tabs.find((t) => t.id === s.activeId)
  const [logout, setLogout] = useState(false)
  const switchAccount = async (change: Record<string, unknown>) => {
    setLogout(false)
    if (!(await studio.change(change))) return
    setEdit(null)
  }
  const { accounts, activeAccount } = s.library
  const locked = s.connecting || s.loading || !!s.loginId
  return (
    <Modal title="账号管理" close={close}>
      <p className="subtle">
        所有账号共用项目列表和本地文件。切换后，原账号的终端仍在后台运行。返回原账号即可继续。
      </p>
      {transfer !== undefined && (
        <div className="transfer">
          <b>接续到 {accounts.find((a) => a.id === transfer)?.label}？</b>
          <p className="subtle">
            会将本会话已保存的对话、命令输出和文件差异写入目标账号的本地新会话，其中可能含敏感信息。下一次发送时模型会使用这些记录。运行中任务、附件原件及登录凭据不会迁移。
          </p>
          <div className="actions">
            <button className="quiet" disabled={locked} onClick={() => setTransfer(undefined)}>
              取消
            </button>
            <button
              className="primary"
              disabled={locked || tab?.busy}
              onClick={async () => {
                if (await studio.transfer(transfer)) close()
              }}
            >
              {s.loading ? '正在接续…' : '确认接续'}
            </button>
          </div>
        </div>
      )}
      <div className="account-list">
        {accounts.map((ac) => (
          <div key={ac.id} className={'account-entry ' + (ac.id === activeAccount ? 'selected' : '')}>
            <button
              disabled={locked || transfer !== undefined || ac.id === activeAccount}
              onClick={() => switchAccount({ op: 'selectAccount', id: ac.id })}
            >
              <span className="avatar">
                <UserRound />
              </span>
              <div className="truncate">
                {ac.label}
                <small>
                  {ac.id === activeAccount && s.account
                    ? s.account.email || s.account.type
                    : ac.id === 1
                      ? '使用本机 Codex 登录状态'
                      : '独立登录环境'}
                </small>
              </div>
              {ac.id === activeAccount && <Check className="accent" />}
            </button>
            {ac.id !== activeAccount && tab?.thread && tab.ended == null && (
              <button
                className="carry"
                disabled={locked || tab.busy}
                title={tab.busy ? '请先等待当前任务结束' : '用此账号继续当前会话'}
                onClick={() => setTransfer(ac.id)}
              >
                接续
              </button>
            )}
            <button
              disabled={locked}
              className="icon"
              title="修改名称"
              onClick={() => {
                setLabel(ac.label)
                setEdit(ac.id)
              }}
            >
              <Pencil size={14} />
            </button>
          </div>
        ))}
      </div>
      {edit !== null ? (
        <form
          className="line edit"
          onSubmit={async (e) => {
            e.preventDefault()
            await switchAccount({ op: edit === 0 ? 'addAccount' : 'renameAccount', id: edit, label })
          }}
        >
          <input
            autoFocus
            placeholder="账号名称，如「工作」"
            maxLength={40}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
          <button type="button" className="quiet" onClick={() => setEdit(null)}>
            取消
          </button>
          <button className="primary" disabled={!label.trim() || locked}>
            {edit === 0 ? '创建并切换' : '保存'}
          </button>
        </form>
      ) : (
        <button
          className="add-account"
          disabled={locked}
          onClick={() => {
            setEdit(0)
            setLabel('')
          }}
        >
          <Plus /> 添加账号
        </button>
      )}
      {s.connecting ? (
        <div className="hint">
          <Loader2 className="spin" />
          正在连接官方 CLI…
        </div>
      ) : !s.session ? (
        <button className="primary wide" onClick={studio.reconnect}>
          重新连接
        </button>
      ) : !s.account ? (
        <div className="login">
          <p className="subtle">
            {activeAccount === 1
              ? '登录将同步到本机官方 CLI。'
              : '将打开官方登录页。请在浏览器中选择相应的 ChatGPT 账号。'}
          </p>
          {s.loginId ? (
            <div className="line">
              <span className="hint">
                <Loader2 className="spin" />
                等待浏览器完成登录
              </span>
              <button className="quiet" disabled={s.loginId === 'pending'} onClick={studio.cancelLogin}>
                取消登录
              </button>
            </div>
          ) : (
            <button className="primary wide" disabled={locked} onClick={studio.login}>
              使用 ChatGPT 登录 <ArrowUpRight />
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="line">
            <strong>{s.account.planType?.toUpperCase() || s.account.type}</strong>
            <button className="quiet" onClick={studio.identify}>
              <RefreshCw />
              刷新
            </button>
          </div>
          {s.limits?.primary && <Meter limit={s.limits.primary} />}
          {s.limits?.secondary && <Meter limit={s.limits.secondary} />}
          {!s.limits?.primary && !s.limits?.secondary && (
            <p className="subtle">已登录。当前未获取到额度信息。</p>
          )}
          {activeAccount !== 1 &&
            (logout ? (
              <div className="line">
                <span>退出前请先关闭该账号的终端。</span>
                <button className="quiet" onClick={() => setLogout(false)}>
                  取消
                </button>
                <button
                  className="danger"
                  disabled={locked}
                  onClick={() => {
                    setLogout(false)
                    void studio.logout()
                  }}
                >
                  退出
                </button>
              </div>
            ) : (
              <button className="quiet" disabled={locked} onClick={() => setLogout(true)}>
                <LogOut />
                退出登录
              </button>
            ))}
        </>
      )}
      {s.error && <p className="error-text">{s.error}</p>}
    </Modal>
  )
}
