//! C ABI over `Store::handle`, so `bun test` can run the shared store contract on this crate
//! through `bun:ffi` (tests/rustStore.ts). The Tauri app calls `Store` directly instead.

use std::ffi::{CStr, CString, c_char};

use crate::Store;

/// Open the database at `path` (UTF-8). Returns null if it can't be opened or migrated.
///
/// # Safety
/// `path` must be a valid, NUL-terminated string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn axiomforge_store_open(path: *const c_char) -> *mut Store {
    if path.is_null() {
        return std::ptr::null_mut();
    }
    let Ok(path) = (unsafe { CStr::from_ptr(path) }).to_str() else {
        return std::ptr::null_mut();
    };
    match Store::open(path) {
        Ok(store) => Box::into_raw(Box::new(store)),
        Err(_) => std::ptr::null_mut(),
    }
}

/// Handle one JSON request. The returned string must be released with `axiomforge_string_free`.
///
/// # Safety
/// `store` must come from `axiomforge_store_open` and not be closed; `request` must be a valid,
/// NUL-terminated string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn axiomforge_store_call(store: *mut Store, request: *const c_char) -> *mut c_char {
    let response = if store.is_null() || request.is_null() {
        r#"{"ok":false,"error":"store is closed"}"#.to_string()
    } else {
        match (unsafe { CStr::from_ptr(request) }).to_str() {
            Ok(request) => (unsafe { &mut *store }).handle(request),
            Err(_) => r#"{"ok":false,"error":"request is not UTF-8"}"#.to_string(),
        }
    };
    CString::new(response).map_or(std::ptr::null_mut(), CString::into_raw)
}

/// # Safety
/// `value` must come from `axiomforge_store_call`, and be freed once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn axiomforge_string_free(value: *mut c_char) {
    if !value.is_null() {
        drop(unsafe { CString::from_raw(value) });
    }
}

/// # Safety
/// `store` must come from `axiomforge_store_open`, and be closed once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn axiomforge_store_close(store: *mut Store) {
    if !store.is_null() {
        drop(unsafe { Box::from_raw(store) });
    }
}
