fn main() {
    // native_rtc: the page's WebRTC comes from Rust (src/rtc.rs). Always on Linux,
    // whose webview has none; elsewhere only with --features native-rtc, for testing.
    println!("cargo::rustc-check-cfg=cfg(native_rtc)");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("linux") || std::env::var_os("CARGO_FEATURE_NATIVE_RTC").is_some() {
        println!("cargo:rustc-cfg=native_rtc");
    }
    tauri_build::build()
}
