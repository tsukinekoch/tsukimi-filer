fn main() {
    // The release workflow sets this; see src/update.rs.
    println!("cargo:rerun-if-env-changed=TSUKIMI_RELEASE");
    tauri_build::build()
}
