# Mod 安装顺序与安装状态

**安装使用当前配置的完整树，不是搜索结果、勾选行或虚拟列表挂载的行。** 禁用项仍有自己的位置，但本次安装会跳过它。

## 从数据库得到有序列表

`src/storage/dao/ProfileDAO.ts` 的 `getProfileTree(profileId)` 用一条 `UNION ALL` 查询读取 `profile_folders` 和 `profile_mods`，按 `parent_folder_id` 归入同级。每一层按 `sort_order` 升序；相同值时分组在成员之前，同类型按记录 ID 升序。按树的显示顺序深度优先遍历，得到 `orderedMods`。`getProfileMods` 使用同一序列。

例如根层依次为分组 A、Mod D、分组 B，A 内依次为 Mod X、子组 C，C 有 Mod Y，B 有禁用的 Mod Z。完整顺序是 X、Y、D、Z，安装输入是 X、Y、D。折叠 A 或只搜索 D 不影响它。不能把不同分组的 `sort_order` 拿来做全局排序。

- [移动与排序](./tree-drag-and-drop.md)在事务中更新相关同级的位置。启用或禁用不重排。
- 新导入成员追加到目标分组末尾；重复导入不改变位置。孤立的历史记录在读取时显示到根层，不做破坏性修复；循环分组会中止读取。
- DRG 和 Rogue Core 都按列表顺序处理 Mod。同一 ZIP 内的 PAK 按完整成员路径排序，统一目录分隔符并忽略 ASCII 大小写；同名时按归档顺序。普通资源路径冲突时先写入者优先。冲突检查会扫描所有 PAK，同一 Mod 内的重复路径不算跨 Mod 冲突。某个成员损坏时报告路径，不发布部分结果。
- 只有不含 UE4SS 内容的单 PAK 音频包可以直接复制。多 PAK 包仍需合并，混合包中的 UE4SS 内容按原规则处理。

## 安装流程

首页保存和标题栏启动共用 `installCurrentProfile`。`InstallService.submitInstall` 固定游戏、目录和配置，等待该配置已提交的列表操作，按完整树获取启用成员。`loadOrderedMods` 用四次批量查询读取库、版本、文件及状态，再按成员顺序组装；锁定文件按配置额外批量读一次。队列只传请求 ID 和目标 ID，不序列化签名下载地址。

`ModInstallTask` 从请求取出快照，刷新未锁定的在线项并[并行准备文件](./mod-update-download-flow.md)。找不到本地文件、锁定版本不可用或准备失败时，不卸载原有安装。`assertPlan` 在跳过安装或卸载前核对活动游戏、路径、配置、启用项顺序、版本和房间同步选择。下载完成顺序不改变安装输入。

`InternalAssetService` 只准备目标游戏的蓝图和启用的 `UE4SSL.zip`，仅接收模式跳过蓝图。安装和首页检查共用资源选择逻辑：同渠道优先使用有效的较新 ZIP，同版优先用缓存。随包的 `game-assets/` 只读，切换渠道后仍可兜底，但其版本不参与新渠道的更新比较。

清单不可用或下载失败时，有有效本地资源就提示并继续；缺少必需资源或用户取消则停止，不先卸载。只有下载通过 MD5 和 ZIP 检查后才替换缓存文件并记录版本。随包版本不会被写成下载版本。

`inspectManifest` 把已启用的 Mod 路径按顺序排列，末尾附 UE4SS、DRG 和 RC 资源路径。`src-tauri/src/integrator/commands.rs` 的 `install_manifest_stats` 在阻塞工作线程批量扫描，沿用当前 WebView 的文件权限，返回对应位置的大小、毫秒修改时间及解包目录标记。目录检查只用于 Mod 路径。缺失路径保留占位，不能让后续文件与成员错位。

清单包含目标游戏主 PAK 路径、顺序、Mod 标识、文件状态、UE4SS 模式、`compressModPak`、内部资源和适用的房间同步信息。它用于判断变化，不是内容完整性证明。切换 Steam 与 Xbox / PC Game Pass 或移动游戏目录后，即使列表相同，也不能沿用另一处安装记录。

「框架设置 → 压缩 Mod Pak」对应 `integrator.compressModPak`，默认关闭。提交安装时固定开关，开启后 DRG 和 Rogue Core 都使用 Zlib 写入合并包。切换后或旧清单缺少多 PAK 标识时，下次保存会重建合并包。安装和冲突检查前，前端通过 `integrator_capabilities` 确认桌面端支持多 PAK 和压缩，旧客户端需要完整更新。

主页发现配置没有成功安装记录或与当前游戏安装记录不一致时，无需再逐个检查文件。只有已安装 MintCat、没有解包目录且当前清单与配置、游戏两份记录都一致时，安装任务才会跳过重装。解包目录中的文件修改不一定改变目录时间，因此不能只依赖目录时间跳过安装。

## 写入边界

`IntegrateApi.install` 先监听 `install-success` 和 `install-error`，再调用 `install_mods`。宿主根据主 PAK 路径选择 `Drg` 或 `RogueCore`，把有序列表、UE4SS 选项、压缩开关和当前游戏的资源路径组成 `InstallRequest`。两款游戏通过 `mintcat-game-core` 的 `InstallRequest::process_mods` 按原序处理，房间同步使用同一成员下标对应暂存文件。

`mintcat-game-drg/src/pak_integrator.rs` 和 `mintcat-game-drgrc/src/pak_integrator.rs` 先生成临时 PAK，完成后再发布到目标路径。`GameIntegrator::install` 返回时间戳（Unix 秒）或错误，`InstallProgress` 只传递日志和进度。宿主统一发送一次安装终态，单个 Mod 失败时保留名称和根因。安装成功后任务才保存配置和游戏的安装清单标识。

`saveInstallHashes` 用一条 UPSERT 同时写入捕获的配置和游戏标识。启动前再次核对目标。文件系统安装和 SQLite 写入不是一个可整体回滚的事务。

临时 PAK 防止把半成品发布为正式文件，**不是整个游戏目录的事务**。旧版本卸载、其他游戏文件和数据库写入不随该文件一起回滚。Windows Game Pass 走 WinGDK 路径；房间同步仅面向有对应资源并启用 UE4SS 的 Steam DRG，不对 Game Pass 或 Rogue Core 启用。
