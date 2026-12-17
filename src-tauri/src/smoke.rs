//! Isolated WebView integration check. Enabled only for a test build.
use std::{path::PathBuf, time::Duration};
use tauri::{Listener, Manager};

pub fn prepare() -> PathBuf {
    let base = std::env::temp_dir().join(format!(
        "studio-webview-test-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let project = base.join("shared 项目");
    let profile = base.join("profile");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir(&profile).unwrap();
    let cwd = dunce::canonicalize(&project).unwrap();
    std::fs::write(
        profile.join("config.toml"),
        format!(
            r#"model="gpt-5.5"
model_provider="test"
[model_providers.test]
name="test"
base_url="http://127.0.0.1:1/v1"
wire_api="responses"
requires_openai_auth=false
[notice.model_migrations]
"gpt-5.5"="gpt-6-sol"
[projects.'{}']
trust_level="trusted"
"#,
            cwd.display()
        ),
    )
    .unwrap();
    std::env::set_var("CODEX_HOME", profile);
    std::env::set_var("CODEX_STUDIO_PROJECT", project);
    std::env::remove_var("OPENAI_API_KEY");
    std::env::remove_var("OPENAI_BASE_URL");
    base
}
pub fn monitor(app: &tauri::App, base: PathBuf) -> PathBuf {
    let handle = app.handle().clone();
    app.once("studio-test-result", move |ev| {
        let summary: serde_json::Value = serde_json::from_str(ev.payload()).unwrap();
        println!("WebView report: {summary}");
        std::thread::spawn(move || {
            let window = handle.get_webview_window("main").unwrap();
            window.close().unwrap();
            std::thread::sleep(Duration::from_millis(500));
            let hidden = !window.is_visible().unwrap_or(true);
            let alive = handle
                .state::<crate::terminal::Terminals>()
                .in_use(1)
                .unwrap_or(false);
            crate::desktop::restore(&handle);
            std::thread::sleep(Duration::from_millis(500));
            let restored = window.is_visible().unwrap_or(false);
            println!("Window hidden={hidden}, terminal alive={alive}, restored={restored}");
            handle.exit(if summary["ok"] == true && hidden && alive && restored {
                0
            } else {
                2
            });
        });
    });
    let handle = app.handle().clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(25));
        eprintln!("No WebView report received");
        handle.exit(3);
    });
    base
}
