use std::{ffi::c_void, mem, panic::catch_unwind, ptr, sync::LazyLock};

use windows_sys::{
    Win32::{
        Foundation::{CloseHandle, HMODULE, MAX_PATH, TRUE},
        System::{
            Diagnostics::Debug::OutputDebugStringW,
            LibraryLoader::{GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW},
            SystemInformation::GetSystemDirectoryW,
            SystemServices::DLL_PROCESS_ATTACH,
            Threading::CreateThread,
        },
    },
    core::BOOL,
};

type BeginEvent = unsafe extern "system" fn(u32, *const u16) -> i32;
type EndEvent = unsafe extern "system" fn() -> i32;

static D3D9: LazyLock<Option<(BeginEvent, EndEvent)>> = LazyLock::new(load_d3d9);

fn load_d3d9() -> Option<(BeginEvent, EndEvent)> {
    const SUFFIX: &str = "\\d3d9.dll\0";
    let mut path = [0u16; MAX_PATH as usize + SUFFIX.len()];
    let size = (path.len() - SUFFIX.len()) as u32;
    let len = unsafe { GetSystemDirectoryW(path.as_mut_ptr(), size) };
    if len == 0 || len >= size {
        return None;
    }
    for (unit, byte) in path[len as usize..].iter_mut().zip(SUFFIX.bytes()) {
        *unit = u16::from(byte);
    }
    // An absolute System32 path does not resolve back to this game-local DLL.
    // Keep the real module loaded for the life of the forwarded function pointers.
    let dll = unsafe { LoadLibraryExW(path.as_ptr(), ptr::null_mut(), LOAD_LIBRARY_SEARCH_SYSTEM32) };
    if dll.is_null() {
        return None;
    }
    unsafe {
        let begin = GetProcAddress(dll, c"D3DPERF_BeginEvent".as_ptr().cast())?;
        let end = GetProcAddress(dll, c"D3DPERF_EndEvent".as_ptr().cast())?;
        Some((
            mem::transmute::<unsafe extern "system" fn() -> isize, BeginEvent>(begin),
            mem::transmute::<unsafe extern "system" fn() -> isize, EndEvent>(end),
        ))
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "system" fn D3DPERF_BeginEvent(color: u32, name: *const u16) -> i32 {
    D3D9.map_or(-1, |(begin, _)| unsafe { begin(color, name) })
}

#[unsafe(no_mangle)]
pub unsafe extern "system" fn D3DPERF_EndEvent() -> i32 {
    D3D9.map_or(-1, |(_, end)| unsafe { end() })
}

#[unsafe(no_mangle)]
pub unsafe extern "system" fn DllMain(_dll: HMODULE, reason: u32, _reserved: *mut c_void) -> BOOL {
    if reason == DLL_PROCESS_ATTACH {
        // DRG imports the DLL for the life of the process. Never wait here or
        // scan, open files, or patch the game while the loader lock is held.
        let thread = unsafe {
            CreateThread(
                ptr::null(),
                0,
                Some(bootstrap),
                ptr::null(),
                0,
                ptr::null_mut(),
            )
        };
        if !thread.is_null() {
            unsafe { CloseHandle(thread) };
        }
    }
    TRUE
}

unsafe extern "system" fn bootstrap(_parameter: *mut c_void) -> u32 {
    match catch_unwind(crate::saves::install) {
        Ok(Ok(true)) => diagnostic("Save redirection active"),
        Ok(Ok(false)) => (), // Not the WinGDK game executable.
        Ok(Err(err)) => diagnostic(&format!("Save redirection disabled: {err:#}")),
        Err(_) => diagnostic("Save redirection disabled: initialization panicked"),
    }
    0
}

pub(super) fn diagnostic(message: &str) {
    let text: Vec<_> = "[MintCat DRG WinGDK] "
        .encode_utf16()
        .chain(message.encode_utf16())
        .chain([10, 0])
        .collect();
    unsafe { OutputDebugStringW(text.as_ptr()) };
}
