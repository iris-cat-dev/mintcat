//! DRG Microsoft Store save hook. The save redirection and Unreal layouts are
//! adapted from Truman Kilen's MIT-licensed MINT (https://github.com/trumank/mint).
//! See LICENSES.txt for upstream attribution and distribution terms.

#[cfg(not(any(test, all(windows, target_arch = "x86_64"))))]
compile_error!("mintcat-drg-wingdk-hook requires a Windows x64 target");

#[cfg(all(windows, target_arch = "x86_64"))]
mod proxy;
#[cfg(all(windows, target_arch = "x86_64"))]
mod saves;

#[cfg(any(test, all(windows, target_arch = "x86_64")))]
mod slots;
