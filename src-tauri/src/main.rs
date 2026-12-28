// AxiomForge desktop shell. The frontend's TauriSqliteStore sends every store request through the
// one `store_call` command; the graph rules run in TypeScript (decision #48).
//
// The window is a WebView2/WebKit page, not a browser tab: everything a browser gives a web app for
// free (back button, tabs, drag and drop, link handling) has to be decided here. Each choice below
// is listed in docs/architecture/desktop-shell.md (Browser vs desktop).

// No console window in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent_reader;
mod files;
#[cfg(windows)]
mod text_menu;

use std::path::PathBuf;
use std::sync::Mutex;

use axiomforge_store::Store;
use tauri::webview::NewWindowResponse;
use tauri::window::Color;
use tauri::{Manager, Theme, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// Folder under the OS data directories. A fixed name, not the bundle identifier, so changing the
/// identifier never orphans the user's notes.
const DATA_FOLDER: &str = "AxiomForge";

/// Dev builds (`bun tauri dev`, or any debug build) keep their own notes, so code still being
/// written never touches the user's real database, and an edit a dev build staged can never
/// overwrite a newer one made in the release app (decision #58).
const DEV_DATA_FOLDER: &str = "AxiomForge Dev";

/// Appended to the identifier in dev builds. The single-instance lock is named after the
/// identifier, so a dev build runs next to the release app instead of focusing it and quitting.
const DEV_IDENTIFIER_SUFFIX: &str = ".devbuild";

/// A build running code from the working tree rather than a release.
fn is_dev_build() -> bool {
    tauri::is_dev() || cfg!(debug_assertions)
}

fn data_folder(dev: bool) -> &'static str {
    if dev { DEV_DATA_FOLDER } else { DATA_FOLDER }
}

fn identifier(base: &str, dev: bool) -> String {
    if dev { format!("{base}{DEV_IDENTIFIER_SUFFIX}") } else { base.to_owned() }
}

/// Overrides both folders below (one folder for everything), e.g. to try the app on a scratch
/// database: `AXIOMFORGE_DATA_DIR=... bun tauri dev`. Such a scratch instance may run next to the
/// normal one (it skips the single-instance check).
const DATA_DIR_ENV: &str = "AXIOMFORGE_DATA_DIR";

const MAIN_WINDOW: &str = "main";

/// Browser arguments for the window's WebView2, set only by `bun run e2e` (scripts/e2e/targets.ts).
const WEBVIEW_ARGS_ENV: &str = "AXIOMFORGE_WEBVIEW_ARGS";

/// The page background (`--bg` in src/index.css), painted before the page loads so the window
/// never flashes white in dark mode.
const BACKGROUND_LIGHT: Color = Color(0xf7, 0xf7, 0xf5, 0xff);
const BACKGROUND_DARK: Color = Color(0x16, 0x16, 0x15, 0xff);

fn background_for_theme(theme: tauri::Result<Theme>) -> Color {
    match theme {
        Ok(Theme::Dark) => BACKGROUND_DARK,
        _ => BACKGROUND_LIGHT,
    }
}

/// The app's one SQLite connection, or why it couldn't be opened: then every store call fails with
/// that message, and the app shows it instead of quitting without a word. Calls run one at a time.
struct AppStore(Mutex<Result<Store, String>>);

/// One JSON request in, one JSON response out (the protocol in src-tauri/store/src/lib.rs).
/// Runs off the main thread, so a slow query never blocks the window.
#[tauri::command(async)]
fn store_call(state: tauri::State<'_, AppStore>, request: String) -> Result<String, String> {
    let mut store = state.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    match store.as_mut() {
        Ok(store) => Ok(store.handle(&request)),
        Err(error) => Err(error.clone()),
    }
}

/// Where the database lives (roaming data), and where the webview keeps its storage: local data,
/// since it holds caches. The webview's localStorage holds staged edits (src/store/staging.ts), so
/// it is tied to this app folder too, never to the identifier.
fn data_dirs(app: &tauri::App) -> tauri::Result<(PathBuf, PathBuf)> {
    if let Some(dir) = std::env::var_os(DATA_DIR_ENV) {
        let dir = std::path::absolute(dir)?;
        return Ok((dir.clone(), dir.join("webview")));
    }
    let folder = data_folder(is_dev_build());
    Ok((
        app.path().data_dir()?.join(folder),
        app.path().local_data_dir()?.join(folder).join("webview"),
    ))
}

