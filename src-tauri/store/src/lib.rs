//! AxiomForge SQLite storage (Stage 1, decision #48).
//!
//! The graph rules (chip reconciliation, cascades, promotion, the change feed) live in TypeScript,
//! in `src/store/graphStore.ts`. This crate only stores rows: it owns the schema and migrations,
//! answers primitive reads, and commits a whole write set atomically.
//!
//! Protocol: one JSON request in, one JSON response out (`Store::handle`), spoken by
//! `src/store/tauriSqliteStore.ts`. Every response carries the database's `data_version`, which
//! every commit bumps. A commit names the version its reads saw and is refused as a conflict if
//! another commit landed since, so the TypeScript side recomputes it from fresh reads.
//! See docs/architecture/store-api.md (Storage backends).

mod access;
mod ffi;
mod read;
mod schema;
mod search;

use rusqlite::{Connection, OptionalExtension, Row, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};

pub use access::{ACCESS_FILE, access_on};
pub use read::{ReadError, ReadRequest, ReadStore};
pub use schema::SCHEMA_VERSION;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityRow {
    pub id: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default)]
    pub parent_id: Option<String>,
    pub content: String,
    pub props: Value,
    #[serde(default)]
    pub link_origin: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub deleted_at: Option<i64>,
    pub plain_text: String,
    #[serde(default)]
    pub delete_cause: Option<String>,
    #[serde(default)]
    pub host_id: Option<String>,
    /// The ids the body's chips point at, set by the graph rules with `plain_text`. Kept in
    /// `entity_link_targets` too, so the bodies that link to a renamed entity are one indexed query.
    #[serde(default)]
    pub link_targets: Vec<String>,
    /// The order of the call that last wrote the title (decision #102); 0 in rows from before.
    #[serde(default)]
    pub title_stamp: i64,
    /// When it was pinned to the top of the list; none = not.
    #[serde(default)]
    pub pinned_at: Option<i64>,
    /// The folder it is in (T1.16); none = the top level.
    #[serde(default)]
    pub folder_id: Option<String>,
}

/// A folder of the list (`Folder` in src/core/types.ts). A deleted one stays, marked.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderRow {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub deleted_at: Option<i64>,
}

/// Which folder an entity is in (`EntityFolder` in src/store/backend.ts).
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityFolder {
    pub id: String,
    pub folder_id: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleRow {
    pub id: String,
    pub relation_id: String,
    pub target_id: String,
    #[serde(default)]
    pub target_block_id: Option<String>,
    pub role_name: String,
    pub sort_order: f64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewRow {
    pub id: String,
    pub view_type: String,
    pub title: String,
    pub query_json: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacementRow {
    pub view_id: String,
    pub entity_id: String,
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub width: Option<f64>,
    #[serde(default)]
    pub height: Option<f64>,
    pub style_json: String,
}

/// The final state of every row one store call wrote (`WriteSet` in src/store/backend.ts).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriteSet {
    #[serde(default)]
    pub entities: Vec<EntityRow>,
    /// Permanent deletes, applied last. Slots, placements and chip targets go by ON DELETE CASCADE.
    #[serde(default)]
    pub deleted_entities: Vec<String>,
    #[serde(default)]
    pub roles: Vec<RoleRow>,
    #[serde(default)]
    pub deleted_roles: Vec<String>,
    #[serde(default)]
    pub views: Vec<ViewRow>,
    #[serde(default)]
    pub deleted_views: Vec<String>,
    #[serde(default)]
    pub placements: Vec<PlacementRow>,
    #[serde(default)]
    pub deleted_placements: Vec<(String, String)>,
    #[serde(default)]
    pub placement_stamps: Vec<PlacementStamp>,
    #[serde(default)]
    pub meta: Vec<MetaRow>,
    #[serde(default)]
    pub folders: Vec<FolderRow>,
    /// Only restoring a backup deletes folders for good.
    #[serde(default)]
    pub deleted_folders: Vec<String>,
    /// Entities moved to another folder whose rows aren't in `entities`: only that column is written.
    #[serde(default)]
    pub entity_folders: Vec<EntityFolder>,
}

/// Which call last landed for a card on one board (`PlacementStamp` in src/store/backend.ts).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacementStamp {
    pub view_id: String,
    pub entity_id: String,
    pub stamp: i64,
}

/// A store meta value written by the graph rules (`getMeta`). `data_version` is the store's own.
#[derive(Debug, Deserialize)]
pub struct MetaRow {
    pub key: String,
    pub value: i64,
}

/// Entities last edited, or created, from `from` on and before `before` (`DateRange` in src/store/interface.ts).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DateRange {
    by: DateField,
    from: Option<i64>,
    before: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
enum DateField {
    Edited,
    Created,
}

/// What the TypeScript side asks (`SqliteRequest` in src/store/tauriSqliteStore.ts). A field it sends that is not
/// here is refused, not ignored; serde does that only for variants with fields, so one without any is `{}`.
#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Request {
    GetEntities { ids: Vec<String> },
    /// At most one of: a kind, a host, a delete cause, or the bodies whose chips point at any of `link_target_ids`.
    QueryEntities {
        kind: Option<String>,
        host_id: Option<String>,
        delete_cause: Option<String>,
        link_target_ids: Option<Vec<String>>,
    },
    /// Which of these ids are stored entities, deleted ones too.
    GetExistingIds { ids: Vec<String> },
    /// What names lead to, in one request however far (decision #98): the untitled entities among
    /// `ids`, and every untitled one reached from them through the chips of untitled ones, deleted
    /// ones too. `known` ones are neither answered nor followed. `NameLinks`: no body, title or text.
    FollowNameLinks { ids: Vec<String>, known: Vec<String> },
    GetRole { id: String },
    /// Exactly one of the two: a relation's slots, or one target's.
    QueryRoles { relation_id: Option<String>, target_id: Option<String> },
    /// Exactly one of the two: these relations (deleted ones too), or the active relations with a
    /// slot on any of these members. Answers `RelationRows`.
    QueryRelations { ids: Option<Vec<String>>, member_ids: Option<Vec<String>> },
    ListViews {},
    /// Every folder, deleted ones too.
    ListFolders {},
    /// Exactly one of the two: which folder each of these entities is in, or the entities in any of
    /// these folders; deleted ones too, unknown ids left out. `EntityFolder`s: no body, title or text.
    EntityFolders { ids: Option<Vec<String>>, folder_ids: Option<Vec<String>> },
    /// These entities' placements on one view, in the order asked; null for one that isn't placed.
    GetPlacements { view_id: String, entity_ids: Vec<String> },
    QueryPlacements { view_id: String },
    /// The stamp of each entity's last placement on one view, in the order asked; 0 for none.
    GetPlacementStamps { view_id: String, entity_ids: Vec<String> },
    /// A whiteboard and what it shows, in one request (T1.11): its placements, and as `RelationRows`
    /// the active relations placed on it or with a slot on an active placed entity, then, `depth`
    /// times over, those with a slot on a relation found the step before. `BoardRows`.
    QueryBoard { view_id: String, depth: u32 },
    GetMeta { key: String },
    /// A UI setting's JSON text, or null (T1.8). Outside the graph.
    GetUiState { key: String },
    /// Store a UI setting's JSON text and stamp; `if_newer`: only over a lower stamp. Its own
    /// transaction, which leaves `data_version` as it is: a graph write in flight never conflicts with it.
    SetUiState { key: String, value: String, stamp: i64, if_newer: bool },
    /// Every entity, slot, view and placement (`GraphRows`): what a backup is made from.
    ReadAll {},
    /// The note list and `[[` search: active (or all) entities of a kind whose title or body text
    /// contains every term, newest first, without the store-internal columns.
    ListEntities {
        kind: Option<String>,
        #[serde(default)]
        include_deleted: bool,
        /// Lowercased by the caller; matched against the lowercased title and body text.
        #[serde(default)]
        terms: Vec<String>,
    },
    /// The same rows and order as `ListEntities` (active ones only), as `SummaryRow`s: no bodies.
    ListSummaries {
        kind: Option<String>,
        #[serde(default)]
        terms: Vec<String>,
        /// Leave out bare links (inline links, and explicit unnamed 2-slot source/target links to a whole note or relation).
        #[serde(default)]
        skip_bare_links: bool,
        /// Where the terms must appear.
        #[serde(default)]
        search_in: search::SearchIn,
        dates: Option<DateRange>,
        /// Answer each row's text too.
        #[serde(default)]
        with_text: bool,
    },
    /// Ranked search for the agents' reader (`search::search_ranked`), over the existing indexes.
    SearchRanked {
        terms: Vec<String>,
        phrase: Option<String>,
        kind: Option<String>,
        limit: usize,
    },
    /// `expected_version`: the version every read of this call saw; null for a blind write.
    // Boxed: the write set is far larger than any other request.
    Commit { expected_version: Option<i64>, writes: Box<WriteSet> },
}

