import { runModelMacro, hasIdlePrompt } from './modelMacro'
import { useLayoutEffect, useRef, useState } from 'react'
import { Channel, invoke } from '@tauri-apps/api/core'
import { emit } from '@tauri-apps/api/event'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import '@xterm/xterm/css/xterm.css'
import { LoaderCircle, RotateCw } from 'lucide-react'
import { studio } from './studio'
import type { Tab } from './protocol'

const instances = new Map<string, Terminal>()
export function focusTerminal() {
  const id = studio.snapshot().activeId
  if (id && !document.querySelector('dialog[open]')) instances.get(id)?.focus()
}
export async function clipboard(action: 'copy' | 'paste') {
  const id = studio.snapshot().activeId
  const term = id && instances.get(id)
  if (!term) return
  try {
    if (action === 'copy') {
      if (!term.hasSelection()) {
        studio.fail('请先在终端中选中需要复制的文字。')
        return
      }
      await navigator.clipboard.writeText(term.getSelection())
    } else {
      const text = await navigator.clipboard.readText()
      if (studio.snapshot().activeId === id && !studio.snapshot().changing && text) term.paste(text)
    }
    term.focus()
  } catch {
    studio.fail('剪贴板不可用。请在终端内用 Ctrl+C 复制选区、Ctrl+V 粘贴。')
  }
}

