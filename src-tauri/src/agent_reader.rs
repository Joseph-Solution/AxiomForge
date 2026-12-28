//! The release reader is copied out beside the notes, where clients can keep one stable path.

use std::fs;
use std::io::{self, Read};
use std::path::Path;

pub const NAME: &str = if cfg!(windows) { "axiomforge-reader.exe" } else { "axiomforge-reader" };
const STAGED_PREFIX: &str = "axiomforge-reader-";

#[cfg(embedded_reader)]
pub const EMBEDDED: Option<&[u8]> = Some(include_bytes!(env!("AXIOMFORGE_READER_PATH")));
#[cfg(not(embedded_reader))]
pub const EMBEDDED: Option<&[u8]> = None;
#[cfg(all(not(embedded_reader), not(debug_assertions), not(test)))]
compile_error!("The release reader is missing. Run bun tauri build to build and embed it.");

pub fn install(path: &Path, bytes: &[u8]) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(info) if !info.is_file() => return Err(io::Error::other("the reader path is not a file")),
        Ok(info) if info.len() == bytes.len() as u64 => {
            let mut current = Vec::new();
            fs::File::open(path)?.take(info.len() + 1).read_to_end(&mut current)?;
            if current == bytes {
                return Ok(());
            }
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    write_reader(path, bytes)
}

fn write_reader(path: &Path, mut source: impl Read) -> io::Result<()> {
    let dir = path.parent().expect("reader is beside the database");
    let mut temp = tempfile::Builder::new().prefix(STAGED_PREFIX).suffix(".partial").tempfile_in(dir)?;
    io::copy(&mut source, &mut temp)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file().set_permissions(fs::Permissions::from_mode(0o700))?;
    }
    temp.as_file().sync_all()?;
    // Persist also clears the temporary file attribute on Windows.
    let Err(error) = temp.into_temp_path().persist(path) else { return Ok(()) };
    #[cfg(windows)]
    if matches!(error.error.raw_os_error(), Some(5 | 32))
        && fs::symlink_metadata(path).is_ok_and(|info| info.is_file())
    {
        // Windows lets a running executable move away but won't replace it in place.
        let old = error.path.with_extension("old");
        fs::rename(path, &old)?;
        if let Err(error) = error.path.persist_noclobber(path) {
            fs::rename(&old, path)?;
            return Err(error.error);
        }
        let _ = fs::remove_file(old);
        return Ok(());
    }
    Err(error.error)
}

pub fn clean_old(dir: &Path) {
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name.to_str().is_some_and(|s| s.starts_with(STAGED_PREFIX) && s.ends_with(".old")) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installs_once_and_replaces_different_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(NAME);
        install(&path, b"old").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"old");
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            assert_eq!(fs::metadata(&path).unwrap().file_attributes() & 0x100, 0); // FILE_ATTRIBUTE_TEMPORARY
        }
        let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        let time = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000);
        file.set_times(fs::FileTimes::new().set_modified(time)).unwrap();
        drop(file);
        let before = fs::metadata(&path).unwrap().modified().unwrap();
        install(&path, b"old").unwrap();
        assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), before);
        install(&path, b"new").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn a_failed_write_leaves_the_reader_in_place() {
        struct Broken;
        impl Read for Broken {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::other("disk full"))
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(NAME);
        install(&path, b"old").unwrap();
        assert!(write_reader(&path, (&b"partial"[..]).chain(Broken)).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"old");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn a_target_locked_against_rename_is_left_untouched() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(NAME);
        install(&path, b"old").unwrap();
        let lock = fs::OpenOptions::new().read(true).share_mode(1).open(&path).unwrap(); // FILE_SHARE_READ
        assert!(install(&path, b"new").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"old");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        drop(lock);
    }
}