fn open_store(data_dir: &std::path::Path) -> Result<Store, String> {
    let fail = |error: &dyn std::fmt::Display| format!("Could not open the database in {}: {error}", data_dir.display());
    std::fs::create_dir_all(data_dir).map_err(|e| fail(&e))?;
    let path = data_dir.join("axiomforge.sqlite");
    let path = path.to_str().ok_or_else(|| fail(&"the path is not valid UTF-8"))?;
    Store::open(path).map_err(|e| fail(&e))
}

/// The app's own pages: the bundled frontend, or the Vite dev server in `bun tauri dev`.
fn is_app_url(url: &Url, dev_url: Option<&Url>) -> bool {
    url.scheme() == "tauri"
        || url.host_str() == Some("tauri.localhost")
        || dev_url.is_some_and(|dev| dev.origin() == url.origin())
}

/// A web or mail link leaves the app for the user's browser or mail client. Anything else (a
/// dropped file, a custom scheme) goes nowhere.
///
/// With `AXIOMFORGE_OPEN_LOG` set (by `bun run e2e`), the URL is appended to that file instead, so
/// the test can check what would have opened without launching the user's browser.
fn open_externally(url: &Url) {
    if !matches!(url.scheme(), "http" | "https" | "mailto") {
        return;
    }
    if let Some(log) = std::env::var_os("AXIOMFORGE_OPEN_LOG") {
        use std::io::Write;
        let written = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log)
            .and_then(|mut file| writeln!(file, "{url}"));
        if let Err(error) = written {
            eprintln!("[AxiomForge] could not log {url}: {error}");
        }
        return;
    }
    if let Err(error) = tauri_plugin_opener::open_url(url.as_str(), None::<&str>) {
        eprintln!("[AxiomForge] could not open {url}: {error}");
    }
}

