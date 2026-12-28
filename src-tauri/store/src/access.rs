//! The switch that lets AI agents read the notes: the one rule for "on", for the reader and the app
//! (docs/architecture/agent-access.md#the-switch).

use std::io::Read;
use std::path::Path;

/// The switch's file, beside the database.
pub const ACCESS_FILE: &str = "agent-access.json";
/// The longest the file may be.
const MAX_ACCESS: u64 = 64 << 10;

/// Whether the file at `path` allows reading: valid JSON with `"on": true`. Anything else is off.
pub fn access_on(path: &Path) -> bool {
    let Ok(file) = std::fs::File::open(path) else { return false };
    let mut text = Vec::new();
    // One byte more than the limit, to tell a longer file from one cut there.
    file.take(MAX_ACCESS + 1).read_to_end(&mut text).is_ok()
        && text.len() as u64 <= MAX_ACCESS
        && serde_json::from_slice::<serde_json::Value>(&text).is_ok_and(|value| value["on"] == true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_short_file_of_json_with_on_true_is_on() {
        let dir = std::env::temp_dir().join(format!("axiomforge-access-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(ACCESS_FILE);
        assert!(!access_on(&path), "missing");
        std::fs::create_dir(&path).unwrap();
        assert!(!access_on(&path), "a folder");
        std::fs::remove_dir(&path).unwrap();
        for off in ["", "not json", "true", "[]", "{}", r#"{"on":false}"#, r#"{"on":1}"#, r#"{"on":"true"}"#, r#"{"on":true} x"#] {
            std::fs::write(&path, off).unwrap();
            assert!(!access_on(&path), "{off}");
        }
        std::fs::write(&path, "{\"on\":true}\n").unwrap();
        assert!(access_on(&path));
        let on = r#"{"on":true}"#;
        let longest = format!("{on}{}", " ".repeat(MAX_ACCESS as usize - on.len()));
        std::fs::write(&path, &longest).unwrap();
        assert!(access_on(&path), "64 KB");
        // What follows the limit is not JSON: cut there, it would read as on.
        std::fs::write(&path, format!("{longest} x")).unwrap();
        assert!(!access_on(&path), "over 64 KB");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
