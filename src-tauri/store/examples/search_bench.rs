//! How long search, saving and migrating take as the database grows, per length of the search term.
//! Results: docs/architecture/data-model.md (Search index).
//!
//!   cargo run --release -p axiomforge-store --example search_bench -- 10000 50000 100000
//!
//! It speaks the store's JSON protocol only, so the same file runs against an older build.

use axiomforge_store::Store;
use serde_json::{Value, json};
use std::time::Instant;

/// Deterministic (xorshift), so every run searches the same notes.
struct Rng(u64);
impl Rng {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }
}

const WORDS: &[&str] = &[
    "项目", "学习", "工作", "投资", "管理", "会议", "计划", "系统", "设计", "开发", "测试", "数据", "分析", "报告", "用户", "需求",
    "产品", "市场", "研究", "方法", "结果", "问题", "解决", "方案", "时间", "团队", "技术", "支持", "服务", "客户", "note", "graph",
    "database", "relation", "editor", "whiteboard", "meeting", "draft",
];

/// About 300 characters: words, and single characters picked from 3,000, so most pairs are rare.
fn body(rng: &mut Rng) -> String {
    let mut text = String::new();
    for i in 0..120 {
        if rng.below(3) == 0 {
            text.push_str(WORDS[rng.below(WORDS.len())]);
        } else {
            for _ in 0..2 {
                text.push(char::from_u32(0x4e00 + rng.below(3000) as u32).unwrap());
            }
        }
        if i % 12 == 11 {
            text.push(if i % 24 == 23 { '\n' } else { ' ' });
        }
    }
    text
}

fn note(id: usize, text: &str) -> Value {
    json!({
        "id": format!("note-{id:07}"), "kind": "note", "title": format!("笔记 {id}"), "parentId": null,
        "content": "", "props": {}, "linkOrigin": null, "createdAt": id, "updatedAt": id, "deletedAt": null,
        "plainText": text, "deleteCause": null, "hostId": null, "linkTargets": [],
    })
}

fn ask(store: &mut Store, request: &Value) -> Value {
    let reply: Value = serde_json::from_str(&store.handle(&request.to_string())).unwrap();
    assert_eq!(reply["ok"], true, "{reply}");
    reply["data"].clone()
}

fn commit(store: &mut Store, entities: Vec<Value>) {
    ask(store, &json!({ "op": "commit", "expectedVersion": null, "writes": { "entities": entities } }));
}

fn median(mut times: Vec<f64>) -> f64 {
    times.sort_by(|a, b| a.total_cmp(b));
    times[times.len() / 2]
}

fn time(mut run: impl FnMut()) -> f64 {
    let start = Instant::now();
    run();
    start.elapsed().as_secs_f64() * 1000.0
}

fn main() {
    let sizes: Vec<usize> = std::env::args().skip(1).map(|arg| arg.parse().expect("a number of notes")).collect();
    for size in if sizes.is_empty() { vec![10_000] } else { sizes } {
        let path = std::env::temp_dir().join(format!("axiomforge-search-bench-{}-{size}.sqlite", std::process::id()));
        let file = path.to_str().unwrap().to_string();
        let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
        let mut store = Store::open(&file).unwrap();
        let filled = time(|| {
            for start in (0..size).step_by(1000) {
                let rows = (start..size.min(start + 1000))
                    .map(|id| {
                        let mut text = body(&mut rng);
                        if id == size / 2 {
                            text.push_str(" 龘靐知识库"); // characters outside body()'s 3,000, in one note
                        }
                        note(id, &text)
                    })
                    .collect();
                commit(&mut store, rows);
            }
        });
        store.checkpoint().unwrap();
        println!("\n{size} notes: filled in {:.1} s, file {:.1} MB", filled / 1000.0, std::fs::metadata(&path).unwrap().len() as f64 / 1e6);
        for term in ["龘", "龘靐", "龘靐知", "项", "项目", "项目项", "a", "no", "note", "龘 note", "项目 学习", "zz"] {
            let request = json!({ "op": "listSummaries", "terms": term.split(' ').collect::<Vec<_>>(), "skipBareLinks": true });
            let found = ask(&mut store, &request).as_array().unwrap().len();
            let ms = median((0..15).map(|_| time(|| drop(store.handle(&request.to_string())))).collect());
            println!("  search {term:<8} {found:>7} found {ms:>9.2} ms");
        }
        let mut saves = Vec::new();
        for i in 0..50 {
            let row = note(i * (size / 50), &body(&mut rng));
            saves.push(time(|| commit(&mut store, vec![row.clone()])));
        }
        println!("  save one note                  {:>9.2} ms", median(saves));
        drop(store);
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{file}{suffix}"));
        }
    }
}
