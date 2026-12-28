//! The reader: notes for AI agents, read-only (docs/architecture/agent-access.md). It runs the app's own
//! TypeScript (src/agent, bundled into dist-agent/) in QuickJS, whose one way out is a `ReadStore`.
//!
//! `axiomforge-reader <data folder>`: an MCP server on standard input and output (protocol.rs). Each tool
//! call is one read transaction, stopped after `TIME_LIMIT`. With no argument, it reads beside itself.

#![windows_subsystem = "windows"]

mod protocol;

use std::cell::{Cell, RefCell};
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::{Duration, Instant, SystemTime};

use axiomforge_store::{ACCESS_FILE, ReadStore, access_on};
use rquickjs::{Context, Function, Promise, Runtime};
use serde_json::Value;

const BUNDLE: &str = include_str!("../../../dist-agent/reader.js");
/// All the engine may hold.
const MEMORY_LIMIT: usize = 512 << 20;
/// How deep the engine may recurse, which is as deep as a note is nested. Its thread has twice as much, so
/// that going too far is an error and not the end of the program.
const STACK_LIMIT: usize = 8 << 20;
/// The longest one call may take.
const TIME_LIMIT: Duration = Duration::from_secs(2);
/// The longest request line read.
const MAX_LINE: usize = 64 << 10;
/// What an answer's text may take of a line of 100 KB, as it is written there; the rest is the envelope.
const MAX_ANSWER: usize = 98_000;
const SWITCHED_OFF: &str = "Reading by AI agents is switched off. The user can switch it on in AxiomForge, under AI agents.";
const UPDATED: &str = "AxiomForge was updated. Restart this agent to go on reading.";
const FAILED: &str = "The reader could not answer this request.";
const TOO_SLOW: &str = "This is too large to be read in time: the reader stops a call after two seconds.";

/// The store of the call being answered.
type Current = Rc<RefCell<Option<ReadStore>>>;

/// QuickJS with the bundle loaded. Thrown away after any failure.
struct Engine {
    context: Context,
    current: Current,
    deadline: Rc<Cell<Instant>>,
}

impl Engine {
    fn new(bundle: &str, deadline: Instant) -> rquickjs::Result<Engine> {
        let runtime = Runtime::new()?;
        runtime.set_memory_limit(MEMORY_LIMIT);
        runtime.set_max_stack_size(STACK_LIMIT);
        let deadline = Rc::new(Cell::new(deadline));
        let stop = deadline.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() >= stop.get())));
        let context = Context::full(&runtime)?;
        let current = Current::default();
        let store = current.clone();
        context.with(|ctx| {
            let read = move |request: String| match store.borrow().as_ref() {
                Some(store) => store.handle(&request),
                None => serde_json::json!({ "ok": false, "error": FAILED }).to_string(),
            };
            ctx.globals().set("__read", Function::new(ctx.clone(), read)?)?;
            ctx.eval::<(), _>(bundle)
        })?;
        Ok(Engine { context, current, deadline })
    }

    fn run(&self, tool: &str, request: &str, halvings: u32, last_edit: Option<&str>) -> rquickjs::Result<String> {
        self.context.with(|ctx| {
            let answer: Function = ctx.globals().get("answer")?;
            answer.call::<_, Promise>((tool, request, halvings, last_edit))?.finish::<String>()
        })
    }
}

struct Reader {
    database: PathBuf,
    image: Option<Image>,
    bundle: &'static str,
    time: Duration,
    engine: Option<Engine>,
}

impl Reader {
    fn new(database: PathBuf, bundle: &'static str, time: Duration) -> Reader {
        Reader { database, image: None, bundle, time, engine: None }
    }

    /// One tool call: the answer as JSON, or a sentence saying why there is none.
    fn call(&mut self, tool: &str, request: &str) -> Result<String, String> {
        self.call_with(tool, request, || {})
    }

