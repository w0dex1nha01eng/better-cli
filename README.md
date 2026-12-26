# better-cli 0.3.6

better-cli 把官方 Codex CLI 的交互终端放进桌面窗口。左侧管理项目、账号、模型和历史，点左上角的 better-cli 打开手册。Windows 使用 ConPTY，Linux 使用 PTY。

## 启动

在 [GitHub Releases](https://github.com/w0dex1nha01eng/better-cli/releases/latest) 下载与你的平台对应的 x64 文件。运行前请先安装官方 Codex CLI。

- Windows 可选择便携版 `.exe` 或安装包 `-setup.exe`。
- Ubuntu 24.04 可使用 `.deb`。其他兼容的 Linux 桌面可下载 `.AppImage`，在文件属性中允许执行后启动。

已安装官方 Codex CLI 的 Windows 电脑可以双击 `artifacts/better-cli.exe` 或 `启动.cmd`。需要 WebView2 Runtime。也可将项目文件夹拖到 `启动.cmd` 上首次启动，或执行 `better-cli.exe --project "F:\work\project"`。应用已在后台时再次启动会回到原窗口。

本版以官方 CLI 0.180.0 测试。程序在 PATH 和常见安装目录内寻找 CLI。若电脑上有多个安装，可以把 `CODEX_STUDIO_CLI` 设为所需可执行文件的绝对路径。右上角下载按钮会在单独标签运行 `codex update`，按官方提示完成更新，重新打开终端后使用新版。更新器能否替换当前安装由安装方式和本机权限决定。

## 账号与接续

1. 在左下角打开账号管理，添加并登录 B。所有账号共用项目列表和磁盘上的同一份文件。避免两个任务同时修改同一文件。
2. 切回 A，打开要继续的对话。等待当前轮次结束，或在终端手动停止。普通账号切换会保留各自的终端，历史不会自动复制。
3. 在账号管理中点 B 旁的「接续」，确认项目记录可以交给该账号。B 会在同一项目打开独立的官方 CLI 会话，接下来可以直接输入新问题。右上角书本显示本次带入的记录。切回 A 仍能看到原终端。

程序按页读取 CLI 已保存的文字、计划、可用的命令与工具输出、文件变更等，将它们作为一段历史文本写入 B 的本地新会话。下一轮会将这些内容提供给目标账号的模型。命令输出和文件差异可能含密钥或其他敏感信息，接续前请确认有权共享。请只使用你有权使用的账号和项目。

接续会生成新会话 ID，不能原地变更正在执行的进程。未发送的输入、内部推理、附件原件、登录文件、审批状态和运行中的命令不会随记录迁移。已截断或未保存的内容无法还原。超长记录受目标模型的上下文窗口限制，可能被压缩或拒绝。接续依赖 CLI 的实验性接口，CLI 升级后应重新运行集成测试。

## 终端操作

- 拖动侧栏右边缘改变宽度，双击恢复默认。应用会记住调整后的宽度。
- 拖动顶部标签调整顺序，靠近两端会自动滚动。按 Esc 可取消拖动。也可聚焦标签后按 Alt + 左右方向键调整顺序。不同项目、账号的标签独立排序。
- 额度按剩余百分比显示。超过 40% 为绿色，16% 至 40% 为琥珀色，15% 及以下为红色。
- 等待当前任务结束，在空白输入框中从侧栏选择模型或推理强度。应用会在当前终端执行 `/model <模型> --reasoning=<强度>`，由 CLI 显示切换结果。确认成功后会保存项目偏好。有未发送的草稿、审批或菜单时，请先处理再切换。权限选择用于新终端。
- 出现审批提示时，点击工具栏的「审批 Y」向当前终端发送一次小写 `y`。按钮不会发送回车，也不会自动处理后续审批。在普通输入框中点击会输入字母 y。
- 「最近会话」旁的 × 会关闭对应终端并归档记录。点列表标题右边的归档按钮可以恢复。正在执行任务的会话需要先停止或等到完成。
- 标签页的 × 结束该终端。关闭系统窗口会隐藏整个应用，终端仍在原进程中运行。通过托盘或重新启动程序恢复。Linux 桌面没有托盘时可通过同一登录会话的 D-Bus 恢复窗口。
- 在设置中选「退出应用」会终止所有终端。重启系统、注销、强制结束进程或桌面会话终止后，需要从历史恢复已保存的对话。后台驻留无法跨这些事件保存进程。
- Ctrl+Shift+B 折叠侧栏，Ctrl+Shift+T 新建终端，Ctrl+Shift+C 复制选区，Ctrl+Shift+V 粘贴。未选中文字时 Ctrl+C 由 CLI 处理。

## 本地数据与实现

为沿用原项目与账号配置，应用标识仍为 `dev.codexstudio.local`。本机账号沿用官方 CLI 的登录环境。新增账号分别使用应用本地数据目录中的 `accounts/<id>` 作为 CODEX_HOME，由 CLI 以文件形式管理登录信息。请妥善保护该目录。SQLite 存储项目路径、账号标签和选中项，项目偏好存储在 WebView 本地。

每个终端通过随机令牌验证的一次性本机回环连接，连接到独立的官方 [Codex App Server](https://developers.openai.com/codex/app-server/)。原生 TUI 处理输入、审批和工具交互。侧栏通过原生 `/model` 命令切换，将命令作为括号粘贴（bracketed paste）发送，紧接着在粘贴结束标记后发送回车，并依据 CLI 的 `thread/settings/updated` 回报同步选择。跨账号接续用 `thread/turns/list` 提取历史，使用 `thread/inject_items` 写入上下文，再由目标终端执行 `codex resume`。不替换其他账号的凭据。

## 从源码构建

Windows 需要 Node.js 24、Rust stable MSVC、Visual Studio C++ 构建工具、WebView2 和 PowerShell 7。

```powershell
npm ci
pwsh -NoProfile -File scripts/windows.ps1 integration
pwsh -NoProfile -File scripts/windows.ps1 smoke
pwsh -NoProfile -File scripts/windows.ps1 build
```

集成测试使用临时账号目录及本地模拟 Responses 服务，验证多轮接续、恢复后的实际模型请求和归档。smoke 使用独立的应用标识、临时项目和原生 WebView。

Ubuntu 24.04 需要 Node.js 24 和 Rust stable。可参考 [Linux 构建流程](.github/workflows/linux.yml)。

```bash
sudo apt-get update
sudo apt-get install -y build-essential pkg-config libwebkit2gtk-4.1-dev libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf file
npm ci
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run linux
```

Linux 包输出至 `src-tauri/target/release/bundle/`。需要图形桌面、会话 D-Bus 和可访问的官方 CLI。

图标中的 OpenAI 绳结图形来自 LobeHub 的 `@lobehub/icons-static-svg`，授权见 [ICON-LICENSE.txt](ICON-LICENSE.txt)。better-cli 是独立桌面辅助工具。
