//! Read-only access for a second process, the agents' reader (src-tauri/reader). SQLite opens the file
//! read-only, so nothing here creates, migrates, checkpoints or repairs it, and `ReadRequest` names no
//! write. One `ReadStore` is one read transaction: whatever it is asked sees one state.
//! See docs/architecture/agent-access.md.

use std::path::Path;
use std::time::{Duration, Instant};

use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;
use serde_json::json;

use crate::{Request, SCHEMA_VERSION, data_version, read_request};

/// The reads of `Request` a second process may ask for, in the same JSON.
#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum ReadRequest {
    GetEntities { ids: Vec<String> },
    QueryRelations { ids: Option<Vec<String>>, member_ids: Option<Vec<String>> },
    FollowNameLinks { ids: Vec<String>, known: Vec<String> },
    SearchRanked { terms: Vec<String>, phrase: Option<String>, kind: Option<String>, limit: usize },
    ListViews {},
    QueryBoard { view_id: String, depth: u32 },
}

impl From<ReadRequest> for Request {
    fn from(request: ReadRequest) -> Request {
        match request {
            ReadRequest::GetEntities { ids } => Request::GetEntities { ids },
            ReadRequest::QueryRelations { ids, member_ids } => Request::QueryRelations { ids, member_ids },
            ReadRequest::FollowNameLinks { ids, known } => Request::FollowNameLinks { ids, known },
            ReadRequest::SearchRanked { terms, phrase, kind, limit } => Request::SearchRanked { terms, phrase, kind, limit },
            ReadRequest::ListViews {} => Request::ListViews {},
            ReadRequest::QueryBoard { view_id, depth } => Request::QueryBoard { view_id, depth },
        }
    }
}

/// Why nothing can be read. Its texts hold no path and nothing of SQLite's: they reach the agent.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum ReadError {
    Missing,
    Newer,
    Older,
    Unreadable,
}

impl std::fmt::Display for ReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            ReadError::Missing => "There is no notes database in this folder.",
            ReadError::Newer => "The notes database is from a newer version of AxiomForge than this reader.",
            ReadError::Older => "The notes database is from an older version of AxiomForge than this reader. Open it in the app first.",
            ReadError::Unreadable => "The notes database could not be read.",
        })
    }
}

impl std::error::Error for ReadError {}

/// The newest of each kind that isn't in the Trash, from the top of (kind, updated_at): only deleted
/// rows newer than it are stepped over.
const NEWEST: &str = "SELECT strftime('%Y-%m-%dT%H:%M:%SZ', MAX(at) / 1000, 'unixepoch') FROM (
    SELECT (SELECT updated_at FROM entities INDEXED BY idx_entities_kind_updated
        WHERE kind = 'note' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1) AS at
    UNION ALL SELECT (SELECT updated_at FROM entities INDEXED BY idx_entities_kind_updated
        WHERE kind = 'relation' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1)
    UNION ALL SELECT (SELECT updated_at FROM entities INDEXED BY idx_entities_kind_updated
        WHERE kind = 'doc' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1))";

pub struct ReadStore {
    conn: Connection,
}

