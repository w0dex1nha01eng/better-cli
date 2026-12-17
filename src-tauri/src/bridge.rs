use crate::store::err;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::{oneshot, Mutex},
    time::timeout,
};

type Reply = Result<Value, String>;
type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Reply>>>>;

pub struct Server {
    pub generation: u64,
    pub account: i64,
    next: AtomicU64,
    child: Mutex<Child>,
    input: Mutex<Option<ChildStdin>>,
    pending: Pending,
}

pub fn cli_path() -> Result<PathBuf, String> {
    if let Some(path) = std::env::var_os("CODEX_STUDIO_CLI") {
        let path = PathBuf::from(path);
        if path.is_absolute() && path.is_file() {
            return Ok(path);
        }
        return Err("CODEX_STUDIO_CLI 必须指向官方 CLI 可执行文件的绝对路径".into());
    }
    let name = if cfg!(windows) { "codex.exe" } else { "codex" };
    let mut dirs: Vec<_> =
        std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        dirs.push(PathBuf::from(local).join("Programs/OpenAI/Codex/bin"));
    }
    if let Some(home) = std::env::var_os("HOME") {
        dirs.push(PathBuf::from(home).join(".local/bin"));
    }
    dirs.into_iter()
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|p| p.is_file())
        .ok_or_else(|| {
            "未找到官方 Codex CLI。请将 codex 加入 PATH 或设置 CODEX_STUDIO_CLI 后重启。".into()
        })
}

pub fn server_command(cli: &Path, root: &Path, account: i64) -> Result<Command, String> {
    let mut c = Command::new(cli);
    c.current_dir(root)
        .args(["app-server", "--stdio"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    c.creation_flags(0x08000000);
    let (remove, home) = profile_environment(root, account)?;
    for key in remove {
        c.env_remove(key);
    }
    if let Some(home) = home {
        c.env("CODEX_HOME", home)
            .args(["-c", r#"cli_auth_credentials_store="file""#]);
    }
    Ok(c)
}

pub fn profile_environment(
    root: &Path,
    account: i64,
) -> Result<(Vec<std::ffi::OsString>, Option<PathBuf>), String> {
    let mut remove = Vec::new();
    for (key, _) in std::env::vars_os() {
        let name = key.to_string_lossy().to_ascii_uppercase();
        if name.starts_with("CODEX_") && name != "CODEX_HOME" {
            remove.push(key);
        }
    }
    if account != 1 {
        let home = root.join("accounts").join(account.to_string());
        std::fs::create_dir_all(&home).map_err(err)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o700)).map_err(err)?;
        }
        for key in [
            "OPENAI_API_KEY",
            "OPENAI_BASE_URL",
            "OPENAI_ORG_ID",
            "OPENAI_PROJECT_ID",
            "CHATGPT_AUTH_TOKEN",
            "OPENAI_ACCESS_TOKEN",
        ] {
            remove.push(key.into());
        }
        return Ok((remove, Some(home)));
    }
    Ok((remove, None))
}

impl Server {
    pub async fn spawn(
        root: &Path,
        account: i64,
        generation: u64,
        emit: impl Fn(Value) + Send + 'static,
    ) -> Result<(Self, Value), String> {
        let cli = cli_path()?;
        let mut child = server_command(&cli, root, account)?
            .spawn()
            .map_err(|e| format!("无法启动 Codex CLI：{e}"))?;
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let server = Self {
            account,
            generation,
            next: AtomicU64::new(1),
            input: Mutex::new(child.stdin.take()),
            child: Mutex::new(child),
            pending: pending.clone(),
        };
        tokio::spawn(async move {
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(v) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if let Some(method) = v["method"].as_str() {
                    if v.get("id").is_some()
                        || matches!(
                            method,
                            "account/updated"
                                | "account/login/completed"
                                | "account/rateLimits/updated"
                        )
                        || (cfg!(test) && method == "turn/completed")
                    {
                        emit(v)
                    }
                } else if let Some(id) = v["id"].as_u64() {
                    if let Some(tx) = pending.lock().await.remove(&id) {
                        let reply = if let Some(e) = v.get("error") {
                            Err(e["message"].as_str().unwrap_or("CLI 请求失败").to_owned())
                        } else {
                            Ok(v["result"].clone())
                        };
                        let _ = tx.send(reply);
                    }
                }
            }
            pending.lock().await.clear();
            emit(json!({"method":"studio/disconnected","params":{}}));
        });
        let info=server.call("initialize",json!({"clientInfo":{"name":"better_cli","title":"better-cli","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":true}})).await?;
        server.write(json!({"method":"initialized"})).await?;
        Ok((server, info))
    }

    pub async fn stop(&self) {
        let mut child = self.child.lock().await;
        drop(self.input.lock().await.take());
        if timeout(Duration::from_secs(4), child.wait()).await.is_err() {
            let _ = child.kill().await;
        }
    }

    pub async fn write(&self, v: Value) -> Result<(), String> {
        let mut line = serde_json::to_vec(&v).map_err(err)?;
        line.push(b'\n');
        self.input
            .lock()
            .await
            .as_mut()
            .ok_or("CLI 已关闭")?
            .write_all(&line)
            .await
            .map_err(err)
    }

    pub async fn call(&self, method: &str, params: Value) -> Reply {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        let result = timeout(Duration::from_secs(45), async {
            self.write(json!({"id":id,"method":method,"params":params}))
                .await?;
            rx.await.map_err(|_| "与 CLI 的连接已关闭".to_owned())?
        })
        .await;
        self.pending.lock().await.remove(&id);
        result.unwrap_or_else(|_| Err(format!("CLI 请求超时：{method}")))
    }
}

