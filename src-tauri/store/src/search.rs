//! Search: what it matches, and the two indexes that find the rows to check (decisions #60, #96).
//!
//! A term matches where it is a substring of `search_text`. The indexes only narrow the rows:
//! the caller still checks every row they return (`matches`), so a result never depends on them, and
//! is exactly the browser store's. They may return too many rows, never too few.
//! See docs/architecture/data-model.md (Search indexes).

use std::collections::{HashMap, HashSet};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;

/// What search matches an entity against: its title and body text, lowercased in Rust (Unicode-
/// aware; SQLite's lower() is ASCII-only), so the indexes and the final check agree exactly.
pub fn search_text(title: Option<&str>, plain_text: &str) -> String {
    format!("{}\n{}", title.unwrap_or(""), plain_text).to_lowercase()
}

/// Where a search looks (`SearchIn` in src/store/interface.ts). Whatever it is, the indexes cover it:
/// they hold the title and all of the text.
#[derive(Debug, Clone, Copy, Default, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SearchIn {
    #[default]
    Both,
    /// An untitled entity's is the first line of its text, as its name is cut.
    Title,
    Text,
}

/// Whether a row with this title and text holds every term (lowercased by the caller).
pub fn matches(terms: &[String], search_in: SearchIn, title: Option<&str>, plain_text: &str) -> bool {
    terms.is_empty() || {
        let haystack = match search_in {
            SearchIn::Both => search_text(title, plain_text),
            SearchIn::Text => plain_text.to_lowercase(),
            SearchIn::Title => match title.filter(|title| !crate::is_blank(title)) {
                Some(title) => title.to_lowercase(),
                None => crate::first_chars(plain_text.split('\n').next().unwrap_or("")).to_lowercase(),
            },
        };
        terms.iter().all(|term| haystack.contains(term.as_str()))
    }
}

/// `entity_search_short`'s text for a row: every pair of neighbouring characters in `search_text`,
/// once, as one token each (see `pair_token`). A character before a space, a line break or the end
/// stands alone. So any 2 characters a term may hold are one token, and any 1 starts one.
pub fn short_terms(search_text: &str) -> String {
    let mut pairs: Vec<(char, Option<char>)> = Vec::with_capacity(search_text.len());
    let mut chars = search_text.chars().peekable();
    while let Some(c) = chars.next() {
        if !is_break(c) {
            pairs.push((c, chars.peek().copied().filter(|next| !is_break(*next))));
        }
    }
    pairs.sort_unstable();
    pairs.dedup();
    let mut text = String::with_capacity(pairs.len() * 11);
    for (first, second) in pairs {
        text.push_str(&pair_token(first, second));
        text.push(' ');
    }
    text
}

/// Never part of a term: callers split the search box's text on white space. Only characters both
/// JavaScript and Rust call white space, so no term can hold one.
fn is_break(c: char) -> bool {
    matches!(c, ' ' | '\n' | '\r' | '\t')
}

/// Characters as hexadecimal code points around a `g`, which no hexadecimal number holds: one token
/// to FTS5's `ascii` tokenizer, whatever the characters are.
fn pair_token(first: char, second: Option<char>) -> String {
    match second {
        Some(second) => format!("{:x}g{:x}", first as u32, second as u32),
        None => format!("{:x}g", first as u32),
    }
}

/// Where to look for the rows that may hold every term.
#[derive(Debug, PartialEq)]
pub enum Candidates {
    /// No term: every row.
    All,
    /// An FTS5 query on one index or both (then a row must be in each).
    Indexed { long: Option<String>, short: Option<String> },
}

/// Terms of 3 or more characters are phrases in the trigram index, which match as substrings; those
/// of 1 or 2 are tokens in the short one (a single character is the start of one).
pub fn candidates(terms: &[String]) -> Candidates {
    let (mut long, mut short) = (Vec::new(), Vec::new());
    for term in terms {
        let mut chars = term.chars();
        match (chars.next(), chars.next(), chars.next()) {
            (None, ..) => {} // holds nothing to look for: in every row
            (Some(first), None, _) => short.push(format!("{}*", pair_token(first, None))),
            (Some(first), second, None) => short.push(pair_token(first, second)),
            _ => long.push(format!("\"{}\"", term.replace('"', "\"\""))),
        }
    }
    if long.is_empty() && short.is_empty() {
        return Candidates::All;
    }
    let all_of = |phrases: Vec<String>| (!phrases.is_empty()).then(|| phrases.join(" AND "));
    Candidates::Indexed { long: all_of(long), short: all_of(short) }
}

