fn main() {
    #[cfg(feature = "desktop")]
    tauri_build::build();
    #[cfg(all(target_os = "macos", feature = "desktop"))]
    {
        println!("cargo:rerun-if-changed=src/login/apple.m");
        cc::Build::new()
            .file("src/login/apple.m")
            .flag("-fobjc-arc")
            .compile("login");
        println!("cargo:rustc-link-lib=framework=ServiceManagement");
        println!("cargo:rustc-link-lib=framework=Security");
    }
}
