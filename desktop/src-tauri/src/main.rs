// Copyright (c) 2026 沃邁克科技股份有限公司 (OMX, Odor Micro eXplorer Technology Co., Ltd.) and Z.H.S
// SPDX-License-Identifier: MIT
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt;

#[derive(Clone, Serialize, Deserialize)]
struct Settings {
    autostart: bool,
    close_to_tray: bool,
    start_minimized: bool,
    auto_update: bool,
    data_folder: String,
    #[serde(default = "default_true")]
    watermark: bool,
}

fn default_true() -> bool {
    true
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            autostart: false,
            close_to_tray: true,
            start_minimized: false,
            auto_update: true,
            data_folder: String::new(),
            watermark: true,
        }
    }
}

struct AppState {
    settings: Mutex<Settings>,
}

fn settings_path(app: &AppHandle) -> std::path::PathBuf {
    let dir = app.path().app_config_dir().expect("config dir");
    let _ = std::fs::create_dir_all(&dir);
    dir.join("settings.json")
}

fn load_settings(app: &AppHandle) -> Settings {
    std::fs::read_to_string(settings_path(app))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn show_window(app: &AppHandle, label: &str) {
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

#[tauri::command]
fn get_settings(state: State<AppState>) -> Settings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
fn save_settings(app: AppHandle, state: State<AppState>, settings: Settings) {
    if settings.autostart {
        let _ = app.autolaunch().enable();
    } else {
        let _ = app.autolaunch().disable();
    }
    if let Ok(json) = serde_json::to_string_pretty(&settings) {
        let _ = std::fs::write(settings_path(&app), json);
    }
    *state.settings.lock().unwrap() = settings;
}


/// Resolve a data file inside the configured storage folder
/// (settings.data_folder — the same folder the segment recorder writes to
/// and the "開啟儲存資料夾" menu opens). Filename only, no path traversal.
fn data_file_path(state: &State<AppState>, filename: &str) -> Result<std::path::PathBuf, String> {
    if filename.is_empty()
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains("..")
    {
        return Err(format!("invalid filename: {filename}"));
    }
    let folder = state.settings.lock().unwrap().data_folder.clone();
    if folder.is_empty() {
        return Err("尚未設定儲存資料夾".to_string());
    }
    let dir = std::path::PathBuf::from(folder);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(filename))
}

#[tauri::command]
fn append_data_file(
    state: State<AppState>,
    filename: String,
    head: String,
    body: String,
) -> Result<bool, String> {
    use std::io::Write;
    let path = data_file_path(&state, &filename)?;
    let created = std::fs::metadata(&path).map(|m| m.len() == 0).unwrap_or(true);
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    if created {
        f.write_all(head.as_bytes()).map_err(|e| e.to_string())?;
    }
    f.write_all(body.as_bytes()).map_err(|e| e.to_string())?;
    Ok(created)
}

#[tauri::command]
fn read_data_file(state: State<AppState>, filename: String) -> Result<String, String> {
    let path = data_file_path(&state, &filename)?;
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

#[tauri::command]
fn write_data_file(state: State<AppState>, filename: String, text: String) -> Result<(), String> {
    let path = data_file_path(&state, &filename)?;
    std::fs::write(&path, text).map_err(|e| e.to_string())
}

#[tauri::command]
fn write_data_bytes(
    state: State<AppState>,
    filename: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    let path = data_file_path(&state, &filename)?;
    std::fs::write(&path, bytes).map_err(|e| e.to_string())
}

/// One enumerated serial port, for labelling device tabs with the real
/// COM name. Transport stays on Web Serial; this only enumerates.
#[derive(Serialize)]
struct SerialPortInfo {
    name: String,
    vid: Option<u16>,
    pid: Option<u16>,
    serial_number: Option<String>,
    product: Option<String>,
}

/// List serial ports with USB VID/PID (Windows: SetupAPI via the
/// `serialport` crate). The frontend matches these against Web Serial
/// `port.getInfo()` VID/PID to label each tab (e.g. "COM3 · 16ch").
/// Enumeration failure returns an empty list; the frontend then falls
/// back to board-number labels.
#[tauri::command]
fn list_serial_ports() -> Vec<SerialPortInfo> {
    match serialport::available_ports() {
        Ok(ports) => ports
            .into_iter()
            .map(|p| {
                let (vid, pid, serial_number, product) = match p.port_type {
                    serialport::SerialPortType::UsbPort(info) => {
                        (Some(info.vid), Some(info.pid), info.serial_number, info.product)
                    }
                    _ => (None, None, None, None),
                };
                SerialPortInfo {
                    name: p.port_name,
                    vid,
                    pid,
                    serial_number,
                    product,
                }
            })
            .collect(),
        Err(_) => Vec::new(),
    }
}

#[tauri::command]
fn set_tray_status(app: AppHandle, text: String) {
    if let Some(tray) = app.tray_by_id("omx-tray") {
        let _ = tray.set_tooltip(Some(format!("OMX 量測 — {text}")));
    }
    if let Some(item) = app.state::<TrayStatus>().0.lock().unwrap().as_ref() {
        let _ = item.set_text(&text);
    }
}

struct TrayStatus(Mutex<Option<MenuItem<tauri::Wry>>>);
struct WatermarkItems(Mutex<Vec<CheckMenuItem<tauri::Wry>>>);
fn sync_watermark(app: &AppHandle, on: bool) {
    for item in app.state::<WatermarkItems>().0.lock().unwrap().iter() {
        let _ = item.set_checked(on);
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_window(app, "main");
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(TrayStatus(Mutex::new(None)))
        .manage(WatermarkItems(Mutex::new(Vec::new())))
        .invoke_handler(tauri::generate_handler![
            get_settings,
            save_settings,
            append_data_file,
            read_data_file,
            write_data_file,
            write_data_bytes,
            set_tray_status,
            list_serial_ports
        ])
        .on_menu_event(|app, event| match event.id.as_ref() {
            "menu-open-folder" => {
                let folder = app.state::<AppState>().settings.lock().unwrap().data_folder.clone();
                let path = if folder.is_empty() {
                    // 未設定儲存資料夾時 fallback 文件資料夾
                    app.path().document_dir().unwrap_or_default()
                } else {
                    let dir = std::path::PathBuf::from(folder);
                    let _ = std::fs::create_dir_all(&dir);
                    dir
                };
                let _ = std::process::Command::new("explorer").arg(path).spawn();
            }
            "menu-reload" => {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.eval("location.reload()");
                }
            }
            "menu-watermark" => {
                let state = app.state::<AppState>();
                let mut settings = state.settings.lock().unwrap();
                settings.watermark = !settings.watermark;
                let on = settings.watermark;
                if let Ok(json) = serde_json::to_string_pretty(&*settings) {
                    let _ = std::fs::write(settings_path(app), json);
                }
                drop(settings);
                sync_watermark(app, on);
                let _ = app.emit("watermark-changed", on);
            }
            "menu-settings" => show_window(app, "settings"),
            "menu-about" => show_window(app, "about"),
            "menu-help" => {
                show_window(app, "help");
                if let Some(w) = app.get_webview_window("help") {
                    let _ = w.eval("window.__sopPlay && window.__sopPlay()");
                }
            }
            "menu-quit" => app.exit(0),
            _ => {}
        })
        .setup(|app| {
            let settings = load_settings(app.handle());
            let start_minimized = settings.start_minimized;
            app.manage(AppState {
                settings: Mutex::new(settings),
            });

            // Settings / About windows (hidden until opened from tray)
            WebviewWindowBuilder::new(app, "settings", WebviewUrl::App("settings.html".into()))
                .title("OMX 設定")
                .inner_size(420.0, 520.0)
                .resizable(false)
                .visible(false)
                .build()?;
            WebviewWindowBuilder::new(app, "about", WebviewUrl::App("about.html".into()))
                .title("關於 OMX")
                .inner_size(400.0, 560.0)
                .resizable(false)
                .visible(false)
                .build()?;
            WebviewWindowBuilder::new(app, "help", WebviewUrl::App("help.html".into()))
                .title("SOP 教學影片")
                .inner_size(1100.0, 620.0)
                .min_inner_size(640.0, 400.0)
                .visible(false)
                .build()?;

            if start_minimized {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.hide();
                }
            }

            let open_item =
                MenuItem::with_id(app, "open", "開啟 OMX 量測頁", true, None::<&str>)?;
            let status_item =
                MenuItem::with_id(app, "status", "執行中", false, None::<&str>)?;
            *app.state::<TrayStatus>().0.lock().unwrap() = Some(status_item.clone());
            let watermark_item = CheckMenuItem::with_id(
                app,
                "watermark",
                "顯示浮水印",
                true,
                app.state::<AppState>().settings.lock().unwrap().watermark,
                None::<&str>,
            )?;
            app.state::<WatermarkItems>().0.lock().unwrap().push(watermark_item.clone());
            let settings_item =
                MenuItem::with_id(app, "settings", "設定…", true, None::<&str>)?;
            let about_item =
                MenuItem::with_id(app, "about", "關於 OMX", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "結束", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &open_item,
                    &status_item,
                    &PredefinedMenuItem::separator(app)?,
                    &watermark_item,
                    &settings_item,
                    &about_item,
                    &PredefinedMenuItem::separator(app)?,
                    &quit_item,
                ],
            )?;

            // Native menu bar: 檔案 / 檢視 / 設定 / 幫助
            let file_menu = Submenu::with_items(
                app,
                "檔案",
                true,
                &[
                    &MenuItem::with_id(app, "menu-open-folder", "開啟儲存資料夾", true, None::<&str>)?,
                    &PredefinedMenuItem::separator(app)?,
                    &MenuItem::with_id(app, "menu-quit", "結束", true, None::<&str>)?,
                ],
            )?;
            let view_menu = Submenu::with_items(
                app,
                "檢視",
                true,
                &[
                    &{
                        let item = CheckMenuItem::with_id(
                            app,
                            "menu-watermark",
                            "顯示浮水印",
                            true,
                            app.state::<AppState>().settings.lock().unwrap().watermark,
                            None::<&str>,
                        )?;
                        app.state::<WatermarkItems>().0.lock().unwrap().push(item.clone());
                        item
                    },
                    &MenuItem::with_id(app, "menu-reload", "重新整理", true, None::<&str>)?,
                ],
            )?;
            let settings_menu = Submenu::with_items(
                app,
                "設定",
                true,
                &[
                    &MenuItem::with_id(app, "menu-settings", "設定…", true, None::<&str>)?,
                    &MenuItem::with_id(app, "menu-about", "關於 OMX", true, None::<&str>)?,
                ],
            )?;
            let help_menu = Submenu::with_items(
                app,
                "幫助",
                true,
                &[&MenuItem::with_id(app, "menu-help", "SOP 教學影片", true, None::<&str>)?],
            )?;
            let menu_bar = Menu::with_items(app, &[&file_menu, &view_menu, &settings_menu, &help_menu])?;
            app.set_menu(menu_bar)?;

            let _tray = TrayIconBuilder::with_id("omx-tray")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("OMX 量測")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_window(app, "main"),
                    "watermark" => {
                        let state = app.state::<AppState>();
                        let mut settings = state.settings.lock().unwrap();
                        settings.watermark = !settings.watermark;
                        let on = settings.watermark;
                        if let Ok(json) = serde_json::to_string_pretty(&*settings) {
                            let _ = std::fs::write(settings_path(app), json);
                        }
                        drop(settings);
                        sync_watermark(app, on);
                        let _ = app.emit("watermark-changed", on);
                    }
                    "settings" => show_window(app, "settings"),
                    "about" => show_window(app, "about"),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_window(tray.app_handle(), "main");
                    }
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                match window.label() {
                    "main" => {
                        let close_to_tray = window
                            .app_handle()
                            .state::<AppState>()
                            .settings
                            .lock()
                            .unwrap()
                            .close_to_tray;
                        if close_to_tray {
                            api.prevent_close();
                            let _ = window.hide();
                        } else {
                            window.app_handle().exit(0);
                        }
                    }
                    "help" => {
                        api.prevent_close();
                        if let Some(w) = window.app_handle().get_webview_window("help") {
                            let _ = w.eval("window.__sopPause && window.__sopPause()");
                        }
                        let _ = window.hide();
                    }
                    _ => {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running OMX");
}
