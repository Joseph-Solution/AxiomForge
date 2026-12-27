//! Protocol tests (`cargo test` in src-tauri/): requests in, rows and errors out.

use super::*;

fn call(store: &mut Store, request: Value) -> Value {
    serde_json::from_str(&store.handle(&request.to_string())).unwrap()
}

fn note(id: &str) -> Value {
    json!({ "id": id, "kind": "note", "content": "", "props": { "a": 1 }, "createdAt": 1, "updatedAt": 1,
            "plainText": "", "parentId": null, "deletedAt": null, "deleteCause": null })
}

#[test]
fn commits_bump_the_version_and_reads_see_them() {
    let mut store = Store::open(":memory:").unwrap();
    let read = call(&mut store, json!({ "op": "getEntities", "ids": ["A"] }));
    assert_eq!(read, json!({ "ok": true, "version": 0, "data": [null] }));

    let commit = call(&mut store, json!({ "op": "commit", "expectedVersion": 0, "writes": { "entities": [note("A")] } }));
    assert_eq!(commit["version"], 1);
    let read = call(&mut store, json!({ "op": "getEntities", "ids": ["A"] }));
    assert_eq!(read["version"], 1);
    assert_eq!(read["data"][0]["props"], json!({ "a": 1 }));
    assert!(read["data"][0].get("title").is_none(), "a null title is omitted, as in IndexedDB");
}

#[test]
fn a_commit_from_a_stale_snapshot_is_a_conflict_and_writes_nothing() {
    let mut store = Store::open(":memory:").unwrap();
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": { "entities": [note("A")] } }));
    let stale = call(&mut store, json!({ "op": "commit", "expectedVersion": 0, "writes": { "entities": [note("B")] } }));
    assert_eq!(stale, json!({ "ok": false, "conflict": true }));
    let read = call(&mut store, json!({ "op": "getEntities", "ids": ["B"] }));
    assert_eq!(read["data"], json!([null]));
    assert_eq!(read["version"], 1);
}

#[test]
fn a_failing_write_rolls_back_the_whole_commit() {
    let mut store = Store::open(":memory:").unwrap();
    // The role's target doesn't exist: the foreign key fails after the entity was written.
    let role = json!({ "id": "r", "relationId": "A", "targetId": "missing", "roleName": "x", "sortOrder": 0 });
    let failed = call(
        &mut store,
        json!({ "op": "commit", "expectedVersion": 0, "writes": { "entities": [note("A")], "roles": [role] } }),
    );
    assert_eq!(failed["ok"], false);
    assert!(failed["error"].as_str().unwrap().contains("FOREIGN KEY"));
    let read = call(&mut store, json!({ "op": "getEntities", "ids": ["A"] }));
    assert_eq!(read, json!({ "ok": true, "version": 0, "data": [null] }));
}

#[test]
fn an_entity_upsert_keeps_its_role_slots() {
    let mut store = Store::open(":memory:").unwrap();
    let role = json!({ "id": "r", "relationId": "A", "targetId": "A", "roleName": "self", "sortOrder": 0 });
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": { "entities": [note("A")], "roles": [role] } }));
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": { "entities": [note("A")] } }));
    let roles = call(&mut store, json!({ "op": "queryRoles", "relationId": "A" }));
    assert_eq!(roles["data"].as_array().unwrap().len(), 1);
}

fn titled(id: &str, title: &str, text: &str) -> Value {
    json!({ "id": id, "kind": "note", "title": title, "content": "", "props": {}, "createdAt": 1, "updatedAt": 1,
            "plainText": text, "parentId": null, "deletedAt": null, "deleteCause": null })
}

fn search(store: &mut Store, terms: &[&str]) -> Vec<String> {
    let reply = call(store, json!({ "op": "listEntities", "terms": terms }));
    let mut ids: Vec<String> = reply["data"].as_array().unwrap().iter().map(|e| e["id"].as_str().unwrap().to_owned()).collect();
    ids.sort();
    ids
}

#[test]
fn indexed_search_finds_exactly_what_a_scan_finds() {
    let mut store = Store::open(":memory:").unwrap();
    let texts = [
        ("A", "Éclair", "pâtisserie au chocolat"),
        ("B", "STRASSE", "Straße und Weg"),
        ("C", "İstanbul", "ΣΊΣΥΦΟΣ myth"),
        ("D", "quote", "say \"hi\" now"),
        ("E", "", "plain lowercase words here"),
        ("F", "Mixed", "CamelCaseWords and ünïcödé"),
    ];
    let entities: Vec<Value> = texts.iter().map(|(id, title, text)| titled(id, title, text)).collect();
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": { "entities": entities } }));
    let terms = [
        "éclair", "clair", "pâtiss", "straße", "strasse", "weg", "i̇stanbul", "σίσυφος", "myth", "\"hi\"", "say \"hi",
        "words", "camelcase", "ünïcödé", "cödé", "zzz", "and", "near", "\"", "hi", "ab", "e",
    ];
    for term in terms {
        let scan: Vec<String> = {
            let mut ids: Vec<String> = texts
                .iter()
                .filter(|(_, title, text)| format!("{title}\n{text}").to_lowercase().contains(term))
                .map(|(id, _, _)| (*id).to_owned())
                .collect();
            ids.sort();
            ids
        };
        assert_eq!(search(&mut store, &[term]), scan, "term {term:?}");
    }
    assert_eq!(search(&mut store, &["words", "here"]), vec!["E"]);
    assert_eq!(search(&mut store, &["camel", "ü"]), vec!["F"]);
}

