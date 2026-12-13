#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--mcp")) {
        bgxiong_any2text::run_mcp();
    } else {
        bgxiong_any2text::run();
    }
}
