use std::{
    env,
    ffi::c_void,
    fs,
    io::Write as _,
    mem::{self, transmute},
    path::{Path, PathBuf},
    ptr,
    sync::{
        OnceLock,
        atomic::{AtomicBool, Ordering},
    },
};

use anyhow::{Context, Result, ensure};
use minhook::MinHook;
use patternsleuth::{
    process::internal::read_image,
    resolvers::{
        impl_try_collector,
        unreal::{
            gmalloc::GMalloc,
            save_game::{
                UGameplayStaticsDoesSaveGameExist, UGameplayStaticsLoadGameFromMemory,
                UGameplayStaticsLoadGameFromSlot, UGameplayStaticsSaveGameToMemory,
                UGameplayStaticsSaveGameToSlot,
            },
        },
    },
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;

use crate::slots::{Slot, classify};

impl_try_collector! {
    #[derive(Debug, PartialEq)]
    pub struct SaveResolution {
        pub save: UGameplayStaticsSaveGameToSlot,
        pub load: UGameplayStaticsLoadGameFromSlot,
        pub exists: UGameplayStaticsDoesSaveGameExist,
        pub save_memory: UGameplayStaticsSaveGameToMemory,
        pub load_memory: UGameplayStaticsLoadGameFromMemory,
        pub gmalloc: GMalloc,
    }
}

type SaveSlot = unsafe extern "system" fn(*const SaveGame, *const FString, i32) -> bool;
type LoadSlot = unsafe extern "system" fn(*const FString, i32) -> *const SaveGame;
type Exists = unsafe extern "system" fn(*const FString, i32) -> bool;
type SaveMemory = unsafe extern "system" fn(*const SaveGame, *mut Array<u8>) -> bool;
type LoadMemory = unsafe extern "system" fn(*const Array<u8>) -> *const SaveGame;

#[repr(C)]
struct SaveGame {
    _opaque: [u8; 0],
}

type FString = Array<u16>;

// MINT's UE x64 TArray/FString layouts, specialized to UTF-16 and byte arrays.
#[repr(C)]
struct Array<T> {
    data: *mut T,
    len: i32,
    capacity: i32,
}

impl<T> Array<T> {
    unsafe fn view(&self) -> Option<&[T]> {
        if self.len < 0 || self.capacity < self.len {
            None
        } else if self.len == 0 {
            Some(&[])
        } else if self.data.is_null() {
            None
        } else {
            Some(unsafe { std::slice::from_raw_parts(self.data, self.len as usize) })
        }
    }
}

impl FString {
    unsafe fn slot_name(&self) -> Option<&[u16]> {
        let units = unsafe { self.view()? };
        let name = units.strip_suffix(&[0])?;
        (!name.is_empty() && !name.contains(&0)).then_some(name)
    }
}

#[repr(C)]
struct FMalloc {
    vtable: *const FMallocVTable,
}

#[repr(C)]
struct FMallocVTable {
    // MSVC destructor, Exec, Malloc, TryMalloc, Realloc, TryRealloc.
    _before_free: [*const (); 6],
    free: unsafe extern "system" fn(*const FMalloc, *mut c_void),
}

struct SerializedSave {
    array: Array<u8>,
    allocator: *const FMalloc,
}

impl Drop for SerializedSave {
    fn drop(&mut self) {
        if !self.array.data.is_null() {
            // The serializer allocates with UE's allocator, not Rust's.
            unsafe { ((*(*self.allocator).vtable).free)(self.allocator, self.array.data.cast()) };
        }
    }
}

struct Hooks {
    save_original: SaveSlot,
    load_original: LoadSlot,
    exists_original: Exists,
    save_memory: SaveMemory,
    load_memory: LoadMemory,
    gmalloc: usize,
    directory: PathBuf,
}

static HOOKS: OnceLock<Hooks> = OnceLock::new();
static ACTIVE: AtomicBool = AtomicBool::new(false);

pub(super) fn install() -> Result<bool> {
    let exe = env::current_exe()?;
    let named = |path: &Path, name: &str| {
        path.file_name()
            .is_some_and(|file| file.eq_ignore_ascii_case(name))
    };
    let Some(bin) = exe.parent().filter(|path| named(path, "WinGDK")) else {
        return Ok(false);
    };
    let Some(binaries) = bin.parent().filter(|path| named(path, "Binaries")) else {
        return Ok(false);
    };
    let Some(fsd) = binaries.parent().filter(|path| named(path, "FSD")) else {
        return Ok(false);
    };
    if !named(&exe, "FSD-WinGDK-Shipping.exe") && !named(&exe, "FSD.exe") {
        return Ok(false);
    }

    // Patternsleuth supports environment-based address overrides for research.
    // This production DLL must install only from runtime signature matches.
    const OVERRIDE_PREFIX: &[u8] = b"PATTERNSLEUTH_RES_";
    ensure!(
        !env::vars_os().any(|(key, _)| key.as_encoded_bytes().get(..OVERRIDE_PREFIX.len())
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(OVERRIDE_PREFIX))),
        "resolver overrides are not supported"
    );

    let [save, load, exists, save_memory, load_memory, gmalloc] = resolve_addresses()?;
    let targets = [
        (save as *mut c_void, save_detour as *mut c_void, "SaveGameToSlot"),
        (load as *mut c_void, load_detour as *mut c_void, "LoadGameFromSlot"),
        (exists as *mut c_void, exists_detour as *mut c_void, "DoesSaveGameExist"),
    ];
    let mut originals = [ptr::null_mut(); 3];
    let mut created = 0;
    let prepared = (|| -> Result<()> {
        for (original, &(entry, detour, name)) in originals.iter_mut().zip(&targets) {
            *original = unsafe { MinHook::create_hook(entry, detour) }
                .with_context(|| format!("creating {name} detour"))?;
            created += 1;
            unsafe { MinHook::queue_enable_hook(entry) }
                .with_context(|| format!("queuing {name} detour"))?;
        }
        Ok(())
    })();
    if let Err(error) = prepared {
        for &(entry, _, _) in &targets[..created] {
            let _ = unsafe { MinHook::remove_hook(entry) };
        }
        return Err(error);
    }

    let hooks = Hooks {
        save_original: unsafe { transmute::<*mut c_void, SaveSlot>(originals[0]) },
        load_original: unsafe { transmute::<*mut c_void, LoadSlot>(originals[1]) },
        exists_original: unsafe { transmute::<*mut c_void, Exists>(originals[2]) },
        save_memory: unsafe { transmute::<usize, SaveMemory>(save_memory) },
        load_memory: unsafe { transmute::<usize, LoadMemory>(load_memory) },
        gmalloc,
        directory: fsd.join("Saved").join("SaveGames"),
    };
    assert!(HOOKS.set(hooks).is_ok(), "save hook bootstrapped twice");

    // Patch the three entries in one thread-suspension batch. Even if MinHook
    // partially applies it, all attached detours pass through until commit.
    if let Err(error) = unsafe { MinHook::apply_queued() } {
        // Do not free trampolines: another thread may already be using one.
        let _ = unsafe { MinHook::disable_all_hooks() };
        return Err(error).context("activating save detours");
    }
    ACTIVE.store(true, Ordering::Release);
    Ok(true)
}