#[test]
fn each_search_goes_through_the_index_for_its_length() {
    let mut store = Store::open(":memory:").unwrap();
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": { "entities": [titled("A", "Zebra", "")] } }));
    assert_eq!(search(&mut store, &["zebra"]), vec!["A"]);
    // Take the row out of one index only: a search that uses it can't see the row any more.
    store.conn.execute("DELETE FROM entity_search", []).unwrap();
    assert!(search(&mut store, &["zebra"]).is_empty());
    assert_eq!(search(&mut store, &["ze"]), vec!["A"]);
    store.conn.execute("DELETE FROM entity_search_short", []).unwrap();
    assert!(search(&mut store, &["ze"]).is_empty());
    assert!(search(&mut store, &["z"]).is_empty());
    assert_eq!(search(&mut store, &[]), vec!["A"]);
}

#[test]
fn the_index_follows_every_write() {
    let mut store = Store::open(":memory:").unwrap();
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": { "entities": [titled("A", "Zebra", "")] } }));
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": { "entities": [titled("A", "Yak", "")] } }));
    assert!(search(&mut store, &["zebra"]).is_empty());
    assert_eq!(search(&mut store, &["yak"]), vec!["A"]);
    let rows: i64 = store.conn.query_row("SELECT count(*) FROM entity_search", [], |r| r.get(0)).unwrap();
    assert_eq!(rows, 1, "an update replaces the entity's index row");

    // The short index has no text to count, so ask it for "ze" and "ya". A row left behind would
    // never show in a result (Rust checks each one), only make the index grow.
    let short = |store: &mut Store, writes: Value| {
        call(store, json!({ "op": "commit", "expectedVersion": null, "writes": writes }));
        ["7ag65", "79g61"].map(|pair| {
            let count = "SELECT count(*) FROM entity_search_short WHERE entity_search_short MATCH ?1";
            store.conn.query_row(count, [pair], |r| r.get::<_, i64>(0)).unwrap()
        })
    };
    assert_eq!(short(&mut store, json!({})), [0, 1]);
    assert_eq!(short(&mut store, json!({ "entities": [titled("A", "Zebra", "")] })), [1, 0]);
    assert_eq!(short(&mut store, json!({ "deletedEntities": ["A"] })), [0, 0]);
}

#[test]
fn bodies_are_found_by_the_entities_their_chips_point_at() {
    let mut store = Store::open(":memory:").unwrap();
    let with_targets = |id: &str, targets: &[&str]| {
        let mut row = note(id);
        row["linkTargets"] = json!(targets);
        row
    };
    let linking = |store: &mut Store, targets: Value| -> Vec<String> {
        let reply = call(store, json!({ "op": "queryEntities", "linkTargetIds": targets }));
        reply["data"].as_array().unwrap().iter().map(|row| row["id"].as_str().unwrap().to_string()).collect()
    };
    let writes = json!({ "entities": [with_targets("A", &["X", "Y"]), with_targets("B", &["Y"]), note("C")] });
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": writes }));
    assert_eq!(linking(&mut store, json!(["Y"])), ["A", "B"]);
    assert_eq!(linking(&mut store, json!(["X", "Y"])), ["A", "B"], "each body once");
    let read = call(&mut store, json!({ "op": "getEntities", "ids": ["A", "C"] }));
    assert_eq!(read["data"][0]["linkTargets"], json!(["X", "Y"]));
    assert_eq!(read["data"][1]["linkTargets"], json!([]));

    // A body that drops a chip is no longer found by it.
    let writes = json!({ "entities": [with_targets("A", &["X"])] });
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": writes }));
    assert_eq!(linking(&mut store, json!(["Y"])), ["B"]);
    assert_eq!(linking(&mut store, json!(["X"])), ["A"]);
    assert_eq!(linking(&mut store, json!(["nothing"])), Vec::<String>::new());

    // The list never shows the column.
    let listed = call(&mut store, json!({ "op": "listEntities", "kind": "note" }));
    assert!(listed["data"][0].get("linkTargets").is_none());
}