// The desktop sidecar only accesses account information, the catalog and history.
// Interactive turns and approvals are exclusively handled by the official TUI.
pub fn request_params(method: &str, p: &Value, project: Option<String>, account: i64) -> Reply {
    let cwd = || {
        project
            .as_deref()
            .filter(|d| Path::new(d).is_dir())
            .ok_or("请先选择可访问的项目目录")
    };
    let params = match method {
        "account/read" => json!({"refreshToken":false}),
        "account/rateLimits/read" => json!({}),
        "account/login/start" => json!({"type":"chatgpt"}),
        "account/login/cancel" => json!({"loginId":p["loginId"]}),
        "account/logout" if account != 1 => json!({}),
        "thread/archive" | "thread/unarchive" => json!({"threadId":p["threadId"]}),
        "model/list" => json!({"limit":100,"cursor":p["cursor"],"includeHidden":false}),
        "thread/list" => {
            json!({"limit":40,"archived":p["archived"].as_bool().unwrap_or(false),"sortKey":"updated_at","cwd":cwd()?,"cursor":p["cursor"],"sourceKinds":["cli","vscode","appServer"]})
        }
        _ => return Err("不支持此操作".into()),
    };
    Ok(params)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restricts_requests() {
        for method in [
            "command/exec",
            "turn/start",
            "thread/start",
            "account/logout",
        ] {
            assert!(request_params(method, &Value::Null, None, 1).is_err());
        }
        assert!(request_params("account/logout", &Value::Null, None, 2).is_ok());
    }
    #[tokio::test]
    #[ignore = "requires the official CLI and a private temporary root"]
    async fn real_cli() {
        let root = std::env::temp_dir().join(format!(
            "codex-studio-probe-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&root).unwrap();
        let project = root.join("shared 共享");
        std::fs::create_dir(&project).unwrap();
        let mut homes = vec![];
        for account in [2, 3] {
            let (server, info) = Server::spawn(&root, account, account as u64, |_| {})
                .await
                .unwrap();
            homes.push(info["codexHome"].clone());
            assert!(server
                .call("account/read", json!({"refreshToken":false}))
                .await
                .unwrap()["account"]
                .is_null());
            let models = server.call("model/list", json!({})).await.unwrap();
            assert!(!models["data"].as_array().unwrap().is_empty());
            let params = request_params(
                "thread/list",
                &Value::Null,
                Some(project.to_str().unwrap().to_owned()),
                account,
            )
            .unwrap();
            assert_eq!(
                server.call("thread/list", params).await.unwrap()["data"],
                json!([])
            );
            server.stop().await;
        }
        assert_ne!(homes[0], homes[1]);
        assert!(
            root.starts_with(std::env::temp_dir())
                && root
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("codex-studio-probe-")
        );
        cleanup(&root).await;
    }
    pub(super) async fn cleanup(root: &Path) {
        let path = dunce::canonicalize(root).unwrap();
        assert_eq!(
            path.parent(),
            Some(dunce::canonicalize(std::env::temp_dir()).unwrap().as_path())
        );
        assert!(["studio-stream-", "codex-studio-probe-"]
            .iter()
            .any(|p| path.file_name().unwrap().to_string_lossy().starts_with(p)));
        for attempt in 0..41 {
            match std::fs::remove_dir_all(&path) {
                Ok(()) => break,
                Err(e) if matches!(e.raw_os_error(), Some(32 | 145)) && attempt < 40 => {
                    tokio::time::sleep(Duration::from_millis(250)).await
                }
                Err(e) => panic!("{e}"),
            }
        }
    }
}
