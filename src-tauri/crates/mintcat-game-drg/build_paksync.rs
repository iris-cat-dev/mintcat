use sha2::{Digest, Sha256};
use std::{env, fs, io::Read, path::PathBuf};

const KEYS: [&str; 4] = [
    "MINTCAT_PAKSYNC_DLL",
    "MINTCAT_PAKSYNC_SHA256",
    "MINTCAT_PAKSYNC_HELPER",
    "MINTCAT_PAKSYNC_HELPER_SHA256",
];

pub fn prepare() {
    println!("cargo:rustc-check-cfg=cfg(mintcat_paksync)");
    if !matches!(
        env::var("TARGET").as_deref(),
        Ok("x86_64-pc-windows-msvc" | "x86_64-pc-windows-gnu")
    ) {
        return;
    }
    for key in KEYS {
        println!("cargo:rerun-if-env-changed={key}");
    }
    if KEYS.iter().all(|key| env::var_os(key).is_none()) {
        return;
    }
    let [dll, dll_sha, helper, helper_sha] = KEYS.map(|key| {
        env::var(key).unwrap_or_else(|_| panic!("PakSync requires all four variables: {KEYS:?}"))
    });
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    for (source, digest, name) in [
        (dll, &dll_sha, "main.dll"),
        (helper, &helper_sha, "paksync-room.exe"),
    ] {
        const MAX_BYTES: u64 = 8 * 1024 * 1024;
        let path = PathBuf::from(source);
        assert!(
            path.is_absolute(),
            "PakSync {name} requires an absolute path"
        );
        println!("cargo:rerun-if-changed={}", path.display());
        let mut bytes = Vec::new();
        fs::File::open(path)
            .unwrap()
            .take(MAX_BYTES + 1)
            .read_to_end(&mut bytes)
            .unwrap();
        assert!(
            bytes.starts_with(b"MZ")
                && bytes.len() as u64 <= MAX_BYTES
                && format!("{:x}", Sha256::digest(&bytes)).eq_ignore_ascii_case(digest),
            "PakSync {name} does not match the reviewed SHA-256 or PE file limits"
        );
        // Embed this checked snapshot rather than re-opening the external input in rustc.
        fs::write(out.join(name), bytes).unwrap();
    }
    println!(
        "cargo:rustc-env=PAKSYNC_DLL_SHA256={}",
        dll_sha.to_ascii_lowercase()
    );
    println!(
        "cargo:rustc-env=PAKSYNC_HELPER_SHA256={}",
        helper_sha.to_ascii_lowercase()
    );
    println!("cargo:rustc-cfg=mintcat_paksync");
}
