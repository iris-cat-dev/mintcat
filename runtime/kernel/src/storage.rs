use serde_json::{json, Value};
use std::{io, path::Path};

/// Render a volume identifier, never a user's directory or UNC share name.
pub fn volume_for_path(path: &Path) -> Option<String> {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let Component::Prefix(prefix) = path.components().next()? else {
            return None;
        };
        match prefix.kind() {
            Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => {
                Some(format!("{}:", drive.to_ascii_uppercase() as char))
            }
            _ => None,
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        path.ancestors()
            .find_map(|p| p.metadata().ok())
            .map(|m| format!("dev:{}", m.dev()))
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = path;
        None
    }
}

/// Managed cleanup and resume may only mutate plain files that have a single name.
/// `metadata` must be from symlink_metadata, not a followed link.
pub fn is_private_file(path: &Path, metadata: &std::fs::Metadata) -> io::Result<bool> {
    if !metadata.is_file() {
        return Ok(false);
    }
    #[cfg(windows)]
    {
        use std::os::windows::{
            fs::{MetadataExt, OpenOptionsExt},
            io::AsRawHandle,
        };
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT,
            FILE_FLAG_OPEN_REPARSE_POINT,
        };
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Ok(false);
        }
        let file = std::fs::File::options()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: file owns the live handle and info is an initialized, writable buffer.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(info.nNumberOfLinks == 1 && info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0)
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let _ = path;
        Ok(metadata.nlink() == 1)
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = path;
        Ok(false)
    }
}

#[cfg(windows)]
fn volume(path: &Path) -> Option<[u16; 50]> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        GetVolumeNameForVolumeMountPointW, GetVolumePathNameW,
    };
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut mount = [0u16; 1024];
    let mut name = [0u16; 50];
    // SAFETY: Input is NUL terminated; both writable buffers have the supplied capacities.
    unsafe {
        if GetVolumePathNameW(wide.as_ptr(), mount.as_mut_ptr(), mount.len() as u32) == 0
            || GetVolumeNameForVolumeMountPointW(
                mount.as_ptr(),
                name.as_mut_ptr(),
                name.len() as u32,
            ) == 0
        {
            return None;
        }
    }
    Some(name)
}

pub fn physical_volume(path: &Path) -> Option<String> {
    #[cfg(windows)]
    {
        let name = volume(path)?;
        String::from_utf16(&name[..name.iter().position(|&c| c == 0)?]).ok()
    }
    #[cfg(not(windows))]
    {
        volume_for_path(path)
    }
}

/// The Windows desktop must not silently fall back to C: or the Windows volume.
/// Compare actual volume identities as well as drive letters (mounts and junctions).
pub fn is_system_volume(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::sync::LazyLock;
        static WINDOWS: LazyLock<Option<[u16; 50]>> =
            LazyLock::new(|| volume(Path::new(&std::env::var_os("SystemRoot")?)));
        static C: LazyLock<Option<[u16; 50]>> = LazyLock::new(|| volume(Path::new(r"C:\")));
        let Some(name) = volume(path) else {
            return true;
        };
        WINDOWS.is_none() || WINDOWS.as_ref() == Some(&name) || C.as_ref() == Some(&name)
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

pub fn filesystem_details(stage: &str, path: Option<&Path>, source: &io::Error) -> Value {
    use io::ErrorKind;
    let reason = match source.raw_os_error() {
        #[cfg(windows)]
        Some(39 | 112) => "insufficient_space",
        #[cfg(windows)]
        Some(1295) => "quota_exceeded",
        #[cfg(windows)]
        Some(32 | 33) => "file_busy",
        #[cfg(windows)]
        Some(19) => "read_only",
        #[cfg(unix)]
        Some(libc::ENOSPC) => "insufficient_space",
        #[cfg(unix)]
        Some(libc::EDQUOT) => "quota_exceeded",
        #[cfg(unix)]
        Some(libc::EBUSY | libc::ETXTBSY) => "file_busy",
        #[cfg(unix)]
        Some(libc::EROFS) => "read_only",
        _ if source.kind() == ErrorKind::NotFound => "path_not_found",
        _ if source.kind() == ErrorKind::PermissionDenied => "permission_denied",
        _ => "io_error",
    };
    let mut details = json!({"stage": stage, "reason": reason});
    if let Some(volume) = path.and_then(volume_for_path) {
        details["volume"] = Value::String(volume);
    }
    if let Some(code) = source.raw_os_error() {
        details["osError"] = code.into();
    }
    details
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_disk_does_not_disclose_a_path_or_invent_a_drive() {
        #[cfg(windows)]
        let code = 112;
        #[cfg(unix)]
        let code = libc::ENOSPC;
        let details = filesystem_details("backup", None, &io::Error::from_raw_os_error(code));
        assert_eq!(
            details,
            json!({"stage":"backup", "reason":"insufficient_space", "osError":code})
        );
    }

    #[cfg(windows)]
    #[test]
    fn verbatim_paths_report_only_the_drive_and_the_system_disk_is_protected() {
        let details = filesystem_details(
            "pack",
            Some(Path::new(r"\\?\D:\private\mod.pak")),
            &io::Error::from_raw_os_error(32),
        );
        assert_eq!(
            details,
            json!({"stage":"pack", "reason":"file_busy", "volume":"D:", "osError":32})
        );
        assert!(is_system_volume(Path::new(
            &std::env::var_os("SystemRoot").unwrap()
        )));
    }
}
