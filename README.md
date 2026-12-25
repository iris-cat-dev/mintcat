# MINTCAT
![Logo](apps/desktop/src/assets/icon.ico)

# Introduction
MintCat manages Deep Rock Galactic and Rogue Core Mods with a standalone Rust daemon, a typed CLI and a Tauri Workbench. UI, Library, sources, Agent and backup ship with the application; only game adapters are independently signed plugins.


# Features
## 1. Mod Management:
- In the Mod Library, press `Ctrl+K` on Windows or Linux, or `⌘K` on macOS, to focus the list search box.
- **Sync subscriptions** next to **Add mods** opens the mod.io subscription list for supported games. Select the mods to add. This is separate from **Room sync** next to **Enable** on supported DRG profiles, and from **Cloud snapshots** in the title bar.
- With the desktop workbench open, copying one or more mod.io mod-page links opens **Add mods → From links** and fills in the URLs. Nothing is added or downloaded until you confirm. Turn this off under **Appearance & Preferences**.
- Add mods from local files
- Right-click a local mod and choose **Show in File Manager** to reveal its original file or folder if recorded and available, or its MintCat cache file otherwise.
- Update mods
- Mod rename

2. mod.io Search, Download, Update


# Architecture
- `apps/desktop`: statically bundled official Workbench and independent rescue controls; no renderer SQL or game-file writes.
- `apps/cli`: `mintcat`, generated domain commands and one canonical Application API.
- `runtime/daemon`: builtin business services, authenticated IPC, durable jobs/actions, network/credential/file brokers and atomic installation commits.
- `modules`: ordinary Rust business libraries, shared Unreal PAK/UE4SS code, and independently packaged DRG/Rogue Core workers with their resources. Proxy is opt-in through `experimental-proxy`.
- `runtime/release` / `runtime/updates`: game-only signed packages, independent game scopes, approval, probation, recovery, rollback and retained historical closures.
- `packages/contracts`: one CommandSpec/schema source for the Rust and TypeScript SDKs.
- The active desktop sources are `apps/desktop/src` and `apps/desktop/src-tauri`. Retired root-level `src`, `src-tauri` and `public` directories have been removed; do not recreate them as compatibility entrypoints. Native bundle icons live under `apps/desktop/src-tauri/icons`; the frontend logo lives under `apps/desktop/src/assets` and is imported through Vite's asset pipeline, with no shared public directory.
- **Storage** separates unused files from optional older online versions. Cleanup rechecks references, active transfers, install and recovery state, and leases. A changed preview requires a refresh. Signed module lifecycle cleanup remains separate.
- The collapsible sidebar links directly to games, the library, search, downloads and settings. The top bar keeps profile controls, Agent, help, themes, cloud snapshots, notifications and the user menu. The status bar provides diagnostics and recovery. Press **F1** for instructions for the current page. White/pink and dark themes are available alongside Blue and Night City.
- Select rows using their numbers, Ctrl/Cmd-click or Shift-click. The header checkbox selects only visible rows in expanded groups. Batch actions replace the header until you clear the selection or press Esc. The game version column shows author-supplied compatibility tags, not the mod file version. Click the version or tag cell for the full list; missing metadata stays “—”.
- In the native Workbench, use **Add mods → Local files → Choose files** to select multiple `.zip` and `.pak` mods for Deep Rock Galactic or Rogue Core. All selections go to the current profile and chosen group. Failed files are reported without blocking the rest of the batch. **Choose folder** still imports one directory.
- Native appearance follows the saved UI theme. macOS uses an Overlay title bar with real traffic lights and a public behind-window `NSVisualEffectView` using `UnderWindowBackground`, not a dense whole-window Sidebar fill. CSS tint layers stay light: window/panel alpha is 18%/16% for Light and 32%/14% for Dark; these are separate from the system material and are not whole-window opacity. Transparent WKWebView still requires Tauri's `macos-private-api` feature and `macOSPrivateApi`, so this configuration is not Mac App Store compatible. Windows 11 22H2+ uses public DWM Acrylic with checked application results; older Windows, Linux, unavailable effects and reduced transparency keep a solid surface. macOS also observes system accessibility changes. Browser preview always uses the solid fallback.
- Official pages and styles share the host React/ReactDOM/Ant Design runtime and are bundled by Vite. Page drafts remain local; mutations go through the Application API and durable jobs survive navigation. Expected API errors stay within the page.

This README describes the current architecture. [The earlier modular design](docs/design/modular-runtime-architecture.md) and [its execution record](docs/design/modular-refactor-todo.md) remain historical migration evidence.


# Build & Dev

```shell
pnpm install
cargo build              # Default desktop, CLI and builtin daemon; no game builds.
pnpm check
pnpm dev                 # Native Tauri host + locally signed DRG and Rogue Core.
pnpm --filter @mintcat/desktop-vnext dev  # Browser-only preview; no native RPC.
```

On the first native development launch, `pnpm dev` checks the size and SHA-256 of the pinned patches `DRG.zip` 0.9.0 and `RC.zip` 0.11.0 and, on Windows, `UE4SSL.zip` 0.31.0. It uses valid cached archives or the legacy `origin/dev` OSS mirrors (Hangzhou first, Singapore as fallback), then builds and signs both game workers into a versioned repository under `dev-games.local`, retaining the original local trust root when upgrading the generated repository. Later starts reuse the signed repository without downloading, and the daemon verifies both releases before activating them.

The automatic development config enables mod.io, ModCat and Nexus Mods for games that bind them. DRG searches use the official game-specific API, `https://g-2475.modapi.io/v1/`, in development and in the default Windows installer. Reusing the generated configuration adds the defaults if `sources` is absent, or replaces only the old `https://api.mod.io/v1/` endpoint, without changing signed release pins. The Online Mods page guides users to the provider's own credential page when authorization is required. Credentials are stored separately in the OS vault; explicit runtime overrides are never modified.

`MINTCAT_RUNTIME_CONFIG` (absolute path) overrides `dev-games.local/runtime.json`, which in turn overrides automatic provisioning. A local override pins both `game:drg` and `game:rogue-core` in a `schemaVersion: 2` configuration with `trustRoot`, `verificationPolicy`, and `repositoryPath`; relative paths resolve from that file. Restart the daemon after changing the configuration. Keep `dev-games.local/publisher.seed` private and retain it with the dev repository; do not clear a pinned trust root to force a refresh.

The old desktop, renderer task executor, CLI bridge and DLL installation entrypoints are retired. Every CLI/daemon development entry requires an explicit data directory through `--data-dir` or `MINTCAT_DATA_DIR`; it never infers the legacy `com.mint.cat` database path.

Desktop builds and native installers use `work.mintcat.vnext`. Installed builds default directly to the OS application-data directory for that identifier; debug hosts use its `dev` subdirectory. Existing beta directories (`vnext` / `isolated-vnext-development` and internal `state/mintcat.library` / `artifacts/blobs/sha256` subdirectories) are migrated automatically with locking on startup when the target is empty. Changing the identifier does not move or remove data from older packages. Use the setup guide to import a 0.5 configuration, or restore a vNext backup to move an existing vNext library. Keep local module signing seeds outside shipped artifacts and build-cleanup directories, with mode `0600`. Replacing a pinned trust root is not a repair for missing Library data.

