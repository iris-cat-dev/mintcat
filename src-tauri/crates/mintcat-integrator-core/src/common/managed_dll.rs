use anyhow::{ensure, Context, Result};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, Write};
use std::path::Path;

fn digest(path: &Path) -> Result<[u8; 32]> {
    let mut hash = Sha256::new();
    io::copy(&mut fs::File::open(path)?, &mut hash)?;
    Ok(hash.finalize().into())
}

pub fn has_receipt(path: &Path) -> bool {
    let marker = path.with_extension("dll.mintcat.sha256");
    marker.is_file() && !marker.is_symlink()
}

// The installer runs uninstall before every install, even in a clean game. A
// proxy filename alone is never evidence that we put that DLL there.
pub fn installed(path: &Path) -> Result<bool> {
    let marker = path.with_extension("dll.mintcat.sha256");
    if !has_receipt(path) || !path.is_file() || path.is_symlink() {
        return Ok(false);
    }
    Ok(fs::read(marker)? == digest(path)?)
}

pub fn install(path: &Path, bytes: &[u8]) -> Result<()> {
    ensure!(!bytes.is_empty(), "Empty DLL: {path:?}");
    let marker = path.with_extension("dll.mintcat.sha256");
    ensure!(!path.is_symlink() && !marker.is_symlink(), "Refusing to replace symlink: {path:?}");
    let expected: [u8; 32] = Sha256::digest(bytes).into();
    if path.try_exists()? {
        // A 0.5.5 installation has no receipt. Adopt only a byte-identical DLL.
        let current = digest(path)?;
        if current == expected {
            fs::write(marker, expected)?;
            return Ok(());
        }
        ensure!(marker.is_file() && fs::read(&marker)? == current,
            "A different DLL already exists at {path:?}. Move it out of the game directory before installing.");
        fs::remove_file(path)?;
    }
    let mut file = fs::File::create_new(path).with_context(|| format!("Cannot create DLL: {path:?}"))?;
    if let Err(error) = file.write_all(bytes).and_then(|_| fs::write(marker, expected)) {
        drop(file);
        fs::remove_file(path)?;
        return Err(error.into());
    }
    Ok(())
}

pub fn uninstall(path: &Path) -> Result<()> {
    if installed(path)? {
        fs::remove_file(path).with_context(|| format!("Failed to remove DLL: {path:?}"))?;
    }
    let marker = path.with_extension("dll.mintcat.sha256");
    if marker.is_file() && !marker.is_symlink() {
        fs::remove_file(marker)?;
    }
    Ok(())
}
