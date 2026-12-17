import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'

const minimum = 220
const maxWidth = () => Math.max(minimum, Math.min(520, window.innerWidth - 480))
const clamp = (width: number) => Math.round(Math.min(maxWidth(), Math.max(minimum, width)))
const automatic = (viewport: number) => (viewport <= 980 ? 222 : 265)
const widthKey = 'sidebarWidth'
const persist = import.meta.env.MODE !== 'smoke'

export function Sidebar({ children }: { children: ReactNode }) {
  const [preferred, setPreferred] = useState(() =>
    persist ? Number(localStorage.getItem(widthKey)) || 0 : 0,
  )
  const [draft, setDraft] = useState<number>()
  const [viewport, setViewport] = useState(window.innerWidth)
  const drag = useRef<{ id: number; offset: number } | null>(null)
  useEffect(() => {
    const resize = () => setViewport(window.innerWidth)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  const width = clamp(draft ?? (preferred || automatic(viewport)))
  function save(value: number) {
    setPreferred(value)
    if (persist) {
      if (value) localStorage.setItem(widthKey, String(value))
      else localStorage.removeItem(widthKey)
    }
  }
  function cancel() {
    drag.current = null
    setDraft(undefined)
  }
  return (
    <>
      <aside id="sidebar" className={width < 260 ? 'compact' : undefined} style={{ width }}>
        {children}
      </aside>
      <div
        className={'splitter' + (draft != null ? ' resizing' : '')}
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-controls="sidebar"
        aria-label="调整侧栏宽度"
        aria-valuenow={width}
        aria-valuemin={minimum}
        aria-valuemax={maxWidth()}
        title="拖动调整侧栏宽度，双击恢复默认"
        onPointerDown={(e) => {
          if (e.button !== 0 || !e.isPrimary) return
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { id: e.pointerId, offset: e.clientX - width }
          setDraft(width)
        }}
        onPointerMove={(e) => {
          if (drag.current?.id === e.pointerId) setDraft(clamp(e.clientX - drag.current.offset))
        }}
        onPointerUp={(e) => {
          if (drag.current?.id !== e.pointerId) return
          save(clamp(e.clientX - drag.current.offset))
          cancel()
        }}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
        onDoubleClick={() => save(0)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault()
            save(clamp(width + (e.key === 'ArrowLeft' ? -12 : 12)))
          } else if (e.key === 'Home') save(minimum)
          else if (e.key === 'End') save(maxWidth())
          else if (e.key === 'Enter') save(0)
          else if (e.key === 'Escape') cancel()
        }}
      />
    </>
  )
}

// All offsets are sampled before transforming tabs. The PTY tree is touched only
// on drop, and the identifiers and launch descriptors of the tabs stay intact.
export function useTabDrag(move: (from: string, to: string) => void, focus: () => void) {
  const suppressClick = useRef(false)
  const cleanup = useRef<(() => void) | null>(null)
  useEffect(() => () => cleanup.current?.(), [])
  function start(e: PointerEvent<HTMLButtonElement>) {
    if (e.button !== 0 || !e.isPrimary) return
    cleanup.current?.()
    suppressClick.current = false
    const button = e.currentTarget
    const tab = button.closest<HTMLElement>('.tab')!
    const bar = tab.parentElement!
    const tabs = Array.from(bar.querySelectorAll<HTMLElement>('.tab'))
    if (tabs.length < 2) return
    const i = tabs.indexOf(tab)
    const boxes = tabs.map((t) => t.getBoundingClientRect())
    const box = boxes[i]
    const gap = boxes[1].left - boxes[0].right
    const startX = e.clientX
    const scroll = bar.scrollLeft
    const pointer = e.pointerId
    let x = startX,
      target = i,
      frame = 0,
      moving = false
    button.setPointerCapture(pointer)
    function paint() {
      frame = 0
      const bounds = bar.getBoundingClientRect()
      const speed = x < bounds.left + 26 ? -10 : x > bounds.right - 26 ? 10 : 0
      const oldScroll = bar.scrollLeft
      if (speed) bar.scrollLeft += speed
      const delta = Math.max(
        boxes[0].left - box.left,
        Math.min(boxes.at(-1)!.right - box.right, x - startX + bar.scrollLeft - scroll),
      )
      target = i
      for (let j = 0; j < tabs.length; j++) {
        const middle = boxes[j].left + boxes[j].width / 2
        if (j < i && box.left + delta < middle) target = Math.min(target, j)
        if (j > i && box.right + delta > middle) target = j
      }
      for (let j = 0; j < tabs.length; j++) {
        const offset =
          j === i
            ? delta
            : j >= target && j < i
              ? box.width + gap
              : j <= target && j > i
                ? -box.width - gap
                : 0
        tabs[j].style.transform = 'translateX(' + offset + 'px)'
      }
      if (bar.scrollLeft !== oldScroll) frame = requestAnimationFrame(paint)
    }
    function update(ev: globalThis.PointerEvent) {
      if (ev.pointerId !== pointer) return
      x = ev.clientX
      if (!moving && Math.abs(x - startX) < 5) return
      moving = true
      suppressClick.current = true
      tab.classList.add('dragging')
      bar.classList.add('reordering')
      if (!frame) frame = requestAnimationFrame(paint)
    }
    function finish(ev: globalThis.PointerEvent) {
      if (ev.pointerId !== pointer) return
      if (moving) {
        x = ev.clientX
        cancelAnimationFrame(frame)
        paint()
      }
      cancel()
      if (target !== i) move(tab.dataset.id!, tabs[target].dataset.id!)
      if (moving) focus()
    }
    function escape(ev: KeyboardEvent) {
      if (ev.key === 'Escape') cancel()
    }
    function cancel() {
      cancelAnimationFrame(frame)
      bar.classList.remove('reordering')
      tab.classList.remove('dragging')
      for (const t of tabs) t.style.removeProperty('transform')
      button.removeEventListener('pointermove', update)
      button.removeEventListener('pointerup', finish)
      button.removeEventListener('lostpointercapture', cancel)
      button.removeEventListener('pointercancel', cancel)
      window.removeEventListener('keydown', escape)
      window.removeEventListener('blur', cancel)
      if (button.hasPointerCapture(pointer)) button.releasePointerCapture(pointer)
      cleanup.current = null
    }
    cleanup.current = cancel
    button.addEventListener('pointermove', update)
    button.addEventListener('pointerup', finish)
    button.addEventListener('lostpointercapture', cancel)
    button.addEventListener('pointercancel', cancel)
    window.addEventListener('keydown', escape)
    window.addEventListener('blur', cancel)
  }
  return { start, suppressClick }
}
