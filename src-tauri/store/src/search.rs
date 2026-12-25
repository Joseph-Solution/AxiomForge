//! Search: what it matches, and the two indexes that find the rows to check (decisions #60, #96).
//!
//! A term matches where it is a substring of `search_text`. The indexes only narrow the rows:
//! the caller still checks every row they return (`matches`), so a result never depends on them, and
//! is exactly the browser store's. They may return too many rows, never too few.
//! See docs/architecture/data-model.md (Search indexes).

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
}