Without game plugins, builtin Library, Agent and backup remain available. Existing games, Profiles and Mods can still be browsed and edited. Discovery, game-specific import/install and source bindings require the corresponding verified game adapter. Search offers configured sources intersecting that adapter's bindings; a supported but unenrolled game can be browsed before a target Profile is created.

In quick setup or game settings, select the game variant, then choose its installation folder, `Paks` folder, or main `.pak` file and click **Verify and link**. For DRG, use `FSD-WindowsNoEditor.pak` (Steam) or `FSD-WinGDK.pak` (Microsoft Store / Xbox). For Rogue Core, use `RogueCore-Windows.pak`. MintCat verifies and saves the installation root, not the selected file. Mod packages such as `*_Mods.pak` are not game installations.

Agent sessions require an explicit target: `gameId`, `profileId`, `profileRevision`, `contentRevision`, `installationId` and `installationRevision`. All six fields are required; a credential reference is optional. Game, profile and installation identities stay bound to the session. Successful Library reads and mutation receipts for that profile can advance the session's content revision. After a group change that returns no revision, the assistant reads the affected lists before the next write. The Library still rejects stale writes, and the model cannot grant approval.

```shell
target/debug/mintcatd --data-dir ./target/dev-data --environment development init
target/debug/mintcat --data-dir ./target/dev-data --json status

# Builtin services start without any signed baseline or game configuration.
target/debug/mintcat --data-dir ./target/dev-data --environment development --json doctor
target/debug/mintcat --data-dir ./target/dev-data --environment development --json api games.list --params '{"pageSize":100}'
```

`mintcat environment` shows the configured paths without initializing storage or starting a daemon. CLI API commands, including `status`, can start the builtin daemon on demand. Explicit game configuration adds verified game packages, not business services. A directory marker prevents an unmarked legacy database directory from being initialized as runtime storage. Each data directory owns one daemon and an authenticated mode-`0600` Unix socket or owner-only Windows named pipe. On Unix, keep fixture paths short enough for the local socket path limit.

The desktop keeps a dedicated authenticated connection open between requests. A desktop-started daemon can retire after eight seconds without clients once startup and durable work permit it. During shutdown, launchers wait for the previous instance to release its stores before starting a replacement. The desktop does not replay submitted operations during this handoff. Standalone daemons remain running unless started with `serve --exit-when-idle`.

### Independently signed game plugins

Each game scope selects one self-contained game package: its worker, descriptor and required resources. UI, remote sources, Library, Agent, backup, engine libraries and standalone resource packages are not independently activated.

Packages live under `artifacts/modules/sha256/<digest>` and are never modified in place. `module.json` declares the exact target, host API, worker contract, permissions and complete file identities; `signature.json` authenticates the canonical package digest. Trusted signing keys remain required for every game package. Development-only keys are accepted only in explicitly isolated development runtimes.

Workers use framed inherited stdin/stdout and private stderr logs. The host checks the signed handshake and health, admits the exact game provider, and keeps old packages/artifacts pinned by pending tasks and installation receipts. The worker computes verified outputs and a deployment plan; the host owns approval, atomic file commits, recovery and uninstall.

### vNext durable jobs and actions

`runtime/jobs` owns durable operation registration in the isolated kernel SQLite database. A new mutation and its idempotency mapping commit before its `jobId` is returned. Per-job event sequences are monotonic; `jobs.watch` reads retained events after a cursor and returns the authoritative snapshot plus `resetRequired` when the cursor predates bounded retention. `jobs.get` remains available after a client disconnect or daemon restart.

One-click install and Package Only show the current phase from those events. Online version resolution and downloads identify the current mod and verified count. The signed DRG and Rogue Core workers report input scans, mod merges, patching, PAK writing, and verification at the point each starts. Phases without measurable progress do not show an estimated percentage.

Cancellation is a persisted request, not a worker kill: `jobs.cancel` moves active work to `cancelling`, and only `cancel_at_safe_point` records the terminal `cancelled` state. Commit entry is persisted separately; an interrupted or unknown commit becomes `recovery-required` instead of restarting from the beginning. Workers may persist resumable checkpoints, which startup recovery validates before requeueing.

Approval is also durable. `actions.get` and `actions.approve` preserve the action revision and response across reconnects. Consumption verifies the exact target, target revision, plan digest, module-lock digest, expiry, and response schema before work resumes.

```shell
# Exercise registration replay, event retention, cancellation safe points,
# approval bindings, checkpoints, unknown commits, IPC reconnect, and restart.
cargo test -p mintcat-runtime-jobs -p mintcat-daemon
```

### vNext network, credential, and interaction broker

`runtime/broker` is the transport boundary for builtin source providers. Every request declares exact HTTP(S) origins, redirect limits, response bounds, cancellation, and a direct/forward route policy. Credentials are opaque keychain references injected only on declared origins; caller-supplied authorization, cookie, proxy-authorization, and API-key headers are rejected. Redirects strip credentials outside their scope, forwarding requests never carry provider credentials, and diagnostics remove query strings and secrets.

Browser authorization, browser-mediated downloads, and file selection are durable `ActionRequired` transitions, not renderer callbacks. The host validates every browser navigation and callback against declared origins or an explicit custom callback scheme. File paths and browser callback URLs stay in the protected broker grant table; command consumers receive one-time opaque grants, and the broker wipes the protected resource when consumed. A host can explicitly reject or close an interaction, which rejects the action and fails the bound job with `INTERACTION_REJECTED`. Headless jobs remain queryable in `awaiting-approval` and resume after a host completes the same bound action.

```shell
# Exercise local HTTP redirect/proxy/cancellation policy, credential isolation,
# browser navigation policy, and durable one-time file/callback grants.
cargo test -p mintcat-runtime-broker
```

### vNext source providers

`modules/source/api` defines the only source-provider interface used by vNext search, detail, version, dependency, and download-resolution workflows. Source results use stable `ModRef` identities; a short-lived URL is returned only in a `DownloadDescriptor`, never persisted as a version identity.

Configured mod.io, ModCat and Nexus providers run inside the daemon with the real `NetworkBroker`; no source workers are installed. `sources.list` reports configured providers, while verified game descriptors supply bindings. Local input uses a host-authorized grant and a real game binding, not a pretend remote provider.

In **Network & Sources → Network**, select **Steamcommunity 302** and save to use `http://127.0.0.1:80` for daemon network requests. Start Steamcommunity 302 separately. If it listens on a different HTTP port, use **Manual HTTP proxy**.

`modules/source-modio` maps an explicit local game binding to the numeric mod.io game ID. It provides live cursor pagination, sort mapping, detail/review/tag normalization, version and dependency enumeration, URL parsing, and exact remote-file resolution through `runtime/broker`. Stable versions use `file:<remoteFileId>`; selecting an old version cannot silently resolve the latest file. Provider credentials remain broker-owned, and download URLs must stay within the configured CDN origin set.

mod.io webpage links resolve by their `name_id` slug, including all-digit slugs such as `/g/drg/m/99`. Library and download operations use the numeric mod ID returned by the provider.

