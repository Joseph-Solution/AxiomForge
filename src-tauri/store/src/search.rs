//! Search: what it matches, and the two indexes that find the rows to check (decisions #60, #96).
//!
//! A term matches where it is a substring of `search_text`. The indexes only narrow the rows:
//! the caller still checks every row they return (`matches`), so a result never depends on them, and
//! is exactly the browser store's. They may return too many rows, never too few.
//! See docs/architecture/data-model.md (Search indexes).

use std::collections::HashMap;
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
const MAX_CANDIDATES: usize = 2_000;
const MAX_TOTAL: usize = 1_000;
const MAX_RETURNED: usize = 120;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RankedSearch {
    pub ids: Vec<String>,
    pub idfs: Vec<f64>,
    pub total: usize,
    pub more: bool,
    pub incomplete: bool,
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
        return Ok(RankedSearch { ids: Vec::new(), idfs: Vec::new(), total: 0, more: false, incomplete: false });
    }
    let total_docs = tx.query_row(
        "SELECT COUNT(*) FROM entities WHERE deleted_at IS NULL AND link_origin IS NOT 'inline' AND (?1 IS NULL OR kind = ?1)",
        params![kind],
        |row| row.get::<_, i64>(0),
    )?.max(0) as usize;

    let mut short_stmt = tx.prepare_cached("SELECT rowid FROM entity_search_short WHERE entity_search_short MATCH ?1 LIMIT ?2")?;
    let mut long_stmt = tx.prepare_cached("SELECT rowid FROM entity_search WHERE entity_search MATCH ?1 LIMIT ?2")?;
    let mut coarse: HashMap<i64, f64> = HashMap::new();
    let mut idfs = Vec::with_capacity(terms.len());
    let mut incomplete = false;
    for term in terms {
        let Some((is_short, query)) = term_index_query(term) else { idfs.push(0.0); continue; };
        let stmt = if is_short { &mut short_stmt } else { &mut long_stmt };
        let rowids: Vec<i64> = stmt.query_map(params![query, (MAX_POSTINGS + 1) as i64], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        incomplete |= rowids.len() > MAX_POSTINGS;
        let df = rowids.len().min(MAX_POSTINGS);
        let idf = ((total_docs.max(df) + 2) as f64 / (df + 1) as f64).ln();
        idfs.push(idf);
        for rowid in rowids.into_iter().take(MAX_POSTINGS) { *coarse.entry(rowid).or_insert(0.0) += idf; }
    }
    if coarse.is_empty() {
        return Ok(RankedSearch { ids: Vec::new(), idfs, total: 0, more: false, incomplete });
    }
    let mut candidates: Vec<(i64, f64)> = coarse.into_iter().collect();
    if candidates.len() > MAX_CANDIDATES {
        incomplete = true;
        candidates.select_nth_unstable_by(MAX_CANDIDATES, |a, b| b.1.total_cmp(&a.1).then_with(|| b.0.cmp(&a.0)));
        candidates.truncate(MAX_CANDIDATES);
    }

    let full_idf: f64 = idfs.iter().sum();
    let mut row_stmt = tx.prepare_cached("SELECT id, kind, title, link_origin, updated_at, deleted_at, plain_text FROM entities WHERE rowid = ?1")?;
    let mut scored: Vec<(f64, i64, String)> = Vec::new();
    for (rowid, _) in candidates {
        let row = row_stmt.query_row(params![rowid], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, Option<String>>(3)?, r.get::<_, i64>(4)?, r.get::<_, Option<i64>>(5)?, r.get::<_, String>(6)?))
        }).optional()?;
        let Some((id, row_kind, title, origin, updated_at, deleted_at, plain_text)) = row else { continue };
        if deleted_at.is_some() || origin.as_deref() == Some("inline") || kind.is_some_and(|k| k != row_kind) { continue; }
        let name_lower = match title.as_deref().filter(|t| !crate::is_blank(t)) {
            Some(t) => t.to_lowercase(),
            None => crate::first_chars(plain_text.split('\n').next().unwrap_or("")).to_lowercase(),
        };
        let text_lower = plain_text.to_lowercase();
        let mut score = 0.0;
        for (term, &idf) in terms.iter().zip(&idfs) {
            if term.is_empty() { continue; }
            if name_lower.contains(term.as_str()) { score += 2.0 * idf; } else if text_lower.contains(term.as_str()) { score += idf; }
        }
        if score == 0.0 { continue; }
        if let Some(p) = phrase {
            if name_lower.contains(p) { score += 3.0 * full_idf; } else if text_lower.contains(p) { score += 2.0 * full_idf; }
        }
        scored.push((score, updated_at, id));
    }

    let more = scored.len() > MAX_TOTAL || incomplete;
    let total = scored.len().min(MAX_TOTAL);
    let cmp = |a: &(f64, i64, String), b: &(f64, i64, String)| b.0.total_cmp(&a.0).then_with(|| b.1.cmp(&a.1)).then_with(|| b.2.cmp(&a.2));
    let take = limit.clamp(1, MAX_RETURNED).min(scored.len());
    if take < scored.len() { scored.select_nth_unstable_by(take, cmp); scored.truncate(take); }
    scored.sort_unstable_by(cmp);
    Ok(RankedSearch { ids: scored.into_iter().map(|(_, _, id)| id).collect(), idfs, total, more, incomplete })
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
    fn ranked_search_excludes_trash_and_inline_links_and_ranks_phrase_above_scattered() {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::schema::migrate(&mut conn).unwrap();
        let add = |id: &str, kind: &str, title: Option<&str>, text: &str, origin: Option<&str>, deleted: Option<i64>| {
            conn.execute(
                "INSERT INTO entities (id, kind, title, plain_text, link_origin, created_at, updated_at, deleted_at) VALUES (?1,?2,?3,?4,?5,1,1,?6)",
                params![id, kind, title, text, origin, deleted],
            ).unwrap();
            let st = search_text(title, text);
            conn.execute("INSERT INTO entity_search (rowid, text) SELECT rowid, ?2 FROM entities WHERE id = ?1", params![id, st]).unwrap();
            conn.execute("INSERT INTO entity_search_short (rowid, terms) SELECT rowid, ?2 FROM entities WHERE id = ?1", params![id, short_terms(&st)]).unwrap();
        };
        add("n1", "note", Some("Alpha"), "exact phrase here", None, None);
        add("n2", "note", Some("Phrase exact"), "scattered words", None, None);
        add("n3", "note", Some("Deleted"), "exact phrase here", None, Some(1));
        add("r1", "relation", Some("Inline"), "exact phrase here", Some("inline"), None);
        let res = search_ranked(&conn, &terms(&["exact", "phrase"]), Some("exact phrase"), None, 10).unwrap();
        assert_eq!(res.ids, ["n1", "n2"]);
        assert_eq!((res.total, res.more, res.incomplete), (2, false, false));
        // FTS5 special chars and quotes never error.
        for q in ["\"\"\"", "\"", "*", "^a:b", "(OR)"] {
            assert!(search_ranked(&conn, &terms(&[q]), None, None, 10).is_ok(), "{q}");
        }
    }
}
