# MINTCAT
![Logo](https://raw.githubusercontent.com/iriscats/mintcat/refs/heads/main/public/icon.ico)

# Introduction
MintCat is a Deep Rock Galactic mod loader and integration tool. It is built with Rust and Tauri, and the frontend is built with React and Typescript.

# Features

- Drop `.pak` files, `.zip` archives or unpacked Mod directories directly onto the 0.5.5-style list. A group or Mod row targets that group; blank space targets the first group. Keep the original files in place. Repeated drops skip existing members.
- Search or paste links from mod.io, ModCat, and Nexus Mods. For Nexus Mods, enter your API key in **User settings → Nexus Mods**. Pasting a page link adds the mod; a valid **Mod Manager Download** (`nxm://`) link also requests the specified file. [Update multiple mods](docs/design/mod-update-download-flow.md) with up to three simultaneous transfers in the main window.
- **Compress Mod Pak** is off by default. Enable it to use Zlib for the merged mod PAK. Changing this setting triggers a rebuild on the next installation.
- Under **Network settings**, select automatic, Hangzhou, or Singapore for update manifests and their relative resource links. Testing the connection shows both nodes without changing your selection.
- Select a historical version to pin its file to this profile. Select the latest version to unlock it. If the exact file cannot be found, installation stops instead of silently using a different release. Expand **Technical details** for the underlying error. Retrying failed downloads does not automatically install or launch the game.
- [Move a mod](docs/design/tree-drag-and-drop.md) without recreating it or saving a filtered list over the full profile. [Installation order](docs/design/mod-installation-order.md) follows the full profile.
- In **Select Game**, find DRG on Steam or **Xbox / PC Game Pass** (Microsoft Store on Windows). If discovery fails, browse to `FSD/Content/Paks/FSD-WinGDK.pak` for Xbox or `FSD/Content/Paks/FSD-WindowsNoEditor.pak` for Steam. Confirm to switch installations. Room sync is Steam-only; Xbox consoles are not supported.
- In **MintCat Settings → Cache cleanup**, preview file counts and sizes before removing anything. Unused online mod archives are opt-in. Local files, pinned versions, resumable downloads and ZIPs without a matching download receipt are kept.
- Create and manage cloud backups. Restore or import through a preview showing profiles, enabled counts and missing files.

## Moving an existing library

Install the **full desktop update** for this migration. File-specific imports, cache migration and the Nexus download window require native support. Portable backups preserve the version selection, not a machine-specific cache path. MintCat copies verified legacy ZIPs to fingerprinted names on demand, leaving the old paths available to other profiles.

Close MintCat before copying a library. Keep the original SQLite database and any adjacent `-wal` and `-shm` files together. When upgrading an existing 0.5.5 database, MintCat checks it first and saves a `mintcat.pre-migration-*.sqlite` snapshot beside it before changing the schema. **Keep that file private:** unlike a portable backup, it can include account credentials. An empty or damaged existing database is not reset automatically.

In configuration management, select a 0.5/0.6 `mintcat.sqlite`, a 1.0 `library.sqlite`, or a portable v2 JSON backup (library schemas 4–10). Check the preview before confirming: restore **replaces** profiles and mods across games, not accounts, application settings or game installations. Cancel to leave the library untouched. Portable backups do not include installed files; reselect missing local files and download online mods as needed.


# Architecture
1. Frontend: React + Typescript + Vite + AntDesign
2. Backend: Rust + Tauri. The desktop app uses SQLite transactions directly; it does not require the 1.0 CLI, Agent or plugin host.
3. [Frontend architecture and state ownership](docs/design/architecture-layers.md) · [Startup and retry](docs/design/application-startup-flow.md)

## Project layout

| Path | Contents |
| --- | --- |
| [`src/`](src/) | React entry point (`main.tsx`), pages, components, services, tasks and local storage |
| [`public/`](public/) | Static assets and themes served by Vite |
| [`src-tauri/src/`](src-tauri/src/) | Desktop commands, library transactions, downloads and native integrations |
| [`src-tauri/crates/`](src-tauri/crates/) | Shared game integration code (`mintcat-game-core`) and the DRG and Rogue Core implementations (`mintcat-game-drg`, `mintcat-game-drgrc`) |
| [`scripts/`](scripts/) | Build and packaging commands invoked through `package.json` |
| [`docs/design/`](docs/design/) | Architecture, workflows and packaging notes |

Run `pnpm` from the repository root and desktop `cargo` commands from `src-tauri/`. The root is not a Cargo workspace. Generated files live in `dist/` (frontend), `release/frontend/` (frontend updates), `target/portable/` (portable ZIP) and `src-tauri/target/` (desktop builds and installers).

## Tauri 2.0
https://v2.tauri.app/start/


## AntDesign
https://ant-design.antgroup.com/index-cn


## Modio RESTful API
https://docs.mod.io/restapiref/#getting-started


# Build & Dev

```
pnpm install 
pnpm tauri dev
```

## Windows x64 packages

On Windows, run `pnpm install` and put the x64 MinGW-w64 `bin` directory (`gcc`, `ar`, `windres`) on `PATH`. Use a **GNU-hosted** Rust toolchain: adding the GNU target to an MSVC host can produce a `resource.lib` that the GNU linker cannot read. The WinGDK hook uses Rust 2024 and requires Rust 1.88 or newer.

Tested setup from the repository root (the override applies only to `src-tauri`):

```powershell
rustup toolchain install nightly-2026-10-06-x86_64-pc-windows-gnu --profile minimal
rustup override set --path src-tauri nightly-2026-10-06-x86_64-pc-windows-gnu
pnpm package:portable
```

The portable ZIP is written to `target/portable/`.

On macOS, install MinGW-w64 and NSIS (`brew install mingw-w64 nsis`). The toolchain in `src-tauri/rust-toolchain.toml` includes `x86_64-pc-windows-gnu`. This target uses Cargo directly, not `cargo-xwin`. Keep the Tauri CLI, JS API and Rust crate on the same minor release; match the JS and Rust deep-link plugin versions separately.

Cargo links both game implementations into MintCat. The DRG crate builds and embeds the WinGDK hook on Windows x64. There is no separate installer DLL to build or update.

Every desktop build (NSIS, portable, or fixed WebView2) needs network access. `scripts/bundle-game-assets.mjs` reads the [online manifest](https://yuri-oss-hz.oss-cn-hangzhou.aliyuncs.com/update.json) for the Windows channel in `package.json`, downloads `DRG.zip`, `RC.zip` and `UE4SSL.zip`, and checks their MD5 and declared sizes. A missing or invalid download stops packaging. The ZIPs and `assets_manifest.json` ship together in `game-assets/`. For an offline development run, run `node scripts/bundle-game-assets.mjs` once while online before `pnpm tauri dev`.

MintCat still checks for newer assets. If that check or download fails, installation uses a valid local copy without changing the recorded download version. This does not supply missing user mods.

For Steam room sync, set `MINTCAT_PAKSYNC_DLL` and `MINTCAT_PAKSYNC_HELPER` to absolute paths to the reviewed PakSync `main.dll` and `paksync-room.exe`, and set `MINTCAT_PAKSYNC_SHA256` and `MINTCAT_PAKSYNC_HELPER_SHA256` to their respective SHA-256 digests **before building the desktop app**. Leave all four unset for a build without room sync. A partial configuration or mismatched digest fails the build.

```sh
pnpm package --local   # mintcat-local installer, no updater signature
pnpm package           # release installer and updater .sig
pnpm package:portable  # portable ZIP
```

Installers are written to `src-tauri/target/x86_64-pc-windows-gnu/release/bundle/nsis/`. For a release, use `TAURI_SIGNING_PRIVATE_KEY` or set `TAURI_KEY_FILE` to the updater key path (default `$HOME/.tauri/mintcat.key`). Enter the key password when prompted; for CI, supply `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` via the secret store. This signature is for the Tauri updater, not Windows Authenticode. Do not publish a local test installer as an update.


# App Path

## Config Path
```
Windows: 
C:\Users\Alice\AppData\Roaming\com.mint.cat

macOS:
~/Library/Application Support/com.mint.cat
```

## Log Path
```
Windows: 
C:\Users\Alice\AppData\Local\com.mint.cat\logs

macOS:
~/Library/Logs/com.mint.cat/mintcat.log
```

## Cache Path
```
Windows: 
C:\Users\Alice\AppData\Local\com.mint.cat\

macOS:
~/Library/Caches/com.mint.cat
```