`modules/source-modcat` keeps ModCat’s `ModId`, `VersionId`, and `FilesId` semantics inside the provider. Game descriptors supply separate ModCat IDs (for example `drg` and `drgrc`), so search/detail results cannot cross DRG and Rogue Core bindings. Every version retains its exact file identity; authenticated download headers and credential references travel only in the bounded `DownloadDescriptor`, not in Library metadata. Empty or blank optional `PicUrl` values are normalized to missing images in search and detail metadata, so absent thumbnails cannot invalidate a result page.

`modules/source-nexusmods` keeps Nexus game-domain, mod ID, and file ID semantics inside the provider. GraphQL search uses game-bound live cursors and retains partial GraphQL failures as structured warnings. REST detail/file lookup never substitutes `latest` for an explicit file ID. API keys remain broker-owned.

Premium downloads proceed in the background when Nexus supplies a direct link. When Nexus requires browser authorization, MintCat opens the selected file in a dedicated desktop WebView. Complete any site verification, sign in and click **Slow Download**. MintCat accepts the download authorization, closes the window and resumes the original job without a pasted URL. If you close the window early, reopen it from the task center.

The host enforces separate navigation and callback scopes for each `browser-download` action. Custom navigation policies must allow `https://users.nexusmods.com` and `https://challenges.cloudflare.com` for sign-in and verification, not as download origins. An `nxm:` callback must match the selected game/mod/file and be unexpired. Manual download URLs must use an allowed HTTPS CDN origin and match the selected filename.

`modules/source-local` imports only host-authorized file or directory grants. Files are streamed into the content-addressed artifact store; directories are copied through a no-follow, bounded, two-pass snapshot and encoded as a deterministic directory artifact. The host records the selected path per Profile Mod in its local Library database, not in portable backups. ZIP inspection rejects traversal, absolute/drive/ADS names, links and special files, case-insensitive collisions, excessive depth/count/size/expansion, and compression bombs. Script/native counts remain explicit approval risks.

Each source task freezes the application's exact executable digest, source configuration and verified game descriptors. After the executable changes, an interrupted remote download enters `recovery-required` and must be cancelled and resubmitted. Legacy source-worker generations are recovery inputs only; builtin code does not silently resume their network work. Authorized local input and already-committed Library journals retain their original recovery semantics.

```shell
cargo test -p mintcat-source-modio -p mintcat-source-modcat -p mintcat-source-nexusmods -p mintcat-source-local
```

### vNext shared transfers

`runtime/transfers` separates immutable file identity, physical attempts, and operation/Profile consumers. Stable sharing keys include source, game, Mod, resolved version, remote file, and byte variant; signed download URLs remain transient broker inputs. Sources without a trustworthy fixed file identity use isolated transfers and deduplicate only when `ArtifactStore` publishes the final SHA-256 artifact.

Every attempt writes a new private `.part` file. A checkpoint is resumable only with a persisted strong ETag or `Last-Modified` validator, an exact byte offset, and a matching `206 Content-Range`; a changed validator or full `200` response truncates the new attempt before consuming current bytes. Transfer events keep monotonic per-transfer sequences and separate `downloading`, `verifying`, `publishing`, and `succeeded`, so receiving all bytes is not completion.

Consumers are durable rows. Detaching one consumer never cancels a transfer still needed by another; detaching the last consumer cancels active network I/O. Successful publication atomically records the immutable artifact and persistent consumer references before exposing a read grant. Restart marks in-flight attempts interrupted, preserves only validator-bound checkpoints for a later fresh descriptor, and never exposes staging paths.

```shell
# Exercise shared cancellation, concurrent versions, validator-bound resume,
# changed remotes, phase ordering, crash recovery, persistent references, and digest deduplication.
cargo test -p mintcat-runtime-transfers
```

### vNext download-and-apply transactions

`runtime/downloads` is the single coordinator between source providers, shared transfers, the artifact store, durable jobs, and the Library owner. `mods.setVersion` resolves one exact version/file plan and commits the operation plus outbox before returning its `jobId`; it does not change the requested or effective Profile version early. `cache-only` records verified content without taking a Profile-content lease, while `prepare-and-apply` holds the Profile lease and switches every declared binding and version selection in one fenced Library transaction only after every item has a live verified grant.

After `mods.add` records a remote mod and its requested dependencies in a Profile, the daemon immediately schedules a linked download for their uncached selected versions. Follow both jobs in Download Manager. A download failure does not remove the added entries; a successful download verifies and binds cached files without deploying to the game. Providers that require authorization can pause the download for confirmation.

Open **Storage → Change directory** (`mintcat cache set-directory --directory <folder>`) to select a parent for a dedicated MintCat cache. New downloads, partial files and imported mod copies use the new location. Restart MintCat before packaging if the game worker is already running. **Restore default** (omit `--directory`) normally uses `<data-dir>/cache`. On Windows, if the data directory is on C: or the Windows volume, MintCat prefers a writable `MintCat-cache-*` folder beside the daemon on a non-system drive. If that is unavailable, it uses `<data-dir>/cache`. A single C: drive is supported. You can explicitly choose a writable folder there, and MintCat keeps that choice across restarts.

Changing the folder does not move or delete existing files. **Move existing cache** (`mintcat cache migrate`) verifies files before removing old copies, skipping active leases and partial downloads. **Storage** (`mintcat cache preview`) reports usage by volume. Confirm cleanup only after reviewing the current selection (`mintcat cache cleanup`); older unused online versions are opt-in and might need downloading again. Configuration, the database, installed plugins, recovery records, logs and the OS WebView profile are not mod caches. Game file transactions still need free space on the game drive.

When mod.io completes a scan but flags a file as **potentially harmful**, MintCat pauses the download instead of reporting a failed transfer. In **Download Manager**, review the file name and version, then choose **I understand the risk — continue download** or **Cancel download**. Consent applies only to that job's exact file and checksum; a changed risky file asks again. Confirmed malware and incomplete scans still cannot be downloaded.

Verified items from a failed batch remain cache entries, but the Profile keeps all prior bindings and its prior content revision. Cancellation revokes Library commit authority before detaching transfer consumers. Provider interactions remain durable actions bound to the operation plan and its frozen authority. Safe checkpoints resume with a fresh fence only while source identity still matches; a crash after the Library commit is reconciled from the recorded operation result instead of applying a second revision.

```shell
# Exercise cache/apply separation, batch rollback, shared multi-Profile files,
# durable interactions, cancellation races, restart, and commit reconciliation.
cargo test -p mintcat-runtime-downloads
```

### vNext Profile list and download overlay

The desktop keeps revision-keyed Library rows separate from `profiles.contentState`. That read returns one transactionally consistent content capability plus active operation, job, item, transfer, attempt, sequence, phase, and byte overlays. Transfer data can update only the pending-version/progress surface for an existing `profileModId`/incarnation; it cannot replace display names, enabled state, order, applied version, or create a row.

Checkboxes, batch actions, drag/drop, action menus, keyboard moves/removal, and version selection consume the same backend-owned `writable` capability. Profile switching, search, task inspection, cancellation, and shared-name editing remain available while content is busy. A completed content revision invalidates the query cache; the UI never promotes a pending version before the fenced Library commit.