export function TerminalView({ tab, visible, fontSize }: { tab: Tab; visible: boolean; fontSize: number }) {
  const host = useRef<HTMLDivElement>(null)
  const fit = useRef<FitAddon | null>(null)
  const [loaded, setLoaded] = useState(false)
  const { id, launch } = tab
  useLayoutEffect(() => {
    const element = host.current!
    const term = new Terminal({
      allowProposedApi: true,
      fontFamily:
        '"Cascadia Mono", "Cascadia Code", Consolas, "DejaVu Sans Mono", "Noto Sans Mono CJK SC", "Microsoft YaHei UI", monospace',
      fontSize,
      lineHeight: 1.22,
      letterSpacing: 0,
      cursorBlink: true,
      cursorStyle: 'block',
      scrollback: 12000,
      scrollOnUserInput: true,
      fastScrollSensitivity: 3,
      theme: {
        background: '#111111',
        foreground: '#e7e7e7',
        cursor: '#fafafa',
        cursorAccent: '#111111',
        selectionBackground: '#484848',
        black: '#18191e',
        red: '#ff8f93',
        green: '#76dba2',
        yellow: '#edc57a',
        blue: '#89b3fc',
        magenta: '#cecece',
        cyan: '#7bd3ec',
        white: '#e0e1eb',
        brightBlack: '#83879b',
        brightRed: '#ffa7a7',
        brightGreen: '#9ceabd',
        brightYellow: '#ffe0a2',
        brightBlue: '#a8c6ff',
        brightMagenta: '#eeeeee',
        brightCyan: '#afe7ff',
        brightWhite: '#ffffff',
      },
    })
    const sizing = new FitAddon()
    fit.current = sizing
    term.loadAddon(sizing)
    term.loadAddon(new Unicode11Addon())
    term.unicode.activeVersion = '11'
    term.open(element)
    instances.set(id, term)
    sizing.fit()
    let disposed = false,
      ended = false,
      ready = false
    let chain = Promise.resolve()
    let received = false
    let pending = ''
    let queued = false
    const flush = () => {
      queued = false
      if (disposed || ended || !ready || !pending) return
      const data = pending
      pending = ''
      chain = chain
        .then(async () => {
          if (!disposed && !ended) await invoke('terminal_input', { id, data })
        })
        .catch((e) => {
          if (!disposed && !ended) studio.fail(e)
        })
    }
    // onData also carries xterm's cursor, focus and mouse reports. Only
    // human edits should interrupt the wait for pending input to drain.
    let revision = 0
    const interrupt = () => {
      revision++
    }
    term.onKey(interrupt)
    // Empty input events from the hidden IME textarea can occur on blur.
    // Count text actually entered or pasted, including composition updates.
    const edited = (e: Event) => {
      if (e.type === 'paste' || (e as InputEvent).data || (e as InputEvent).inputType?.startsWith('delete'))
        interrupt()
    }
    const editEvents = ['beforeinput', 'input', 'compositionupdate', 'paste']
    for (const name of editEvents) element.addEventListener(name, edited, true)
    const unregister = studio.registerPicker(id, async (choice, thread) => {
      const initial = revision
      const tab = () => studio.snapshot().tabs.find((t) => t.id === id && t.thread === thread)
      const current = () => !disposed && !ended && ready && studio.snapshot().activeId === id && !!tab()
      await chain
      await new Promise((resolve) => setTimeout(resolve, 70))
      await runModelMacro(
        {
          screen: term,
          current,
          busy: () => tab()?.busy !== false,
          edited: () => initial !== revision,
          write: async (data) => {
            await invoke<void>('terminal_input', { id, data })
            if (import.meta.env.MODE === 'smoke' && data.includes('/model ')) {
              term.write('\x1b[6n')
              element.dispatchEvent(new InputEvent('input', { data: null, bubbles: true }))
            }
          },
          confirmed: () => tab()?.model === choice.model && tab()?.effort === choice.effort,
        },
        choice,
      )
      if (studio.snapshot().activeId === id) focusTerminal()
    })
    term.onData((data) => {
      if (ended || disposed) return
      pending += data
      if (!queued) {
        queued = true
        queueMicrotask(flush)
      }
    })
    // Ctrl+C without a selection belongs to the native CLI.
    term.attachCustomKeyEventHandler((e) => {
      if (!e.ctrlKey || e.altKey || e.metaKey) return true
      const key = e.key.toLowerCase()
      if ((key === 'c' && term.hasSelection()) || (key === 'v' && e.shiftKey)) {
        if (e.type === 'keydown') {
          e.preventDefault()
          void clipboard(key === 'c' ? 'copy' : 'paste')
        }
        return false
      }
      if (e.shiftKey && ['b', 't'].includes(key)) return false
      if (['+', '=', '-', '0'].includes(key)) return false
      return true
    })
    const resize = () => {
      if (ready && !disposed && !ended)
        void invoke('terminal_resize', { id, cols: term.cols, rows: term.rows }).catch(studio.fail)
    }
    term.onResize(resize)
    const output = new Channel<ArrayBuffer>((frame) => {
      if (disposed) return
      const bytes = new Uint8Array(frame)
      if (bytes[0] === 1) {
        ended = true
        term.options.disableStdin = true
        studio.ended(id, new DataView(bytes.buffer).getUint32(1, true))
      } else {
        if (!received) {
          received = true
          setLoaded(true)
        }
        term.write(bytes.subarray(1))
      }
    })
    const initial = { cols: term.cols, rows: term.rows }
    void invoke('terminal_start', { id, launch, ...initial, output })
      .then(() => {
        if (disposed) {
          void invoke('terminal_close', { id }).catch(() => {})
          return
        }
        ready = true
        flush()
        if (initial.cols !== term.cols || initial.rows !== term.rows) resize()
      })
      .catch((e) => {
        if (!disposed) {
          ended = true
          term.options.disableStdin = true
          studio.ended(id, 1, String(e))
        }
      })
    let raf = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        if (element.clientWidth && element.clientHeight) sizing.fit()
      })
    })
    observer.observe(element)
    if (import.meta.env.MODE === 'smoke') {
      let verified = false
      let expected = '',
        originalThread = '',
        nextEffort = '',
        phase = 0
      const start = performance.now()
      const timer = setInterval(() => {
        const state = studio.snapshot()
        const rows = element.querySelector('.xterm-rows')
        const painted = !!rows?.textContent?.toLowerCase().includes('codex')
        const sidebar = document.querySelector('aside')
        const models = state.models.length
        const other =
          state.models.find((m) => m.model === 'gpt-6.3-astra') ??
          state.models.find((m) => m.model !== state.tabs[0]?.model)
        const picker = sidebar?.querySelector<HTMLSelectElement>('select[aria-label="模型"]')
        if (
          phase === 0 &&
          other &&
          state.tabs[0]?.thread &&
          painted &&
          picker &&
          !picker.disabled &&
          hasIdlePrompt(term)
        ) {
          phase = 1
          expected = other.model
          originalThread = state.tabs[0].thread
          picker.value = expected
          picker.dispatchEvent(new Event('change', { bubbles: true }))
        }
        const b = term.buffer.active
        const nativeRows = Array.from(
          { length: term.rows },
          (_, i) => b.getLine(b.baseY + i)?.translateToString(true) ?? '',
        )
        const changed = nativeRows.some((line) => line.includes('Model changed to ' + expected + ' '))
        const nativeStatus = nativeRows.slice(b.cursorY + 1).some((line) =>
          line
            .toLowerCase()
            .replace(/[^a-z0-9]/g, '')
            .includes(expected.replace(/[^a-z0-9]/g, '')),
        )
        verified =
          changed &&
          nativeStatus &&
          phase > 0 &&
          !state.changing &&
          state.tabs[0]?.id === id &&
          state.tabs[0].thread === originalThread &&
          state.tabs[0].model === expected &&
          picker?.value === expected &&
          !!document.querySelector('.model-status')?.textContent?.includes(expected) &&
          !!document.querySelector('button.quick-approve:enabled')
        const effortPicker = sidebar?.querySelector<HTMLSelectElement>('select[aria-label="推理强度"]')
        if (verified && phase === 1 && effortPicker && !effortPicker.disabled && hasIdlePrompt(term)) {
          nextEffort =
            Array.from(effortPicker.options).find((o) => o.value === 'high' && o.value !== effortPicker.value)
              ?.value ?? 'medium'
          phase = 2
          effortPicker.value = nextEffort
          effortPicker.dispatchEvent(new Event('change', { bubbles: true }))
          return
        }
        if (
          phase === 2 &&
          !state.changing &&
          !state.error &&
          state.tabs[0]?.effort === nextEffort &&
          effortPicker &&
          !effortPicker.disabled &&
          hasIdlePrompt(term)
        ) {
          nextEffort = 'low'
          phase = 3
          effortPicker.value = nextEffort
          effortPicker.dispatchEvent(new Event('change', { bubbles: true }))
          return
        }
        const effortVerified =
          phase === 3 &&
          state.tabs[0]?.effort === nextEffort &&
          effortPicker?.value === nextEffort &&
          nativeRows.slice(b.cursorY + 1).some((line) => line.toLowerCase().includes(nextEffort))
        const ok = !!(
          verified &&
          effortVerified &&
          state.tabs[0]?.thread &&
          painted &&
          received &&
          ready &&
          models &&
          sidebar &&
          term.cols > 40 &&
          term.rows > 12 &&
          !ended &&
          (!sidebar.clientWidth || sidebar.scrollHeight <= sidebar.clientHeight + 1) &&
          !state.error
        )
        if (!ok && performance.now() - start < 12000) return
        clearInterval(timer)
        void emit('studio-test-result', {
          ok,
          ready,
          received,
          painted,
          models,
          cols: term.cols,
          rows: term.rows,
          ended,
          sidebarWidth: sidebar?.clientWidth,
          sidebarOverflow: sidebar ? sidebar.scrollHeight - sidebar.clientHeight : null,
          hasError: !!state.error,
          error: state.error,
          verified,
          changed,
          nativeStatus,
          effortVerified,
          connected: !!state.tabs[0]?.thread,
        })
      }, 250)
    }
    return () => {
      unregister()
      for (const name of editEvents) element.removeEventListener(name, edited, true)
      disposed = true
      cancelAnimationFrame(raf)
      observer.disconnect()
      instances.delete(id)
      term.dispose()
      fit.current = null
      // On hot reload do not leave an orphan CLI connected to the old page.
      if (ready && !ended) void invoke('terminal_close', { id }).catch(() => {})
    }
  }, [id, launch])

  useLayoutEffect(() => {
    const terminal = instances.get(id)
    if (terminal && visible) {
      terminal.options.fontSize = fontSize
      fit.current?.fit()
      focusTerminal()
    }
  }, [visible, fontSize, id])
  return (
    <div className="terminal-pane" hidden={!visible}>
      <div className="terminal-host" ref={host} />
      {!loaded && tab.ended == null && (
        <div className="starting">
          <LoaderCircle className="spin" />
          正在启动 Codex CLI…
        </div>
      )}
      {tab.ended != null && (
        <div className="ended">
          <span>{tab.failure || '终端已退出 · 退出码 ' + tab.ended}</span>
          <button
            onClick={() => {
              void studio.close(id)
              studio.create()
            }}
          >
            <RotateCw />
            新建终端
          </button>
        </div>
      )}
    </div>
  )
}
