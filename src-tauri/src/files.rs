// Files the user picks with the OS's dialogs. Saving (a backup, a Markdown export): the save dialog, then a write that
// never leaves a half-written file under the chosen name. Opening a folder (Markdown import): the folder dialog, then its
// list of files, which the page reads one at a time. See docs/architecture/desktop-shell.md (Saving and opening files).

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use axiomforge_store::access_on;
use serde::Serialize;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::agent_reader;

/// Set by `bun run e2e`: the file to save to, with the suggested name's extension, instead of asking with
/// a dialog it can't drive.
const SAVE_PATH_ENV: &str = "AXIOMFORGE_SAVE_PATH";

/// The request's body is the file's bytes, and its `file-name` header the name to suggest. Returns the
/// path once the file is complete, or None if the user cancelled. Runs off the main thread, which the
/// dialog needs.
#[tauri::command(async)]
pub fn save_file(window: WebviewWindow, request: Request<'_>) -> Result<Option<String>, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("save_file takes the file's bytes".into());
    };
    let name = request.headers().get("file-name").and_then(|name| name.to_str().ok()).unwrap_or("backup.json");
    let Some(path) = ask_where(&window, name)? else {
        return Ok(None);
    };
    write_whole(&path, bytes).map_err(|error| format!("Could not save {}: {error}", path.display()))?;
    Ok(Some(path.display().to_string()))
}

fn ask_where(window: &WebviewWindow, name: &str) -> Result<Option<PathBuf>, String> {
    let extension = Path::new(name).extension().and_then(|extension| extension.to_str()).unwrap_or("json");
    if let Some(path) = std::env::var_os(SAVE_PATH_ENV) {
        return Ok(Some(PathBuf::from(path).with_extension(extension)));
    }
    let dialog = window.dialog().file().set_parent(window).set_file_name(name);
    let picked = dialog.add_filter(extension.to_uppercase(), &[extension]).blocking_save_file();
    picked.map(|path| path.into_path().map_err(|error| error.to_string())).transpose()
}

/// Path of `agent-access.json` beside the database (docs/architecture/agent-access.md#the-switch). Locked
/// while the file is read or written, so that the two commands take turns.
pub struct AgentAccess(pub Mutex<PathBuf>);

impl AgentAccess {
    fn path(&self) -> MutexGuard<'_, PathBuf> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn refresh_reader(&self) {
        let path = self.path();
        if let Some(bytes) = agent_reader::EMBEDDED {
            let reader = path.with_file_name(agent_reader::NAME);
            let installed = if access_on(&path) { agent_reader::install(&reader, bytes).is_ok() } else { reader.is_file() };
            if installed {
                agent_reader::clean_old(path.parent().expect("switch is beside the database"));
            }
        }
    }
}

#[tauri::command(async)]
pub fn read_agent_access(state: State<'_, AgentAccess>) -> Option<PathBuf> {
    let path = state.path();
    access_on(&path).then(|| path.with_file_name(agent_reader::NAME))
}

#[tauri::command(async)]
pub fn set_agent_access(state: State<'_, AgentAccess>, on: bool) -> Result<Option<PathBuf>, String> {
    let bytes: &[u8] = if on { b"{\"on\":true}\n" } else { b"{\"on\":false}\n" };
    let path = state.path();
    let reader = path.with_file_name(agent_reader::NAME);
    if on {
        let embedded = agent_reader::EMBEDDED.ok_or("This build has no reader.")?;
        agent_reader::install(&reader, embedded).map_err(|error| format!("Could not copy the reader: {error}"))?;
    }
    write_whole(&path, bytes).map_err(|error| format!("Could not save this setting, so nothing changed: {error}"))?;
    Ok(on.then_some(reader))
}

/// Write to a temporary name beside `path`, flush it to the disk, then rename it: a full disk or a crash
/// leaves whatever was at `path` as it was.
fn write_whole(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut partial = OsString::from(path);
    partial.push(".partial");
    let partial = PathBuf::from(partial);
    let written = std::fs::File::create(&partial)
        .and_then(|mut file| file.write_all(bytes).and_then(|()| file.sync_all()))
        .and_then(|()| std::fs::rename(&partial, path));
    if written.is_err() {
        let _ = std::fs::remove_file(&partial);
    }
    written
}

/// Set by `bun run e2e`: a text file holding the folder to pick, instead of asking with a dialog it can't drive. No
/// file (or an empty one) is the user cancelling.
const PICK_FOLDER_ENV: &str = "AXIOMFORGE_PICK_FOLDER";

/// The files of the folder the user picked last, by the path the page knows them by. `read_folder_file` reads only
/// these: the page can read what the user picked, and nothing else.
#[derive(Default)]
pub struct PickedFolder(Mutex<HashMap<String, PathBuf>>);

impl PickedFolder {
    fn replace(&self, files: HashMap<String, PathBuf>) {
        *self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = files;
    }