`mods.setRoomSync` changes the room PAK sync preference for one DRG Profile membership using the same content-revision check and write gate. Room sync is off by default; a successful change makes the current deployment out of date. The preference survives disabling the mod, cloning the Profile, and backup/restore. Disabled mods are never included in the build inputs.

```shell
pnpm test
VITE_MINTCAT_VNEXT_DATA_DIR=./target/dev-data pnpm --filter @mintcat/desktop-vnext build
```

### vNext game-file transactions

`runtime/file-transactions` commits verified artifact grants without giving game modules raw artifact paths or independent write protocols. It locks the installation by physical root identity, rejects unsafe or aliased target paths, checks the expected old digest, target process, free space, and same-filesystem staging, then persists each backup and replacement step in the kernel journal. A synced `COMMITTED` marker is the commit decision; the receipt index can be rebuilt from the root-local receipt after a process exit.

Reapplying reconciles the full active receipt chain with the requested deployment, so disabled or removed mods do not leave unchanged DLLs, scripts or other separately deployed files behind. The same commit removes stale files created or taken over by MintCat, or restores the backup of a replaced external file. Missing, modified or redirected stale paths are not overwritten. The receipt records each outcome and ends ownership of those paths; later uninstall will not reclaim them. Empty parent directories created by MintCat can be removed after the commit decision. Unmanaged files outside the receipt chain are not pruned.

Recovery rolls an uncommitted apply back only when observed digests still match the journal. Unknown or externally changed bytes enter `recovery-required` instead of being overwritten. Cancellation before apply returns `cancelled`; cancellation after the first filesystem mutation is deferred and the returned result states whether commit completed. Uninstall restores or removes only receipt-owned, unchanged files, preserves modified and foreign files, and reports each category.

```shell
# Exercise physical-root exclusion, grant/path/process checks, every apply mutation,
# marker/index recovery, cancellation truthfulness, and receipt-owned uninstall.
cargo test -p mintcat-runtime-file-transactions
```

### DRG mod authoring (cooked UE 4.27)

With a DRG Profile selected, start a new Agent conversation in **制作 DRG Mod** mode. The equivalent `agent sessions create` request sets `mode` to `drg-modding` alongside its normal `configuration` and `target`. This mode has only the nine `drg.*` tools. It can read the selected installation's main PAK and work under `<data-dir>/modding/drg`; it cannot change that root, deploy a mod or run a shell. Tool results, including inspected properties and Blueprint instructions, go to the configured model provider. General mod-management sessions do not receive authoring tools.

External agents can call the CLI directly, without an Agent session or a model key. Use `--json` for machine output and `--params-file -` to pass a JSON parameters object on stdin. `mintcat --json drg workspace` reports the shared root; add `--workspace .` to each command to work in an existing local project instead. All input and output paths are relative to the chosen root, use `/`, and cannot traverse links. Outputs must be new paths. Use a separate staging tree containing **only** the paths to override.

Example (Bash and `jq`): put `Source.pak` in the current project. This example changes one input binding in a PAK containing `BP_PlayerControllerBase`. Review the selected export and property before applying a change; paths are specific to the exact source pair.

```bash
# For a development build, set MINTCAT_DATA_DIR to the absolute MintCat data directory first.
drg() { mintcat --json drg "$@" --workspace .; }
asset=FSD/Content/Game/BP_PlayerControllerBase.uasset
include='["FSD/Content/Game/BP_PlayerControllerBase.*"]'
drg pak info --input Source.pak
drg pak list --input Source.pak --include "$include" --hashes true
drg pak unpack --input Source.pak --include "$include" --output raw
drg asset blueprint --input "raw/$asset" --function ExecuteUbergraph_BP_PlayerControllerBase
drg asset inspect --input "raw/$asset" --filter bConsumeInput > inspection.json
jq '.result.items' inspection.json
jq -e --arg file "$asset" '.result | (.items | map(select(.editable and .type=="BoolProperty" and .name=="bConsumeInput")) | first) as $p |
  if $p then {workspace:".",input:("raw/"+$file),output:("stage/"+$file),
    expectedDigest:.digest,changes:[{path:$p.path,value:($p.value|not)}]} else error("no editable binding") end' inspection.json |
  mintcat --json drg asset edit --params-file -
drg asset validate --input "stage/$asset"
drg pak pack --input stage --output Example.pak --compression zlib
drg pak list --input Example.pak --hashes true
```

- For an already registered DRG installation, replace `--input Source.pak` with `--installation-id <id>` on `info`, `list` and `unpack`. Extraction from the main PAK requires `--include` (a JSON array of globs). For paged results, pass `result.nextCursor` as `--cursor` with the same filters. Omit `--function` to list Blueprint functions; disassembly is read-only, not a Blueprint compiler.
- `inspect` lists imports, exports and nested properties. Edit only `editable: true` rows. Values include booleans, numeric scalars, strings, names, object indices, soft paths and soft-object arrays. `expectedDigest` guards both `.uasset` and `.uexp`; edits are written as a new pair and parsed again before publication. `validate` reports structural round-trip results and `binaryEqual`, not in-game compatibility. Assets require a sibling `.uexp` (128 MiB per file); additional sidecars such as `.ubulk` are not rewritten.
- Build with the original `FSD/Content/...` paths beneath the pack input. PAKs use V11, mount `../../../`, and `none` or `zlib` compression. Packing reopens the archive and verifies every entry's path, size and SHA-256. Packing and extraction accept at most 65,536 files, 512 MiB per entry and 8 GiB total. No command in this workflow installs or launches the result.

### vNext Unreal PAK engine

`modules/engine-unreal-pak` accepts immutable `ArtifactGrant` inputs in PAK, ZIP containing one or more PAKs, or versioned directory-snapshot form. It inspects index metadata, normalizes portable paths, reports first-wins conflicts in caller order, and emits a verified content-addressed PAK artifact plus a complete file/digest/winner manifest. Within one ZIP, both game workers merge all PAK members in case-insensitive archive-path order; the first member wins on overlapping assets. It never receives a game installation path. Entry payloads stream into a bounded temporary file and are memory-mapped only for repak's contiguous writer API; an entire input archive is not copied into process memory.

`algorithms/unreal-pak` owns PAK parsing, path/case normalization, deterministic version-11 writing, duplicate rejection, and explicit codec metadata. Output supports uncompressed or Zlib PAKs. The generic engine accepts uncompressed/Zlib/Gzip/Zstd/LZ4 inputs and still rejects encrypted indexes and Oodle-compressed inputs for generic builds. Signed game workers can read Oodle PAK entries using the embedded Rust decoder. The same ordered inputs, reference casing, target, and plan hash produce the same artifact digest.

```shell
# Exercise baseline PAK/ZIP fixtures, directory artifacts, first-wins conflicts,
# deterministic compressed output, verification, traversal, corruption, and unsupported targets.
cargo test -p mintcat-unreal-pak -p mintcat-engine-unreal-pak
```

### vNext UE4SS loader and signed resources

`modules/loader-ue4ss` is a shared Rust library that converts controlled artifacts into a restricted `DeploymentManifest`; it never receives an installation root or extracts an archive into a game. Game packages bind resource files to explicit targets, lock resource ID/version/package digest/publisher/signing key, and include those locks in executable-file approvals. Rogue Core settings add UE 5.6 and both required hooks; DRG keeps its own template. UE4SS is not a separately activated plugin.