pub enum Outcome {
    /// `data` is already serialized JSON: replies go straight to a string, never through a `Value`.
    Ok { version: i64, data: String },
    Conflict,
}

/// An entity as the domain sees it (`Entity` in src/core/types.ts): no store-internal columns.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListedEntity<'a> {
    id: &'a str,
    kind: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<&'a str>,
    parent_id: Option<&'a str>,
    content: &'a str,
    props: &'a Value,
    link_origin: Option<&'a str>,
    created_at: i64,
    updated_at: i64,
    deleted_at: Option<i64>,
    pinned_at: Option<i64>,
    folder_id: Option<&'a str>,
    plain_text: &'a str,
}

impl<'a> From<&'a EntityRow> for ListedEntity<'a> {
    fn from(row: &'a EntityRow) -> Self {
        ListedEntity {
            id: &row.id,
            kind: &row.kind,
            title: row.title.as_deref(),
            parent_id: row.parent_id.as_deref(),
            content: &row.content,
            props: &row.props,
            link_origin: row.link_origin.as_deref(),
            created_at: row.created_at,
            updated_at: row.updated_at,
            deleted_at: row.deleted_at,
            pinned_at: row.pinned_at,
            folder_id: row.folder_id.as_deref(),
            plain_text: &row.plain_text,
        }
    }
}

/// Relations with all their slots, and the rows of the relations and their members, each once
/// (`RelationRows` in src/store/backend.ts).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RelationRows {
    relation_ids: Vec<String>,
    roles: Vec<RoleRow>,
    entities: Vec<EntityRow>,
}

/// A board's rows (`BoardRows` in src/store/backend.ts): its placements, the relations found with
/// their slots, and the rows of the placed entities (deleted ones too), the relations and their members.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BoardRows {
    placements: Vec<PlacementRow>,
    relation_ids: Vec<String>,
    roles: Vec<RoleRow>,
    entities: Vec<BoardEntityRow>,
}

/// What a board shows of an entity (`BoardEntityRow` in src/store/backend.ts): the start of its text,
/// and its body only when a relation placed on the board points at one of its blocks.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BoardEntityRow {
    id: String,
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    link_origin: Option<String>,
    updated_at: i64,
    deleted_at: Option<i64>,
    plain_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<String>,
}

fn board_entity_from_row(row: &Row) -> rusqlite::Result<BoardEntityRow> {
    Ok(BoardEntityRow {
        id: row.get(0)?,
        kind: row.get(1)?,
        title: row.get(2)?,
        link_origin: row.get(3)?,
        updated_at: row.get(4)?,
        deleted_at: row.get(5)?,
        plain_text: board_text(row.get_ref(6)?.as_str()?),
        content: row.get(7)?,
    })
}

/// An untitled entity's stored chip targets (`NameLinks` in src/store/backend.ts).
#[derive(Serialize)]
struct NameLinks {
    id: String,
    targets: Vec<String>,
}

/// `GraphRows` in src/store/backend.ts.
#[derive(Serialize)]
struct GraphRows {
    entities: Vec<EntityRow>,
    roles: Vec<RoleRow>,
    views: Vec<ViewRow>,
    placements: Vec<PlacementRow>,
    folders: Vec<FolderRow>,
}

