use tauri::{AppHandle, Manager};
pub fn restore(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}
#[cfg(not(feature = "smoke"))]
pub fn install(app: &tauri::App) {
    use tauri::{
        menu::MenuBuilder,
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
        Emitter,
    };
    let Ok(menu) = MenuBuilder::new(app)
        .text("open", "打开 better-cli")
        .separator()
        .text("quit", "退出…")
        .build()
    else {
        return;
    };
    let mut tray = TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("better-cli")
        .show_menu_on_left_click(false);
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    let _ = tray
        .on_menu_event(|app, event| {
            restore(app);
            if event.id().as_ref() == "quit" {
                let _ = app.emit_to("main", "ask-quit", ());
            }
        })
        .on_tray_icon_event(|icon, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                restore(icon.app_handle());
            }
        })
        .build(app);
}
