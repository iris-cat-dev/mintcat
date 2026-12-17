use std::{
    io,
    mem::size_of,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    process::{self, Command},
};

use anyhow::{Context, Result};
use windows_sys::Win32::{
    Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE},
    System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    },
};

pub(super) fn isolate_standard_streams() {
    // The caller may be an agent waiting for EOF on a pipe. Even with the
    // daemon's stdio redirected, Windows also passes other inheritable handles.
    for handle in [
        io::stdin().as_raw_handle(),
        io::stdout().as_raw_handle(),
        io::stderr().as_raw_handle(),
    ] {
        if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
            // SAFETY: only change the inheritance flag on a borrowed standard
            // handle. Some launchers provide no usable handle for a stream.
            unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) };
        }
    }
}

pub(super) fn open_desktop_from_explorer() -> Result<bool> {
    if !parent_is_explorer() {
        return Ok(false);
    }

    let desktop = std::env::current_exe()
        .context("could not locate mintcat executable")?
        .with_file_name("mintcat-desktop-vnext.exe");
    match Command::new(&desktop).spawn() {
        Ok(_) => Ok(true),
        // A headless package has no desktop executable.
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error).with_context(|| format!("could not open {}", desktop.display())),
    }
}

fn parent_is_explorer() -> bool {
    // A CLI invocation can also have redirected streams or a private console.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return false;
    }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
    let mut entry = PROCESSENTRY32W::default();
    if !find_process(&snapshot, process::id(), &mut entry) {
        return false;
    }
    let parent = entry.th32ParentProcessID;
    find_process(&snapshot, parent, &mut entry)
        && entry
            .szExeFile
            .iter()
            .zip(b"explorer.exe\0")
            .all(|(&actual, expected)| {
                u8::try_from(actual).is_ok_and(|actual| actual.eq_ignore_ascii_case(expected))
            })
}

fn find_process(snapshot: &OwnedHandle, pid: u32, entry: &mut PROCESSENTRY32W) -> bool {
    entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
    let snapshot = snapshot.as_raw_handle();
    let mut found = unsafe { Process32FirstW(snapshot, entry) };
    while found != 0 {
        if entry.th32ProcessID == pid {
            return true;
        }
        found = unsafe { Process32NextW(snapshot, entry) };
    }
    false
}
