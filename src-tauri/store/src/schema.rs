//! SQLite schema and migrations, tracked with `PRAGMA user_version`.
//! Keep in sync with docs/architecture/data-model.md (SQLite schema).

use std::path::{Path, PathBuf};

use rusqlite::{Connection, Transaction, params};

use crate::search::{search_text, short_terms};

/// One schema step: SQL, or Rust code when a step needs Rust's own rules (e.g. its lowercasing).
enum Migration {
    Sql(&'static str),
    Code(fn(&Transaction) -> rusqlite::Result<()>),
}

/// Each entry migrates from version `index` to `index + 1`. Append only; never edit a shipped one.
const MIGRATIONS: &[Migration] = &[
    // 1: initial schema.
    Migration::Sql(
    r#"
    CREATE TABLE entities (
      id           TEXT PRIMARY KEY,
      kind         TEXT NOT NULL CHECK (kind IN ('note', 'relation', 'doc')),
      title        TEXT,
      parent_id    TEXT,
      content      TEXT NOT NULL DEFAULT '',
      props_json   TEXT NOT NULL DEFAULT '{}',
      link_origin  TEXT CHECK (link_origin IN ('inline', 'explicit')),
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL,
      deleted_at   INTEGER,
      plain_text   TEXT NOT NULL DEFAULT '',
      delete_cause TEXT CHECK (delete_cause IN ('user', 'chip', 'auto')),
      host_id      TEXT
    );
    CREATE INDEX idx_entities_host ON entities(host_id);
    CREATE INDEX idx_entities_kind_updated ON entities(kind, updated_at DESC);
    CREATE INDEX idx_entities_parent ON entities(parent_id);
    CREATE INDEX idx_entities_deleted ON entities(deleted_at);

    CREATE TABLE relation_roles (
      id              TEXT PRIMARY KEY,
      relation_id     TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
      target_id       TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
      target_block_id TEXT,
      role_name       TEXT NOT NULL,
      sort_order      INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_roles_relation_target ON relation_roles(relation_id, target_id);
    CREATE INDEX idx_roles_target ON relation_roles(target_id);

    CREATE TABLE views (
      id         TEXT PRIMARY KEY,
      view_type  TEXT NOT NULL CHECK (view_type IN ('whiteboard', 'outline', 'table')),
      title      TEXT NOT NULL,
      query_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE view_placements (
      view_id    TEXT NOT NULL REFERENCES views(id) ON DELETE CASCADE,
      entity_id  TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
      x          REAL NOT NULL DEFAULT 0,
      y          REAL NOT NULL DEFAULT 0,
      width      REAL,
      height     REAL,
      style_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (view_id, entity_id)
    );

    -- Bumped by every commit. A read-dependent write commits only if it is unchanged (decision #48).
    CREATE TABLE store_meta (
      key   TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    );
    INSERT INTO store_meta (key, value) VALUES ('data_version', 0);
    "#,
    ),
    // 2: full-text search (T1.2, decision #60).
    Migration::Code(add_search_index),
    // 3: which entities each body's chips point at (T1.2, decision #61). Filled by the graph rules
    // on the next start (linkNamesVersion 2), like plain_text.
    Migration::Sql(
    r#"
    ALTER TABLE entities ADD COLUMN link_targets TEXT NOT NULL DEFAULT '[]';
    CREATE TABLE entity_link_targets (
      entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
      target_id TEXT NOT NULL,
      PRIMARY KEY (entity_id, target_id)
    ) WITHOUT ROWID;
    CREATE INDEX idx_link_targets_target ON entity_link_targets(target_id);
    "#,
    ),
    // 4: UI settings kept with the database (T1.8): JSON text by key, outside the graph. Never in
    // `data_version`, a commit's write set or a backup.
    Migration::Sql(
    r#"
    CREATE TABLE ui_state (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID;
    "#,
    ),
    // 5: search for terms of 1 or 2 characters, which the trigram index can't answer (decision #96).
    Migration::Code(add_short_search_index),
    // 6: which call last landed for each card on each board, and for each setting (decision #101).
    // No foreign keys: a card's stamp stays when it is taken off the board, and may be of an entity
    // that is gone. By entity first: a permanent delete removes them by entity.
    Migration::Sql(
    r#"
    CREATE TABLE placement_stamps (
      entity_id TEXT NOT NULL,
      view_id   TEXT NOT NULL,
      stamp     INTEGER NOT NULL,
      PRIMARY KEY (entity_id, view_id)
    ) WITHOUT ROWID;
    ALTER TABLE ui_state ADD COLUMN stamp INTEGER NOT NULL DEFAULT 0;
    "#,
    ),
    // 7: which call last wrote each title (decision #102).
    Migration::Sql("ALTER TABLE entities ADD COLUMN title_stamp INTEGER NOT NULL DEFAULT 0;"),
    // 8: when each entity was pinned to the top of the list (T1.14); NULL = not.
    Migration::Sql("ALTER TABLE entities ADD COLUMN pinned_at INTEGER;"),
    // 9: folders (T1.16). No foreign keys: a deleted folder is a row that stays, and nothing points
    // at one; an entity's folder is found by its index (a folder's contents, without their bodies).
    Migration::Sql(
    r#"
    CREATE TABLE folders (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      parent_id  TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    );
    ALTER TABLE entities ADD COLUMN folder_id TEXT;
    CREATE INDEX idx_entities_folder ON entities(folder_id);
    "#,
    ),
];

/// A trigram index over `search_text`, one row per entity (rowid = the entity's rowid), kept by
/// every commit. Case-sensitive, because the text is already lowercased: a quoted term then matches
/// exactly where `str::contains` does. Filled here from the rows that exist.
fn add_search_index(tx: &Transaction) -> rusqlite::Result<()> {
    tx.execute_batch("CREATE VIRTUAL TABLE entity_search USING fts5(text, tokenize = 'trigram case_sensitive 1');")?;
    let rows: Vec<(i64, String)> = {
        let mut stmt = tx.prepare("SELECT rowid, title, plain_text FROM entities")?;
        let mapped = stmt.query_map([], |row| {
            let title: Option<String> = row.get(1)?;
            let plain_text: String = row.get(2)?;
            Ok((row.get(0)?, search_text(title.as_deref(), &plain_text)))
        })?;
        mapped.collect::<rusqlite::Result<_>>()?
    };
    let mut insert = tx.prepare("INSERT INTO entity_search (rowid, text) VALUES (?1, ?2)")?;
    for (rowid, text) in rows {
        insert.execute(params![rowid, text])?;
    }
    Ok(())
}

/// An index of the 1- and 2-character terms in `search_text` (`search::short_terms`), one row per
/// entity (rowid = the entity's rowid), kept by every commit like `entity_search`. It keeps neither
/// the text (`content = ''`) nor where in it a term is (`detail = none`): only which rows hold it.
fn add_short_search_index(tx: &Transaction) -> rusqlite::Result<()> {
    tx.execute_batch(
        "CREATE VIRTUAL TABLE entity_search_short USING fts5(terms, tokenize = 'ascii', content = '', \
           contentless_delete = 1, detail = none);",
    )?;
    // One row at a time: only the one being indexed is in memory.
    let mut rows = tx.prepare("SELECT rowid, title, plain_text FROM entities")?;
    let mut rows = rows.query([])?;
    let mut insert = tx.prepare("INSERT INTO entity_search_short (rowid, terms) VALUES (?1, ?2)")?;
    while let Some(row) = rows.next()? {
        let (rowid, title, plain_text): (i64, Option<String>, String) = (row.get(0)?, row.get(1)?, row.get(2)?);
        insert.execute(params![rowid, short_terms(&search_text(title.as_deref(), &plain_text))])?;
    }
    Ok(())
}

/// The schema version this build writes.
pub const SCHEMA_VERSION: i64 = MIGRATIONS.len() as i64;

/// Before a migration changes an existing database, keep a copy of it as it was:
/// `<path>.schema-v<N>.bak`, where N is its version. A copy that is already there is kept, never
/// replaced: it is the oldest one, taken before this version was first migrated. Nothing is copied
/// for a new or in-memory database, or one that needs no migration. If the copy can't be made, the
/// database is not migrated (the caller refuses to open it), so a failed migration can always be
/// undone by hand. Returns the copy's path when one exists for this migration.
/// See docs/architecture/data-model.md (Backups before migrating).
pub fn back_up_before_migrating(conn: &Connection, path: &str) -> Result<Option<PathBuf>, String> {
    let current: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).map_err(|e| e.to_string())?;
    if current == 0 || current >= SCHEMA_VERSION || path.is_empty() || path == ":memory:" || path.starts_with("file:") {
        return Ok(None);
    }
    let backup = PathBuf::from(format!("{path}.schema-v{current}.bak"));
    if backup.exists() {
        return Ok(Some(backup));
    }
    // Copy to a temporary name first, so a copy cut short never passes for a complete one.
    let partial = PathBuf::from(format!("{path}.schema-v{current}.bak.partial"));
    let fail = |error: &dyn std::fmt::Display| {
        format!("could not back up the database to {} before migrating it: {error}", backup.display())
    };
    remove_if_present(&partial).map_err(|e| fail(&e))?;
    let target = partial.to_str().ok_or_else(|| fail(&"the path is not valid UTF-8"))?;
    conn.execute("VACUUM INTO ?1", [target]).map_err(|e| fail(&e))?;
    std::fs::rename(&partial, &backup).map_err(|e| fail(&e))?;
    Ok(Some(backup))
}

fn remove_if_present(path: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// Bring the database up to `SCHEMA_VERSION`, one transaction per migration.
pub fn migrate(conn: &mut Connection) -> rusqlite::Result<()> {
    migrate_to(conn, SCHEMA_VERSION)
}

fn migrate_to(conn: &mut Connection, target: i64) -> rusqlite::Result<()> {
    let current: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if current > SCHEMA_VERSION {
        return Err(rusqlite::Error::InvalidParameterName(format!(
            "database schema version {current} is newer than this build ({SCHEMA_VERSION})"
        )));
    }
    for (index, migration) in MIGRATIONS.iter().enumerate().take(target as usize).skip(current as usize) {
        let tx = conn.transaction()?;
        match migration {
            Migration::Sql(sql) => tx.execute_batch(sql)?,
            Migration::Code(step) => step(&tx)?,
        }
        tx.pragma_update(None, "user_version", index as i64 + 1)?;
        tx.commit()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh, empty folder under the system temp folder; removed when dropped.
    struct TempDir(PathBuf);
    impl TempDir {
        fn new(name: &str) -> TempDir {
            let dir = std::env::temp_dir().join(format!("axiomforge-store-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
        fn file(&self, name: &str) -> String {
            self.0.join(name).to_str().unwrap().to_string()
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn version(conn: &Connection) -> i64 {
        conn.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap()
    }

    fn titles(conn: &Connection) -> Vec<String> {
        let mut stmt = conn.prepare("SELECT title FROM entities ORDER BY id").unwrap();
        stmt.query_map([], |row| row.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap()
    }

    /// A version-1 database file with one note, as a build before T1.2 left it.
    fn version_1_file(path: &str, title: &str) {
        let mut conn = Connection::open(path).unwrap();
        conn.pragma_update(None, "journal_mode", "WAL").unwrap();
        migrate_to(&mut conn, 1).unwrap();
        conn.execute("INSERT INTO entities (id, kind, title, created_at, updated_at) VALUES ('A', 'note', ?1, 1, 1)", [title])
            .unwrap();
    }

    #[test]
    fn an_older_database_is_copied_once_before_it_is_migrated() {
        let dir = TempDir::new("backup");
        let path = dir.file("axiomforge.sqlite");
        version_1_file(&path, "Before");

        let mut conn = Connection::open(&path).unwrap();
        let backup = back_up_before_migrating(&conn, &path).unwrap().expect("a version-1 file is backed up");
        assert_eq!(backup, PathBuf::from(format!("{path}.schema-v1.bak")));
        migrate(&mut conn).unwrap();
        assert_eq!(version(&conn), SCHEMA_VERSION);
        assert!(!Path::new(&format!("{path}.schema-v1.bak.partial")).exists());

        // The copy is the database as it was: version 1, same rows, and it opens on its own.
        let copy = Connection::open(&backup).unwrap();
        assert_eq!(version(&copy), 1);
        assert_eq!(titles(&copy), ["Before"]);
        drop(copy);

        // Once migrated, opening again copies nothing more.
        conn.execute("UPDATE entities SET title = 'After'", []).unwrap();
        assert_eq!(back_up_before_migrating(&conn, &path).unwrap(), None);
        assert_eq!(titles(&Connection::open(&backup).unwrap()), ["Before"]);
    }

    #[test]
    fn an_existing_copy_is_kept_not_replaced() {
        let dir = TempDir::new("keep");
        let path = dir.file("axiomforge.sqlite");
        version_1_file(&format!("{path}.schema-v1.bak"), "Oldest");
        version_1_file(&path, "Newer");

        let conn = Connection::open(&path).unwrap();
        let backup = back_up_before_migrating(&conn, &path).unwrap().unwrap();
        assert_eq!(titles(&Connection::open(&backup).unwrap()), ["Oldest"]);
    }

    #[test]
    fn new_and_in_memory_databases_are_not_copied() {
        let dir = TempDir::new("new");
        let path = dir.file("axiomforge.sqlite");
        let conn = Connection::open(&path).unwrap();
        assert_eq!(back_up_before_migrating(&conn, &path).unwrap(), None);
        let memory = Connection::open_in_memory().unwrap();
        assert_eq!(back_up_before_migrating(&memory, ":memory:").unwrap(), None);
        assert_eq!(std::fs::read_dir(&dir.0).unwrap().count(), 1, "only the database itself");
    }

    #[test]
    fn a_copy_that_cannot_be_made_is_an_error_and_nothing_is_migrated() {
        let dir = TempDir::new("fail");
        let path = dir.file("axiomforge.sqlite");
        version_1_file(&path, "Kept");
        // A non-empty folder where the copy would go: it can't be removed or written over.
        std::fs::create_dir(format!("{path}.schema-v1.bak.partial")).unwrap();
        std::fs::write(format!("{path}.schema-v1.bak.partial/x"), "").unwrap();
        let path_for_open = path.clone();
        let error = crate::Store::open(&path_for_open).err().expect("the store refuses to open");
        assert!(error.0.contains("could not back up"), "{error}");
        assert_eq!(version(&Connection::open(&path).unwrap()), 1);
    }

    #[test]
    fn version_5_indexes_the_short_terms_of_the_rows_that_exist() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate_to(&mut conn, 4).unwrap();
        conn.execute_batch(
            "INSERT INTO entities (id, kind, title, created_at, updated_at, plain_text) VALUES
               ('A', 'note', '知识', 1, 1, 'É b'), ('B', 'note', NULL, 1, 1, '识知');",
        )
        .unwrap();
        migrate(&mut conn).unwrap();
        let found = |term: &str| -> Vec<String> {
            let wanted = crate::search::candidates(&[term.to_string()]);
            let sql = format!("SELECT e.id FROM entities e WHERE 1{} ORDER BY e.id", wanted.condition());
            let mut stmt = conn.prepare(&sql).unwrap();
            stmt.query_map(wanted.params().as_slice(), |row| row.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap()
        };
        assert_eq!(found("知识"), ["A"]);
        assert_eq!(found("识知"), ["B"]);
        assert_eq!(found("知"), ["A", "B"]);
        assert_eq!(found("é"), ["A"]); // lowercased in Rust
        assert_eq!(found("知é"), [] as [&str; 0]); // never across a line break
    }

    #[test]
    fn version_9_keeps_the_rows_that_exist_in_no_folder() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate_to(&mut conn, 8).unwrap();
        conn.execute("INSERT INTO entities (id, kind, title, created_at, updated_at, pinned_at) VALUES ('A', 'note', 'Kept', 1, 2, 3)", []).unwrap();
        migrate(&mut conn).unwrap();
        let row: (String, i64, Option<i64>, Option<String>) = conn
            .query_row("SELECT title, updated_at, pinned_at, folder_id FROM entities", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap();
        assert_eq!(row, ("Kept".to_string(), 2, Some(3), None));
        let folders: i64 = conn.query_row("SELECT count(*) FROM folders", [], |r| r.get(0)).unwrap();
        assert_eq!(folders, 0);
    }

    #[test]
    fn version_8_keeps_the_rows_that_exist_unpinned() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate_to(&mut conn, 7).unwrap();
        conn.execute("INSERT INTO entities (id, kind, title, created_at, updated_at) VALUES ('A', 'note', 'Kept', 1, 2)", []).unwrap();
        migrate(&mut conn).unwrap();
        let row: (String, i64, Option<i64>) = conn
            .query_row("SELECT title, updated_at, pinned_at FROM entities", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap();
        assert_eq!(row, ("Kept".to_string(), 2, None));
    }

    #[test]
    fn version_7_keeps_the_titles_that_exist_without_stamps() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate_to(&mut conn, 6).unwrap();
        conn.execute("INSERT INTO entities (id, kind, title, created_at, updated_at) VALUES ('A', 'note', 'Kept', 1, 1)", []).unwrap();
        migrate(&mut conn).unwrap();
        let row: (String, i64) =
            conn.query_row("SELECT title, title_stamp FROM entities", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(row, ("Kept".to_string(), 0));
    }

    #[test]
    fn version_6_keeps_the_placements_and_settings_that_exist_without_stamps() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate_to(&mut conn, 5).unwrap();
        conn.execute_batch(
            "INSERT INTO entities (id, kind, created_at, updated_at) VALUES ('A', 'note', 1, 1);
             INSERT INTO views (id, view_type, title) VALUES ('V', 'whiteboard', 'Board');
             INSERT INTO view_placements (view_id, entity_id, x) VALUES ('V', 'A', 7);
             INSERT INTO ui_state (key, value) VALUES ('centerView', '\"whiteboard\"');",
        )
        .unwrap();
        migrate(&mut conn).unwrap();
        let x: f64 = conn.query_row("SELECT x FROM view_placements", [], |r| r.get(0)).unwrap();
        let setting: (String, i64) = conn.query_row("SELECT value, stamp FROM ui_state", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        let stamps: i64 = conn.query_row("SELECT count(*) FROM placement_stamps", [], |r| r.get(0)).unwrap();
        assert_eq!((x, setting, stamps), (7.0, ("\"whiteboard\"".to_string(), 0), 0));
    }

    #[test]
    fn version_4_adds_an_empty_ui_state_table_and_keeps_the_rows() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate_to(&mut conn, 3).unwrap();
        conn.execute("INSERT INTO entities (id, kind, title, created_at, updated_at) VALUES ('A', 'note', 'Kept', 1, 1)", [])
            .unwrap();
        migrate(&mut conn).unwrap();
        assert_eq!(version(&conn), SCHEMA_VERSION);
        assert_eq!(titles(&conn), vec!["Kept".to_string()]);
        let settings: i64 = conn.query_row("SELECT count(*) FROM ui_state", [], |r| r.get(0)).unwrap();
        assert_eq!(settings, 0);
    }

    #[test]
    fn version_3_adds_empty_link_targets_to_the_rows_that_exist() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate_to(&mut conn, 2).unwrap();
        conn.execute("INSERT INTO entities (id, kind, title, created_at, updated_at) VALUES ('A', 'note', 'Kept', 1, 1)", [])
            .unwrap();
        migrate(&mut conn).unwrap();
        let (title, targets): (String, String) =
            conn.query_row("SELECT title, link_targets FROM entities WHERE id = 'A'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((title.as_str(), targets.as_str()), ("Kept", "[]"));
        let indexed: i64 = conn.query_row("SELECT count(*) FROM entity_link_targets", [], |r| r.get(0)).unwrap();
        assert_eq!(indexed, 0);
    }

    #[test]
    fn version_2_indexes_the_rows_that_exist_lowercased_in_rust() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate_to(&mut conn, 1).unwrap();
        conn.execute(
            "INSERT INTO entities (id, kind, title, created_at, updated_at, plain_text) VALUES ('A', 'note', 'ÉCLAIR', 1, 1, 'Pâtisserie Line')",
            [],
        )
        .unwrap();
        migrate(&mut conn).unwrap();
        let text: String = conn.query_row("SELECT text FROM entity_search WHERE rowid = (SELECT rowid FROM entities WHERE id = 'A')", [], |r| r.get(0)).unwrap();
        assert_eq!(text, "éclair\npâtisserie line"); // SQLite's lower() would leave "ÉCLAIR"
        let hits: i64 = conn.query_row("SELECT count(*) FROM entity_search WHERE entity_search MATCH '\"clair\"'", [], |r| r.get(0)).unwrap();
        assert_eq!(hits, 1);
    }
}