impl ReadStore {
    pub fn open(path: &Path) -> Result<ReadStore, ReadError> {
        if !path.is_file() {
            return Err(ReadError::Missing);
        }
        let unreadable = |_: rusqlite::Error| ReadError::Unreadable;
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(path, flags).map_err(unreadable)?;
        // Shorter than a call may take: nothing stops the wait for a lock.
        conn.busy_timeout(Duration::from_secs(1)).map_err(unreadable)?;
        // Ends when the connection is dropped. The first read below fixes the state it sees.
        conn.execute_batch("BEGIN").map_err(unreadable)?;
        let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).map_err(unreadable)?;
        match version.cmp(&SCHEMA_VERSION) {
            std::cmp::Ordering::Greater => Err(ReadError::Newer),
            std::cmp::Ordering::Less => Err(ReadError::Older),
            std::cmp::Ordering::Equal => Ok(ReadStore { conn }),
        }
    }

    /// From `deadline` on, a running query fails instead of going on.
    pub fn stop_at(&mut self, deadline: Instant) {
        // Looked at every 1000 steps of SQLite's machine.
        let _ = self.conn.progress_handler(1000, Some(move || Instant::now() >= deadline));
    }

    /// The newest change among the notes and relations that aren't in the Trash, in UTC.
    pub fn last_edit(&self) -> Option<String> {
        self.conn.query_row(NEWEST, [], |row| row.get(0)).ok().flatten()
    }

    /// A JSON request in, a JSON response out, as `Store::handle` answers it.
    pub fn handle(&self, request: &str) -> String {
        let answer = serde_json::from_str::<ReadRequest>(request).ok().and_then(|request| {
            let version = data_version(&self.conn).ok()?;
            let data = read_request(&self.conn, request.into(), false).ok()?;
            Some(format!(r#"{{"ok":true,"version":{version},"data":{data}}}"#))
        });
        answer.unwrap_or_else(|| json!({ "ok": false, "error": ReadError::Unreadable.to_string() }).to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;

    fn folder(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("axiomforge-read-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sqlite_itself_refuses_a_write_and_the_file_stays_as_it_was() {
        let dir = folder("write");
        let path = dir.join("db.sqlite");
        drop(Store::open(path.to_str().unwrap()).unwrap());
        let before = std::fs::read(&path).unwrap();
        let store = ReadStore::open(&path).unwrap();
        for sql in ["UPDATE store_meta SET value = 9", "CREATE TABLE t (a)", "PRAGMA user_version = 1"] {
            let refused = store.conn.execute_batch(sql).unwrap_err().sqlite_error_code();
            assert_eq!(refused, Some(rusqlite::ErrorCode::ReadOnly), "{sql}");
        }
        assert!(store.handle(r#"{"op":"getEntities","ids":["x"]}"#).contains(r#""data":[null]"#));
        assert!(store.handle(r#"{"op":"commit","expectedVersion":null,"writes":{}}"#).contains(r#""ok":false"#));
        drop(store);
        assert_eq!(std::fs::read(&path).unwrap(), before);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_query_running_at_the_deadline_is_stopped() {
        let dir = folder("deadline");
        let path = dir.join("db.sqlite");
        drop(Store::open(path.to_str().unwrap()).unwrap());
        let mut store = ReadStore::open(&path).unwrap();
        assert_eq!(store.last_edit(), None);
        store.stop_at(Instant::now() + Duration::from_millis(100));
        // Some seconds of work when nothing stops it.
        let long = "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 30000000) SELECT COUNT(*) FROM c";
        let stopped = store.conn.query_row(long, [], |row| row.get::<_, i64>(0)).unwrap_err();
        assert_eq!(stopped.sqlite_error_code(), Some(rusqlite::ErrorCode::OperationInterrupted));
        drop(store);
        let add = "INSERT INTO entities (id, kind, created_at, updated_at) VALUES ('A', 'relation', 1, 86400000)";
        Connection::open(&path).unwrap().execute(add, []).unwrap();
        assert_eq!(ReadStore::open(&path).unwrap().last_edit().as_deref(), Some("1970-01-02T00:00:00Z"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn what_is_in_the_trash_is_no_edit_and_the_newest_is_found_by_the_index() {
        let dir = folder("edit");
        let path = dir.join("db.sqlite");
        drop(Store::open(path.to_str().unwrap()).unwrap());
        let conn = Connection::open(&path).unwrap();
        let add = "INSERT INTO entities (id, kind, created_at, updated_at, deleted_at) VALUES
            ('live', 'note', 1, 86400000, NULL), ('gone', 'note', 1, 172800000, 1), ('link', 'relation', 1, 259200000, 1)";
        conn.execute(add, []).unwrap();
        let newest = || ReadStore::open(&path).unwrap().last_edit();
        assert_eq!(newest().as_deref(), Some("1970-01-02T00:00:00Z"));
        conn.execute("UPDATE entities SET deleted_at = 1", []).unwrap();
        assert_eq!(newest(), None);
        let mut explain = conn.prepare(&format!("EXPLAIN QUERY PLAN {NEWEST}")).unwrap();
        let plan: Vec<String> = explain.query_map([], |row| row.get(3)).unwrap().map(Result::unwrap).collect();
        let found = plan.iter().filter(|step| step.starts_with("SEARCH entities USING INDEX idx_entities_kind_updated"));
        assert_eq!(found.count(), 3, "{plan:?}");
        assert!(!plan.iter().any(|step| step.starts_with("SCAN entities") || step.contains("TEMP B-TREE")), "{plan:?}");
        drop(explain);
        drop(conn);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn everything_one_store_is_asked_sees_one_state() {
        let dir = folder("snapshot");
        let path = dir.join("db.sqlite");
        let mut writer = Store::open(path.to_str().unwrap()).unwrap();
        let ask = r#"{"op":"getEntities","ids":["x"]}"#;
        let store = ReadStore::open(&path).unwrap();
        let before = store.handle(ask);
        let reply = writer.handle(r#"{"op":"commit","expectedVersion":null,"writes":{}}"#);
        assert!(reply.contains(r#""ok":true"#), "a reader must not stop the writer: {reply}");
        assert_eq!(store.handle(ask), before);
        assert_ne!(ReadStore::open(&path).unwrap().handle(ask), before);
        drop((store, writer));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn another_format_version_and_a_missing_file_are_refused_and_left_alone() {
        let dir = folder("version");
        let path = dir.join("db.sqlite");
        assert_eq!(ReadStore::open(&path).err(), Some(ReadError::Missing));
        assert!(!path.exists());
        drop(Store::open(path.to_str().unwrap()).unwrap());
        for (version, error) in [(SCHEMA_VERSION + 1, ReadError::Newer), (SCHEMA_VERSION - 1, ReadError::Older)] {
            Connection::open(&path).unwrap().pragma_update(None, "user_version", version).unwrap();
            let before = std::fs::read(&path).unwrap();
            assert_eq!(ReadStore::open(&path).err(), Some(error));
            assert_eq!(std::fs::read(&path).unwrap(), before);
        }
        std::fs::write(&path, "not a database, whatever its name says").unwrap();
        assert_eq!(ReadStore::open(&path).err(), Some(ReadError::Unreadable));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