/// What lists, the `[[` menu and node pickers are made from (`SummaryRow` in src/store/backend.ts).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SummaryRow {
    id: String,
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    first_line: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    created_at: i64,
    updated_at: i64,
    pinned_at: Option<i64>,
    folder_id: Option<String>,
}

/// In characters (code points). Same as `NAME_LINE_MAX` in src/core/tiptap.ts.
const SUMMARY_LINE_MAX: usize = 300;

fn first_chars(text: &str) -> &str {
    text.char_indices().nth(SUMMARY_LINE_MAX).map_or(text, |(end, _)| &text[..end])
}

/// How much of an entity's text a board gets: the first line, as a name is cut, and as much of the
/// rest. Same as `boardText` in src/store/backend.ts.
fn board_text(plain_text: &str) -> String {
    match plain_text.split_once('\n') {
        Some((line, rest)) if !rest.is_empty() => format!("{}\n{}", first_chars(line), first_chars(rest)),
        Some((line, _)) => first_chars(line).to_owned(),
        None => first_chars(plain_text).to_owned(),
    }
}

/// Whether JavaScript's `trim()` leaves nothing of it: it counts U+FEFF as a space, and not U+0085.
/// The graph rules decide which entities are untitled, and this must agree with them.
fn is_blank(title: &str) -> bool {
    title.chars().all(|c| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

/// The first line of a body's text, for an entity whose title may be blank. The graph rules decide
/// what the name is, with JavaScript's idea of blank (which counts U+FEFF), so a doubtful title gets both.
fn summary_line(title: Option<&str>, plain_text: &str) -> Option<String> {
    let blank = title.unwrap_or("").chars().all(|c| c.is_whitespace() || c == '\u{feff}');
    blank.then(|| plain_text.split('\n').next().unwrap_or("").chars().take(SUMMARY_LINE_MAX).collect())
}

/// Candidate relations with exactly two slots (`source` and `target`) to a whole note or relation (`hasBareLinkSlots`).
fn bare_explicit_ids(tx: &Connection, candidates: &[String]) -> Result<HashSet<String>> {
    let wanted: HashSet<&str> = candidates.iter().map(String::as_str).collect();
    let mut masks: HashMap<String, u8> = HashMap::with_capacity(candidates.len());
    let scan_all = candidates.len() >= 1000;
    let sql = if scan_all { "SELECT relation_id, role_name, target_block_id FROM relation_roles" }
        else { "SELECT relation_id, role_name, target_block_id FROM relation_roles WHERE relation_id IN (SELECT value FROM json_each(?1))" };
    let mut stmt = tx.prepare_cached(sql)?;
    let json = (!scan_all).then(|| serde_json::to_string(candidates)).transpose()?;
    let mut rows = match &json { Some(j) => stmt.query(params![j])?, None => stmt.query([])? };
    while let Some(row) = rows.next()? {
        let rel_id = row.get_ref(0)?.as_str().map_err(rusqlite::Error::from)?;
        if !wanted.contains(rel_id) { continue; }
        let (role, block) = (row.get_ref(1)?.as_str().map_err(rusqlite::Error::from)?, row.get_ref(2)?.as_str_or_null().map_err(rusqlite::Error::from)?);
        let bit = if block.is_some_and(|b| !b.is_empty()) { 4 } else if role == "source" { 1 } else if role == "target" { 2 } else { 4 };
        let entry = masks.entry(rel_id.to_owned()).or_insert(0);
        *entry |= if (*entry & bit) != 0 { 4 } else { bit };
    }
    Ok(masks.into_iter().filter_map(|(id, mask)| (mask == 3).then_some(id)).collect())
}

#[derive(Debug)]
pub struct StoreError(pub String);

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for StoreError {}

impl From<rusqlite::Error> for StoreError {
    fn from(error: rusqlite::Error) -> Self {
        StoreError(error.to_string())
    }
}

impl From<serde_json::Error> for StoreError {
    fn from(error: serde_json::Error) -> Self {
        StoreError(error.to_string())
    }
}

type Result<T> = std::result::Result<T, StoreError>;

pub struct Store {
    conn: Connection,
}

const ENTITY_COLUMNS: &str = "id, kind, title, parent_id, content, props_json, link_origin, created_at, \
     updated_at, deleted_at, plain_text, delete_cause, host_id, link_targets, title_stamp, pinned_at, folder_id";
const ENTITY_COLUMNS_E: &str = "e.id, e.kind, e.title, e.parent_id, e.content, e.props_json, e.link_origin, \
     e.created_at, e.updated_at, e.deleted_at, e.plain_text, e.delete_cause, e.host_id, e.link_targets, e.title_stamp, e.pinned_at, e.folder_id";
const ROLE_COLUMNS: &str = "id, relation_id, target_id, target_block_id, role_name, sort_order";
const VIEW_COLUMNS: &str = "id, view_type, title, query_json";
const PLACEMENT_COLUMNS: &str = "view_id, entity_id, x, y, width, height, style_json";
const FOLDER_COLUMNS: &str = "id, name, parent_id, created_at, updated_at, deleted_at";

/// The `+` keeps SQLite off the indexes on kind and deleted_at, which match nearly every row: it must
/// start from the members' slots.
const ACTIVE_RELATIONS_OF_MEMBERS: &str = "SELECT id FROM entities WHERE +kind = 'relation' AND +deleted_at IS NULL AND id IN \
     (SELECT relation_id FROM relation_roles WHERE target_id IN (SELECT value FROM json_each(?1))) ORDER BY id";

/// The `+` again: from these ids, never from all that isn't deleted (44 ms on 10,000 notes, for a board
/// of any size).
const ACTIVE_AMONG: &str =
    "SELECT id FROM entities WHERE +deleted_at IS NULL AND id IN (SELECT value FROM json_each(?1)) ORDER BY id";

impl Store {
    /// Open (or create) the database at `path` and migrate it to the current schema, after copying an
    /// older database aside (`schema::back_up_before_migrating`).
    pub fn open(path: &str) -> Result<Store> {
        let mut conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        // NORMAL in WAL mode: a committed write survives the app crashing or being closed; only an
        // OS crash or power loss can drop the last commits. FULL would fsync on every title keystroke.
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", true)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        schema::back_up_before_migrating(&conn, path).map_err(StoreError)?;
        schema::migrate(&mut conn)?;
        Ok(Store { conn })
    }

    /// Fold the write-ahead log into the database file and truncate it. Called when the app exits,
    /// so a clean exit leaves one self-contained file; skipping it loses nothing (SQLite replays
    /// the log on the next open).
    pub fn checkpoint(&mut self) -> Result<()> {
        self.conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
        Ok(())
    }

    /// Protocol entry point: a JSON request in, a JSON response out. Never panics on bad input.
    pub fn handle(&mut self, request: &str) -> String {
        match serde_json::from_str::<Request>(request) {
            Ok(request) => match self.execute(request) {
                Ok(Outcome::Ok { version, data }) => format!(r#"{{"ok":true,"version":{version},"data":{data}}}"#),
                Ok(Outcome::Conflict) => r#"{"ok":false,"conflict":true}"#.to_string(),
                Err(error) => json!({ "ok": false, "error": error.0 }).to_string(),
            },
            Err(error) => json!({ "ok": false, "error": format!("bad request: {error}") }).to_string(),
        }
    }

    pub fn execute(&mut self, request: Request) -> Result<Outcome> {
        match request {
            Request::Commit { expected_version, writes } => self.commit(expected_version, &writes),
            Request::SetUiState { key, value, stamp, if_newer } => self.set_ui_state(&key, &value, stamp, if_newer),
            read => {
                // A deferred transaction: the version and the rows come from one snapshot.
                let tx = self.conn.transaction()?;
                let version = data_version(&tx)?;
                let data = read_request(&tx, read, true)?;
                tx.commit()?;
                Ok(Outcome::Ok { version, data })
            }
        }
    }

    fn set_ui_state(&mut self, key: &str, value: &str, stamp: i64, if_newer: bool) -> Result<Outcome> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO ui_state (key, value, stamp) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, stamp = excluded.stamp
             WHERE NOT ?4 OR excluded.stamp > ui_state.stamp",
            params![key, value, stamp, if_newer],
        )?;
        let version = data_version(&tx)?;
        tx.commit()?;
        Ok(Outcome::Ok { version, data: "null".to_string() })
    }

    fn commit(&mut self, expected_version: Option<i64>, writes: &WriteSet) -> Result<Outcome> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let version = data_version(&tx)?;
        if expected_version.is_some_and(|expected| expected != version) {
            return Ok(Outcome::Conflict); // dropping `tx` rolls back
        }
        apply(&tx, writes)?;
        let next = version + 1;
        tx.execute("UPDATE store_meta SET value = ?1 WHERE key = 'data_version'", params![next])?;
        tx.commit()?;
        Ok(Outcome::Ok { version: next, data: "null".to_string() })
    }
}

