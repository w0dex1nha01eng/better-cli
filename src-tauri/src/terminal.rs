use crate::link::{self, Action, Link};
use crate::{
    bridge::{cli_path, profile_environment},
    store::{err, Store},
};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Deserialize;
use std::{
    collections::HashMap,
    io::Write,
    path::Path,
    sync::{
        mpsc::{self, SyncSender},
        Arc, Mutex,
    },
    thread,
};
use tauri::Emitter;
use tauri::{
    ipc::{Channel, Response},
    AppHandle, Manager, State,
};

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Launch {
    #[serde(default)]
    update: bool,
    account: i64,
    project: String,
    model: Option<String>,
    effort: Option<String>,
    sandbox: String,
    resume: Option<String>,
}

fn command(root: &Path, launch: &Launch) -> Result<CommandBuilder, String> {
    let cwd = Path::new(&launch.project);
    if !cwd.is_absolute() || !cwd.is_dir() {
        return Err("项目目录不存在，请重新选择。".into());
    }
    let (remove, home) = profile_environment(root, launch.account)?;
    let mut cmd = CommandBuilder::new(cli_path()?);
    for key in remove {
        cmd.env_remove(key);
    }
    if let Some(home) = home {
        cmd.env("CODEX_HOME", home);
        cmd.args(["-c", r#"cli_auth_credentials_store="file""#]);
    }
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "better-cli");
    cmd.env_remove("NO_COLOR");
    cmd.env_remove("COLUMNS");
    cmd.env_remove("LINES");
    cmd.env_remove("TERM_PROGRAM_VERSION");
    if launch.update {
        cmd.arg("update");
        return Ok(cmd);
    }
    cmd.args(["--no-daemon", "-C", &launch.project]);
    if !matches!(launch.sandbox.as_str(), "read-only" | "workspace-write") {
        return Err("无效的权限设置".into());
    }
    // Remote resume restores the thread's existing permissions. The CLI rejects
    // sandbox or approval overrides on this path.
    if launch.resume.is_none() {
        cmd.args(["-s", &launch.sandbox, "-a", "on-request"]);
    }
    if let Some(model) = &launch.model {
        if model.is_empty()
            || model.starts_with('-')
            || model.len() > 200
            || model.chars().any(|ch| ch.is_control())
        {
            return Err("无效的模型名称".into());
        }
        cmd.args(["-m", model]);
    }
    if let Some(effort) = &launch.effort {
        if effort.is_empty()
            || effort.len() > 25
            || !effort.chars().all(|c| c.is_ascii_lowercase() || c == '_')
        {
            return Err("无效的推理强度".into());
        }
        cmd.arg("-c");
        cmd.arg(format!("model_reasoning_effort=\"{effort}\""));
    }
    if let Some(id) = &launch.resume {
        if id.len() != 36
            || !id.chars().enumerate().all(|(i, c)| {
                if matches!(i, 8 | 13 | 18 | 23) {
                    c == '-'
                } else {
                    c.is_ascii_hexdigit()
                }
            })
        {
            return Err("无效的历史会话 ID".into());
        }
        cmd.args(["resume", id]);
    }
    Ok(cmd)
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.clamp(2, 1000),
        rows: rows.clamp(2, 500),
        pixel_width: 0,
        pixel_height: 0,
    }
}
struct Live {
    account: i64,
    master: Box<dyn MasterPty + Send>,
    input: SyncSender<Vec<u8>>,
    link: Option<Link>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

#[derive(Clone, Default)]
pub struct Terminals(Arc<Mutex<HashMap<String, Live>>>);

impl Terminals {
    pub fn in_use(&self, account: i64) -> Result<bool, String> {
        Ok(self
            .0
            .lock()
            .map_err(err)?
            .values()
            .any(|t| t.account == account))
    }
    pub fn shutdown(&self) {
        if let Ok(mut map) = self.0.lock() {
            let all = std::mem::take(&mut *map);
            drop(map);
            for mut t in all.into_values() {
                let _ = t.killer.kill();
            }
        }
    }
    fn start(
        &self,
        id: String,
        launch: &Launch,
        root: &Path,
        dimensions: PtySize,
        link: Option<Link>,
        emit: impl Fn(Vec<u8>) -> bool + Send + 'static,
    ) -> Result<(), String> {
        let mut cmd = command(root, launch)?;
        if let Some(connection) = &link {
            cmd.get_argv_mut().retain(|arg| arg != "--no-daemon");
            let args = cmd.get_argv_mut();
            args.splice(
                1..1,
                [
                    "--remote",
                    &connection.url,
                    "--remote-auth-token-env",
                    "BETTER_CLI_SESSION_TOKEN",
                ]
                .map(std::ffi::OsString::from),
            );
            cmd.env("BETTER_CLI_SESSION_TOKEN", &connection.secret);
        }
        let mut map = self.0.lock().map_err(err)?;
        if map.contains_key(&id) || id.is_empty() {
            return Err("终端标识冲突".into());
        }
        let pair = native_pty_system().openpty(dimensions).map_err(err)?;
        let mut reader = pair.master.try_clone_reader().map_err(err)?;
        let mut writer = pair.master.take_writer().map_err(err)?;
        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("无法启动 Codex 终端：{e}"))?;
        drop(pair.slave);
        let (input, rx) = mpsc::sync_channel::<Vec<u8>>(256);
        map.insert(
            id.clone(),
            Live {
                master: pair.master,
                input,
                link,
                killer: child.clone_killer(),
                account: launch.account,
            },
        );
        drop(map);

