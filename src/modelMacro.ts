import type { Terminal } from '@xterm/xterm'

export type Choice = { model: string; effort: string }

type Console = {
  screen: Pick<Terminal, 'buffer' | 'cols'>
  write: (data: string) => Promise<void>
  current: () => boolean
  busy: () => boolean
  edited: () => boolean
  confirmed: () => boolean
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// Read the live bottom of xterm, independently of the user's scroll position.
// A menu item can also start with ›. Require the single-line composer borders.
export function hasIdlePrompt(screen: Console['screen']) {
  const buf = screen.buffer.active
  const y = buf.baseY + buf.cursorY
  const line = buf.getLine(y)
  const divider = (n: number) => /^[─━]{4}/u.test(buf.getLine(n)?.translateToString(true).trim() ?? '')
  if (buf.cursorX !== 2 || !line || !divider(y - 1) || !divider(y + 1)) return false
  const text = line.translateToString(true)
  return /^›(?: |$)/u.test(text) && (!text.slice(2) || !!line.getCell(2)?.isDim())
}

export async function runModelMacro(io: Console, choice: Choice) {
  const { model, effort } = choice
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(model) || !/^[a-z]+$/.test(effort))
    throw Error('模型名或推理强度不适用于 /model，请在终端中手动选择。')
  const command = '/model ' + model + ' --reasoning=' + effort
  if (command.length + 2 >= io.screen.cols) throw Error('终端太窄，请拉宽窗口或收起侧栏后重试。')
  if (!io.current()) throw Error('已切换终端或会话，已停止切换模型。')
  if (io.edited()) throw Error('检测到新的键盘输入或粘贴，已取消切换。')
  if (io.busy()) throw Error('请等当前任务结束，再切换模型。')
  if (!hasIdlePrompt(io.screen)) throw Error('请先处理终端中的菜单或未发送的内容，回到空白输入框后再切换。')
  // End the bracketed paste explicitly so Codex treats CR as a key, not
  // part of a paste burst. One PTY write needs no intermediate redraw.
  await io.write('\x1b[200~' + command + '\x1b[201~\r')
  const until = Date.now() + 5000
  do {
    await sleep(50)
    if (io.confirmed()) return
  } while (Date.now() < until)
  throw Error('Codex 没有确认目标模型和推理强度，请查看右侧的 /model 提示。')
}
