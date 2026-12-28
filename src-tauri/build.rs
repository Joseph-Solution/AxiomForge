fn main() {
    let target = std::env::var("TARGET").expect("Cargo sets TARGET");
    let file = if target.contains("windows") { "axiomforge-reader.exe" } else { "axiomforge-reader" };
    let manifest = std::env::var_os("CARGO_MANIFEST_DIR").expect("Cargo sets CARGO_MANIFEST_DIR");
    let reader = std::path::PathBuf::from(manifest).join("../dist-agent").join(target).join(file);
    println!("cargo:rerun-if-changed={}", reader.display());
    println!("cargo:rustc-check-cfg=cfg(embedded_reader)");
    if reader.is_file() {
        println!("cargo:rustc-cfg=embedded_reader");
        println!("cargo:rustc-env=AXIOMFORGE_READER_PATH={}", reader.display());
    }
    tauri_build::build()
}