    fn call_with(&mut self, tool: &str, request: &str, before_send: impl FnOnce()) -> Result<String, String> {
        let access = self.database.with_file_name(ACCESS_FILE);
        if !access_on(&access) {
            return Err(SWITCHED_OFF.into());
        }
        if self.image.as_ref().is_some_and(|image| !image.is_current()) {
            return Err(UPDATED.into());
        }
        let answer = self.read(tool, request);
        before_send();
        // Whatever the call returned, an error too: switched off means that it isn't sent.
        if !access_on(&access) {
            return Err(SWITCHED_OFF.into());
        }
        answer
    }

    fn read(&mut self, tool: &str, request: &str) -> Result<String, String> {
        let deadline = Instant::now() + self.time;
        let mut store = ReadStore::open(&self.database).map_err(|refused| refused.to_string())?;
        store.stop_at(deadline);
        let last_edit = store.last_edit();
        // Taken out, so that a failure leaves none and the next call starts a fresh one.
        let engine = match self.engine.take() {
            Some(engine) => engine,
            None => Engine::new(self.bundle, deadline).map_err(|_| FAILED)?,
        };
        engine.deadline.set(deadline);
        engine.current.replace(Some(store));
        // An answer too large to send is asked for again with half as much in it (src/agent/reader.ts).
        for halvings in 0..8 {
            let Ok(answer) = engine.run(tool, request, halvings, last_edit.as_deref()) else {
                return Err(if Instant::now() >= deadline { TOO_SLOW } else { FAILED }.into());
            };
            if Value::from(answer.as_str()).to_string().len() <= MAX_ANSWER {
                // The connection, and its read transaction, live for one call.
                engine.current.replace(None);
                self.engine = Some(engine);
                return Ok(answer);
            }
        }
        Err("This entry is too large to answer.".into())
    }
}

/// Lines in, lines out, until the input closes. Nothing else is ever written to the output.
fn serve(mut input: impl BufRead, mut output: impl Write, mut reader: Reader) {
    let mut session = protocol::Session::default();
    let mut line = Vec::new();
    loop {
        line.clear();
        // Two more than a line may hold: its ending, `\n` or `\r\n`, isn't counted.
        match (&mut input).take(MAX_LINE as u64 + 2).read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let message = line.strip_suffix(b"\n").unwrap_or(&line);
        let answer = if message.strip_suffix(b"\r").unwrap_or(message).len() > MAX_LINE {
            if !line.ends_with(b"\n") && input.skip_until(b'\n').is_err() {
                break;
            }
            Some(protocol::failure(Value::Null, -32600, "The request line is longer than 64 KB."))
        } else if line.trim_ascii().is_empty() {
            None
        } else {
            session.answer(&line, &mut reader)
        };
        if let Some(answer) = answer
            && writeln!(output, "{answer}").and_then(|()| output.flush()).is_err()
        {
            break;
        }
    }
}

struct Image {
    path: PathBuf,
    stamp: (u64, SystemTime),
}

impl Image {
    fn stamp(path: &Path) -> std::io::Result<(u64, SystemTime)> {
        let info = std::fs::metadata(path)?;
        Ok((info.len(), info.modified()?))
    }

    fn new(path: PathBuf) -> std::io::Result<Self> {
        Ok(Self { stamp: Self::stamp(&path)?, path })
    }

    fn is_current(&self) -> bool {
        Self::stamp(&self.path).is_ok_and(|stamp| stamp == self.stamp)
    }
}

fn database_path(exe: &Path, folder: Option<&Path>) -> PathBuf {
    folder.unwrap_or_else(|| exe.parent().expect("the executable has a folder")).join("axiomforge.sqlite")
}

