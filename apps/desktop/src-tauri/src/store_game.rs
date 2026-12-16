#[cfg(any(windows, test))]
const DRG_PACKAGE_FAMILY: &str = "CoffeeStainStudios.DeepRockGalactic_496a1srhmar9w";

#[tauri::command]
pub async fn launch_drg_microsoft_store() -> Result<(), String> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(launch_registered_drg)
            .await
            .map_err(|error| error.to_string())?
    }
    #[cfg(not(windows))]
    {
        Err("The Microsoft Store edition can only be launched on Windows".to_owned())
    }
}

#[cfg(windows)]
fn launch_registered_drg() -> Result<(), String> {
    use windows::ApplicationModel::Core::AppListEntry;
    use windows::core::HSTRING;
    use windows::Management::Deployment::{PackageManager, PackageTypes};
    use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};

    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            // This worker owns one successful RoInitialize call.
            unsafe { RoUninitialize() };
        }
    }
    let windows_error =
        |error: windows::core::Error| format!("Windows Store launch failed: {error}");
    unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(windows_error)?;
    let _apartment = Apartment;

    // An empty SID scopes the WinRT query to the current user. Only the registered
    // main package can supply an app-list entry; no install paths or IDs enter IPC.
    let packages = PackageManager::new()
        .and_then(|manager| {
            manager.FindPackagesByUserSecurityIdPackageFamilyNameWithPackageTypes(
                &HSTRING::new(),
                &HSTRING::from(DRG_PACKAGE_FAMILY),
                PackageTypes::Main,
            )
        })
        .and_then(|packages| packages.First())
        .map_err(windows_error)?;
    let mut selected: Option<(HSTRING, AppListEntry)> = None;
    let mut has_package = packages.HasCurrent().map_err(windows_error)?;
    while has_package {
        let entries = packages
            .Current()
            .and_then(|package| package.GetAppListEntriesAsync())
            .and_then(|operation| operation.get())
            .map_err(windows_error)?;
        for index in 0..entries.Size().map_err(windows_error)? {
            let entry = entries.GetAt(index).map_err(windows_error)?;
            let id = entry.AppUserModelId().map_err(windows_error)?;
            let previous = selected.as_ref().map(|(id, _)| &**id);
            if should_select_drg_app(previous, &id).map_err(str::to_owned)? {
                selected = Some((id, entry));
            }
        }
        has_package = packages.MoveNext().map_err(windows_error)?;
    }
    let (_, entry) = selected.ok_or_else(|| {
        "No Deep Rock Galactic Store app is registered for the current user".to_owned()
    })?;
    let launched = entry
        .LaunchAsync()
        .and_then(|operation| operation.get())
        .map_err(windows_error)?;
    if launched {
        Ok(())
    } else {
        Err("Windows refused to launch the registered Deep Rock Galactic app".to_owned())
    }
}

#[cfg(any(windows, test))]
fn should_select_drg_app(selected: Option<&[u16]>, registered: &[u16]) -> Result<bool, &'static str> {
    // AUMIDs are <package family>!<manifest app ID>. Use the registered ID,
    // not a guessed suffix or an arbitrary choice between distinct entries.
    let Some(app_id) = drg_app_id(registered) else {
        return Ok(false);
    };
    match selected.and_then(drg_app_id) {
        Some(previous) if previous == app_id => Ok(false),
        Some(_) => Err("Multiple Deep Rock Galactic Store app entries are registered"),
        None => Ok(true),
    }
}

#[cfg(any(windows, test))]
fn drg_app_id(aumid: &[u16]) -> Option<&[u16]> {
    let (family, suffix) = aumid.split_at_checked(DRG_PACKAGE_FAMILY.len())?;
    let separator = u16::from(b'!');
    let app_id = suffix.strip_prefix(&[separator])?;
    if app_id.is_empty()
        || app_id.contains(&separator)
        || !family.iter().zip(DRG_PACKAGE_FAMILY.bytes()).all(|(&a, b)| {
            u8::try_from(a).is_ok_and(|byte| byte.eq_ignore_ascii_case(&b))
        })
    {
        return None;
    }
    Some(app_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_an_actual_registered_app_id_from_the_exact_family() {
        let game: Vec<_> = format!("{DRG_PACKAGE_FAMILY}!GameEntry").encode_utf16().collect();
        let spoofed: Vec<_> = format!("{DRG_PACKAGE_FAMILY}.Other!GameEntry")
            .encode_utf16()
            .collect();
        let duplicate: Vec<_> = format!("{}!GameEntry", DRG_PACKAGE_FAMILY.to_ascii_lowercase())
            .encode_utf16()
            .collect();
        assert_eq!(should_select_drg_app(None, &game), Ok(true));
        assert_eq!(should_select_drg_app(None, &spoofed), Ok(false));
        assert_eq!(should_select_drg_app(Some(&game), &duplicate), Ok(false));
    }

    #[test]
    fn refuses_to_guess_between_distinct_entries() {
        let game: Vec<_> = format!("{DRG_PACKAGE_FAMILY}!GameEntry").encode_utf16().collect();
        let other: Vec<_> = format!("{DRG_PACKAGE_FAMILY}!AnotherEntry")
            .encode_utf16()
            .collect();
        assert!(should_select_drg_app(Some(&game), &other).is_err());
    }
}