JS ZIPs and directory snapshots publish only the single selected `js/` tree, native inputs must be PE images marked as DLLs, and audio ZIPs must contain exactly one safety-checked PAK. Portable paths, case and parent/file collisions, links, compression ratios, entry sizes, and aggregate sizes are checked before a target is emitted. Manifests contain exact owned files only; receipt-driven file transactions perform uninstall, so shared `ue4ss` or `mods` directories are never deletion targets.

With signed UE4SS resources enabled, DRG and Rogue Core can install ZIPs containing a root `main.dll` without a PAK. MintCat deploys the validated DLL to `ue4ss/mods/<mod-id>/main.dll` and requires native-code approval; other files such as `config.txt` are not copied. A ZIP with one valid PAK can also deploy its root DLL and/or JS tree in the same transaction, with the applicable approvals.

```shell
# Exercise signed resource locks, DRG/RC settings, JS/DLL/audio target scopes,
# archive/path rejection, approval binding, and cross-plan collision handling.
cargo test -p mintcat-loader-ue4ss
```

### vNext Deep Rock Galactic adapter

`modules/game-drg` is an independently buildable `mintcat.game-adapter@2` worker. Its descriptor owns Steam/Xbox layouts, exact process names, source game keys, DRG settings schema, and signed patch/optional UE4SS resource requirements. Installation validation fingerprints the exact main PAK and rejects unknown layouts; build plans bind that fingerprint, Profile revision, module/resource locks, ordered artifact inputs, compression, and UE4SS selection.

Both game workers read the installed main PAK through a build-scoped read grant checked against the installation fingerprint; the host does not copy it to the artifact cache. Archive mods are read directly from their authorized PAK or ZIP. The builders write the merged PAK once, verify its format and entry digests, and move it into the worker artifact store on the same volume. Deployment requires the signed DRG patch plan, exact per-target preconditions, and native-code approval for the hook DLL. Legacy detection reports only recognized takeover files; audio-name matches and shared loader directories remain foreign.

Registering a verified game root reconciles an imported path to the same main PAK without creating a duplicate installation.

For the Windows Microsoft Store / PC Game Pass edition, select **Microsoft Store / Xbox** and point MintCat at the folder containing `FSD`, or its parent Xbox Games title folder. The adapter writes `FSD-WinGDK_Mods.pak` and deploys the signed `d3d9.dll` save hook to `FSD/Binaries/WinGDK`; Steam keeps its existing `Win64` files. The Store hook leaves the `Player` save slot to the game and redirects custom mod slots to `FSD/Saved/SaveGames`. On Windows, **Launch game** uses the current user's registered Microsoft Store app. UE4SS uses the same per-game toggle and targets `WinGDK` when enabled. Actual WinGDK game startup, save round trips and UE4SS initialization need verification in the Windows game; for a PAK-only setup, UE4SS can be disabled.

DRG installation-path algorithms, Blueprint patches, raw assets, and compatibility PAK integration live in `modules/game-drg/src/integrator`. Rogue Core owns its separate `modules/game-rogue-core/src/integrator`, including the UE 5.6 UE4SS policy. `algorithms/mintcat-integrator-core` contains only shared `common`, `uasset_utils`, and validation helpers; it has no game-builder features or game-specific exports. Each game's normal dependency graph excludes the other game.

```shell
# Exercise descriptor/discovery, settings isolation, representative PAK content,
# signed-patch boundaries, deploy planning, and non-destructive legacy takeover.
cargo test -p mintcat-game-drg
```

### DRG Steam room PAK sync

In **Mod Library**, check **Room sync** on each mod you want to share, leave the mod enabled, and click **Install mods** before starting DRG. The selection is per profile and off by default. Reinstall with the checkbox cleared to stop sharing that mod. Host mods still load from the normal MintCat installation; the room inventory does not add a second copy to the host's game PAK directory.

Both the host and joining players need a compatible Windows Steam build, UE4SS enabled, and a DRG game package containing signed `resource.drg.paksync`. Update and **Install mods** again on both sides to use the new chooser and publish filenames instead of the old `mintcat.pak` label. Guests who only receive room PAKs can install an empty Steam profile with UE4SS enabled: current packages install just the receiver, without a local integration PAK.

On join, the guest can filter by filename and choose individual PAKs. Only checked PAKs are verified for the room; uncheck everything to join without PAKs, or cancel. On the supported DRG build, the 1.2 receiver checks which asset versions are already loaded before opening the destination map. New and matching assets can join without a restart. If another version is already loaded or the source cannot be proved, skip those PAKs or choose **Restart and enable** for the remaining selection. A missing required dependency or a corrupt PAK cannot be fixed by restarting.

If the original room can be verified, PakSync tries to return to it once after the restart, using the already verified cache. Leaving a restarted room returns to a normal game process; a hot-joined room instead unmounts its temporary PAKs. Neither path deletes the download cache. Older game builds without a verified asset or startup interface cannot use the new restart path.

The black-and-gold **Room Mod Sync** window has no Windows frame. Drag its header to move it and its bottom-right grip to resize it. Click a checkbox or use Space on the focused list row to toggle it. The minimize button and **Later** keep the window's choices; Esc and **Cancel join** abort the join. Only PAKs are shared, and skipping a dependency can prevent a mod from working.

Select required dependency PAKs explicitly. Native DLLs, scripts, local saves, and settings are not sent; a mod's own network replication still governs its runtime data. Players without PakSync receive no PAKs through it. DRG can still label a modded room **Mod Enabled** through its own multiplayer rules. PakSync does not hide that label, change the selected save, or convert an existing sandbox save. This feature does not hot-replace objects already loaded in a running mission, and is not available on the Xbox variant.

To provision the 1.2 receiver in a local Windows DRG package, build the reviewed `UE4SSL.PakSync` plugin with `cargo ue4ssl-package --mod UE4SSL.PakSync --profile release` in `UE4SS.Lite`. Set `MINTCAT_PAKSYNC_DLL` and `MINTCAT_PAKSYNC_HELPER` to the absolute paths of `main.dll` and `paksync-room.exe` in `ue4ss/mods/UE4SSL.PakSync`, and set `MINTCAT_PAKSYNC_SHA256` and `MINTCAT_PAKSYNC_HELPER_SHA256` to their independently reviewed SHA-256 digests before running `pnpm dev` or `pnpm package`. The equivalent `mintcat-module pack` flags are `--ue4ss-archive`, `--paksync-dll`, `--paksync-sha256`, `--paksync-helper`, and `--paksync-helper-sha256`, alongside the usual DRG signing and patch arguments. The helper is part of the signed receiver and is never downloaded from a room. Older signed receiver packages remain supported; bundles without a PakSync resource do not show the Room sync column.

### vNext Rogue Core adapter