impl Candidates {
    /// A condition on `e.rowid`, with the named parameters `:long` and `:short` it uses.
    pub fn condition(&self) -> &'static str {
        const LONG: &str = " AND e.rowid IN (SELECT rowid FROM entity_search WHERE entity_search MATCH :long)";
        const SHORT: &str = " AND e.rowid IN (SELECT rowid FROM entity_search_short WHERE entity_search_short MATCH :short)";
        const BOTH: &str = " AND e.rowid IN (SELECT rowid FROM entity_search WHERE entity_search MATCH :long \
             INTERSECT SELECT rowid FROM entity_search_short WHERE entity_search_short MATCH :short)";
        match self {
            Candidates::All => "",
            Candidates::Indexed { long: Some(_), short: None } => LONG,
            Candidates::Indexed { long: None, .. } => SHORT,
            Candidates::Indexed { long: Some(_), short: Some(_) } => BOTH,
        }
    }

    pub fn params(&self) -> Vec<(&'static str, &dyn rusqlite::ToSql)> {
        let mut params: Vec<(&'static str, &dyn rusqlite::ToSql)> = Vec::new();
        if let Candidates::Indexed { long, short } = self {
            if let Some(long) = long {
                params.push((":long", long));
            }
            if let Some(short) = short {
                params.push((":short", short));
            }
        }
        params
    }
}

const MAX_POSTINGS: usize = 20_000;
const MAX_RETURNED: usize = 1_000;

/// Active notes and relations, excluding inline links.
const ACTIVE_KIND: &str = "e.deleted_at IS NULL AND e.link_origin IS NOT 'inline' AND e.kind IN ('note', 'relation') AND (?1 IS NULL OR e.kind = ?1)";
/// Excludes bare explicit links (untitled, empty-text, 2-slot whole source/target relations) from document count.
const NOT_BARE_EXPLICIT: &str = "NOT (e.kind = 'relation' AND TRIM(COALESCE(e.title, ''), char(32,9,10,13)) = '' AND TRIM(e.plain_text, char(32,9,10,13)) = '' \
    AND (SELECT COUNT(*) FROM relation_roles r WHERE r.relation_id = e.id) = 2 \
    AND EXISTS (SELECT 1 FROM relation_roles r WHERE r.relation_id = e.id AND r.role_name = 'source' AND COALESCE(r.target_block_id, '') = '') \
    AND EXISTS (SELECT 1 FROM relation_roles r WHERE r.relation_id = e.id AND r.role_name = 'target' AND COALESCE(r.target_block_id, '') = ''))";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RankedSearch {
    pub ids: Vec<String>,
    pub sizes: Vec<usize>,
    pub idfs: Vec<f64>,
    pub more: bool,
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() && !matches!(c as u32, 0x3040..=0x30ff | 0x3400..=0x9fff | 0xac00..=0xd7af | 0xf900..=0xfaff | 0x20000..=0x3ffff)
}

/// Phrase match requiring non-CJK word boundaries when the phrase starts or ends with a non-CJK letter/digit.
fn has_phrase(haystack: &str, phrase: &str) -> bool {
    let Some(first) = phrase.chars().next() else { return false };
    let (need_left, need_right) = (is_word_char(first), phrase.chars().next_back().is_some_and(is_word_char));
    if !need_left && !need_right { return haystack.contains(phrase); }
    let mut from = 0;
    while let Some(rel) = haystack[from..].find(phrase) {
        let at = from + rel;
        if (!need_left || !haystack[..at].chars().next_back().is_some_and(is_word_char))
            && (!need_right || !haystack[at + phrase.len()..].chars().next().is_some_and(is_word_char))
        {
            return true;
        }
        from = at + first.len_utf8();
    }
    false
}

fn term_index_query(term: &str) -> Option<(bool, String)> {
    let mut chars = term.chars();
    match (chars.next(), chars.next(), chars.next()) {
        (None, ..) => None,
        (Some(first), None, _) => Some((true, format!("{}*", pair_token(first, None)))),
        (Some(first), second, None) => Some((true, pair_token(first, second))),
        _ => Some((false, format!("\"{}\"", term.replace('"', "\"\"")))),
    }
}