    fn file(&self, path: &str) -> Option<PathBuf> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get(path).cloned()
    }
}

#[derive(Debug, Serialize)]
pub struct Folder {
    name: String,
    files: Vec<FolderEntry>,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FolderEntry {
    /// Inside the folder, with / between folders.
    path: String,
    /// Milliseconds since 1970, as a browser's `File.lastModified`.
    modified_at: u64,
}

/// Shows the OS's folder dialog, modal to the window, and returns the folder's name and files (those in its folders
/// too), or None if the user cancelled. Picking a folder here, not with a file input, spares the user WebView2's own
/// "Upload N files to this site?" prompt (decision #86). Runs off the main thread, which the dialog needs.
#[tauri::command(async)]
pub fn open_folder(window: WebviewWindow, picked: State<'_, PickedFolder>) -> Result<Option<Folder>, String> {
    picked.replace(HashMap::new());
    let Some(root) = ask_which_folder(&window)? else {
        return Ok(None);
    };
    let (folder, files) = list_folder(&root).map_err(|error| format!("Could not read the folder {}: {error}", root.display()))?;
    picked.replace(files);
    Ok(Some(folder))
}

/// One file of the folder picked last, by its path in `open_folder`'s list: its bytes, as they are on disk.
#[tauri::command(async)]
pub fn read_folder_file(picked: State<'_, PickedFolder>, path: String) -> Result<Response, String> {
    let file = picked.file(&path).ok_or_else(|| format!("{path} is not in the folder you picked"))?;
    std::fs::read(&file).map(Response::new).map_err(|error| format!("Could not read {path}: {error}"))
}

fn ask_which_folder(window: &WebviewWindow) -> Result<Option<PathBuf>, String> {
    if let Some(pick) = std::env::var_os(PICK_FOLDER_ENV) {
        let folder = std::fs::read_to_string(pick).unwrap_or_default();
        return Ok(Some(folder.trim()).filter(|folder| !folder.is_empty()).map(PathBuf::from));
    }
    let picked = window.dialog().file().set_parent(window).blocking_pick_folder();
    picked.map(|path| path.into_path().map_err(|error| error.to_string())).transpose()
}

/// Hidden folders (`.obsidian`, `.git`) and `node_modules`, which import skips (`sortFolder` in
/// src/markdown/importMarkdown.ts, docs/architecture/markdown.md#import): not walked at all, since they can hold
/// many thousands of files.
fn is_skipped_folder(name: &str) -> bool {
    name.starts_with('.') || name.eq_ignore_ascii_case("node_modules")
}

/// The name the app shows for a folder: its own, or a drive's path (`D:\`), which has none.
fn folder_name(root: &Path) -> String {
    root.file_name().map_or_else(|| root.display().to_string(), |name| name.to_string_lossy().into_owned())
}

/// The folder's name, and every file in it and its folders: the list for the page, and where each file is. A folder
/// inside it that can't be read is left out; a linked folder is not followed (it could lead back up).
fn list_folder(root: &Path) -> std::io::Result<(Folder, HashMap<String, PathBuf>)> {
    let name = folder_name(root);
    let mut files = HashMap::new();
    let mut entries = Vec::new();
    let mut folders = vec![(root.to_path_buf(), String::new())];
    let mut first = true;
    while let Some((dir, prefix)) = folders.pop() {
        let read = match std::fs::read_dir(&dir) {
            Ok(read) => read,
            Err(error) if first => return Err(error),
            Err(_) => continue,
        };
        first = false;
        for entry in read.flatten() {
            let path = format!("{prefix}{}", entry.file_name().to_string_lossy());
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                if !is_skipped_folder(&entry.file_name().to_string_lossy()) {
                    folders.push((entry.path(), format!("{path}/")));
                }
                continue;
            }
            // A file, or a link: only a link to a file counts.
            let Ok(metadata) = std::fs::metadata(entry.path()) else { continue };
            if !metadata.is_file() {
                continue;
            }
            let modified = metadata.modified().unwrap_or_else(|_| SystemTime::now());
            let modified_at = modified.duration_since(UNIX_EPOCH).map_or(0, |since| since.as_millis() as u64);
            entries.push(FolderEntry { path: path.clone(), modified_at });
            files.insert(path, entry.path());
        }
    }
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    Ok((Folder { name, files: entries }, files))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("axiomforge-files-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn names(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect()
    }