`modules/game-rogue-core` is a separate `mintcat.game-adapter@2` worker for Steam release and Playtest installations. Both variants use the explicit `RogueCore/Content/Paks/RogueCore-Windows.pak` layout, Rogue Core process names, Nexus/ModCat/local source keys, and independent signed patch/UE4SS resource locks. Enrollment and staged builds read and validate the unencrypted V11 main PAK's `RogueCore/AssetRegistry.bin`, including the UE 5.6 cooked version 21 layout. Oodle decompression is compiled into the signed worker and requires no DLL or runtime download. As in the legacy installer, the generated mod PAK does not replace the game's AssetRegistry.

To link a Rogue Core folder manually, select **Steam Release** (App ID `2605790`) or **Steam Playtest** (`2860770`) to match the copy you installed. You can select the folder opened by Steam's **Browse local files** or its `RogueCore` subfolder. MintCat links the inner content root, so the two Steam apps can be linked separately without duplicating a folder already linked through its other path.

Its artifact-only builder creates `RogueCore-Windows_Mods.pak` in isolated staging, uses the same single-write verification flow as DRG, and emits a clean zero-input build when previously selected Mods disappear. Compression and UE4SS options are bound to `game:rogue-core`; a DRG snapshot is rejected. Running-game checks consume the validated game descriptor's exact process names rather than a shared `FSD.exe` default.

```shell
# Exercise release/Playtest discovery, version rejection, representative and
# zero-input builds, process checks, settings isolation, and takeover safety.
cargo test -p mintcat-game-rogue-core
```

### vNext unified pack, install, takeover, and uninstall

`modules/install` resolves one immutable Profile snapshot into ordered, verified game inputs and one pinned module closure. Pack and install call the same game-adapter BuildPlan; pack returns content-addressed outputs without writing the selected game, while install persists an expiring, hashed DeployPlan whose approval binds the exact output digests, target preconditions, and risks. A Library content guard prevents Profile edits from crossing the final revision/order check, and the file-transaction runtime supplies physical-root exclusion, process checks, journaled replacement, recovery, and receipts.

Each new pack or install plan checks the current bytes of enabled local files and directories selected through MintCat. For local files, identical bytes already in the artifact store are reused without writing another copy. Edit the original, not the cached artifact, then run **Package only** or **Install mods to game** again. If the original has moved or been deleted, the imported snapshot remains usable. Before tracking was added, imports did not retain the selected path; re-import those mods to opt into refresh. An already prepared installation plan still applies the exact bytes captured when it was built.

**Mod Library** switches **Launch game** back to **Install mods** if saved game options such as compression change, an enabled local source changes or disappears, or a deployed file goes missing. Reinstalling repairs missing files without overwriting externally edited managed files. If an original is still missing, reinstalling uses the imported copy and records that choice so the same absence does not keep requesting a rebuild.

Repeated `install.receipts` reads with `watch: true` use native filesystem notifications for the current deployment. After 500 ms without another write to the same target, the next status read checks that target. Directory mods check their inventory and reuse unchanged member hashes. Idle reads do not walk the mod folders. A full metadata check renews the watches every five minutes on demand (every 30 seconds if registration fails). Launching always requests an immediate check of all sources and deployed paths, including pending changes.

Local source fingerprints persist in SQLite across restarts. Without a notification, the check reuses digests when file sizes, modification times and directory layouts match. An edit that preserves all of these while the manager is closed can go undetected. Packaging always reads the original bytes when available.

`WorkerGameAdapter` routes to the selected game's signed worker. `build.prepare` performs engine inspection/conflict reporting and loader planning using shared Rust code. Prepared output grants are authenticated and adopted by the host before approval and installation; file transactions, journals and receipts remain shared.

Preparing installation hashes existing targets without publishing a second cached copy. Identical managed files need no staging or replacement. After a durable commit the transaction manager releases redundant intermediate backups, retaining receipts and the originals needed to restore the game. Old eligible backups can be reviewed in Storage. Modified or unrecognized files are not cleanup candidates.

Game build scratch follows the chosen desktop cache location on Windows. A regular ZIP scan releases each extracted PAK after reading its index; merging still needs seekable scratch for compressed ZIP members, and directory snapshots and Room Pak Sync can require staging. The daemon adopts verified outputs before reclaiming staging data and private blobs. Failed builds also discard scratch. On restart, abandoned workspaces can be swept without touching live workers, the main artifact store or installed game files.

The worker contract is version 2. New releases use one immutable game package per scope, without a separate engine/resource/UI closure. Historical tasks and receipts retain their exact original packages and resource bindings for recovery and uninstall; they are never redirected to a newer adapter. Licensed game data and authentic required archives remain necessary for real installation.

Known legacy outputs without a receipt require an exact-digest takeover plan and explicit approval. For DRG this includes the recognized mod PAK, hook/proxy DLLs, and stock UE4SSL runtime files included in the deployment. The installation can roll back to those bytes on failure, but a successful takeover removes the legacy copies from the uninstall baseline. This also applies to earlier active receipts whose recorded plans prove an approved takeover. Replacement adds a receipt without first uninstalling; unified uninstall uses the newest active receipt to identify installed bytes and the oldest receipt for each still-owned path to determine what to restore. It removes unchanged files that were added or taken over, restores normal external originals, and leaves modified and foreign files untouched. Results are returned by plan/apply calls and can be replayed from the persisted plan/receipt instead of inferred from global UI events.

```shell
# Exercise real DRG/RC test builders through one no-GUI workflow, first-wins
# summaries, pack isolation, approval/takeover, replacement receipts, cancellation,
# stale inputs/targets, client disconnect, physical-root exclusion, and uninstall.
cargo test -p mintcat-install
```

### vNext Library owner, operation gate, and legacy import

The daemon owns one Library writer at `config/library.sqlite`; GUI, CLI, workers, and other modules do not receive a SQL connection. Its schema separates game definitions from installation instances, profiles/groups/memberships from source identities, version metadata from immutable content, and global settings from per-game settings. Profiles and memberships carry revision, content revision, incarnation, and monotonic lease-epoch fields.

`LibraryStore::start_download_operation` checks backend authorization, owner scope, target incarnation, expected content revision, and immutable source/version inputs in one immediate transaction. For `prepare-and-apply`, the same commit advances the Profile fence, acquires its content lease, registers idempotency, pins every item, and appends the durable outbox event. `cache-only` instead owns an operation-scoped lease and remains valid if the originating Profile is later edited or deleted. Normal content edits and deletes check the Profile lease in their own write transaction. Apply requires a live `ArtifactGrant`; cancellation revokes the matching lease before old generations, fences, or late callbacks can commit.

The daemon replays Library outbox rows into `runtime/jobs` with the Library operation ID as the kernel idempotency key, then `runtime/downloads` executes that fixed plan. It marks an event delivered only after durable job registration. Restart or heartbeat expiry changes an active lease to `suspect`/`recovery-required`; safe job checkpoints requeue and resume under a fresh fence. Internal owner recovery snapshots retain operational state; portable user backup format2 excludes executable outbox, mutation receipts and leases rather than transplanting task authority.

`LibraryStore::import_legacy` opens an explicitly selected legacy database read-only and reads one SQLite transaction, including committed WAL rows without modifying the old database. The daemon freezes that snapshot and requests approval before writing to the empty Library. The importer records legacy ID mappings, preserves group hierarchy, membership, order, enabled state and `usedVersion`, and uses the original Profile names when multiple Profiles in one game share a legacy display label. The desktop defaults to custom groups when the Profile has groups and no view preference is saved. Old cache paths and `installedHash` remain unverified migration hints—not artifacts or installation receipts.