fn resolve_addresses() -> Result<[usize; 6]> {
    let image = read_image().context("reading the WinGDK game image")?;
    let matches = image
        .resolve(SaveResolution::resolver())
        .context("matching save functions and GMalloc")?;
    let functions = [
        matches.save.0,
        matches.load.0,
        matches.exists.0,
        matches.save_memory.0,
        matches.load_memory.0,
    ];
    for (i, &at) in functions.iter().enumerate() {
        ensure!(
            !functions[..i].contains(&at),
            "save functions resolve to the same entry"
        );
        ensure!(
            image.memory.get_section_containing(at)?.name() == ".text",
            "save function is not in .text"
        );
        ensure!(
            image.get_function(at)?.is_some_and(|function| function.range.start == at),
            "save function does not match a PE unwind entry point"
        );
    }
    let gmalloc = matches.gmalloc.0;
    let section = image.memory.get_section_containing(gmalloc)?;
    ensure!(
        section.name() == ".data" && gmalloc.is_multiple_of(mem::align_of::<usize>() as u64)
            && gmalloc - section.address() + mem::size_of::<usize>() as u64 <= section.len() as u64,
        "GMalloc is not an aligned pointer in .data"
    );

    // The internal image reader scans mapped bytes, but reports addresses
    // relative to the PE's preferred base. Apply ASLR before using pointers.
    let loaded = unsafe { GetModuleHandleW(ptr::null()) };
    ensure!(!loaded.is_null(), "game module is not loaded");
    let mut result = [0; 6];
    for (pointer, address) in result.iter_mut().zip(functions.into_iter().chain([gmalloc])) {
        let rva = address
            .checked_sub(image.base_address)
            .context("invalid game RVA")?;
        *pointer = (loaded as usize)
            .checked_add(rva as usize)
            .context("invalid game address")?;
    }
    Ok(result)
}