    #[test]
    fn a_saved_file_replaces_the_old_one_and_leaves_nothing_else() {
        let dir = temp_dir("replace");
        let path = dir.join("backup.json");
        std::fs::write(&path, "a much longer old backup").unwrap();
        write_whole(&path, b"new").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
        assert_eq!(names(&dir), ["backup.json"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_failed_save_keeps_what_was_there_and_cleans_up() {
        let dir = temp_dir("fail");
        assert!(write_whole(&dir.join("missing").join("backup.json"), b"new").is_err());
        // The name is taken by a folder: the bytes are written, and the last step fails.
        let taken = dir.join("taken.json");
        std::fs::create_dir(&taken).unwrap();
        std::fs::write(taken.join("inside"), "kept").unwrap();
        assert!(write_whole(&taken, b"new").is_err());
        assert_eq!(names(&dir), ["taken.json"]);
        assert_eq!(names(&taken), ["inside"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn paths(folder: &Folder) -> Vec<&str> {
        folder.files.iter().map(|file| file.path.as_str()).collect()
    }

    #[test]
    fn a_folder_lists_its_files_and_those_in_its_folders() {
        let dir = temp_dir("list");
        let vault = dir.join("My Vault");
        for path in ["Home.md", "sub/Beta.md", "sub/deeper/Gamma.markdown", "sub/pic.png", "Café ünï.md"] {
            std::fs::create_dir_all(vault.join(path).parent().unwrap()).unwrap();
            std::fs::write(vault.join(path), path).unwrap();
        }
        std::fs::create_dir_all(vault.join("empty folder")).unwrap();
        let (folder, files) = list_folder(&vault).unwrap();
        assert_eq!(folder.name, "My Vault");
        assert_eq!(paths(&folder), ["Café ünï.md", "Home.md", "sub/Beta.md", "sub/deeper/Gamma.markdown", "sub/pic.png"]);
        assert_eq!(std::fs::read_to_string(&files["sub/deeper/Gamma.markdown"]).unwrap(), "sub/deeper/Gamma.markdown");
        // The file's date, as a browser gives it, not the time it was listed.
        let written = std::fs::metadata(vault.join("Home.md")).unwrap().modified().unwrap();
        let home = folder.files.iter().find(|file| file.path == "Home.md").unwrap();
        assert_eq!(u128::from(home.modified_at), written.duration_since(UNIX_EPOCH).unwrap().as_millis());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_large_deep_folder_is_listed_whole() {
        let dir = temp_dir("large");
        let mut deep = dir.clone();
        for level in 0..40 {
            deep = deep.join(format!("level {level}"));
        }
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(deep.join("bottom.md"), "x").unwrap();
        for folder in 0..20 {
            std::fs::create_dir_all(dir.join(format!("f{folder}"))).unwrap();
            for file in 0..100 {
                std::fs::write(dir.join(format!("f{folder}/n{file}.md")), "x").unwrap();
            }
        }
        let (folder, files) = list_folder(&dir).unwrap();
        assert_eq!(folder.files.len(), 2001);
        assert_eq!(files.len(), 2001);
        let bottom = (0..40).map(|level| format!("level {level}/")).collect::<String>() + "bottom.md";
        assert!(files[&bottom].ends_with("bottom.md"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn hidden_folders_and_node_modules_are_not_walked() {
        let dir = temp_dir("hidden");
        for path in [".obsidian/app.md", ".git/objects/x", "node_modules/a/readme.md", "Node_Modules/b.md", "sub/.trash/old.md", ".hidden.md", "a.md"] {
            std::fs::create_dir_all(dir.join(path).parent().unwrap()).unwrap();
            std::fs::write(dir.join(path), "x").unwrap();
        }
        let (folder, _) = list_folder(&dir).unwrap();
        // A hidden file is listed: the page decides about files (sortFolder), this only spares it big folders.
        assert_eq!(paths(&folder), [".hidden.md", "a.md"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_empty_folder_lists_nothing_and_a_missing_one_fails() {
        let dir = temp_dir("empty");
        let (folder, files) = list_folder(&dir).unwrap();
        assert!(folder.files.is_empty() && files.is_empty());
        assert!(list_folder(&dir.join("missing")).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_drive_is_named_by_its_path() {
        assert_eq!(folder_name(Path::new("notes/My Vault")), "My Vault");
        let drive = if cfg!(windows) { "D:\\" } else { "/" };
        assert_eq!(folder_name(Path::new(drive)), drive);
    }

    #[test]
    fn only_the_picked_files_can_be_read() {
        let dir = temp_dir("scope");
        std::fs::create_dir_all(dir.join("vault")).unwrap();
        std::fs::write(dir.join("vault/a.md"), "a").unwrap();
        std::fs::write(dir.join("secret.txt"), "no").unwrap();
        let picked = PickedFolder::default();
        assert_eq!(picked.file("a.md"), None, "nothing picked yet");
        picked.replace(list_folder(&dir.join("vault")).unwrap().1);
        assert_eq!(picked.file("a.md"), Some(dir.join("vault").join("a.md")));
        for path in ["../secret.txt", "a.md/../../secret.txt", "", "A.md"] {
            assert_eq!(picked.file(path), None, "{path:?}");
        }
        picked.replace(HashMap::new()); // a new pick, cancelled
        assert_eq!(picked.file("a.md"), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
