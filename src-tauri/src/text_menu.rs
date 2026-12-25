//! The menu WebView2 shows on a right-click in text, without what makes no sense in this app: **Writing
//! direction**, **Print** and **Import passwords** (docs/architecture/desktop-shell.md, Right-click; decision #125).

use webview2_com::ContextMenuRequestedEventHandler;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SUBMENU,
    ICoreWebView2_11, ICoreWebView2ContextMenuItemCollection, ICoreWebView2ContextMenuRequestedEventArgs, ICoreWebView2Controller,
};
use webview2_com::take_pwstr;
use windows_core::{Interface, PWSTR, Result};

/// With this set (by `bun run e2e`), the items left are appended to that file, one menu a line, and no menu
/// opens: it is a window of its own, which a test can neither read nor close.
const MENU_LOG_ENV: &str = "AXIOMFORGE_MENU_LOG";

/// Chromium's commands for **Left to right** and **Right to left** (`IDC_WRITING_DIRECTION_LTR` and `_RTL`). They
/// tell their submenu apart: WebView2 names it only "other", and its label is in the language of Windows. Should
/// they ever change, the submenu is back, and D04 fails.
const WRITING_DIRECTION: [i32; 2] = [41122, 41123];

/// Edge's command for **Import passwords**, which has no name of its own either. In a title and in the search box.
const IMPORT_PASSWORDS: i32 = 52999;

/// WebView2's name for **Print**. On selected text; the shell turns Ctrl+P off too (main.rs).
const PRINT: &str = "print";

#[derive(Debug, Clone, PartialEq)]
enum Item {
    Separator,
    Command { name: String, id: i32 },
    Submenu { name: String, items: Vec<Item> },
}

/// Calls `trim` for each menu WebView2 is about to show. The app's own menus never get here: the page keeps their event.
pub fn install(controller: &ICoreWebView2Controller) -> Result<()> {
    let handler = ContextMenuRequestedEventHandler::create(Box::new(|_, args| args.map_or(Ok(()), |args| trim(&args))));
    unsafe {
        let webview: ICoreWebView2_11 = controller.CoreWebView2()?.cast()?;
        webview.add_ContextMenuRequested(&handler, &mut 0)
    }
}

fn trim(args: &ICoreWebView2ContextMenuRequestedEventArgs) -> Result<()> {
    unsafe {
        let menu = args.MenuItems()?;
        for index in unwanted(&read(&menu)?).into_iter().rev() {
            menu.RemoveValueAtIndex(index as u32)?;
        }
        if let Some(log) = std::env::var_os(MENU_LOG_ENV) {
            use std::io::Write;
            let line = describe(&read(&menu)?);
            let written = std::fs::OpenOptions::new().create(true).append(true).open(log).and_then(|mut file| writeln!(file, "{line}"));
            if let Err(error) = written {
                eprintln!("[AxiomForge] could not log a menu: {error}");
            }
            args.SetHandled(true)?;
        }
    }
    Ok(())
}

fn is_unwanted(item: &Item) -> bool {
    let holds = |items: &[Item], wanted: i32| items.iter().any(|item| matches!(item, Item::Command { id, .. } if *id == wanted));
    match item {
        Item::Separator => false,
        Item::Command { name, id } => name == PRINT || *id == IMPORT_PASSWORDS,
        Item::Submenu { items, .. } => WRITING_DIRECTION.iter().all(|wanted| holds(items, *wanted)),
    }
}

