//! The reader: notes for AI agents, read-only (docs/architecture/agent-access.md). It runs the app's own
//! TypeScript (src/agent, bundled into dist-agent/) in QuickJS, whose one way out is a `ReadStore`.
//!
//! `axiomforge-reader <data folder>`: a request per line on standard input, an answer per line. Each
//! request is one read transaction. There is no default folder.

#![windows_subsystem = "windows"]

use std::cell::RefCell;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::rc::Rc;

use axiomforge_store::ReadStore;
use rquickjs::{Context, Function, Promise, Runtime};

const BUNDLE: &str = include_str!("../../../dist-agent/reader.js");
/// All the engine may hold.
const MEMORY_LIMIT: usize = 512 << 20;
const FAILED: &str = "The reader could not answer this request.";

/// The store of the request being answered.
type Current = Rc<RefCell<Option<ReadStore>>>;

struct Reader {
    context: Context,
    current: Current,
    database: PathBuf,
}

impl Reader {
    fn new(database: PathBuf) -> rquickjs::Result<Reader> {
        let runtime = Runtime::new()?;
        runtime.set_memory_limit(MEMORY_LIMIT);
        let context = Context::full(&runtime)?;
        let current = Current::default();
        let store = current.clone();
        context.with(|ctx| {
            let read = move |request: String| match store.borrow().as_ref() {
                Some(store) => store.handle(&request),
                None => error(FAILED),
            };
            ctx.globals().set("__read", Function::new(ctx.clone(), read)?)?;
            ctx.eval::<(), _>(BUNDLE)
        })?;
        Ok(Reader { context, current, database })
    }

    fn answer(&self, line: &str) -> String {
        let store = match ReadStore::open(&self.database) {
            Ok(store) => store,
            Err(refused) => return error(&refused.to_string()),
        };
        self.current.replace(Some(store));
        let answer = self.context.with(|ctx| {
            let answer: Function = ctx.globals().get("answer")?;
            answer.call::<_, Promise>((line,))?.finish::<String>()
        });
        // The connection, and its read transaction, live for one request.
        self.current.replace(None);
        answer.unwrap_or_else(|_| error(FAILED))
    }
}

fn error(message: &str) -> String {
    serde_json::json!({ "error": message }).to_string()
}

fn main() {
    let Some(folder) = std::env::args_os().nth(1) else {
        eprintln!("usage: axiomforge-reader <data folder>");
        std::process::exit(2);
    };
    // Without the bundle there is nothing to answer with: a build that is broken, not a request.
    let reader = Reader::new(PathBuf::from(folder).join("axiomforge.sqlite")).expect("the bundle loads");
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if writeln!(out, "{}", reader.answer(&line)).and_then(|()| out.flush()).is_err() {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axiomforge_store::ReadError;

    #[test]
    fn the_bundle_runs_and_has_no_way_out_but_the_store() {
        let dir = std::env::temp_dir().join(format!("axiomforge-reader-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("axiomforge.sqlite");
        let reader = Reader::new(path.clone()).unwrap();
        assert_eq!(reader.answer(r#"{"id":"x"}"#), error(&ReadError::Missing.to_string()));
        drop(axiomforge_store::Store::open(path.to_str().unwrap()).unwrap());
        assert_eq!(reader.answer(r#"{"id":"x"}"#), error("There is no note or relation with that id."));
        assert_eq!(reader.answer("not json"), error(FAILED));
        let missing: String = reader.context.with(|ctx| {
            let names = "['require', 'process', 'Bun', 'fetch', 'XMLHttpRequest', 'WebSocket', 'std', 'os']";
            ctx.eval(format!("{names}.filter((name) => typeof globalThis[name] !== 'undefined').join()")).unwrap()
        });
        assert_eq!(missing, "");
        // Nor can a module be loaded.
        assert!(reader.context.with(|ctx| ctx.eval::<Promise, _>("import('std')").and_then(|p| p.finish::<rquickjs::Value>()).is_err()));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
