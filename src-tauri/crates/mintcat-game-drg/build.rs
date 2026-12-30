mod build_paksync;

use std::{env, path::PathBuf, process::Command};

fn main() {
    build_paksync::prepare();
    if env::var("CARGO_CFG_TARGET_OS").unwrap() != "windows"
        || env::var("CARGO_CFG_TARGET_ARCH").unwrap() != "x86_64"
    {
        return;
    }

    for input in ["Cargo.toml", "Cargo.lock", "LICENSES.txt", "src"] {
        println!("cargo:rerun-if-changed=wingdk-hook/{input}");
    }
    // A separate workspace and target directory avoid the parent Cargo build lock.
    // Pass the actual target, including when cross-building the Windows runtime.
    let target = env::var("TARGET").unwrap();
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("hook");
    let status = Command::new(env::var_os("CARGO").unwrap())
        .current_dir("wingdk-hook")
        .args([
            "build",
            "--locked",
            "--release",
            "--target",
            &target,
            "--target-dir",
        ])
        .arg(&out)
        .status()
        .expect("failed to start the WinGDK hook build");
    assert!(status.success(), "WinGDK hook build failed: {status}");
    let dll = out.join(target).join("release/d3d9.dll");
    println!("cargo:rustc-env=MINTCAT_WINGDK_HOOK={}", dll.display());
}