        thread::spawn(move || {
            while let Ok(bytes) = rx.recv() {
                if writer
                    .write_all(&bytes)
                    .and_then(|_| writer.flush())
                    .is_err()
                {
                    break;
                }
            }
        });

        // ConPTY keeps its output pipe open until the master closes. Reap the
        // process independently so the output thread can drain any final bytes.
        let (end, exit) = mpsc::channel();
        let sessions = self.clone();
        let key = id.clone();
        thread::spawn(move || {
            let status = child.wait().map(|s| s.exit_code()).unwrap_or(1);
            let _ = end.send(status);
            let done = sessions.0.lock().unwrap().remove(&key);
            drop(done);
        });
        let sessions = self.clone();
        thread::spawn(move || {
            // One ordered binary channel per terminal. Byte 0 marks data, 1 marks EOF.
            let mut buf = [0u8; 16385];
            let mut connected = true;
            loop {
                match reader.read(&mut buf[1..]) {
                    Ok(0) => break,
                    Ok(n) => {
                        if connected && !emit(buf[..=n].to_vec()) {
                            connected = false;
                            let _ = sessions.kill(&id);
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            if connected {
                let code = exit.recv().unwrap_or(1);
                let mut frame = vec![1];
                frame.extend(code.to_le_bytes());
                emit(frame);
            }
        });
        Ok(())
    }
    fn send(&self, id: &str, data: Vec<u8>) -> Result<(), String> {
        let map = self.0.lock().map_err(err)?;
        let terminal = map.get(id).ok_or("终端已经退出")?;
        terminal
            .input
            .try_send(data)
            .map_err(|_| "终端暂时无法接收输入，请稍后再试。".into())
    }
    fn resize(&self, id: &str, dimensions: PtySize) -> Result<(), String> {
        if let Some(t) = self.0.lock().map_err(err)?.get(id) {
            t.master.resize(dimensions).map_err(err)?;
        }
        Ok(())
    }
    fn kill(&self, id: &str) -> Result<(), String> {
        // portable-pty 0.9's Windows cloned killer can report an error on
        // successful termination. Check actual reaping on both platforms.
        let result = {
            let mut map = self.0.lock().map_err(err)?;
            let Some(t) = map.get_mut(id) else {
                return Ok(());
            };
            t.killer.kill()
        };
        for _ in 0..100 {
            if !self.0.lock().map_err(err)?.contains_key(id) {
                return Ok(());
            }
            thread::sleep(std::time::Duration::from_millis(20));
        }
        Err(result
            .err()
            .map(err)
            .unwrap_or_else(|| "终端仍在运行，请在终端中退出。".into()))
    }
}

#[tauri::command]
pub async fn terminal_start(
    app: AppHandle,
    db: State<'_, Store>,
    terminals: State<'_, Terminals>,
    id: String,
    launch: Launch,
    cols: u16,
    rows: u16,
    output: Channel<Response>,
) -> Result<(), String> {
    let root = app.path().app_local_data_dir().map_err(err)?;
    let (account, project) = db.active()?;
    if account != launch.account || project.as_deref() != Some(launch.project.as_str()) {
        return Err("当前项目或账号已经变化，请重新选择。".into());
    }
    let key = id.clone();
    let link = if launch.update {
        None
    } else {
        Some(
            link::open(&root, account, &launch.project, move |v| {
                let _ = app.emit_to(
                    "main",
                    "terminal-state",
                    serde_json::json!({"id":key,"state":v}),
                );
            })
            .await?,
        )
    };
    let terminals = terminals.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        terminals.start(id, &launch, &root, size(cols, rows), link, move |frame| {
            output.send(Response::new(frame)).is_ok()
        })
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub fn terminal_input(terminals: State<Terminals>, id: String, data: String) -> Result<(), String> {
    terminals.send(&id, data.into_bytes())
}
#[tauri::command]
pub fn terminal_resize(
    terminals: State<Terminals>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    terminals.resize(&id, size(cols, rows))
}
#[tauri::command]
pub async fn terminal_close(terminals: State<'_, Terminals>, id: String) -> Result<(), String> {
    let terminals = terminals.inner().clone();
    tauri::async_runtime::spawn_blocking(move || terminals.kill(&id))
        .await
        .map_err(err)?
}

#[cfg(test)]
#[path = "roundtrip.rs"]
pub(crate) mod tests;
#[tauri::command]
pub async fn change_model(
    terminals: State<'_, Terminals>,
    id: String,
    thread: String,
    model: String,
    effort: Option<String>,
) -> Result<(), String> {
    let tx = terminals
        .0
        .lock()
        .map_err(err)?
        .get(&id)
        .and_then(|t| t.link.as_ref())
        .map(|l| l.tx.clone())
        .ok_or("终端未连接")?;
    let (result, rx) = tokio::sync::oneshot::channel();
    tx.send(Action {
        thread,
        settings: serde_json::json!({"model":model,"effort":effort}),
        result,
    })
    .await
    .map_err(err)?;
    tokio::time::timeout(std::time::Duration::from_secs(12), rx)
        .await
        .map_err(|_| "切换模型超时")?
        .map_err(err)?
}
