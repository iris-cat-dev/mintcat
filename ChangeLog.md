## 未发布 / Unreleased

- 安装按点击时的游戏路径、配置、成员顺序和锁定文件执行。选择发生变化会在卸载前停止。不同配置可使用同一个 Mod 的不同版本。
- 列表开关、批量删除和拖放导入遇到写入错误不再留下部分修改。导入逐项提交，失败项可展开查看详情；重新下载只处理失败项。
- 初始化失败可重试，主窗口就绪后才确认热更新。新增本机锁定文件记录和导入命令，本次须更新完整客户端。
- 「设置 → 缓存清理」先扫描再确认。可单独勾选有本机下载记录、已不再使用的在线 Mod 旧包。启动时不再批量删除 `.part`。
- 「选择游戏」可分别查找 Steam 和 Xbox / PC Game Pass 版《深岩银河》。取消不更改路径；切换版本后重新判断是否需要安装 Mod。
- 修复 Windows GNU 打包对 `cargo-xwin` 的误依赖，并对齐 Tauri 和深链接插件版本。`pnpm package --local` 可生成不带更新签名的测试安装包。
- 移除独立的 Steam 加速器。网络代理和 MintCat 反代设置不变。曾启用加速的用户请在升级前用旧版停止加速、恢复 hosts，并按需卸载旧版安装的根证书。新版不会修改这些系统设置。
- 请求、下载、测速、热更新和客户端更新共用网络代理设置。直连和反代共用重试次数，遇到 401、403、404 不再反复请求同一地址。此次网络改动需要完整客户端更新。
- 首页 Mod 列表新增固定表头，缩窄标签列，为长模组名称留出更多空间。点击「名称」切换排序，勾选模组后可直接在表头批量操作。
- 删除列表底栏，将「已启用 / 总数」移到顶部搜索框右侧。房间同步说明可点击表头查看。
- 分组展开、折叠不再等待动画。统一列表行高，按需加载版本选择器和操作菜单，减少滚动卡顿。
- 鼠标拖过页面时不再误选文字，输入框和错误详情仍可选中复制。
- 报错弹窗将失败数量移到标题旁，先显示原因，展开「完整报错」可查看并复制详细信息。
- 恢复 DRG 和 Rogue Core 的 Nexus Mods 搜索、链接导入、指定文件下载和更新。支持 Premium 直连、免费账户网页确认和 `nxm://` 回调。
- 升级与导入旧库时修复来源识别，保留可恢复的文件锁定。mod.io 提示文件有潜在风险时，先暂停下载并请求确认。
- ZIP 内多个 PAK 按路径顺序合并，冲突检查覆盖整个压缩包。「压缩 Mod Pak」默认关闭，修改后重新保存生效。需要完整桌面更新。
- 勾选多个 Mod 后可批量移动或拖到其他分组。按配置记住折叠状态，本地 Mod 右键可在文件管理器中显示。
- Install from the selected game, profile, order and pinned files. A changed selection stops installation before uninstall. Profiles can keep different versions of one mod.
- List toggles and bulk removals are atomic. Each import commits independently. Expand failed items for details or retry just the failed downloads.
- Retry failed startup without accepting a broken frontend update. This release requires the full desktop update for profile-specific files and transactional imports.
- Preview cache cleanup in Settings. Unused online archives with local download receipts are opt-in. Startup no longer purges `.part` files.
- Find Steam and Xbox / PC Game Pass installations of DRG separately. Cancel keeps the old path. Installation checks now distinguish game locations.
- Windows GNU builds now use Cargo with MinGW and matching Tauri and deep-link versions. Use `pnpm package --local` for a test installer without an updater signature.
- Removed the standalone Steam accelerator. Network proxy and MintCat relay settings are unchanged. If you used the accelerator, stop it in the old version to restore hosts before upgrading, and remove its root certificate if no longer needed. This version does not modify those system settings.
- Requests, downloads, server probes, hot updates and desktop updates now use the same proxy settings. Direct and relay attempts share one retry limit. HTTP 401, 403 and 404 no longer trigger retries against the same URL. Requires the full desktop update.
- The Mod list now has a fixed header and a narrower Tags column to make room for longer names. Click Name to change the sort order or select mods to show bulk actions in the header.
- Moved the enabled / total count next to search and removed the list footer. Click the Room sync header for details.
- Groups now open and close without an animation delay. Fixed row heights and on-demand version pickers and menus reduce stutter while scrolling.
- Dragging across the interface no longer selects text. Text in input fields and error details remains selectable.
- Error dialogs now show the failure count beside the title and the reason below it. Expand **Full error** to view and copy the details.
- Restored Nexus Mods search, import, file selection, downloads and updates for DRG and Rogue Core, including Premium links, free-account confirmation and `nxm://` callbacks.
- Recognize legacy sources and recover file pins during upgrades and imports. Pause for confirmation when mod.io flags a potentially risky file.
- Merge all PAKs in a ZIP in path order and scan them all for conflicts. **Compress Mod Pak** defaults to off and takes effect on the next save. Requires the full desktop update.
- Move checked mods together from the toolbar or by dragging. Profiles remember collapsed groups. Right-click a local mod to show it in the file manager.