fn main() -> std::io::Result<()> {
    let image = Image::new(std::env::current_exe()?)?;
    let folder = std::env::args_os().nth(1);
    let database = database_path(&image.path, folder.as_deref().map(Path::new));
    let serving = move || {
        let mut reader = Reader::new(database, BUNDLE, TIME_LIMIT);
        reader.image = Some(image);
        serve(std::io::stdin().lock(), std::io::stdout().lock(), reader);
    };
    let thread = std::thread::Builder::new().stack_size(2 * STACK_LIMIT).spawn(serving).expect("a thread starts");
    thread.join().expect("serving ends");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axiomforge_store::ReadError;

    fn database(name: &str) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("axiomforge-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("axiomforge.sqlite");
        drop(axiomforge_store::Store::open(path.to_str().unwrap()).unwrap());
        std::fs::write(dir.join(ACCESS_FILE), r#"{"on":true}"#).unwrap();
        (dir, path)
    }

    #[test]
    fn the_default_folder_is_beside_the_executable() {
        let exe = Path::new("home/reader/axiomforge-reader");
        assert_eq!(database_path(exe, None), Path::new("home/reader/axiomforge.sqlite"));
        assert_eq!(database_path(exe, Some(Path::new("scratch"))), Path::new("scratch/axiomforge.sqlite"));
    }

    #[test]
    fn a_replaced_reader_refuses_calls_unless_the_switch_is_off() {
        let (dir, path) = database("replaced");
        let image = dir.join("reader");
        std::fs::write(&image, b"old").unwrap();
        let mut reader = Reader::new(path, BUNDLE, TIME_LIMIT);
        reader.image = Some(Image::new(image.clone()).unwrap());
        assert!(reader.call("get_entity", r#"{"id":"x"}"#).is_ok());
        std::fs::write(&image, b"newer").unwrap();
        assert_eq!(reader.call("get_entity", r#"{"id":"x"}"#), Err(UPDATED.into()));
        std::fs::write(&image, b"new").unwrap();
        let old_time = reader.image.as_ref().unwrap().stamp.1;
        let file = std::fs::OpenOptions::new().write(true).open(&image).unwrap();
        file.set_times(std::fs::FileTimes::new().set_modified(old_time + Duration::from_secs(1))).unwrap();
        drop(file);
        assert_eq!(reader.call("get_entity", r#"{"id":"x"}"#), Err(UPDATED.into()));
        std::fs::remove_file(dir.join(ACCESS_FILE)).unwrap();
        assert_eq!(reader.call("get_entity", r#"{"id":"x"}"#), Err(SWITCHED_OFF.into()));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_switch_is_checked_before_and_after_every_call() {
        let (dir, path) = database("switch");
        let access = dir.join(ACCESS_FILE);
        let mut reader = Reader::new(dir.join("none.sqlite"), BUNDLE, TIME_LIMIT);
        // Missing, unreadable (a folder), wrong type or false: refused before even opening the database.
        std::fs::remove_file(&access).unwrap();
        assert_eq!(reader.call("get_entity", r#"{"id":"x"}"#), Err(SWITCHED_OFF.into()));
        std::fs::create_dir(&access).unwrap();
        assert_eq!(reader.call("get_entity", r#"{"id":"x"}"#), Err(SWITCHED_OFF.into()));
        std::fs::remove_dir(&access).unwrap();
        std::fs::write(&access, r#"{"on":false}"#).unwrap();
        assert_eq!(reader.call("get_entity", r#"{"id":"x"}"#), Err(SWITCHED_OFF.into()));
        // On, then switched off while a call is running: nothing that was read goes out.
        reader.database = path;
        std::fs::write(&access, r#"{"on":true}"#).unwrap();
        assert!(reader.call("get_entity", r#"{"id":"x"}"#).is_ok());
        let stopped = reader.call_with("get_entity", r#"{"id":"x"}"#, || {
            std::fs::write(&access, r#"{"on":false}"#).unwrap();
        });
        assert_eq!(stopped, Err(SWITCHED_OFF.into()));
        // A call that fails looks twice too.
        reader.database = dir.join("none.sqlite");
        std::fs::write(&access, r#"{"on":true}"#).unwrap();
        let failed = reader.call_with("get_entity", r#"{"id":"x"}"#, || {
            std::fs::write(&access, r#"{"on":false}"#).unwrap();
        });
        assert_eq!(failed, Err(SWITCHED_OFF.into()));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_bundle_runs_and_has_no_way_out_but_the_store() {
        let (dir, path) = database("reader");
        let mut reader = Reader::new(dir.join("none.sqlite"), BUNDLE, TIME_LIMIT);
        assert_eq!(reader.call("get_entity", r#"{"id":"x"}"#), Err(ReadError::Missing.to_string()));
        reader.database = path;
        assert_eq!(reader.call("get_entity", r#"{"id":"x"}"#).unwrap(), r#"{"error":"There is no note or relation with that id."}"#);
        let engine = reader.engine.as_ref().unwrap();
        let missing: String = engine.context.with(|ctx| {
            let names = "['require', 'process', 'Bun', 'fetch', 'XMLHttpRequest', 'WebSocket', 'std', 'os', 'console']";
            ctx.eval(format!("{names}.filter((name) => typeof globalThis[name] !== 'undefined').join()")).unwrap()
        });
        assert_eq!(missing, "");
        // Nor can a module be loaded.
        assert!(engine.context.with(|ctx| ctx.eval::<Promise, _>("import('std')").and_then(|p| p.finish::<rquickjs::Value>()).is_err()));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Stands in for the bundle: fails as the request says, and counts the calls this engine has had.
    const FAILING: &str = "let calls = 0; globalThis.answer = async (_tool, how) => {
        await null;
        if (how === 'loop') for (;;) {}
        // 640 MB, and no more should nothing stop it.
        if (how === 'memory') for (const held = []; held.length < 40;) held.push(new ArrayBuffer(1 << 24));
        if (how === 'crash') null.x;
        if (how === 'large') return 'x'.repeat(200_000);
        return String(++calls);
    };";

    #[test]
    fn a_call_that_fails_is_stopped_and_the_next_one_starts_afresh() {
        let (dir, path) = database("limits");
        let mut reader = Reader::new(path, FAILING, TIME_LIMIT);
        let mut call = |how: &str| reader.call("get_entity", how);
        assert_eq!([call("count"), call("count")], [Ok("1".into()), Ok("2".into())]);
        for (how, sentence) in [
            ("loop", "This is too large to be read in time: the reader stops a call after two seconds."),
            ("memory", FAILED),
            ("crash", FAILED),
        ] {
            let start = Instant::now();
            assert_eq!(call(how), Err(sentence.into()), "{how}");
            assert!(start.elapsed() < TIME_LIMIT * 2, "{how}");
            assert_eq!(call("count"), Ok("1".into()), "after {how}");
        }
        assert_eq!(call("large"), Err("This entry is too large to answer.".into()));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_query_still_running_after_the_time_limit_is_stopped() {
        let (dir, path) = database("stopped");
        const LONG: &str = "globalThis.answer = async () => __read(JSON.stringify({ op: 'getEntities', ids: 'x'.repeat(5000).split('') }));";
        let mut reader = Reader::new(path, LONG, TIME_LIMIT);
        assert!(reader.call("get_entity", "{}").unwrap().contains(r#""ok":true"#));
        reader.time = Duration::ZERO;
        assert!(reader.call("get_entity", "{}").unwrap().contains(r#""ok":false"#));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_line_too_long_is_refused_and_the_next_one_read() {
        // Padded after the message to an exact length: JSON allows trailing space.
        const PING: &str = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let line = |length: usize| format!("{PING}{}\n", " ".repeat(length - PING.len()));
        let windows = |length: usize| line(length).replace('\n', "\r\n");
        let input = line(MAX_LINE) + &line(MAX_LINE + 1) + &line(200_000) + "\n" + &line(50) + &windows(MAX_LINE) + &windows(MAX_LINE + 1) + &line(50);
        let mut output = Vec::new();
        serve(input.as_bytes(), &mut output, Reader::new("nowhere".into(), "", TIME_LIMIT));
        let answers: Vec<bool> = std::str::from_utf8(&output).unwrap().lines().map(|line| line.contains("64 KB")).collect();
        assert_eq!(answers, [false, true, true, false, false, true, false]);
    }
}