/// Where the items to take out are, in order: the unwanted ones, and the separators that would then be first, last,
/// or next to another.
fn unwanted(items: &[Item]) -> Vec<usize> {
    if !items.iter().any(is_unwanted) {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut separator = None; // one kept only once an item follows it
    let mut any = false;
    for (index, item) in items.iter().enumerate() {
        if is_unwanted(item) {
            out.push(index);
        } else if *item != Item::Separator {
            any = true;
            separator = None;
        } else if !any || separator.is_some() {
            out.push(index);
        } else {
            separator = Some(index);
        }
    }
    out.extend(separator);
    out.sort_unstable();
    out
}

fn read(menu: &ICoreWebView2ContextMenuItemCollection) -> Result<Vec<Item>> {
    unsafe {
        let mut count = 0;
        menu.Count(&mut count)?;
        (0..count)
            .map(|index| {
                let item = menu.GetValueAtIndex(index)?;
                let mut kind = COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND::default();
                item.Kind(&mut kind)?;
                if kind == COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR {
                    return Ok(Item::Separator);
                }
                let mut name = PWSTR::null();
                item.Name(&mut name)?;
                let name = take_pwstr(name);
                if kind == COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SUBMENU {
                    return Ok(Item::Submenu { name, items: read(&item.Children()?)? });
                }
                let mut id = 0;
                item.CommandId(&mut id)?;
                Ok(Item::Command { name, id })
            })
            .collect()
    }
}

/// `cut:50151 - other(other:41122 other:41123)`: what the log holds, and D04 reads.
fn describe(items: &[Item]) -> String {
    let one = |item: &Item| match item {
        Item::Separator => "-".to_owned(),
        Item::Command { name, id } => format!("{name}:{id}"),
        Item::Submenu { name, items } => format!("{name}({})", describe(items)),
    };
    items.iter().map(one).collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn command(name: &str, id: i32) -> Item {
        Item::Command { name: name.to_owned(), id }
    }

    fn submenu(ids: &[i32]) -> Item {
        Item::Submenu { name: "other".to_owned(), items: ids.iter().map(|id| command("other", *id)).collect() }
    }

    /// The menu left, as D04 reads it.
    fn left(items: &[Item]) -> String {
        let out = unwanted(items);
        describe(&items.iter().enumerate().filter(|(index, _)| !out.contains(index)).map(|(_, item)| item.clone()).collect::<Vec<_>>())
    }

    #[test]
    fn writing_direction_goes_with_the_separator_it_leaves() {
        let (cut, more, direction) = (command("cut", 1), submenu(&[2]), submenu(&[57311, 41122, 41123]));
        let line = Item::Separator;
        let around = [cut.clone(), line.clone(), direction.clone(), line.clone(), more.clone()];
        assert_eq!(left(&around), "cut:1 - other(other:2)");
        // Beside another item, with nothing after it, with nothing before it, and alone.
        assert_eq!(left(&[cut.clone(), line.clone(), command("find", 3), direction.clone(), line.clone(), more]), "cut:1 - find:3 - other(other:2)");
        assert_eq!(left(&[cut.clone(), line.clone(), direction.clone()]), "cut:1");
        assert_eq!(left(&[direction.clone(), line, cut]), "cut:1");
        assert_eq!(left(&[direction]), "");
    }

    /// The menus WebView2 gave on 2026-12-22, as D04 logged them before anything was taken out.
    #[test]
    fn print_and_import_passwords_go_too() {
        let (emoji, undo, cut, more) = (command("emoji", 50220), command("undo", 50154), command("cut", 50151), submenu(&[50221]));
        let direction = submenu(&[57311, 41122, 41123]);
        let line = Item::Separator;
        let title = [emoji.clone(), line.clone(), command("other", 52999), line.clone(), undo, line.clone(), cut.clone(), line.clone(), direction.clone(), line.clone(), more.clone()];
        assert_eq!(left(&title), "emoji:50220 - undo:50154 - cut:50151 - other(other:50221)");
        let selected = [emoji, line.clone(), cut, line.clone(), command("print", 35003), direction, line, more];
        assert_eq!(left(&selected), "emoji:50220 - cut:50151 - other(other:50221)");
    }

    #[test]
    fn a_menu_without_them_is_left_as_it_is() {
        let items = [Item::Separator, command("cut", 1), Item::Separator, Item::Separator, submenu(&[41122]), Item::Separator];
        assert_eq!(unwanted(&items), Vec::<usize>::new());
    }
}