## 0.5.5

**Full Changelog**: https://github.com/iris-cat-dev/mintcat/compare/v0.5.3...v0.5.5

下载地址 / Download：https://github.com/iris-cat-dev/mintcat/releases

# 中文

## 新增

1. 新增框架（Framework）设置，可以禁用 UE4SS 提高部分掉帧玩家体验。
2. 新增前端资源与安装器运行时更新机制，支持独立热更新前端和 runtime。
3. 前端 Mod 列表新增序号方便用户定位 Mod。

## 优化

1. 优化 “Buyable Mission” Mod 缺少选项的问题。
2. 优化暗色主题显示不明显问题。
3. 优化滚动条不明显问题。
4. 优化 TreeView 版本选择交互与样式展示。
5. 优化搜索框，支持动态过滤与更清晰的搜索交互。
6. 优化下载流程，补充断点续传、重试、缓存校验和下载状态更新。
7. 优化分组删除、在线 Mod 不可用、下载失败等场景的错误提示。
8. 优化状态栏、标题栏、菜单栏和引导流程中的部分 UI 表现。
9. 优化本地化文案，统一中英文提示与错误信息。
10. 优化请求日志脱敏，减少 token、鉴权参数等敏感信息暴露风险。
11. 优化 Mod 批量启用和批量禁用。
12. 优化TreeView 文件夹排序能力。

## 修复

1. 修复切换 Profile、启停 Mod 或更新在线 Mod 后部分场景不会正确刷新 TreeView 状态的问题。
2. 修复在线 Mod 更新后版本、下载进度、缓存路径与更新时间戳不同步的问题。
3. 修复安装前本地缓存缺失或在线版本变化时未自动补齐下载的问题。
4. 修复部分分组删除和下载失败场景下错误处理不一致的问题。
5. 修复 RougueCore 启动失败问题。

## 重构

1. 重构 runtime 加载、校验、更新与资源路径处理，支持后续 DLL/独立运行时热更新。
2. 重构 Pak 资源集成、冲突序列化与音频 Pak 处理流程。
3. 重构网络层，新增 `NetworkClient`、路由策略、认证解析和统一请求类型。
4. 重构 ModMapper、资源处理和部分 ViewModel 初始化流程。

# English

## New

1. Add Framework settings, allowing UE4SS to be disabled to improve the experience for some players affected by frame drops.
2. Add frontend asset and installer runtime update mechanisms, supporting independent hot updates for the frontend and runtime.

## Improvements

1. Improve missing options for the “Buyable Mission” mod.
2. Improve low-contrast display issues in the dark theme.
3. Improve scrollbar visibility.
4. Improve TreeView version selection interaction and styling.
5. Improve SearchBox with dynamic filtering and clearer search behavior.
6. Improve the download flow with resume support, retries, cache validation, and download status updates.
7. Improve error messages for group deletion, unavailable online mods, and download failures.
8. Improve selected UI details in the status bar, title bar, menu bar, and onboarding flow.
9. Improve localization strings and align Chinese/English prompts and errors.
10. Improve request log sanitization to reduce exposure of tokens and authentication parameters.
11. Improve batch enable and disable actions for mods.
12. Improve TreeView folder ordering support.

## Fixes

1. Fix TreeView state not refreshing correctly after profile switches, mod enable/disable actions, or online mod updates in some cases.
2. Fix version, download progress, cache path, and timestamp data not staying in sync after online mod updates.
3. Fix missing automatic downloads before installation when local cache is missing or the online version has changed.
4. Fix inconsistent error handling for some group deletion and download failure cases.
5. Fix RogueCore startup failure.

## Refactoring

1. Refactor runtime loading, validation, update handling, and asset paths to support future DLL/standalone runtime hot updates.
2. Refactor Pak asset integration, conflict serialization, and audio Pak handling.
3. Refactor the network layer with `NetworkClient`, route policies, auth resolving, and unified request types.
4. Refactor ModMapper, asset handling, and parts of ViewModel initialization.
