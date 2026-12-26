import { describe, it, expect, vi } from 'vitest'
import { Terminal } from '@xterm/headless'
import { runModelMacro } from '../src/modelMacro'

const choice = { model: 'gpt-6-sol', effort: 'high' }
const command = '/model gpt-6-sol --reasoning=high'
const divider = '─'.repeat(60)
async function fixture() {
  const screen = new Terminal({ allowProposedApi: true, rows: 10, cols: 80 })
  const print = (text: string) => new Promise<void>((resolve) => screen.write(text, resolve))
  const prompt = async (text: string = '', cursor = 2) => {
    await print(
      '\x1b[2J\x1b[1;1H' + divider + '\r\n› ' + text + '\r\n' + divider + '\x1b[2;' + (cursor + 1) + 'H',
    )
  }
  await prompt('\x1b[2mAsk Codex to do anything\x1b[0m')
  // No terminal redraw or echo. Only the CLI settings event confirms a change.
  const write = vi.fn(async (_data: string) => {})
  return {
    screen,
    write,
    print,
    prompt,
    confirmed: () => true,
    current: () => true,
    busy: () => false,
    edited: () => false,
  }
}
describe('native /model shortcut', () => {
  it('submits a bracketed paste and one Enter in the same write without waiting for echo', async () => {
    const io = await fixture()
    await runModelMacro(io, choice)
    expect(io.write.mock.calls).toEqual([['\x1b[200~' + command + '\x1b[201~\r']])
    io.screen.dispose()
  })
  it('switches high to low with scrollback, quota alerts and warnings', async () => {
    const io = await fixture()
    await io.print(
      '\x1b[2J\x1b[H' +
        '之前的对话\r\n'.repeat(30) +
        '⚠ Heads up, you have less than 50% of your 5h limit left.\r\n' +
        '⚠ 5h limit: 38% left\r\n' +
        divider +
        '\r\n› \r\n' +
        divider +
        '\r\nGPT-6.3 Astra high · 项目\r\n3 warnings · f2 to view\x1b[3A\x1b[3G',
    )
    io.screen.scrollToTop()
    expect(io.screen.buffer.active.baseY).toBeGreaterThan(io.screen.buffer.active.viewportY)
    await runModelMacro(io, { model: 'gpt-6.3-astra', effort: 'low' })
    expect(io.write.mock.calls).toEqual([['\x1b[200~/model gpt-6.3-astra --reasoning=low\x1b[201~\r']])
    io.screen.dispose()
  })
  it('does not resubmit a command left over from an older version', async () => {
    const io = await fixture()
    await io.prompt(command, command.length + 2)
    await expect(runModelMacro(io, choice)).rejects.toThrow('空白输入框')
    expect(io.write).not.toHaveBeenCalled()
    io.screen.dispose()
  })
  it('leaves drafts, menus and approvals alone', async () => {
    const io = await fixture()
    for (const col of [2, 6]) {
      await io.prompt('save this', col)
      await expect(runModelMacro(io, choice)).rejects.toThrow('空白输入框')
    }
    await io.print('\x1b[2J\x1b[1;1HApprove?\r\n› Yes\x1b[2;3H')
    await expect(runModelMacro(io, choice)).rejects.toThrow('空白输入框')
    expect(io.write).not.toHaveBeenCalled()
    io.screen.dispose()
  })
  it('cancels before writing on a keystroke, tab switch or active task', async () => {
    const io = await fixture()
    io.edited = () => true
    await expect(runModelMacro(io, choice)).rejects.toThrow('取消切换')
    io.edited = () => false
    io.current = () => false
    await expect(runModelMacro(io, choice)).rejects.toThrow('已停止')
    io.current = () => true
    io.busy = () => true
    await expect(runModelMacro(io, choice)).rejects.toThrow('当前任务')
    expect(io.write).not.toHaveBeenCalled()
    io.screen.dispose()
  })
  it('never retries or reports success without the CLI confirmation', async () => {
    const io = await fixture()
    io.confirmed = () => false
    vi.useFakeTimers()
    try {
      const result = expect(runModelMacro(io, choice)).rejects.toThrow('没有确认')
      await vi.advanceTimersByTimeAsync(5100)
      await result
      expect(io.write).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
      io.screen.dispose()
    }
  })
  it('rejects extra commands or control characters in model metadata', async () => {
    const io = await fixture()
    await expect(runModelMacro(io, { ...choice, model: 'x\r/quit' })).rejects.toThrow('模型名')
    await expect(runModelMacro(io, { ...choice, effort: 'high --other' })).rejects.toThrow('模型名')
    expect(io.write).not.toHaveBeenCalled()
    io.screen.dispose()
  })
})
