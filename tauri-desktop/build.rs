fn main() {
    #[cfg(feature = "desktop")]
    tauri_build::build();
    #[cfg(all(target_os = "macos", feature = "desktop"))]
    {
        println!("cargo:rerun-if-changed=src/login/apple.m");
        let mut login = cc::Build::new();
        login
            .file("src/login/apple.m")
            .flag("-fobjc-arc")
            .compile("login");

        // @available emits __isPlatformVersionAtLeast for the macOS 11 target.
        // rustc passes -nodefaultlibs, so link the compiling Clang's builtins explicitly.
        let output = login
            .get_compiler()
            .to_command()
            .arg("-print-resource-dir")
            .output()
            .expect("query Clang resource directory");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let resource = String::from_utf8(output.stdout).expect("Clang resource path");
        let runtime = std::path::Path::new(resource.trim()).join("lib/darwin");
        println!("cargo:rustc-link-search=native={}", runtime.display());
        println!("cargo:rustc-link-lib=static=clang_rt.osx");
        println!("cargo:rustc-link-lib=framework=ServiceManagement");
        println!("cargo:rustc-link-lib=framework=Security");
    }
}