fn data_version(tx: &Connection) -> Result<i64> {
    Ok(tx.query_row("SELECT value FROM store_meta WHERE key = 'data_version'", [], |row| row.get(0))?)
}

fn read_request(tx: &Connection, request: Request, board_labels: bool) -> Result<String> {
    Ok(match request {
        Request::GetEntities { ids } => {
            let mut stmt = tx.prepare_cached(&format!("SELECT {ENTITY_COLUMNS} FROM entities WHERE id = ?1"))?;
            let mut rows = Vec::with_capacity(ids.len());
            for id in &ids {
                rows.push(stmt.query_row(params![id], entity_from_row).optional()?);
            }
            serde_json::to_string(&rows)?
        }
        Request::QueryEntities { kind, host_id, delete_cause, link_target_ids } => {
            let rows = match (kind, host_id, delete_cause, link_target_ids) {
                (Some(kind), None, None, None) => query(
                    tx,
                    &format!("SELECT {ENTITY_COLUMNS} FROM entities WHERE kind = ?1 ORDER BY id"),
                    params![kind],
                    entity_from_row,
                )?,
                (None, Some(host_id), None, None) => query(
                    tx,
                    &format!("SELECT {ENTITY_COLUMNS} FROM entities WHERE host_id = ?1 ORDER BY id"),
                    params![host_id],
                    entity_from_row,
                )?,
                (None, None, Some(cause), None) => query(
                    tx,
                    &format!(
                        "SELECT {ENTITY_COLUMNS} FROM entities WHERE deleted_at IS NOT NULL AND delete_cause = ?1 ORDER BY id"
                    ),
                    params![cause],
                    entity_from_row,
                )?,
                (None, None, None, Some(target_ids)) => query(
                    tx,
                    &format!(
                        "SELECT {ENTITY_COLUMNS} FROM entities WHERE id IN (SELECT entity_id FROM entity_link_targets \
                         WHERE target_id IN (SELECT value FROM json_each(?1))) ORDER BY id"
                    ),
                    params![serde_json::to_string(&target_ids)?],
                    entity_from_row,
                )?,
                (None, None, None, None) => query(
                    tx,
                    &format!("SELECT {ENTITY_COLUMNS} FROM entities ORDER BY id"),
                    [],
                    entity_from_row,
                )?,
                _ => return Err(StoreError("queryEntities takes at most one of kind, hostId, deleteCause and linkTargetIds".into())),
            };
            serde_json::to_string(&rows)?
        }
        Request::GetExistingIds { ids } => serde_json::to_string(&query(
            tx,
            "SELECT id FROM entities WHERE id IN (SELECT value FROM json_each(?1)) ORDER BY id",
            params![serde_json::to_string(&ids)?],
            |row| row.get::<_, String>(0),
        )?)?,
        Request::FollowNameLinks { ids, known } => {
            // Two index lookups per entity. The title comes before the body in a row, so no body is read.
            let mut title_of = tx.prepare_cached("SELECT title FROM entities WHERE id = ?1")?;
            let mut targets_of = tx.prepare_cached("SELECT target_id FROM entity_link_targets WHERE entity_id = ?1 ORDER BY target_id")?;
            let mut seen: HashSet<String> = known.into_iter().collect();
            let mut next = ids;
            let mut found: Vec<NameLinks> = Vec::new();
            while let Some(id) = next.pop() {
                if !seen.insert(id.clone()) {
                    continue;
                }
                let title = title_of.query_row(params![id], |row| row.get::<_, Option<String>>(0)).optional()?;
                let Some(title) = title else { continue };
                if !is_blank(title.as_deref().unwrap_or("")) {
                    continue;
                }
                let targets = targets_of.query_map(params![id], |row| row.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
                next.extend(targets.iter().filter(|target| !seen.contains(*target)).cloned());
                found.push(NameLinks { id, targets });
            }
            serde_json::to_string(&found)?
        }
        Request::GetRole { id } => {
            let sql = format!("SELECT {ROLE_COLUMNS} FROM relation_roles WHERE id = ?1");
            serde_json::to_string(&tx.query_row(&sql, params![id], role_from_row).optional()?)?
        }
        Request::QueryRoles { relation_id, target_id } => {
            let rows = match (relation_id, target_id) {
                (Some(relation_id), None) => query(
                    tx,
                    &format!("SELECT {ROLE_COLUMNS} FROM relation_roles WHERE relation_id = ?1 ORDER BY id"),
                    params![relation_id],
                    role_from_row,
                )?,
                (None, Some(target_id)) => query(
                    tx,
                    &format!("SELECT {ROLE_COLUMNS} FROM relation_roles WHERE target_id = ?1 ORDER BY id"),
                    params![target_id],
                    role_from_row,
                )?,
                _ => return Err(StoreError("queryRoles takes exactly one of relationId and targetId".into())),
            };
            serde_json::to_string(&rows)?
        }
        Request::QueryRelations { ids, member_ids } => {
            let id = |row: &Row| row.get::<_, String>(0);
            let relation_ids = match (ids, member_ids) {
                (Some(ids), None) => query(
                    tx,
                    "SELECT id FROM entities WHERE +kind = 'relation' AND id IN (SELECT value FROM json_each(?1)) ORDER BY id",
                    params![serde_json::to_string(&ids)?],
                    id,
                )?,
                (None, Some(member_ids)) => query(
                    tx,
                    ACTIVE_RELATIONS_OF_MEMBERS,
                    params![serde_json::to_string(&member_ids)?],
                    id,
                )?,
                _ => return Err(StoreError("queryRelations takes exactly one of ids and memberIds".into())),
            };
            let found = serde_json::to_string(&relation_ids)?;
            let roles = query(
                tx,
                &format!("SELECT {ROLE_COLUMNS} FROM relation_roles WHERE relation_id IN (SELECT value FROM json_each(?1)) ORDER BY id"),
                params![found],
                role_from_row,
            )?;
            let entities = query(
                tx,
                &format!(
                    "SELECT {ENTITY_COLUMNS} FROM entities WHERE id IN (SELECT value FROM json_each(?1) UNION \
                     SELECT target_id FROM relation_roles WHERE relation_id IN (SELECT value FROM json_each(?1))) ORDER BY id"
                ),
                params![found],
                entity_from_row,
            )?;
            serde_json::to_string(&RelationRows { relation_ids, roles, entities })?
        }
        Request::ListViews {} => serde_json::to_string(&query(
            tx,
            &format!("SELECT {VIEW_COLUMNS} FROM views ORDER BY id"),
            [],
            view_from_row,
        )?)?,
        Request::ListFolders {} => serde_json::to_string(&query(
            tx,
            &format!("SELECT {FOLDER_COLUMNS} FROM folders ORDER BY id"),
            [],
            folder_from_row,
        )?)?,
        Request::EntityFolders { ids, folder_ids } => {
            let entity_folder = |row: &Row| Ok(EntityFolder { id: row.get(0)?, folder_id: row.get(1)? });
            let rows = match (ids, folder_ids) {
                (Some(ids), None) => query(
                    tx,
                    "SELECT id, folder_id FROM entities WHERE id IN (SELECT value FROM json_each(?1)) ORDER BY id",
                    params![serde_json::to_string(&ids)?],
                    entity_folder,
                )?,
                (None, Some(folder_ids)) => query(
                    tx,
                    "SELECT id, folder_id FROM entities WHERE folder_id IN (SELECT value FROM json_each(?1)) ORDER BY id",
                    params![serde_json::to_string(&folder_ids)?],
                    entity_folder,
                )?,
                _ => return Err(StoreError("entityFolders takes exactly one of ids and folderIds".into())),
            };
            serde_json::to_string(&rows)?
        }
        Request::GetPlacements { view_id, entity_ids } => {
            let mut stmt = tx.prepare_cached(&format!(
                "SELECT {PLACEMENT_COLUMNS} FROM view_placements WHERE view_id = ?1 AND entity_id = ?2"
            ))?;
            let mut rows = Vec::with_capacity(entity_ids.len());
            for entity_id in &entity_ids {
                rows.push(stmt.query_row(params![view_id, entity_id], placement_from_row).optional()?);
            }
            serde_json::to_string(&rows)?
        }
        Request::QueryPlacements { view_id } => serde_json::to_string(&query(
            tx,
            &format!("SELECT {PLACEMENT_COLUMNS} FROM view_placements WHERE view_id = ?1 ORDER BY entity_id"),
            params![view_id],
            placement_from_row,
        )?)?,
        Request::GetPlacementStamps { view_id, entity_ids } => {
            let mut stmt = tx.prepare_cached("SELECT stamp FROM placement_stamps WHERE entity_id = ?1 AND view_id = ?2")?;
            let mut stamps = Vec::with_capacity(entity_ids.len());
            for entity_id in &entity_ids {
                stamps.push(stmt.query_row(params![entity_id, view_id], |row| row.get::<_, i64>(0)).optional()?.unwrap_or(0));
            }
            serde_json::to_string(&stamps)?
        }
        Request::QueryBoard { view_id, depth } => {
            let id = |row: &Row| row.get::<_, String>(0);
            let placements = query(
                tx,
                &format!("SELECT {PLACEMENT_COLUMNS} FROM view_placements WHERE view_id = ?1 ORDER BY entity_id"),
                params![view_id],
                placement_from_row,
            )?;
            let placed = serde_json::to_string(&placements.iter().map(|p| &p.entity_id).collect::<Vec<_>>())?;
            let active: Vec<String> = query(
                tx,
                ACTIVE_AMONG,
                params![placed],
                id,
            )?;
            let active_json = serde_json::to_string(&active)?;
            let mut found: BTreeSet<String> = query(
                tx,
                "SELECT id FROM entities WHERE +kind = 'relation' AND id IN (SELECT value FROM json_each(?1)) ORDER BY id",
                params![active_json],
                id,
            )?
            .into_iter()
            .collect();
            found.extend(query(tx, ACTIVE_RELATIONS_OF_MEMBERS, params![active_json], id)?);
            let mut asked: HashSet<String> = active.into_iter().collect();
            let mut frontier: Vec<String> = found.iter().filter(|id| !asked.contains(*id)).cloned().collect();
            for _ in 0..depth {
                if frontier.is_empty() {
                    break;
                }
                asked.extend(frontier.iter().cloned());
                let next = query(tx, ACTIVE_RELATIONS_OF_MEMBERS, params![serde_json::to_string(&frontier)?], id)?;
                frontier = next.iter().filter(|id| !asked.contains(*id)).cloned().collect();
                found.extend(next);
            }
            let relation_ids: Vec<String> = found.into_iter().collect();
            let found = serde_json::to_string(&relation_ids)?;
            let roles = query(
                tx,
                &format!("SELECT {ROLE_COLUMNS} FROM relation_roles WHERE relation_id IN (SELECT value FROM json_each(?1)) ORDER BY id"),
                params![found],
                role_from_row,
            )?;
            // A relation placed on the board may be named after a block ("Note › block text").
            let on_board: HashSet<&str> = placements.iter().map(|p| p.entity_id.as_str()).collect();
            let with_blocks: BTreeSet<&str> = roles
                .iter()
                .filter(|role| board_labels && role.target_block_id.as_deref().is_some_and(|block| !block.is_empty()) && on_board.contains(role.relation_id.as_str()))
                .map(|role| role.target_id.as_str())
                .collect();
            let entities = query(
                tx,
                "SELECT id, kind, CASE WHEN ?4 THEN title END, link_origin, updated_at, deleted_at, \
                   CASE WHEN ?4 THEN plain_text ELSE '' END, \
                   CASE WHEN id IN (SELECT value FROM json_each(?3)) THEN content END \
                 FROM entities WHERE id IN (SELECT value FROM json_each(?1) UNION \
                 SELECT value FROM json_each(?2) UNION \
                 SELECT target_id FROM relation_roles WHERE relation_id IN (SELECT value FROM json_each(?2))) ORDER BY id",
                params![placed, found, serde_json::to_string(&with_blocks)?, board_labels],
                board_entity_from_row,
            )?;
            serde_json::to_string(&BoardRows { placements, relation_ids, roles, entities })?
        }
        Request::GetMeta { key } => serde_json::to_string(
            &tx.query_row("SELECT value FROM store_meta WHERE key = ?1", params![key], |row| row.get::<_, i64>(0))
                .optional()?,
        )?,
        Request::GetUiState { key } => serde_json::to_string(
            &tx.query_row("SELECT value FROM ui_state WHERE key = ?1", params![key], |row| row.get::<_, String>(0))
                .optional()?,
        )?,
        Request::ReadAll {} => serde_json::to_string(&GraphRows {
            entities: query(tx, &format!("SELECT {ENTITY_COLUMNS} FROM entities ORDER BY id"), [], entity_from_row)?,
            roles: query(tx, &format!("SELECT {ROLE_COLUMNS} FROM relation_roles ORDER BY id"), [], role_from_row)?,
            views: query(tx, &format!("SELECT {VIEW_COLUMNS} FROM views ORDER BY id"), [], view_from_row)?,
            placements: query(
                tx,
                &format!("SELECT {PLACEMENT_COLUMNS} FROM view_placements ORDER BY view_id, entity_id"),
                [],
                placement_from_row,
            )?,
            folders: query(tx, &format!("SELECT {FOLDER_COLUMNS} FROM folders ORDER BY id"), [], folder_from_row)?,
        })?,
        Request::ListEntities { kind, include_deleted, terms } => {
            // The indexes narrow the rows; the check below decides, so the result is exactly the
            // browser store's (decisions #60, #96).
            let candidates = search::candidates(&terms);
            let mut named = candidates.params();
            named.push((":kind", &kind));
            let sql = format!(
                "SELECT {ENTITY_COLUMNS_E} FROM entities e WHERE (:kind IS NULL OR e.kind = :kind){}{} \
                 ORDER BY e.updated_at DESC, e.id DESC",
                if include_deleted { "" } else { " AND e.deleted_at IS NULL" },
                candidates.condition(),
            );
            let rows = query(tx, &sql, named.as_slice(), entity_from_row)?;
            let matches = |row: &&EntityRow| search::matches(&terms, search::SearchIn::Both, row.title.as_deref(), &row.plain_text);
            let listed: Vec<ListedEntity> = rows.iter().filter(matches).map(ListedEntity::from).collect();
            serde_json::to_string(&listed)?
        }
        Request::ListSummaries { kind, terms, skip_bare_links, search_in, dates, with_text } => {
            let candidates = search::candidates(&terms);
            let mut named = candidates.params();
            named.push((":kind", &kind));
            let dated = match &dates {
                None => "",
                Some(DateRange { by: DateField::Edited, .. }) => {
                    " AND (:from IS NULL OR e.updated_at >= :from) AND (:before IS NULL OR e.updated_at < :before)"
                }
                Some(DateRange { by: DateField::Created, .. }) => {
                    " AND (:from IS NULL OR e.created_at >= :from) AND (:before IS NULL OR e.created_at < :before)"
                }
            };
            if let Some(dates) = &dates {
                named.push((":from", &dates.from));
                named.push((":before", &dates.before));
            }
            // Sorted below, not in SQL: SQLite's sorter would carry every body's text along.
            let mut stmt = tx.prepare_cached(&format!(
                "SELECT e.id, e.kind, e.title, e.created_at, e.updated_at, e.pinned_at, e.plain_text, e.folder_id FROM entities e \
                 WHERE (:kind IS NULL OR e.kind = :kind) AND e.deleted_at IS NULL{}{dated}{}",
                if skip_bare_links { " AND e.link_origin IS NOT 'inline'" } else { "" },
                candidates.condition(),
            ))?;
            let mut rows = stmt.query(named.as_slice())?;
            let mut listed: Vec<SummaryRow> = Vec::new();
            let mut bare_candidates: Vec<String> = Vec::new();
            while let Some(row) = rows.next()? {
                let title: Option<String> = row.get(2)?;
                let plain_text = row.get_ref(6)?.as_str().map_err(rusqlite::Error::from)?;
                if !search::matches(&terms, search_in, title.as_deref(), plain_text) {
                    continue;
                }
                listed.push(SummaryRow {
                    id: row.get(0)?,
                    kind: row.get(1)?,
                    first_line: summary_line(title.as_deref(), plain_text),
                    text: with_text.then(|| plain_text.to_owned()),
                    title,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                    pinned_at: row.get(5)?,
                    folder_id: row.get(7)?,
                });
                let added = listed.last().unwrap();
                if skip_bare_links && added.kind == "relation" && is_blank(added.title.as_deref().unwrap_or("")) && is_blank(plain_text) {
                    bare_candidates.push(added.id.clone());
                }
            }
            if !bare_candidates.is_empty() {
                let bare = bare_explicit_ids(tx, &bare_candidates)?;
                listed.retain(|row| !bare.contains(&row.id));
            }
            listed.sort_unstable_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| b.id.cmp(&a.id)));
            serde_json::to_string(&listed)?
        }
        Request::SearchRanked { terms, phrase, kind, limit } => {
            serde_json::to_string(&search::search_ranked(tx, &terms, phrase.as_deref(), kind.as_deref(), limit)?)?
        }
        Request::Commit { .. } | Request::SetUiState { .. } => unreachable!("writes are not reads"),
    })
}