In Backup Settings, **Replace current mod library** is separate from the non-overwriting import. It requires a legacy SQLite database and explicit confirmation. The CLI/API request and its approval each require `replaceExisting: true`. Approval binds the frozen source and the current Library revision. The replacement commits in one SQLite transaction; invalid input, a changed Library, or an unsuccessful import does not clear existing data. Export a portable backup first if you want to keep your current profiles. Uninstall active MintCat deployments before replacing the Library. Verified game registrations, physical game files, and unrelated owners are not replaced.

Credential migration is opt-in. Approved secrets go through `CredentialVault`; only opaque keychain references enter Library storage. Configured online sources adopt imported credentials once, without replacing existing credentials. Clearing a source credential does not restore the legacy key.

To sign in as a MintCat supporter, open the avatar menu → **MintCat supporter**, or sign in directly at [vip.mintcat.work](https://vip.mintcat.work/). Choose **Link to MintCat Client** and allow the browser to open MintCat. Copy the access key shown on the portal for that request, then choose **Confirm and sign in** in MintCat. The portal's legacy `mintcat://oauth/callback` does not send OAuth state, so receiving the link alone never signs in. MintCat checks that the key you copied matches the callback before verifying it with the official service.

The native installer/app bundle associates the `mintcat://` scheme with MintCat. If the browser cannot open MintCat (for example, when using an unregistered portable copy), paste the portal key into the supporter dialog and choose **Verify and sign in** instead. The verified key is saved in the system credential store separately from mod source credentials. An active supporter sees a gold **Supporter** badge and can revisit the dialog via **Manage MintCat account**. **Sign out on this device** disconnects the current data directory without restoring an imported key.

To recover a migrated Profile's enabled ZIP/PAK files without replacing memberships or re-downloading, stop the daemon and run `mintcatd --data-dir <directory> restore-legacy-cache --profile-id <id> --expected-content-revision <revision>`. Review the candidates, then repeat with `--apply`. The batch is bound only if every missing enabled input matches its recorded version and passes local archive validation. This verifies the captured bytes, not their remote provenance; game deployment still requires a separate plan and approval.

Cache recovery also accepts supported UE4SS ZIP mods with no PAK (a validated root `main.dll` or a single supported `js/main.js` tree). On the first DRG install without an active receipt, the install preview lists unmanaged UE4SS mod entry points it finds. These paths are not automatically taken over or deleted and may still be loaded by the game. With the game closed, move only mod folders you recognize as obsolete outside `ue4ss/mods` if you want to stop loading them.

The legacy `rc` game key becomes canonical `rogue-core` / `game:rogue-core` during import, including linked profiles, Mods, installations, hints and per-game settings. Source-specific remote namespaces remain migration metadata; this is not a permanent game API alias.

Exports are deterministic logical snapshots. A synced temporary file is atomically linked to a new backup path; exports never overwrite a backup. Portable format2/Library4 archives restore into current Library5, including data-owner settings, without requiring retired stateless UI/source packages. Empty-owner admission, content identity, schema compatibility, credential exclusion and human approval remain mandatory; execution authority is never transplanted.

Cloud backup defaults to the official MintCat HTTPS service at `https://api.mintcat.work/v1/backups`. Sign in from the avatar menu, then open **Backup & Restore → Cloud snapshot sync**. Upload a snapshot with an optional name, or choose **Download**, **Restore**, **Rename** or **Delete** on an existing snapshot. Rename edits the cloud `note` in place; the server must support `PATCH /v1/backups/{id}`. Confirming deletion permanently removes only that cloud copy, not downloaded files or the local library.

**Restore** stages the selected snapshot privately and shows the profiles for approval. Portable snapshots restore into an empty library; legacy SQLite snapshots use the legacy importer instead of overwriting the current database. You can still download a file separately. Old SQLite files may contain sensitive information. New backups contain configuration and mod catalog records, not mod files or live credentials.

Deployments can override the service with `cloud.origin` and `cloud.downloadOrigins` in `runtime.json`. Signed download URLs are restricted to the API origin and permitted storage origins, with no bearer token forwarded to external storage. `cloud.credentialRef` optionally overrides the selected MintCat credential. Without an override, the daemon uses the account signed in from the avatar menu, or an approved legacy MintCat credential until an account is explicitly set or signed out. Offline export and restore do not require sign-in.

Library query and edit commands use the same owner and gate. `games.list`, Profile and group CRUD, paged Mod reads, shared rename, association-only remove, first-wins moves, batch enable/disable, scoped missing-local cleanup, and version downloads all require explicit game/Profile/member IDs. Mutations require idempotency keys and expected revisions; reads never create or activate a Profile. The native desktop bridge, product CLI, and Agent command catalog consume these generated contracts rather than opening Library storage.

```shell
# Exercise the checked-in v0.6 database copy, committed WAL visibility,
# identity/order/version migration, operation-gate races, fencing,
# credential references, durable outbox replay, and export/restore.
cargo test -p mintcat-library-service -p mintcat-daemon
```

```shell
# Call the typed Application API without a GUI. Mutations additionally require
# --idempotency-key and their contract-specific expected revision.
pnpm cli --data-dir ./target/dev-data --environment development api games.list --params '{"pageSize":100}'
```

## Product CLI and game development

`mintcat` connects to standalone `mintcatd`; the desktop need not be running. Builtin services require no signed baseline. Game plugins use an explicit schemaVersion=2 `runtime.json` containing game scopes, repository/trust/policy and source configuration.

On Windows, double-clicking `mintcat.exe` in File Explorer opens the desktop if `mintcat-desktop-vnext.exe` is beside it. Terminal invocations and headless packages retain the CLI behavior.

```shell
pnpm build:cli
pnpm cli --help
pnpm cli --data-dir ./target/dev-data --environment development --json api games.list --params '{"pageSize":100}'
pnpm cli --data-dir ./target/dev-data --json jobs wait --job-id <job-id> --wait-timeout 30
```

Commands, help, pagination and JSON validation share the Application CommandSpec. Mutations require idempotency keys and expected revisions. `jobs.watch` returns retained events and the authoritative snapshot; jobs and approval bindings survive disconnects. `--yes` declares a human request, not approval of a durable action or permission to bypass a stale target.

```shell
pnpm game check modules/game-drg --target aarch64-apple-darwin
pnpm game pack modules/game-drg --target aarch64-apple-darwin \
  --key /path/to/game-signing.seed --output ./target/drg-package
pnpm game release --help
```

`check` and `pack` build only the selected game and validate its required signed payload. Supply the patch archive in the project's `payload/resources/` directory, or use `pack --patch-archive <zip>` to stage it without modifying the source tree. The development launcher uses the latter for the verified OSS downloads; production packaging does not fetch or sign them automatically.

For Windows DRG packages, the tool builds `modules/game-drg/wingdk-hook` from its locked dependencies and appends the resulting `DLLs/d3d9.dll` to the staged patch archive before signing. Supply the original DRG patch archive, not a ZIP already containing that entry. The Steam DLL in the input archive is not replaced.

For mechanism-only verification, `node tools/module-dev/smoke-games.mjs --help` describes isolated TEST-ONLY fixtures using real workers. On macOS it exercises the signed DRG worker against both Steam and WinGDK layouts, including WinGDK discovery through the title folder, pack naming and the save-hook deployment plan. It rejects marker-only archives before deployment. The fixtures are not installable game resources and do not load Windows DLLs.

The worker smoke also checks that both game adapters report all 11,000 overlapping paths from two synthetic PAKs without exceeding the 1 MiB control-frame limit. Large `build.prepare` reports are verified and read from the worker's private workspace before cleanup. `jobs.get` and `jobs.watch` omit over-budget conflict rows from the response and return `summary.conflictCount`; persisted job results and install plans retain the full report.

# Packaging and runtime data

### Local Windows and macOS builds

```shell
pnpm package
# Optionally select an explicit verified game repository:
pnpm package --game-config /path/to/runtime.json --output target/my-app-build
pnpm package --help
```

On Windows x64, `pnpm package` builds an unsigned NSIS installer with both DRG and Rogue Core. Each plugin in the default local repository includes four signed UE4SS deployment files from the pinned `UE4SSL.zip` and Oodle decoding. When UE4SS is enabled, Rogue Core generates its required UE 5.6 INI settings if the signed package does not include an INI template. Valid cached archives are reused; only missing or invalid archives are fetched at build time. The package build rejects a default DRG or Rogue Core release without UE4SS. Users do not need to download a codec or loader separately.

On macOS, the same command builds a builtin-only ad-hoc signed `.app` by default. On either host, `--game-config` selects an explicit schemaVersion=2 repository and reuses its verified packages, trust, policy and source configuration.

Requires installed workspace dependencies and a native Rust toolchain. The builder compiles the static UI and four native components, pins their SHA-256 digests and assembles a verified immutable stage. Outputs are under `target/app-builds/<timestamp>-<pid>/assembled/bundles/` (`nsis/` on Windows, `macos/MintCat.app` on macOS); existing outputs are not replaced.

The Windows NSIS filename includes the release channel and sub-version from `package.json` for previews, for example `MintCat_1.0.0-beta.1_x64-setup.exe`. Stable filenames and the installer's internal Windows version stay numeric. Use the `Final Windows installer:` line at the end of packaging, not the intermediate `compiler/` path printed by Tauri.

Local assembly does not change versions, reset data, ship private keys, publish releases or launch the app. Production signing is separate.

### Local headless ZIP (Windows x64)

```shell
npm run package:headless
# Optional: choose a fresh output directory.
npm run package:headless -- --output target/my-cli-build
```

The ZIP is `target/app-builds/<timestamp>-<pid>/assembled.zip` by default. It includes `mintcat.exe`, `mintcatd.exe`, `mintcat-module.exe` and both verified, locally signed DRG and Rogue Core plugins, without building or shipping the desktop UI. It uses the same local plugin repository as the Windows installer. Use `--game-config <runtime.json>` to select a different verified repository.

This is a local build, not a production-signed release or an upload. Use the manifest-driven CLI assembler below for a formal release.

### Verified release assembly

```shell
pnpm build
target/debug/mintcat-module stage --manifest ./release-input.json
MINTCAT_MODULE_BIN=./target/debug/mintcat-module node scripts/package-cli.mjs --manifest ./assembly.json
# For a staged standard installer, use pnpm package:standard --manifest ./assembly.json.
```

Release inputs and runtime manifests use schemaVersion=2. Assembly inputs require an explicit signing mode and stage-manifest SHA-256 pin. Exact target, builtin binaries and selected game package/scope identities are verified. Builtin-only inputs omit game trust/repository resources. Portable and fixed WebView2 flavors are Windows MSVC-only; fixed WebView2 is a pinned native resource and forbids system-runtime fallback. Production signing/notarization requires explicit credentials.

A complete GUI bundle contains static Workbench assets, `runtime.json`, its immutable release manifest and sibling `mintcat`, `mintcatd` and `mintcat-module`. Game configurations additionally include verified baseline/trust resources. Do not ship a bare desktop `tauri bundle`. The assembler checks embedded assets; acceptance also requires native launch, daemon health and changed interactions.

Shipped CLI/daemon discover the same resource configuration as the desktop: executable siblings for standalone/Windows, `Contents/Resources` in a macOS app, and product resources on Linux. A partial sibling release is an error.

On startup after an app upgrade, the daemon initializes missing game scopes and advances every installed bundled game scope to a newer same-channel release pinned by the app. It uses the existing signature and readiness checks, does not downgrade a scope or switch its channel, and defers an upgrade while an unfinished job uses its current release. Historical tasks and receipts keep their original closures. A replacement bundle with an unrelated trust root does not authorize an automatic upgrade.

If an already confirmed plugin is missing from the local cache, startup can restore the exact signed package from the installed app's baseline. Missing older plugin versions referenced by install receipts do not hide current plugins or delete the receipts; operations that need those historical versions remain blocked until the original signed packages are available.

Custom runtime configurations and updates from a separate repository still use `updates.stage` → `updates.prepare` → `updates.activate` → `updates.confirm` with expected revision, durable idempotency and human activation approval. For legacy ZIP filenames, the default Windows build bundles compatible DRG and Rogue Core workers; upgrading the app does not require repacking or re-importing existing mods.

Source browsing is separate from binary-download authority. mod.io and Nexus can read with empty `downloadOrigins`, but authenticated operations still need broker-managed credentials. Missing authorization is explicit; users may select another configured, game-bound source. UI diagnostics keep credentials and provider response text out of default messages.

`kernel.sqlite3` stores durable runtime state, `config/` owns the Library database, `cache/` owns the default mod cache, `runtime/` owns transport/logs, `state/` owns auxiliary service state and maintenance evidence, and `artifacts/` owns immutable signed packages and cache-directory metadata. Legacy databases are read-only import inputs, never a second active writer. Use `--data-dir` for isolated validation.

In the native desktop, choose **Export diagnostic ZIP** on a failed task, in an error panel, or under **Background service status & recovery**. The ZIP contains the selected error (if any), desktop and daemon versions, the visible plugin inventory with signed package digests, and bounded excerpts from the daemon log and up to six recent non-empty worker logs. For a task with a target profile, `profile-mods.json` lists that profile as it exists at export time: content revision, enabled and disabled mods in load order, source and file IDs, version selections, and known bound artifact digests. It is not a historical task snapshot. Export still works when the daemon is offline, but live status, inventory, and the structured mod list are then unavailable.

**Include database snapshots (not redacted)** adds `kernel.sqlite3` and `config/library.sqlite`. Each is a standalone, consistent SQLite copy including committed WAL data; no running database, WAL, or SHM file is copied directly. This option is off by default because the full databases can contain personal paths, configuration and task history. The archive never includes mod payloads. Common credential lines, URLs, and home and data-directory prefixes are redacted from diagnostic text, not from the database copies. Review the archive before sharing; MintCat does not upload it.

TEST-ONLY local staging and worker execution do not establish licensed-game installation or a clean Windows machine matrix. Authentic patch/optional UE4SS resources and an authorized Windows host remain prerequisites for those checks.

