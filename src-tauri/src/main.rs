#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge;
mod desktop;
mod handoff;
mod link;
mod store;
mod terminal;
use terminal::{terminal_close, terminal_input, terminal_resize, terminal_start, Terminals};

use bridge::Server;
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use store::{err, Change, Library, Store};
use tauri::{AppHandle, Emitter, Manager, State};
#[cfg(not(feature = "smoke"))]
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Mutex;

#[derive(Default)]
struct Runtime {
    session: Mutex<Option<Arc<Server>>>,
    counter: AtomicU64,
}
impl Runtime {
    async fn get(&self, generation: u64, account: i64) -> Result<Arc<Server>, String> {
        self.session
            .lock()
            .await
            .as_ref()
            .filter(|s| s.generation == generation && s.account == account)
            .cloned()
            .ok_or("连接已变更，请重试".into())
    }
}

#[tauri::command]
fn library(db: State<Store>, change: Change) -> Result<Library, String> {
    db.change(change)
}

#[tauri::command]
fn show_project(app: AppHandle, db: State<Store>) -> Result<(), String> {
    let path = db.active()?.1.ok_or("未选择项目")?;
    if !std::path::Path::new(&path).is_dir() {
        return Err("项目目录不存在".into());
    }
    app.opener().open_path(path, None::<&str>).map_err(err)
}

#[tauri::command]
async fn connect(
    app: AppHandle,
    db: State<'_, Store>,
    runtime: State<'_, Runtime>,
) -> Result<Value, String> {
    let mut session = runtime.session.lock().await;
    if let Some(old) = session.take() {
        old.stop().await;
    }
    let root = app.path().app_local_data_dir().map_err(err)?;
    let (account, _) = db.active()?;
    let generation = runtime.counter.fetch_add(1, Ordering::Relaxed) + 1;
    let (server, info) = Server::spawn(&root, account, generation, move |message| {
        let _ = app.emit_to(
            "main",
            "codex-event",
            json!({"generation":generation,"message":message}),
        );
    })
    .await?;
    *session = Some(Arc::new(server));
    Ok(
        json!({"generation":generation,"account":account,"client":info["userAgent"],"platform":info["platformOs"],"cli":bridge::cli_path()?}),
    )
}

#[tauri::command]
async fn rpc(
    app: AppHandle,
    db: State<'_, Store>,
    runtime: State<'_, Runtime>,
    generation: u64,
    terminals: State<'_, Terminals>,
    method: String,
    params: Value,
) -> Result<Value, String> {
    let (account, project) = db.active()?;
    let server = runtime.get(generation, account).await?;
    if method == "account/logout" && terminals.in_use(account)? {
        return Err("请先关闭这个账号下的所有终端。".into());
    }
    if method.starts_with("thread/") && project.as_deref() != params["project"].as_str() {
        return Err("项目已在其他窗口中切换。请重新载入项目列表。".into());
    }
    let input = bridge::request_params(&method, &params, project, account)?;
    let mut result = server.call(&method, input).await?;
    if method == "account/login/start" {
        let url = result["authUrl"].as_str().ok_or("CLI 未返回登录链接")?;
        if !(url.starts_with("https://auth.openai.com/") || url.starts_with("https://chatgpt.com/"))
        {
            return Err("官方登录地址无效".into());
        }
        if let Err(e) = app.opener().open_url(url, None::<&str>) {
            let _ = server
                .call("account/login/cancel", json!({"loginId":result["loginId"]}))
                .await;
            return Err(err(e));
        }
        result = json!({"loginId":result["loginId"]});
    }
    Ok(result)
}

#[tauri::command]
async fn reply(
    db: State<'_, Store>,
    runtime: State<'_, Runtime>,
    generation: u64,
    id: Value,
    result: Option<Value>,
) -> Result<(), String> {
    let server = runtime.get(generation, db.active()?.0).await?;
    let v = match result {
        Some(r) => json!({"id":id,"result":r}),
        None => {
            json!({"id":id,"error":{"code":-32601,"message":"Request not supported by this client"}})
        }
    };
    server.write(v).await
}

fn main() {
    #[cfg(feature = "smoke")]
    let smoke_dir = smoke::prepare();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            desktop::restore(app)
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .setup(move |app| {
            #[cfg(not(feature = "smoke"))]
            let root = app.path().app_local_data_dir()?;
            #[cfg(feature = "smoke")]
            let root = smoke::monitor(app, smoke_dir);
            let db = Store::open(&root).map_err(std::io::Error::other)?;
            #[cfg(not(feature = "smoke"))]
            if let Some(folder) = project_arg(std::env::args_os().skip(1)) {
                let path = std::env::current_dir()?.join(folder);
                if path.is_dir() {
                    db.change(Change::Project {
                        path: path.to_string_lossy().to_string(),
                    })
                    .map_err(std::io::Error::other)?;
                } else {
                    app.dialog()
                        .message("指定的项目目录不可用，将打开项目列表。")
                        .title("better-cli")
                        .show(|_| {});
                }
            }
            app.manage(db);
            #[cfg(not(feature = "smoke"))]
            desktop::install(app);
            app.manage(Runtime::default());
            app.manage(Terminals::default());
            Ok(())
        })
        .on_window_event(|win, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if win.hide().is_err() {
                    let _ = win.minimize();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            handoff::transfer,
            library,
            show_project,
            connect,
            rpc,
            reply,
            terminal::change_model,
            terminal_start,
            terminal_input,
            terminal_resize,
            terminal_close
        ])
        .build(tauri::generate_context!())
        .expect("Unable to start better-cli")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<Terminals>().shutdown();
                let runtime = app.state::<Runtime>();
                tauri::async_runtime::block_on(async {
                    if let Some(server) = runtime.session.lock().await.take() {
                        server.stop().await;
                    }
                });
            }
        });
}

#[cfg(feature = "smoke")]
mod smoke;

#[cfg(not(feature = "smoke"))]
fn project_arg(mut args: impl Iterator<Item = std::ffi::OsString>) -> Option<std::ffi::OsString> {
    if args.next()? == "--project" {
        args.next()
    } else {
        None
    }
}