/// Apply a write set inside the commit's transaction. Entities go first so that role slots and
/// placements always reference rows that exist (foreign keys are on).
fn apply(tx: &Transaction, writes: &WriteSet) -> Result<()> {
    // Upserts, never INSERT OR REPLACE: a replace deletes the row first, which would fire
    // ON DELETE CASCADE on its role slots and placements.
    let mut upsert_entity = tx.prepare_cached(&format!(
        "INSERT INTO entities ({ENTITY_COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
         ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, title = excluded.title,
           parent_id = excluded.parent_id, content = excluded.content, props_json = excluded.props_json,
           link_origin = excluded.link_origin, created_at = excluded.created_at,
           updated_at = excluded.updated_at, deleted_at = excluded.deleted_at,
           plain_text = excluded.plain_text, delete_cause = excluded.delete_cause, host_id = excluded.host_id,
           link_targets = excluded.link_targets, title_stamp = excluded.title_stamp,
           pinned_at = excluded.pinned_at, folder_id = excluded.folder_id"
    ))?;
    // The search indexes follow every entity write (rowid = the entity's rowid, kept by the upsert).
    let mut unindex = tx.prepare_cached("DELETE FROM entity_search WHERE rowid = (SELECT rowid FROM entities WHERE id = ?1)")?;
    let mut index = tx.prepare_cached("INSERT INTO entity_search (rowid, text) SELECT rowid, ?2 FROM entities WHERE id = ?1")?;
    let mut unindex_short = tx.prepare_cached("DELETE FROM entity_search_short WHERE rowid = (SELECT rowid FROM entities WHERE id = ?1)")?;
    let mut index_short =
        tx.prepare_cached("INSERT INTO entity_search_short (rowid, terms) SELECT rowid, ?2 FROM entities WHERE id = ?1")?;
    // So do the chip targets (`EntityRow::link_targets`).
    let mut untarget = tx.prepare_cached("DELETE FROM entity_link_targets WHERE entity_id = ?1")?;
    let mut target =
        tx.prepare_cached("INSERT OR IGNORE INTO entity_link_targets (entity_id, target_id) SELECT ?1, value FROM json_each(?2)")?;
    for e in &writes.entities {
        unindex.execute(params![e.id])?;
        unindex_short.execute(params![e.id])?;
        let link_targets = serde_json::to_string(&e.link_targets)?;
        upsert_entity.execute(params![
            e.id,
            e.kind,
            e.title,
            e.parent_id,
            e.content,
            serde_json::to_string(&e.props)?,
            e.link_origin,
            e.created_at,
            e.updated_at,
            e.deleted_at,
            e.plain_text,
            e.delete_cause,
            e.host_id,
            link_targets,
            e.title_stamp,
            e.pinned_at,
            e.folder_id,
        ])?;
        let text = search::search_text(e.title.as_deref(), &e.plain_text);
        index_short.execute(params![e.id, search::short_terms(&text)])?;
        index.execute(params![e.id, text])?;
        untarget.execute(params![e.id])?;
        target.execute(params![e.id, link_targets])?;
    }

    // Only the column: the search indexes and chip targets don't change.
    let mut set_folder = tx.prepare_cached("UPDATE entities SET folder_id = ?2 WHERE id = ?1")?;
    for moved in &writes.entity_folders {
        set_folder.execute(params![moved.id, moved.folder_id])?;
    }

    let mut delete_folder = tx.prepare_cached("DELETE FROM folders WHERE id = ?1")?;
    for id in &writes.deleted_folders {
        delete_folder.execute(params![id])?;
    }
    let mut upsert_folder = tx.prepare_cached(&format!(
        "INSERT INTO folders ({FOLDER_COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, parent_id = excluded.parent_id,
           created_at = excluded.created_at, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at"
    ))?;
    for f in &writes.folders {
        upsert_folder.execute(params![f.id, f.name, f.parent_id, f.created_at, f.updated_at, f.deleted_at])?;
    }

    let mut delete_role = tx.prepare_cached("DELETE FROM relation_roles WHERE id = ?1")?;
    for id in &writes.deleted_roles {
        delete_role.execute(params![id])?;
    }
    let mut upsert_role = tx.prepare_cached(&format!(
        "INSERT INTO relation_roles ({ROLE_COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET relation_id = excluded.relation_id, target_id = excluded.target_id,
           target_block_id = excluded.target_block_id, role_name = excluded.role_name,
           sort_order = excluded.sort_order"
    ))?;
    for r in &writes.roles {
        upsert_role.execute(params![r.id, r.relation_id, r.target_id, r.target_block_id, r.role_name, r.sort_order])?;
    }

    let mut upsert_view = tx.prepare_cached(&format!(
        "INSERT INTO views ({VIEW_COLUMNS}) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(id) DO UPDATE SET view_type = excluded.view_type, title = excluded.title,
           query_json = excluded.query_json"
    ))?;
    for v in &writes.views {
        upsert_view.execute(params![v.id, v.view_type, v.title, v.query_json])?;
    }

    let mut delete_placement = tx.prepare_cached("DELETE FROM view_placements WHERE view_id = ?1 AND entity_id = ?2")?;
    for (view_id, entity_id) in &writes.deleted_placements {
        delete_placement.execute(params![view_id, entity_id])?;
    }
    let mut upsert_placement = tx.prepare_cached(&format!(
        "INSERT INTO view_placements ({PLACEMENT_COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(view_id, entity_id) DO UPDATE SET x = excluded.x, y = excluded.y,
           width = excluded.width, height = excluded.height, style_json = excluded.style_json"
    ))?;
    for p in &writes.placements {
        upsert_placement.execute(params![p.view_id, p.entity_id, p.x, p.y, p.width, p.height, p.style_json])?;
    }

    let mut upsert_stamp = tx.prepare_cached(
        "INSERT INTO placement_stamps (entity_id, view_id, stamp) VALUES (?1, ?2, ?3)
         ON CONFLICT(entity_id, view_id) DO UPDATE SET stamp = excluded.stamp",
    )?;
    for s in &writes.placement_stamps {
        upsert_stamp.execute(params![s.entity_id, s.view_id, s.stamp])?;
    }

    let mut delete_view = tx.prepare_cached("DELETE FROM views WHERE id = ?1")?;
    for id in &writes.deleted_views {
        delete_view.execute(params![id])?;
    }

    let mut upsert_meta = tx.prepare_cached(
        "INSERT INTO store_meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )?;
    for m in &writes.meta {
        if m.key == "data_version" {
            return Err(StoreError("data_version is the store's own".into()));
        }
        upsert_meta.execute(params![m.key, m.value])?;
    }

    // The search rows first: they are found by the entity's rowid, which SQLite gives to a later entity.
    let mut delete_entity = tx.prepare_cached("DELETE FROM entities WHERE id = ?1")?;
    let mut delete_stamps = tx.prepare_cached("DELETE FROM placement_stamps WHERE entity_id = ?1")?;
    for id in &writes.deleted_entities {
        unindex.execute(params![id])?;
        unindex_short.execute(params![id])?;
        delete_entity.execute(params![id])?;
        delete_stamps.execute(params![id])?;
    }
    Ok(())
}

fn query<T, P: rusqlite::Params>(
    tx: &Connection,
    sql: &str,
    params: P,
    map: fn(&Row) -> rusqlite::Result<T>,
) -> Result<Vec<T>> {
    let mut stmt = tx.prepare_cached(sql)?;
    let rows = stmt.query_map(params, map)?.collect::<rusqlite::Result<Vec<T>>>()?;
    Ok(rows)
}

fn entity_from_row(row: &Row) -> rusqlite::Result<EntityRow> {
    let props_json: String = row.get(5)?;
    let props = serde_json::from_str(&props_json)
        .map_err(|error| rusqlite::Error::FromSqlConversionFailure(5, rusqlite::types::Type::Text, Box::new(error)))?;
    Ok(EntityRow {
        id: row.get(0)?,
        kind: row.get(1)?,
        title: row.get(2)?,
        parent_id: row.get(3)?,
        content: row.get(4)?,
        props,
        link_origin: row.get(6)?,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
        deleted_at: row.get(9)?,
        plain_text: row.get(10)?,
        delete_cause: row.get(11)?,
        host_id: row.get(12)?,
        link_targets: {
            let json: String = row.get(13)?;
            serde_json::from_str(&json)
                .map_err(|error| rusqlite::Error::FromSqlConversionFailure(13, rusqlite::types::Type::Text, Box::new(error)))?
        },
        title_stamp: row.get(14)?,
        pinned_at: row.get(15)?,
        folder_id: row.get(16)?,
    })
}

fn folder_from_row(row: &Row) -> rusqlite::Result<FolderRow> {
    Ok(FolderRow {
        id: row.get(0)?,
        name: row.get(1)?,
        parent_id: row.get(2)?,
        created_at: row.get(3)?,
        updated_at: row.get(4)?,
        deleted_at: row.get(5)?,
    })
}

fn role_from_row(row: &Row) -> rusqlite::Result<RoleRow> {
    Ok(RoleRow {
        id: row.get(0)?,
        relation_id: row.get(1)?,
        target_id: row.get(2)?,
        target_block_id: row.get(3)?,
        role_name: row.get(4)?,
        sort_order: row.get(5)?,
    })
}

fn view_from_row(row: &Row) -> rusqlite::Result<ViewRow> {
    Ok(ViewRow { id: row.get(0)?, view_type: row.get(1)?, title: row.get(2)?, query_json: row.get(3)? })
}

fn placement_from_row(row: &Row) -> rusqlite::Result<PlacementRow> {
    Ok(PlacementRow {
        view_id: row.get(0)?,
        entity_id: row.get(1)?,
        x: row.get(2)?,
        y: row.get(3)?,
        width: row.get(4)?,
        height: row.get(5)?,
        style_json: row.get(6)?,
    })
}

#[cfg(test)]
mod tests;