/// Ranked agent search over the existing FTS5 indexes. Any term may match; rare terms count more
/// (`ln((N + 2) / (df + 1))`), name matches count 2x text, and the whole query ranks ahead of scattered words.
pub fn search_ranked(tx: &Connection, terms: &[String], phrase: Option<&str>, kind: Option<&str>, limit: usize) -> rusqlite::Result<RankedSearch> {
    if terms.is_empty() {
        return Ok(RankedSearch { ids: Vec::new(), sizes: Vec::new(), idfs: Vec::new(), more: false });
    }
    let eligible: HashSet<i64> = tx
        .prepare_cached(&format!("SELECT e.rowid FROM entities e WHERE {ACTIVE_KIND} AND {NOT_BARE_EXPLICIT}"))?
        .query_map(params![kind], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let total_docs = eligible.len();
    if total_docs == 0 {
        return Ok(RankedSearch { ids: Vec::new(), sizes: Vec::new(), idfs: Vec::new(), more: false });
    }

    let mut short_stmt = tx.prepare_cached("SELECT rowid FROM entity_search_short WHERE entity_search_short MATCH ?1")?;
    let mut long_stmt = tx.prepare_cached("SELECT rowid FROM entity_search WHERE entity_search MATCH ?1")?;
    let mut matched: HashMap<i64, u64> = HashMap::new();
    let mut idfs = Vec::with_capacity(terms.len().min(64));
    let mut cut = terms.len() > 64;
    for (i, term) in terms.iter().take(64).enumerate() {
        let Some((is_short, query)) = term_index_query(term) else { idfs.push(0.0); continue; };
        let stmt = if is_short { &mut short_stmt } else { &mut long_stmt };
        let mut rows = stmt.query(params![query])?;
        let mut df = 0usize;
        let bit = 1u64 << i;
        while let Some(row) = rows.next()? {
            let rowid: i64 = row.get(0)?;
            if !eligible.contains(&rowid) { continue; }
            if df == MAX_POSTINGS { cut = true; break; }
            df += 1;
            *matched.entry(rowid).or_insert(0) |= bit;
        }
        idfs.push(((total_docs.max(df) + 2) as f64 / (df + 1) as f64).ln());
    }
    if matched.is_empty() {
        return Ok(RankedSearch { ids: Vec::new(), sizes: Vec::new(), idfs, more: cut });
    }
    let mut candidates: Vec<(i64, u64)> = matched.into_iter().collect();
    candidates.sort_unstable_by_key(|&(rowid, _)| rowid);

    let full_idf: f64 = idfs.iter().sum();
    let mut row_stmt = tx.prepare_cached("SELECT id, title, updated_at, plain_text, octet_length(content) FROM entities WHERE rowid = ?1")?;
    let mut scored: Vec<(f64, i64, String, usize)> = Vec::with_capacity(candidates.len());
    for (rowid, mask) in candidates {
        let row = row_stmt.query_row(params![rowid], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, i64>(2)?, r.get::<_, String>(3)?, r.get::<_, i64>(4)?.max(0) as usize))
        }).optional()?;
        let Some((id, title, updated_at, plain_text, size)) = row else { continue };
        let name_lower = match title.as_deref().filter(|t| !crate::is_blank(t)) {
            Some(t) => t.to_lowercase(),
            None => crate::first_chars(plain_text.split('\n').next().unwrap_or("")).to_lowercase(),
        };
        let mut score = 0.0;
        let mut bits = mask;
        while bits != 0 {
            let i = bits.trailing_zeros() as usize;
            bits &= bits - 1;
            score += if name_lower.contains(terms[i].as_str()) { 2.0 * idfs[i] } else { idfs[i] };
        }
        if let Some(p) = phrase {
            if has_phrase(&name_lower, p) { score += 3.0 * full_idf; }
            else if has_phrase(&plain_text.to_lowercase(), p) { score += 2.0 * full_idf; }
        }
        scored.push((score, updated_at, id, size));
    }

    let take = limit.clamp(1, MAX_RETURNED).min(scored.len());
    let more = cut || scored.len() > take;
    let cmp = |a: &(f64, i64, String, usize), b: &(f64, i64, String, usize)| b.0.total_cmp(&a.0).then_with(|| b.1.cmp(&a.1)).then_with(|| b.2.cmp(&a.2));
    if take < scored.len() { scored.select_nth_unstable_by(take, cmp); scored.truncate(take); }
    scored.sort_unstable_by(cmp);
    let (ids, sizes) = scored.into_iter().map(|(_, _, id, size)| (id, size)).unzip();
    Ok(RankedSearch { ids, sizes, idfs, more })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn terms(list: &[&str]) -> Vec<String> {
        list.iter().map(|term| term.to_string()).collect()
    }

    #[test]
    fn a_row_is_indexed_under_each_pair_once_and_a_last_character_alone() {
        // a-b, b-a, a-b again, then b before the line break; 知 alone at the end.
        assert_eq!(short_terms("abab\n知"), "61g62 62g 62g61 77e5g ");
        assert_eq!(short_terms(" \n"), "");
    }

    #[test]
    fn each_term_goes_to_the_index_that_can_answer_it() {
        let indexed = |long: Option<&str>, short: Option<&str>| Candidates::Indexed {
            long: long.map(str::to_string),
            short: short.map(str::to_string),
        };
        assert_eq!(candidates(&[]), Candidates::All);
        assert_eq!(candidates(&terms(&["知识库"])), indexed(Some("\"知识库\""), None));
        assert_eq!(candidates(&terms(&["知识"])), indexed(None, Some("77e5g8bc6")));
        assert_eq!(candidates(&terms(&["知"])), indexed(None, Some("77e5g*")));
        assert_eq!(candidates(&terms(&["知识", "a\"b"])), indexed(Some("\"a\"\"b\""), Some("77e5g8bc6")));
        assert_eq!(candidates(&terms(&["知", "note"])), indexed(Some("\"note\""), Some("77e5g*")));
        assert_eq!(candidates(&terms(&["", "ab"])), indexed(None, Some("61g62")));
        assert_eq!(candidates(&terms(&["知", "识"])), indexed(None, Some("77e5g* AND 8bc6g*")));
        // Outside the basic plane, one character is still one.
        assert_eq!(candidates(&terms(&["𠮷"])), indexed(None, Some("20bb7g*")));
    }

    #[test]
    fn ranked_search_filters_eligibility_ranks_phrase_boundaries_and_matches_join_idf() {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::schema::migrate(&mut conn).unwrap();
        let add = |id: &str, kind: &str, title: Option<&str>, text: &str, origin: Option<&str>, deleted: Option<i64>, updated: i64| {
            let content = format!(r#"{{"raw":"{text}"}}"#);
            conn.execute(
                "INSERT INTO entities (id, kind, title, content, plain_text, link_origin, created_at, updated_at, deleted_at) VALUES (?1,?2,?3,?4,?5,?6,1,?7,?8)",
                params![id, kind, title, content, text, origin, updated, deleted],
            ).unwrap();
            let st = search_text(title, text);
            conn.execute("INSERT INTO entity_search (rowid, text) SELECT rowid, ?2 FROM entities WHERE id = ?1", params![id, st]).unwrap();
            conn.execute("INSERT INTO entity_search_short (rowid, terms) SELECT rowid, ?2 FROM entities WHERE id = ?1", params![id, short_terms(&st)]).unwrap();
        };
        add("n1", "note", Some("Alpha"), "exact phrase here", None, None, 10);
        add("n2", "note", Some("Phrase exact"), "scattered words", None, None, 10);
        add("n3", "note", Some("Deleted"), "exact phrase here", None, Some(1), 10);
        add("r1", "relation", Some("Inline"), "exact phrase here", Some("inline"), None, 10);
        add("d1", "doc", Some("Payment reference"), "exact phrase here", None, None, 10);
        // Bare explicit link: untitled, empty text, 2 whole source/target slots -> excluded from total_docs/IDF.
        add("bare-exp", "relation", None, "", Some("explicit"), None, 10);
        conn.execute("INSERT INTO relation_roles (id, relation_id, target_id, role_name) VALUES ('rr1','bare-exp','n1','source'),('rr2','bare-exp','n2','target')", []).unwrap();

        let res = search_ranked(&conn, &terms(&["exact", "phrase"]), Some("exact phrase"), None, 10).unwrap();
        assert_eq!(res.ids, ["n1", "n2"]);
        assert!(!res.more);
        assert_eq!(res.sizes, [r#"{"raw":"exact phrase here"}"#.len(), r#"{"raw":"scattered words"}"#.len()]);
        // Doc kind is never returned unfiltered.
        assert!(search_ranked(&conn, &terms(&["payment"]), None, None, 10).unwrap().ids.is_empty());

        // IDF matches per-term SQL join over eligible rows (Trash, bare links, doc, kind excluded).
        for i in 0..10 { add(&format!("card-{i}"), "note", None, "cardiology", None, None, 10); }
        add("neb-note", "note", None, "nebula", None, None, 10);
        for i in 0..20 { add(&format!("neb-rel-{i}"), "relation", None, "nebula", None, None, 10); }
        for i in 0..5 { add(&format!("neb-trash-{i}"), "note", None, "nebula", None, Some(1), 10); }
        let note_only = search_ranked(&conn, &terms(&["cardiology", "nebula"]), Some("cardiology nebula"), Some("note"), 20).unwrap();
        assert_eq!(note_only.ids[0], "neb-note");
        // Verify exact parity with a direct SQL join for total_docs and df.
        let sql_n: usize = conn.query_row(&format!("SELECT COUNT(*) FROM entities e WHERE {ACTIVE_KIND} AND {NOT_BARE_EXPLICIT}"), params![Some("note")], |r| r.get::<_, i64>(0)).unwrap() as usize;
        let sql_df = |term: &str| -> usize {
            conn.query_row(
                &format!("SELECT COUNT(*) FROM entity_search f CROSS JOIN entities e ON e.rowid = f.rowid WHERE entity_search MATCH ?2 AND {ACTIVE_KIND} AND {NOT_BARE_EXPLICIT}"),
                params![Some("note"), format!("\"{term}\"")],
                |r| r.get::<_, i64>(0),
            ).unwrap() as usize
        };
        let want_idfs = ["cardiology", "nebula"].map(|t| { let df = sql_df(t); ((sql_n.max(df) + 2) as f64 / (df + 1) as f64).ln() });
        assert_eq!(note_only.idfs, want_idfs);

        // Word-boundary phrase matching: "Plan B" does not match "Plan Basic", matches "Plan B" even after "Plan Basic".
        add("pb-title", "note", Some("Plan Basic"), "overview", None, None, 20);
        add("pb-body", "note", Some("Decision"), "We chose Plan B yesterday.", None, None, 10);
        let pb = search_ranked(&conn, &terms(&["plan"]), Some("plan b"), None, 10).unwrap();
        assert_eq!(pb.ids, ["pb-body", "pb-title"]);
        assert!(has_phrase("plan basic; we chose plan b", "plan b"));
        assert!(!has_phrase("plan basic", "plan b"));
        assert!(has_phrase("使用api设计文档", "api设计"));
        assert!(!has_phrase("myapi设计", "api设计"));

        // FTS5 special chars and quotes never error.
        for q in ["\"\"\"", "\"", "*", "^a:b", "(OR)"] {
            assert!(search_ranked(&conn, &terms(&[q]), None, None, 10).is_ok(), "{q}");
        }
    }

    #[test]
    fn ranked_search_has_no_2000_candidate_cap_and_reports_more_when_cut() {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::schema::migrate(&mut conn).unwrap();
        let tx = conn.transaction().unwrap();
        let mut ins = tx.prepare("INSERT INTO entities (id, kind, title, plain_text, created_at, updated_at) VALUES (?1,'note',?2,?3,1,?4)").unwrap();
        let mut fts = tx.prepare("INSERT INTO entity_search (rowid, text) VALUES (?1,?2)").unwrap();
        // Oldest note titled with the common word must still rank #1 among 2,100 newer body matches.
        ins.execute(params!["titled", Some("commonword"), "body", 1]).unwrap();
        fts.execute(params![tx.last_insert_rowid(), "commonword\nbody"]).unwrap();
        for i in 0..2_100 {
            ins.execute(params![format!("b-{i}"), Some("Other"), "holds commonword here", 10 + i as i64]).unwrap();
            fts.execute(params![tx.last_insert_rowid(), "other\nholds commonword here"]).unwrap();
        }
        drop((ins, fts));
        tx.commit().unwrap();

        let res = search_ranked(&conn, &terms(&["commonword"]), None, None, 5).unwrap();
        assert_eq!(res.ids.len(), 5);
        assert_eq!(res.ids[0], "titled");
        assert!(res.more);
    }
}