impl Hooks {
    unsafe fn route(&self, slot: *const FString) -> Slot {
        if !ACTIVE.load(Ordering::Acquire) {
            return Slot::Native;
        }
        classify(
            &self.directory,
            unsafe { slot.as_ref().and_then(|slot| slot.slot_name()) },
        )
    }

    unsafe fn save_custom(&self, game: *const SaveGame, path: &Path) -> bool {
        // GMalloc may still be null at DLL startup; UE initializes it before
        // gameplay but it must not be dereferenced until a save is requested.
        let allocator = unsafe { (self.gmalloc as *const *const FMalloc).read() };
        if game.is_null() || allocator.is_null() {
            return false;
        }
        let mut serialized = SerializedSave {
            array: Array { data: ptr::null_mut(), len: 0, capacity: 0 },
            allocator,
        };
        if !unsafe { (self.save_memory)(game, &mut serialized.array) } {
            return false;
        }
        let Some(data) = (unsafe { serialized.array.view() }).filter(|data| !data.is_empty()) else {
            return false;
        };
        write_save(path, data).is_ok()
    }

    unsafe fn load_custom(&self, path: &Path) -> Option<*const SaveGame> {
        let mut bytes = fs::read(path).ok()?;
        let len = i32::try_from(bytes.len()).ok()?;
        // The UE function takes a const TArray& and only reads its bytes during
        // the call. Borrow the buffer; there is no UE allocation to free.
        let array = Array { data: bytes.as_mut_ptr(), len, capacity: len };
        Some(unsafe { (self.load_memory)(&array) })
    }
}

fn write_save(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let parent = path.parent().expect("custom save path has a directory");
    fs::create_dir_all(parent)?;
    // A failed write must not truncate an existing custom save.
    let mut replacement = tempfile::NamedTempFile::new_in(parent)?;
    replacement.write_all(data)?;
    replacement.persist(path)?;
    Ok(())
}

unsafe extern "system" fn save_detour(game: *const SaveGame, slot: *const FString, user: i32) -> bool {
    let hooks = HOOKS.get().expect("published before detour activation");
    match unsafe { hooks.route(slot) } {
        Slot::Native => unsafe { (hooks.save_original)(game, slot, user) },
        Slot::Custom(path) => unsafe { hooks.save_custom(game, &path) },
        Slot::Invalid => false,
    }
}

unsafe extern "system" fn load_detour(slot: *const FString, user: i32) -> *const SaveGame {
    let hooks = HOOKS.get().expect("published before detour activation");
    match unsafe { hooks.route(slot) } {
        Slot::Native => unsafe { (hooks.load_original)(slot, user) },
        Slot::Custom(path) => unsafe { hooks.load_custom(&path) }.unwrap_or(ptr::null()),
        Slot::Invalid => ptr::null(),
    }
}

unsafe extern "system" fn exists_detour(slot: *const FString, user: i32) -> bool {
    let hooks = HOOKS.get().expect("published before detour activation");
    match unsafe { hooks.route(slot) } {
        Slot::Native => unsafe { (hooks.exists_original)(slot, user) },
        Slot::Custom(path) => path.is_file(),
        Slot::Invalid => false,
    }
}