#[test]
fn a_permanent_delete_takes_its_rows_and_search_text_and_a_copy_keeps_the_index_aligned() {
    let dir = std::env::temp_dir().join(format!("axiomforge-store-purge-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut store = Store::open(":memory:").unwrap();
    let named = |id: &str, text: &str| {
        let mut row = note(id);
        row["plainText"] = json!(text);
        row["linkTargets"] = json!(["C"]);
        row
    };
    let role = json!({ "id": "r", "relationId": "A", "targetId": "B", "roleName": "x", "sortOrder": 0 });
    let commit = |writes: Value| json!({ "op": "commit", "expectedVersion": null, "writes": writes });
    call(&mut store, commit(json!({ "entities": [named("A", "apple"), named("B", "banana"), named("C", "cherry")], "roles": [role] })));
    assert_eq!(call(&mut store, commit(json!({ "deletedEntities": ["B", "missing"] })))["ok"], true);

    let count = |conn: &Connection, sql: &str| conn.query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap();
    assert_eq!(count(&store.conn, "SELECT count(*) FROM entity_search"), 2);
    assert_eq!(count(&store.conn, "SELECT count(*) FROM relation_roles"), 0);
    assert_eq!(count(&store.conn, "SELECT count(*) FROM entity_link_targets"), 2);

    // The copy made before a migration now has a gap in its rowids: the index must still match.
    let copy = dir.join("copy.sqlite");
    store.conn.execute("VACUUM INTO ?1", [copy.to_str().unwrap()]).unwrap();
    let mut copied = Store::open(copy.to_str().unwrap()).unwrap();
    let found = call(&mut copied, json!({ "op": "listEntities", "terms": ["cherry"] }));
    assert_eq!(found["data"][0]["id"], "C");
    drop(copied);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn meta_values_round_trip_and_never_touch_the_data_version() {
    let mut store = Store::open(":memory:").unwrap();
    assert_eq!(call(&mut store, json!({ "op": "getMeta", "key": "k" }))["data"], Value::Null);
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": { "meta": [{ "key": "k", "value": 3 }] } }));
    assert_eq!(call(&mut store, json!({ "op": "getMeta", "key": "k" }))["data"], 3);
    let refused = call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": { "meta": [{ "key": "data_version", "value": 0 }] } }));
    assert_eq!(refused["ok"], false);
    assert_eq!(call(&mut store, json!({ "op": "getMeta", "key": "data_version" }))["data"], 1);
}

#[test]
fn ui_settings_round_trip_outside_the_graph_and_its_version() {
    let mut store = Store::open(":memory:").unwrap();
    let get = |store: &mut Store| call(store, json!({ "op": "getUiState", "key": "centerView" }));
    assert_eq!(get(&mut store), json!({ "ok": true, "version": 0, "data": null }));
    let set = call(&mut store, json!({ "op": "setUiState", "key": "centerView", "value": "\"whiteboard\"", "stamp": 5, "ifNewer": false }));
    assert_eq!(set, json!({ "ok": true, "version": 0, "data": null }));
    assert_eq!(get(&mut store)["data"], "\"whiteboard\"");
    call(&mut store, json!({ "op": "setUiState", "key": "centerView", "value": "\"editor\"", "stamp": 4, "ifNewer": false }));
    assert_eq!(get(&mut store)["data"], "\"editor\"");
    // A commit that read before the setting was written still lands: the version is unchanged.
    let landed = call(&mut store, json!({ "op": "commit", "expectedVersion": 0, "writes": { "entities": [note("A")] } }));
    assert_eq!(landed["version"], 1);
    let set = |store: &mut Store, stamp: i64, if_newer: bool, value: &str| {
        call(store, json!({ "op": "setUiState", "key": "centerView", "value": value, "stamp": stamp, "ifNewer": if_newer }))
    };
    assert_eq!(set(&mut store, 8, false, "1")["version"], 1);
    // A replayed setting only over an older one.
    for (stamp, value, kept) in [(7, "2", "1"), (8, "3", "1"), (10, "4", "4"), (9, "5", "4")] {
        assert_eq!(set(&mut store, stamp, true, value), json!({ "ok": true, "version": 1, "data": null }));
        assert_eq!(get(&mut store)["data"], kept);
    }
    // Not part of the graph: a backup reads none of it.
    call(&mut store, json!({ "op": "setUiState", "key": "kept", "value": "1", "stamp": 1, "ifNewer": true }));
    let all = call(&mut store, json!({ "op": "readAll" }));
    assert!(!all.to_string().contains("kept"), "{all}");
    assert_eq!(call(&mut store, json!({ "op": "setUiState", "value": "1", "stamp": 1, "ifNewer": false }))["ok"], false, "a key is required");
}

#[test]
fn placement_stamps_round_trip_stay_without_a_placement_and_go_with_the_entity() {
    let mut store = Store::open(":memory:").unwrap();
    let stamps = |store: &mut Store| call(store, json!({ "op": "getPlacementStamps", "viewId": "V", "entityIds": ["B", "none", "A"] }))["data"].clone();
    let stamp = |id: &str, stamp: i64| json!({ "viewId": "V", "entityId": id, "stamp": stamp });
    let commit = |store: &mut Store, writes: Value| {
        assert_eq!(call(store, json!({ "op": "commit", "expectedVersion": null, "writes": writes }))["ok"], true);
    };
    commit(&mut store, json!({ "entities": [note("A"), note("B")], "placementStamps": [stamp("A", 1), stamp("B", 2)] }));
    assert_eq!(stamps(&mut store), json!([2, 0, 1]));
    commit(&mut store, json!({ "placementStamps": [stamp("A", 9), { "viewId": "W", "entityId": "A", "stamp": 4 }] }));
    assert_eq!(stamps(&mut store), json!([2, 0, 9]));
    commit(&mut store, json!({ "deletedEntities": ["A"] }));
    assert_eq!(stamps(&mut store), json!([2, 0, 0]));
    let left: i64 = store.conn.query_row("SELECT count(*) FROM placement_stamps", [], |row| row.get(0)).unwrap();
    assert_eq!(left, 1);
}

#[test]
fn a_title_stamp_is_kept_with_the_row_and_never_listed() {
    let mut store = Store::open(":memory:").unwrap();
    let mut row = note("A");
    row["titleStamp"] = json!(1_760_000_000_000_i64);
    for (row, stamp) in [(note("A"), 0), (row, 1_760_000_000_000_i64)] {
        call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": { "entities": [row] } }));
        let read = call(&mut store, json!({ "op": "getEntities", "ids": ["A"] }));
        assert_eq!(read["data"][0]["titleStamp"], json!(stamp));
    }
    let listed = call(&mut store, json!({ "op": "listEntities", "includeDeleted": true }));
    assert!(!listed.to_string().contains("titleStamp"), "{listed}");
}

/// T1.2's acceptance: a search answers in under a millisecond. 10,000 notes, a word in ten of
/// them; the median of 50 searches through the whole protocol (parse, query, check, reply).
#[test]
fn indexed_search_over_ten_thousand_notes_takes_under_a_millisecond() {
    let mut store = Store::open(":memory:").unwrap();
    let entities: Vec<Value> = (0..10_000)
        .map(|i| {
            let word = if i % 1000 == 0 { "quokka" } else { "ordinary" };
            titled(&format!("N{i:05}"), &format!("Note {i}"), &format!("Some {word} text about topic {} and more words", i % 97))
        })
        .collect();
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": { "entities": entities } }));
    let request = json!({ "op": "listEntities", "terms": ["quokka"] }).to_string();
    let mut times: Vec<std::time::Duration> = (0..50)
        .map(|_| {
            let start = std::time::Instant::now();
            let reply = store.handle(&request);
            let elapsed = start.elapsed();
            assert_eq!(serde_json::from_str::<Value>(&reply).unwrap()["data"].as_array().unwrap().len(), 10);
            elapsed
        })
        .collect();
    times.sort();
    let median = times[times.len() / 2];
    println!("search over 10,000 notes: median {median:?}");
    assert!(median < std::time::Duration::from_millis(1), "median {median:?}");
}

/// T1.9's acceptance: on 10,000 notes of ~300 words, a list refresh sends under 5 MB and takes
/// under 100 ms. Half the notes are titled; the others are named by a first line that is their whole text.
#[test]
fn listing_ten_thousand_notes_sends_no_bodies() {
    let mut store = Store::open(":memory:").unwrap();
    let text = "lorem ipsum dolor sit amet ".repeat(60);
    let entities: Vec<Value> = (0..10_000)
        .map(|i| {
            let mut row = titled(&format!("N{i:025}"), if i % 2 == 0 { "A titled note" } else { "" }, &format!("{i} {text}"));
            row["content"] = json!("x".repeat(3000));
            row
        })
        .collect();
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": { "entities": entities } }));
    let request = json!({ "op": "listSummaries", "terms": [] }).to_string();
    let mut times: Vec<std::time::Duration> = Vec::new();
    for _ in 0..15 {
        let start = std::time::Instant::now();
        let reply = store.handle(&request);
        times.push(start.elapsed());
        assert!(reply.len() < 5_000_000, "{} bytes", reply.len());
        assert!(!reply.contains("xxx"), "a body was sent");
    }
    times.sort();
    let median = times[times.len() / 2];
    println!("list of 10,000 notes: median {median:?}");
    assert!(median < std::time::Duration::from_millis(100), "median {median:?}");
}

#[test]
fn relations_come_with_their_slots_and_members_in_one_request() {
    let mut store = Store::open(":memory:").unwrap();
    let relation = |id: &str, deleted_at: Value| {
        let mut row = note(id);
        row["kind"] = json!("relation");
        row["deletedAt"] = deleted_at;
        row
    };
    let slot = |id: &str, relation: &str, target: &str| {
        json!({ "id": id, "relationId": relation, "targetId": target, "roleName": "member", "sortOrder": 0 })
    };
    let writes = json!({
        "entities": [note("A"), note("B"), note("C"), relation("R", Value::Null), relation("S", Value::Null), relation("X", json!(5))],
        // R holds A twice, and B. S is about R. X is deleted. C is in X only.
        "roles": [slot("1", "R", "A"), slot("2", "R", "A"), slot("3", "R", "B"), slot("4", "S", "R"), slot("5", "X", "A"), slot("6", "X", "C")],
    });
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": writes }));
    let mut found = |query: Value| {
        let mut request = query;
        request["op"] = json!("queryRelations");
        let reply = call(&mut store, request);
        let ids = |key: &str| reply["data"][key].as_array().unwrap().iter().map(|row| row["id"].as_str().unwrap()).collect::<Vec<_>>().join("");
        format!("{} {} {}", reply["data"]["relationIds"], ids("roles"), ids("entities"))
    };
    assert_eq!(found(json!({ "memberIds": ["A"] })), r#"["R"] 123 ABR"#, "each row once; a deleted relation is left out");
    assert_eq!(found(json!({ "memberIds": ["A", "B", "R"] })), r#"["R","S"] 1234 ABRS"#);
    assert_eq!(found(json!({ "memberIds": ["C", "nothing"] })), "[]  ");
    assert_eq!(found(json!({ "ids": ["X", "A", "nothing"] })), r#"["X"] 56 ACX"#, "by id, a deleted relation too; a note is no relation");

    for bad in [json!({ "op": "queryRelations" }), json!({ "op": "queryRelations", "ids": [], "memberIds": [] })] {
        assert_eq!(call(&mut store, bad)["ok"], false);
    }
}

#[test]
fn a_board_comes_with_its_relations_a_few_levels_deep_in_one_request() {
    let mut store = Store::open(":memory:").unwrap();
    let entity = |id: &str, kind: &str, deleted_at: Value| {
        let mut row = note(id);
        row["kind"] = json!(kind);
        row["deletedAt"] = deleted_at;
        row
    };
    let slot = |id: &str, relation: &str, target: &str| {
        json!({ "id": id, "relationId": relation, "targetId": target, "roleName": "member", "sortOrder": 0 })
    };
    let place = |entity: &str| json!({ "viewId": "V", "entityId": entity, "x": 0, "y": 0, "styleJson": "{}" });
    let writes = json!({
        "entities": [
            entity("A", "note", Value::Null), entity("B", "note", Value::Null), entity("D", "note", json!(5)),
            entity("P", "relation", Value::Null), entity("Q", "relation", Value::Null), entity("R", "relation", Value::Null),
            entity("S", "relation", Value::Null), entity("T", "relation", Value::Null), entity("X", "relation", json!(5)),
        ],
        // A and P are placed, and D, which is deleted. R holds A and B; S is about R, T about S.
        // P holds only B. Q holds B and D: reached only through D. X is deleted.
        "roles": [
            slot("1", "R", "A"), slot("2", "R", "B"), slot("3", "S", "R"), slot("4", "T", "S"),
            slot("5", "P", "B"), slot("6", "Q", "B"), slot("7", "Q", "D"), slot("8", "X", "A"),
        ],
        "views": [{ "id": "V", "viewType": "whiteboard", "title": "Board", "queryJson": "{}" }],
        "placements": [place("A"), place("D"), place("P")],
    });
    assert_eq!(call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": writes }))["ok"], true);
    let mut board = |view: &str, depth: u32| {
        let reply = call(&mut store, json!({ "op": "queryBoard", "viewId": view, "depth": depth }));
        let ids = |key: &str, field: &str| {
            reply["data"][key].as_array().unwrap().iter().map(|row| row[field].as_str().unwrap()).collect::<Vec<_>>().join("")
        };
        format!("{} {} {} {}", ids("placements", "entityId"), reply["data"]["relationIds"], ids("roles", "id"), ids("entities", "id"))
    };
    assert_eq!(board("V", 0), r#"ADP ["P","R"] 125 ABDPR"#, "placed, and touching a placed card; the deleted card's rows come too");
    assert_eq!(board("V", 1), r#"ADP ["P","R","S"] 1235 ABDPRS"#, "one level of relations about them");
    assert_eq!(board("V", 5), r#"ADP ["P","R","S","T"] 12345 ABDPRST"#, "the chain ends; Q and X never come");
    assert_eq!(board("nothing", 3), " []  ");
    assert_eq!(call(&mut store, json!({ "op": "queryBoard", "viewId": "V" }))["ok"], false, "depth is required");
}

#[test]
fn a_board_gets_the_start_of_a_text_and_a_body_only_for_a_block_a_placed_relation_points_at() {
    let mut store = Store::open(":memory:").unwrap();
    let long = "𝒳字".repeat(400);
    let text = format!("{long}\n{long}\nthird");
    let mut entities: Vec<Value> = ["A", "B", "C", "D"].iter().map(|id| titled(id, "", &text)).collect();
    for id in ["placed", "edge"] {
        let mut row = note(id);
        row["kind"] = json!("relation");
        entities.push(row);
    }
    for row in &mut entities {
        row["content"] = json!("the body");
    }
    let slot = |id: &str, relation: &str, target: &str, block: Value| {
        json!({ "id": id, "relationId": relation, "targetId": target, "targetBlockId": block, "roleName": "r", "sortOrder": 0 })
    };
    let place = |entity: &str| json!({ "viewId": "V", "entityId": entity, "x": 0, "y": 0, "styleJson": "{}" });
    let writes = json!({
        "entities": entities,
        "roles": [
            slot("1", "placed", "A", Value::Null), slot("2", "placed", "B", json!("block")), slot("3", "placed", "C", json!("")),
            slot("4", "edge", "A", Value::Null), slot("5", "edge", "D", json!("block")),
        ],
        "views": [{ "id": "V", "viewType": "whiteboard", "title": "Board", "queryJson": "{}" }],
        "placements": [place("A"), place("placed")],
    });
    assert_eq!(call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": writes }))["ok"], true);
    let reply = call(&mut store, json!({ "op": "queryBoard", "viewId": "V", "depth": 1 }));
    let rows = reply["data"]["entities"].as_array().unwrap();
    let with_body: Vec<&str> = rows.iter().filter(|row| row.get("content").is_some()).map(|row| row["id"].as_str().unwrap()).collect();
    assert_eq!(rows.len(), 6);
    assert_eq!(with_body, ["B"], "not D, whose link is an edge, nor C, whose slot names no block");
    let start = "𝒳字".repeat(150);
    assert_eq!(rows[0]["plainText"], json!(format!("{start}\n{start}")), "300 characters of the first line, and of the rest");

    for (text, start) in [("", ""), ("one", "one"), ("one\n", "one"), ("\ntwo", "\ntwo"), ("a\nb\nc", "a\nb\nc")] {
        assert_eq!(board_text(text), start);
    }
}

#[test]
fn names_are_followed_through_untitled_entities_only_and_stop_at_known_ones() {
    let mut store = Store::open(":memory:").unwrap();
    let entity = |id: &str, title: Value, targets: &[&str]| {
        let mut row = note(id);
        row["title"] = title;
        row["linkTargets"] = json!(targets);
        row
    };
    // a → b → c (titled) → d; b → e → a (a loop) and → gone, which doesn't exist; e is in the Trash.
    let mut e = entity("e", json!("\u{feff} "), &["a"]);
    e["deletedAt"] = json!(5);
    let writes = json!({ "entities": [
        entity("a", Value::Null, &["b"]), entity("b", json!(""), &["c", "e", "gone"]), entity("c", json!("C"), &["d"]),
        entity("d", Value::Null, &[]), e, entity("f", json!("\u{85}"), &["a"]),
    ] });
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": writes }));
    let mut follow = |ids: &[&str], known: &[&str]| {
        let reply = call(&mut store, json!({ "op": "followNameLinks", "ids": ids, "known": known }));
        let mut found: Vec<String> = reply["data"].as_array().unwrap().iter().map(|row| {
            let targets: Vec<&str> = row["targets"].as_array().unwrap().iter().map(|t| t.as_str().unwrap()).collect();
            format!("{}:{}", row["id"].as_str().unwrap(), targets.join(","))
        }).collect();
        found.sort();
        found.join(" ")
    };
    assert_eq!(follow(&["a"], &[]), "a:b b:c,e,gone e:a");
    assert_eq!(follow(&["a", "a", "e"], &[]), "a:b b:c,e,gone e:a", "each once");
    assert_eq!(follow(&["a"], &["b"]), "a:b", "what the caller knows is neither answered nor followed");
    assert_eq!(follow(&["a"], &["a"]), "");
    assert_eq!(follow(&["c", "f", "gone"], &[]), "", "titled (U+0085 is no space to JavaScript), or not there");
    assert_eq!(follow(&["d"], &[]), "d:");

    let existing = call(&mut store, json!({ "op": "getExistingIds", "ids": ["gone", "e", "a", "a"] }));
    assert_eq!(existing["data"], json!(["a", "e"]), "deleted ones too, each once");
}

#[test]
fn relations_of_a_member_are_found_from_its_slots_not_by_scanning() {
    let store = Store::open(":memory:").unwrap();
    let mut stmt = store.conn.prepare(&format!("EXPLAIN QUERY PLAN {ACTIVE_RELATIONS_OF_MEMBERS}")).unwrap();
    let plan: Vec<String> = stmt.query_map(params!["[]"], |row| row.get(3)).unwrap().collect::<rusqlite::Result<_>>().unwrap();
    let plan = plan.join("\n");
    assert!(plan.contains("SEARCH relation_roles USING") && plan.contains("idx_roles_target"), "{plan}");
    assert!(plan.contains("SEARCH entities USING") && plan.contains("(id=?)"), "{plan}");
}

/// Whatever a request reads of some ids must not grow with the rest of the database. Counted in the
/// steps SQLite takes over all the request's queries, so no query can be left out of the check.
#[test]
fn requests_about_a_few_entities_cost_the_same_in_a_large_database() {
    let steps = |notes: usize| -> Vec<(String, i32)> {
        let mut store = Store::open(":memory:").unwrap();
        let mut entities: Vec<Value> = (0..notes).map(|i| note(&format!("n{i:05}"))).collect();
        for row in &mut entities[1..3] {
            row["linkTargets"] = json!(["n00000"]);
        }
        let mut relation = note("r");
        relation["kind"] = json!("relation");
        entities.push(relation);
        let slot = |id: &str, target: &str| json!({ "id": id, "relationId": "r", "targetId": target, "roleName": "x", "sortOrder": 0 });
        let writes = json!({
            "entities": entities, "roles": [slot("1", "n00000"), slot("2", "n00001")],
            "views": [{ "id": "V", "viewType": "whiteboard", "title": "Board", "queryJson": "{}" }],
            "placements": [{ "viewId": "V", "entityId": "n00000", "x": 0, "y": 0, "styleJson": "{}" }],
        });
        assert_eq!(call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": writes }))["ok"], true);
        [
            json!({ "op": "queryBoard", "viewId": "V", "depth": 3 }),
            json!({ "op": "getPlacements", "viewId": "V", "entityIds": ["n00000"] }),
            json!({ "op": "getEntities", "ids": ["n00000"] }),
            json!({ "op": "getExistingIds", "ids": ["n00000", "gone"] }),
            json!({ "op": "followNameLinks", "ids": ["n00001"], "known": [] }),
            json!({ "op": "queryEntities", "linkTargetIds": ["n00000"] }),
            json!({ "op": "queryEntities", "hostId": "n00000" }),
            json!({ "op": "queryRelations", "memberIds": ["n00000"] }),
            json!({ "op": "queryRelations", "ids": ["r"] }),
            json!({ "op": "queryRoles", "targetId": "n00000" }),
        ]
        .into_iter()
        .map(|request| {
            let count = std::sync::Arc::new(std::sync::atomic::AtomicI32::new(0));
            let counter = count.clone();
            store.conn.progress_handler(1, Some(move || {
                counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                false
            })).unwrap();
            assert_eq!(call(&mut store, request.clone())["ok"], true);
            store.conn.progress_handler(0, None::<fn() -> bool>).unwrap();
            (request.to_string(), count.load(std::sync::atomic::Ordering::Relaxed))
        })
        .collect()
    };
    for (few, many) in steps(10).into_iter().zip(steps(2000)) {
        assert!(few.1 > 0, "{}: nothing was counted", few.0);
        assert!(many.1 <= few.1 + 50, "{}: {} steps with 10 notes, {} with 2,000", few.0, few.1, many.1);
    }
}

#[test]
fn bad_requests_are_errors_not_panics() {
    let mut store = Store::open(":memory:").unwrap();
    let reply: Value = serde_json::from_str(&store.handle("{\"op\":\"nope\"}")).unwrap();
    assert_eq!(reply["ok"], false);
}

#[test]
fn a_move_to_a_folder_writes_only_that_column() {
    let mut store = Store::open(":memory:").unwrap();
    let folder = json!({ "id": "F", "name": "Work", "parentId": null, "createdAt": 1, "updatedAt": 1, "deletedAt": null });
    let writes = json!({ "entities": [titled("A", "Alpha", "first words"), note("B")], "folders": [folder] });
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": writes }));
    let moved = json!({ "entityFolders": [{ "id": "A", "folderId": "F" }, { "id": "missing", "folderId": "F" }] });
    let commit = call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": moved }));
    assert_eq!(commit["ok"], true);

    let read = call(&mut store, json!({ "op": "getEntities", "ids": ["A"] }));
    assert_eq!(read["data"][0]["folderId"], "F");
    assert_eq!(read["data"][0]["updatedAt"], 1);
    assert_eq!(search(&mut store, &["first"]), ["A"], "the search index is as it was");
    let in_folder = call(&mut store, json!({ "op": "entityFolders", "folderIds": ["F"] }));
    assert_eq!(in_folder["data"], json!([{ "id": "A", "folderId": "F" }]));
    let by_id = call(&mut store, json!({ "op": "entityFolders", "ids": ["B", "A", "missing"] }));
    assert_eq!(by_id["data"], json!([{ "id": "A", "folderId": "F" }, { "id": "B", "folderId": null }]));
    let both = call(&mut store, json!({ "op": "entityFolders", "ids": ["A"], "folderIds": ["F"] }));
    assert_eq!(both["ok"], false);
    let summaries = call(&mut store, json!({ "op": "listSummaries", "terms": [] }));
    let rows: Vec<(&Value, &Value)> = summaries["data"].as_array().unwrap().iter().map(|row| (&row["id"], &row["folderId"])).collect();
    assert_eq!(rows, [(&json!("B"), &json!(null)), (&json!("A"), &json!("F"))]);

    let deleted = json!({ "folders": [{ "id": "F", "name": "Work", "parentId": null, "createdAt": 1, "updatedAt": 2, "deletedAt": 2 }], "deletedFolders": [] });
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": deleted }));
    let listed = call(&mut store, json!({ "op": "listFolders" }));
    assert_eq!(listed["data"][0]["deletedAt"], 2, "a deleted folder stays, marked");
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": { "deletedFolders": ["F"] } }));
    assert_eq!(call(&mut store, json!({ "op": "listFolders" }))["data"], json!([]));
    assert_eq!(call(&mut store, json!({ "op": "readAll" }))["data"]["folders"], json!([]));
}

/// A field this side doesn't know was once ignored without a word: a search option added in TypeScript alone would
/// have changed nothing on the desktop, and a new kind of write would have been lost.
#[test]
fn a_field_the_store_does_not_know_is_refused() {
    let mut store = Store::open(":memory:").unwrap();
    let known = [
        json!({ "op": "getEntities", "ids": [] }),
        json!({ "op": "queryEntities" }),
        json!({ "op": "listEntities", "terms": [] }),
        json!({ "op": "listSummaries", "terms": ["a"], "searchIn": "title", "dates": { "by": "edited", "from": 1 }, "withText": true }),
        json!({ "op": "readAll" }),
        json!({ "op": "listFolders" }),
        json!({ "op": "commit", "expectedVersion": null, "writes": { "entities": [note("A")] } }),
    ];
    for request in known {
        assert_eq!(call(&mut store, request.clone())["ok"], true, "{request}");
        let mut more = request.clone();
        more["later"] = json!(1);
        let reply = call(&mut store, more);
        assert_eq!(reply["ok"], false, "{request}");
        assert!(reply["error"].as_str().unwrap().contains("later"), "{reply}");
    }
    let version = call(&mut store, json!({ "op": "listViews" }))["version"].clone();
    for nested in [
        json!({ "op": "listSummaries", "terms": [], "dates": { "by": "edited", "until": 1 } }),
        json!({ "op": "commit", "expectedVersion": null, "writes": { "entities": [note("B")], "tags": [] } }),
    ] {
        assert_eq!(call(&mut store, nested.clone())["ok"], false, "{nested}");
    }
    assert_eq!(call(&mut store, json!({ "op": "listViews" }))["version"], version, "nothing was written");
}

#[test]
fn list_summaries_skip_bare_links_checks_explicit_slots_in_both_paths() {
    let mut store = Store::open(":memory:").unwrap();
    let rel = |id: &str, origin: &str, title: Option<&str>, text: &str| {
        json!({
            "id": id, "kind": "relation", "title": title, "parentId": null, "content": "", "props": {},
            "linkOrigin": origin, "createdAt": 1, "updatedAt": 1, "deletedAt": null, "plainText": text,
            "deleteCause": null, "hostId": null, "linkTargets": [], "titleStamp": 0, "pinnedAt": null, "folderId": null
        })
    };
    let slot = |id: &str, rel_id: &str, target: &str, block: Option<&str>, role: &str, order: i64| {
        json!({ "id": id, "relationId": rel_id, "targetId": target, "targetBlockId": block, "roleName": role, "sortOrder": order })
    };
    let mut entities = vec![
        note("A"),
        note("B"),
        rel("inline-bare", "inline", None, ""),
        rel("explicit-bare", "explicit", None, ""),
        rel("explicit-block", "explicit", None, ""),
        rel("explicit-custom", "explicit", None, ""),
        rel("explicit-one", "explicit", None, ""),
        rel("explicit-titled", "explicit", Some("T"), ""),
    ];
    let mut roles = vec![
        slot("r1", "explicit-bare", "A", None, "source", 0),
        slot("r2", "explicit-bare", "B", None, "target", 1),
        slot("r3", "explicit-block", "A", None, "source", 0),
        slot("r4", "explicit-block", "B", Some("blk"), "target", 1),
        slot("r5", "explicit-custom", "A", None, "member", 0),
        slot("r6", "explicit-custom", "B", None, "member", 1),
        slot("r7", "explicit-one", "A", None, "source", 0),
        slot("r8", "explicit-titled", "A", None, "source", 0),
        slot("r9", "explicit-titled", "B", None, "target", 1),
    ];
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": { "entities": entities.clone(), "roles": roles.clone() } }));
    let mut ids: Vec<String> = call(&mut store, json!({ "op": "listSummaries", "terms": [], "skipBareLinks": true }))["data"]
        .as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap().to_owned()).collect();
    ids.sort();
    assert_eq!(ids, ["A", "B", "explicit-block", "explicit-custom", "explicit-one", "explicit-titled"]);

    // Exceed the 1,000-candidate threshold so the full-table scan branch runs too.
    entities.clear();
    roles.clear();
    for i in 0..1010 {
        let id = format!("bulk-{i}");
        entities.push(rel(&id, "explicit", None, ""));
        roles.push(slot(&format!("bs-{i}"), &id, "A", None, "source", 0));
        roles.push(slot(&format!("bt-{i}"), &id, "B", None, "target", 1));
    }
    call(&mut store, json!({ "op": "commit", "expectedVersion": null, "writes": { "entities": entities, "roles": roles } }));
    let mut bulk_ids: Vec<String> = call(&mut store, json!({ "op": "listSummaries", "terms": [], "skipBareLinks": true }))["data"]
        .as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap().to_owned()).collect();
    bulk_ids.sort();
    assert_eq!(bulk_ids, ["A", "B", "explicit-block", "explicit-custom", "explicit-one", "explicit-titled"]);
}
