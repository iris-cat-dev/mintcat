use std::path::{Path, PathBuf};

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Slot {
    Native,
    Custom(PathBuf),
    Invalid,
}

pub(super) fn classify(directory: &Path, name: Option<&[u16]>) -> Slot {
    let Some(name) = name else {
        return Slot::Invalid;
    };
    // Preserve the native WGS slot before any path normalization or allocation.
    if name.len() == b"Player".len()
        && name.iter().zip(b"Player").all(|(&unit, byte)| {
            u8::try_from(unit).is_ok_and(|ascii| ascii.eq_ignore_ascii_case(byte))
        })
    {
        return Slot::Native;
    }
    custom_path(directory, name).map_or(Slot::Invalid, Slot::Custom)
}

fn custom_path(directory: &Path, name: &[u16]) -> Option<PathBuf> {
    let name = String::from_utf16(name).ok()?;
    let mut parts = name.split(['/', '\\']);
    let first = parts.next().filter(|part| !part.is_empty())?;
    let mut path = directory.to_owned();
    for part in [first].into_iter().chain(parts.filter(|part| !part.is_empty())) {
        if part.ends_with(['.', ' '])
            || part.bytes().any(|byte| byte.is_ascii_control() || b"<>:\"|?*".contains(&byte))
            || is_device(part)
        {
            return None;
        }
        path.push(part);
    }
    path.as_mut_os_string().push(".sav");
    Some(path)
}

fn is_device(part: &str) -> bool {
    // A DOS device remains reserved in a subdirectory or with an extension.
    let stem = part.split('.').next().unwrap_or(part).trim_end_matches(' ');
    ["CON", "NUL", "PRN", "AUX", "CONIN$", "CONOUT$"]
        .iter()
        .any(|device| stem.eq_ignore_ascii_case(device))
        || stem.split_at_checked(3).is_some_and(|(prefix, port)| {
            (prefix.eq_ignore_ascii_case("COM") || prefix.eq_ignore_ascii_case("LPT"))
                && matches!(port, "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route(slot: &str) -> Slot {
        let name = slot.encode_utf16().collect::<Vec<_>>();
        classify(Path::new("SaveGames"), Some(&name))
    }

    #[test]
    fn preserves_native_player_and_redirects_other_slots() {
        assert_eq!(classify(Path::new("SaveGames"), None), Slot::Invalid);
        for slot in ["Player", "player", "PLAYER"] {
            assert_eq!(route(slot), Slot::Native);
        }
        for slot in ["PlayerBackup", "Mods/Player", "Player.sav"] {
            assert!(matches!(route(slot), Slot::Custom(_)), "{slot}");
        }
        assert_eq!(
            route(r"Mods\模组/config.v2"),
            Slot::Custom(Path::new("SaveGames").join("Mods").join("模组").join("config.v2.sav")),
        );
    }

    #[test]
    fn rejects_unsafe_windows_paths_and_dos_devices() {
        for name in [
            "", ".", r"..\Player", r"Mods\.\Player", r"C:\Player", r"Mods\C:Player", r"\Player",
            r"\\server\share\Player", "file:stream", "trailing.", "trailing ", "file\0name",
            "CON", "NuL.dat", "Mods/Prn/other", "AUX .txt", "CONOUT$", "Com7.ext", "Mods/LPT1", "LPT².ext",
        ] {
            assert_eq!(route(name), Slot::Invalid, "{name}");
        }
        assert!(matches!(route("Mods/NUL_safe"), Slot::Custom(_)));
    }
}