fn focus(window: &WebviewWindow) {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

fn main() {
    let mut context = tauri::generate_context!();
    let config = context.config_mut();
    config.identifier = identifier(&config.identifier, is_dev_build());

    let mut builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init()).manage(files::PickedFolder::default());
    // Opening the app again focuses the running window instead of a second copy on the same
    // database (no change feed crosses processes, so two windows would overwrite each other).
    // The lock is per identifier, so dev and release builds each have their own.
    if std::env::var_os(DATA_DIR_ENV).is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
                focus(&window);
            }
        }));
    }
    builder
        .setup(|app| {
            let (data_dir, webview_dir) = data_dirs(app)?;
            let store = open_store(&data_dir);
            if let Err(error) = &store {
                eprintln!("[AxiomForge] {error}");
            }
            app.manage(AppStore(Mutex::new(store)));
            app.manage(files::AgentAccess(data_dir.join(axiomforge_store::ACCESS_FILE).into()));

            let dev_url = if tauri::is_dev() { app.config().build.dev_url.clone() } else { None };
            let popup_dev_url = dev_url.clone();
            // Created here rather than in tauri.conf.json, to set the webview's data folder.
            // Start hidden while WebView2 initializes so Win32 never shows a white window before
            // the theme background is applied.
            let mut window = WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::default())
                .title("AxiomForge")
                .inner_size(1400.0, 900.0)
                .min_inner_size(900.0, 600.0)
                .visible(false)
                .data_directory(webview_dir)
                // Tauri's own drop handler (file-drop events, unused here) replaces WebView2's, and
                // that breaks HTML5 drag and drop on Windows: list -> whiteboard, editor blocks.
                .disable_drag_drop_handler()
                // The window never leaves the app: a link opens in the browser, anything else
                // (e.g. a file dropped outside a drop zone) is refused. There is no back button.
                .on_navigation(move |url| {
                    let inside = is_app_url(url, dev_url.as_ref());
                    if !inside {
                        open_externally(url);
                    }
                    inside
                })
                // Ctrl/middle-click on a link, or window.open: the browser, never a bare popup. The
                // app's own pages mean nothing in a browser, so those just go nowhere.
                .on_new_window(move |url, _features| {
                    if !is_app_url(&url, popup_dev_url.as_ref()) {
                        open_externally(&url);
                    }
                    NewWindowResponse::Deny
                })
                // A desktop app, not a page: no F5 reload, Ctrl+P print, Ctrl+F find or Ctrl+S
                // "save page" (editing keys still work). Kept in dev builds for reload and devtools.
                .browser_accelerator_keys(cfg!(debug_assertions))
                // No browser form suggestions popping up under titles and search boxes.
                .general_autofill_enabled(false);
            // `bun run e2e` opens a DevTools port this way. WebView2's own
            // WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS was ignored on CI's runner, while these
            // arguments reach it. They replace wry's defaults, so the value carries those too.
            if let Ok(args) = std::env::var(WEBVIEW_ARGS_ENV) {
                window = window.additional_browser_args(&args);
            }
            let window = window.build()?;
            let background = background_for_theme(window.theme());
            let _ = window.set_background_color(Some(background));
            #[cfg(windows)]
            window.with_webview(|webview| {
                if let Err(error) = text_menu::install(&webview.controller()) {
                    eprintln!("[AxiomForge] the text menu stays as WebView2 has it: {error}");
                }
            })?;
            let _ = window.show();
            let handle = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || handle.state::<files::AgentAccess>().refresh_reader());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            store_call,
            files::save_file,
            files::open_folder,
            files::read_folder_file,
            files::read_agent_access,
            files::set_agent_access,
        ])
        .build(context)
        .expect("error while building AxiomForge")
        .run(|app, event| {
            // A clean exit leaves one self-contained database file (no pending write-ahead log).
            if let tauri::RunEvent::Exit = event
                && let Some(state) = app.try_state::<AppStore>()
            {
                let mut store = state.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Ok(store) = store.as_mut()
                    && let Err(error) = store.checkpoint()
                {
                    eprintln!("[AxiomForge] checkpoint on exit failed: {error}");
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(s: &str) -> Url {
        s.parse().unwrap()
    }

    #[test]
    fn only_the_app_itself_is_inside_the_window() {
        let dev = url("http://localhost:5175");
        assert!(is_app_url(&url("http://tauri.localhost/index.html"), None));
        assert!(is_app_url(&url("tauri://localhost/"), None));
        assert!(is_app_url(&url("http://localhost:5175/src/main.tsx"), Some(&dev)));
        assert!(!is_app_url(&url("http://localhost:5175/"), None)); // release: no dev server
        assert!(!is_app_url(&url("http://localhost:5173/"), Some(&dev)));
        assert!(!is_app_url(&url("https://example.com/"), Some(&dev)));
        assert!(!is_app_url(&url("file:///C:/Users/notes.txt"), Some(&dev)));
    }

    #[test]
    fn dev_builds_never_share_the_release_data_or_lock() {
        // The release folder is where users' notes already are: it must never move.
        assert_eq!(data_folder(false), "AxiomForge");
        assert_ne!(data_folder(true), data_folder(false));
        assert_eq!(identifier("dev.axiomforge.desktop", false), "dev.axiomforge.desktop");
        assert_ne!(identifier("dev.axiomforge.desktop", true), "dev.axiomforge.desktop");
    }

    #[test]
    fn test_builds_count_as_dev_builds() {
        // `cargo test` is a debug build, so this would fail if a debug build could pick the
        // release folder.
        assert!(is_dev_build());
    }

    #[test]
    fn background_matches_window_theme() {
        assert_eq!(background_for_theme(Ok(Theme::Dark)), BACKGROUND_DARK);
        assert_eq!(background_for_theme(Ok(Theme::Light)), BACKGROUND_LIGHT);
        assert_eq!(background_for_theme(Err(tauri::Error::AssetNotFound("theme".into()))), BACKGROUND_LIGHT);
    }
}
