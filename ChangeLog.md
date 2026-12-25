## 1.0.0-beta.1

- Windows 安装包默认内置已验证签名的 Deep Rock Galactic 和 Rogue Core 游戏插件。
- Windows 新增 `npm run package:headless`，一键生成默认包含 DRG 和 Rogue Core 签名插件、不含桌面 UI 的本地 CLI ZIP。
- Windows 安装器使用与桌面程序相同的 MintCat 应用图标。
- Windows 在资源管理器中双击 `mintcat.exe` 会打开主窗口；终端调用和纯 CLI 包的行为不变。
- 修复 Windows 安装包缺少 Tauri 安装类型标记和 Rust 条件编译警告；桌面生产构建移除仅供 React Server Components 使用的依赖指令，并拆分过大的 JavaScript 块。
- 修复拉取代码后本地 `Cargo.lock` 过期导致 `pnpm package` 失败的问题；打包前自动同步锁文件，编译仍使用 `--locked`。
- 移除各页面顶部标题区，将页面主操作按钮（如添加模组、一键安装、刷新等）统一移至顶栏居中对齐。
- 模组列表新增「紧凑 / 详细」显示模式切换并持久化保存：紧凑模式以单行高密度展示更多模组，详细模式以双行展示来源、版本状态、更新时间与更多标签。
- 外观与偏好设置新增「二次元背景」开关，开启后在窗口叠加随机二次元背景图。
- 应用 `version` 固定为三段数字（`x.x.x`）；侧栏从独立的发布渠道和子版本字段拼出 `v1.0.0-beta.1`。
- Windows NSIS 安装包文件名带发布渠道和子版本（如 `MintCat_1.0.0-beta.1_x64-setup.exe`），安装器内部版本仍为 `1.0.0`。
- 模组列表拖动时不再选中文字；Windows 桌面禁用 `Ctrl+F` 网页查找，保留 `Ctrl+K` 模组搜索。
- 游戏适配器的版本不再随桌面升版，保持 Worker 描述符与已签名插件清单一致。
- 精简首次启动、旧版数据迁移、默认配置与一键模组安装流程。
- 加快桌面启动、消除模组管理切页闪烁，并统一主题样式与中英文文案。
- 恢复桌面剪贴板识别：复制一条或多条 mod.io 模组链接会自动打开「添加模组」并预填链接，确认后才添加和下载。可在「设置 → 外观偏好」关闭。
- 修复通过 mod.io 链接添加纯数字短名模组时找不到资源或添加到其他模组的问题（例如 `mod.io/g/drg/m/99`）。
- DRG 保留 mod.io、ModCat 和本地模组来源，不再提供 Nexus Mods；Rogue Core 的来源不变。
- 修复通过 Nexus Mods 网页链接添加 Rogue Core 模组时，误读详情时间和文件编号导致的「来源数据无法读取」错误。
- Rogue Core 通过 Nexus Mods 链接指定文件时，添加和下载授权都保留所选版本，不再跳到最新版。文件大小优先读取精确字节数，避免按取整后的 KB 校验下载。
- 恢复 Nexus Mods 内置下载窗口。Premium 可直接后台下载；免费用户在弹窗内登录并点击「Slow Download」，MintCat 收到授权后会自动关窗并继续下载，无需复制链接。误关窗口可从任务中心重新打开。
- DRG 的 mod.io 搜索默认使用官方游戏专属接口；Windows 默认安装包复用旧开发缓存时会更新 API 地址，不改动自定义来源地址或游戏插件签名。
- 网络代理设置新增「302 加速」预设，选择后自动填入 `http://127.0.0.1:80`，保存后由后台使用。
- 移除「矿纸白」主题，默认使用「石墨黑」。原先使用矿纸白的用户会自动切换到石墨黑，其他主题偏好保持不变。
- 下载管理显示任务创建时间，后台任务和活跃下载统一按创建时间从新到旧排列。
- 模组管理按游戏分别跟踪安装和卸载，DRG 的任务不再禁用 Rogue Core 的操作，反之亦然。目标游戏运行时仍禁止部署，并明确提示只需退出目标游戏。
- 修复「模组管理」一键安装在切换页面后丢失进度、打包后不继续写入的问题。安装会在后台继续，返回后显示当前进度或已安装状态，无需重新安装。
- 修复一键安装打包超过约一分钟后停在「等待确认」的问题；普通安装会在打包完成后自动写入游戏目录，接管非 MintCat 管理的旧模组文件仍需确认。
- 修复 DRG 和 Rogue Core 在安装或打包准备时，逐文件冲突报告超过 1 MiB 导致插件通信中断的问题。大型报告改用校验过的临时工件；任务查询保留冲突总数，完整明细仍保存在任务记录中。其他消息超限时，技术详情会显示插件、方法、实际字节数和上限。
- 修复旧库迁移后多个配置显示同一名称、已导入分组被来源视图隐藏的问题；获批迁移的 mod.io / ModCat 凭据可直接用于在线来源，已配置的 MintCat 云备份可使用迁移的 MintCat 凭据。
- 备份设置新增「替换当前模组库」：确认后可从旧版 SQLite 原子恢复已有模组库，导入失败时保留现有数据；普通导入仍不覆盖。
- 旧版数据导入、模组库替换和便携备份恢复在确认前及完成后，按游戏列出各配置的模组总数和启用数（含空配置）；导入汇总将全库模组数标为「模组库记录」。
- 修复 Rogue Core 正式版主 PAK 使用 Oodle 和 UE 5.6 注册表格式时无法关联的问题。Oodle 解码编入签名游戏插件，随 Windows 安装包交付，无需运行时下载 DLL；生成的模组 PAK 仍不会覆盖游戏注册表。
- DRG 支持 Microsoft Store / PC Game Pass 的 WinGDK 目录识别和模组安装；Windows 桌面可通过已注册的商店应用启动游戏。签名存档钩子将模组自定义槽位重定向到独立文件，玩家主存档继续由游戏处理。Steam 不变；商店版游戏内存档和 UE4SS 加载仍需 Windows 实机验证。
- 修复 DRG WinGDK 存档钩子构建时的 `target_os = "qnx"` 警告：将间接依赖 `inventory` 锁定在未引入该条件的 `0.3.25`。
- 恢复 Windows 默认安装包内置的 DRG UE4SS：将固定版本归档中的四个加载器文件校验并签入 DRG 插件；缺少资源时拒绝打包，安装后无需单独下载。
- 修复 Windows 默认包缺少 Rogue Core 的签名 UE4SS 资源、导致已启用 UE4SS 的配置无法准备安装的问题。Rogue Core 安装时自动生成 UE 5.6 所需的配置；重新生成本地插件仓库时沿用原有信任根。
- 修复 DRG、Rogue Core 无法安装包含根目录 `main.dll` 但没有 `.pak` 的原生模组 ZIP（如 Sakura_CPP_MeowChat）。Windows 默认安装包更新内置签名插件，覆盖安装后无需重导入已验证的模组。仍需启用 UE4SS 并批准原生代码执行。
- 本地模组右键新增「打开到资源管理器」：能找到旧版原文件时定位原文件，否则定位 MintCat 保存的缓存。
- Deep Rock Galactic 与 Rogue Core 的「选择文件」支持一次多选 `.zip` 和 `.pak`，导入当前配置的目标分组；单个文件失败不影响其余文件，完成后汇报结果。
- 批量「移动到分组」一次提交全部所选模组，成功后统一刷新列表，不再逐项跳动或闪烁。
- 修复选中多个模组后拖入文件夹时只移动一项的问题；多选右键菜单只保留批量移动入口。
- 搜索模组后无需清空关键词，即可通过菜单移动单个或多个模组；在自定义分组视图中也可跨组拖拽，搜索时不调整组内顺序。
- 自定义分组展开或收起后仍会保存状态，但保存成功时只更新该分组，不再重新读取整个模组列表。
- 展开或收起自定义分组时不再禁用列表和工具栏按钮，拖柄与折叠按钮不会闪动；只改折叠状态也不再将已安装的配置标记为待应用。
- 大型模组列表只渲染视口附近的行；后台状态未变化时不再刷新界面，拖影跟随指针也不重绘列表。
- 列表排序一次保存整套组内顺序并刷新列表，不再逐个模组写入和重读；分组归属不变。
- 设置支持打开、更改下载缓存目录和恢复默认。新缓存立即写入所选位置；已有缓存留在原处并继续可用。配置目录也可直接打开。
- 草莓奶霜主题的启用、凭据、任务完成和后台连接状态统一使用莓果粉；错误和警告保留各自的提示色。
- 模组管理不再显示后台任务「正在修改内容」的例行横幅；安装进度、写入保护和需要恢复的警告保留。
- 模组列表的「适配游戏」优先显示最高版本；悬停提示按版本号从高到低列出全部适配版本。
- 桌面主窗口重开时恢复上次关闭前的位置、大小和最大化状态；原位置已不在可用屏幕上时，使用系统默认位置。
- 草莓奶霜（粉色）主题加入全屏动漫背景图（`loliapi.com/acg/pc/` 低透明覆层），并将默认主题调整为草莓奶霜；已手动保存其他主题偏好的用户不受影响。
- 收起后的左侧导航更窄，展开宽度不变。
- 统一四套主题的中文名称为四个字；已保存的主题选择不变。
- Windows 保存系统凭据失败时，诊断 ZIP 的 `logs/daemon.log` 保留错误类别和可用的 Win32 错误码，不记录令牌、凭据名称或系统错误原文。
- 加快 DRG 与 Rogue Core 模组打包：直接读取已授权的游戏主 PAK，合并包只写入和压缩一次，发布前仍逐条校验内容。
- 「模组管理」一键安装与「安装与打包」恢复实时阶段提示：检查在线版本、下载、扫描和合并时显示当前模组及数量，读取主 PAK、应用补丁、写入和校验时显示具体阶段，便于定位耗时步骤。
- 修复导入旧版 SQLite 存档后，空名称模组导致模组列表校验失败、`-` 版本被误固定，以及只读目录中 WAL 模式数据库无法冻结读取的问题。
- DRG 模组因包内文件路径无法识别而安装失败时，直接提示出错模组，并建议换用修正版或暂时禁用，不再误导用户检查游戏安装目录。
- 重新应用模组时，清理有效安装收据中已不在新计划里的受管 DLL、脚本及其他独立文件；有原始备份时恢复原件，外部改动保留并记录在收据中。
- 迁移配置可恢复不含 `.pak` 的有效 UE4SS DLL / JS 缓存 ZIP，无需重导入模组；实际部署仍需安装批准。
- DRG 首次应用会列出未被接管的 UE4SS 模组入口，提醒它们可能继续加载，不自动删除第三方文件。
- 修复 DRG 和 Rogue Core 打包 ZIP 模组时只读取第一个 PAK 的问题。现在会合并全部 PAK；同一路径冲突时，按 ZIP 内路径排序靠前的 PAK 优先。
- 重新打包或准备安装时会读取已授权的本地模组原文件或目录，使用最新内容。找不到原件时仍可用导入时的副本；旧记录没有保存原件路径的，需要重新导入一次。
- 减少 DRG 和 Rogue Core 的打包磁盘占用：直接读取游戏主 PAK 和已授权的模组包，不再整包复制；准备安装时只计算旧文件的校验值。保留最终产物校验和安装回滚备份。
- 修复旧任务记录失效时，模组已经安装完成却仍显示「写入目录」的问题。安装进度条增加「取消安装」；若文件替换已经开始，则等待后台安全完成，不强行中断。
- 修复桌面端空闲时后台反复重启、刷新游戏支持插件偶发提示「后台连接失败」的问题。关闭应用后仍会自动回收空闲后台，重新打开时会等待旧实例释放模组库。

## 模块化重构（工作区）

### 桌面工作台与磁盘占用（未发布）

- 左栏可折叠，游戏设置、存储、备份、网络与外观直接可达。保留顶栏快捷工具和底栏诊断；按 F1 查看当前页面的操作步骤。
- 「备份恢复 → 云端快照同步」可直接恢复、重命名或删除指定备份。恢复前可核对配置，删除前需确认且不影响本机文件；重命名沿用旧版备注，需要云端服务支持。
- 模组列表分开显示模组版本、适配游戏与精简标签。勾选行首或表头即可批量操作。添加旁的「同步订阅」读取 mod.io 订阅，启用旁的「房间同步」选择 DRG 联机要分享的模组。
- 模组列表的「详细」模式显示在线模组封面。旧存档缺图时，滚动到对应模组即可自动补全并保存封面地址，无需重新导入。修复部分旧存档的更新时间显示为数万年后的问题。
- 「下载管理」更名为「任务中心」。模组下载、导入、更新和安装共用紧凑列表，按进行中、待处理、已完成、已取消筛选。失败原因和解决入口直接显示在任务下方，底栏任务列表滚动时仍可打开任务中心。
- Windows 新增模组缓存避开 C 盘和系统卷。更改目录不搬旧文件；可单独校验搬迁，或按盘预览并确认清理。在线旧版本默认保留。
- 修复 Windows 游戏插件运行时，模组下载并校验完成后仍因缓存目录被占用而失败的问题。重试同一文件时可复用保留的完整下载断点。
- 相同受管文件跳过重复写入，安全提交后释放中间备份；保留恢复和卸载所需原件。下载断点和打包工作区跟随缓存位置。
- 历史安装记录移到「设置 → 存储空间」，按游戏目录查看安装时间和文件数；「安装与打包」只保留当前部署和卸载入口。
- 空间不足时显示已知的盘符、缺口及清理入口。区分授权失效、目录占用、后台断开和失效任务记录。修复 Windows 代理子进程因缺少系统目录环境变量无法启动的问题。
- 下载和安装失败时，显示已知的模组名、原因及处理方法。可从任务定位原配置中的模组，或直接打开授权、存储、恢复页面。只有确认过写入结果才说明版本未变、未写入游戏或已回滚。需要恢复或结果未确认的记录不会被清空。
- 搜索授权可在原页完成，设置保存冲突保留草稿。后台断开不再误报加载成功，同一次断连只通知一次。技术详情默认收起，诊断包默认不含数据库快照。
- 修复 Agent 助手建组后在原对话里移动或排序模组时报 `TARGET_MISMATCH`。助手跟进同一配置的内容版本，外部并发修改仍会阻止基于旧版本的写入。

**Workbench and disk usage (unreleased)**

- Collapsible navigation, page-specific F1 help, top shortcuts and status-bar diagnostics. Select rows in the table header for batch actions. Game compatibility and mod versions are separate; tags expand on demand.
- Sync mod.io subscriptions next to Add mods. Choose DRG Room sync separately next to Enable.
- Detailed view shows online mod covers. Missing cover URLs are fetched and saved as you scroll, without reimporting your library. Fixed update dates thousands of years in the future on some legacy imports.
- Downloads is now Task Center. Filter mod downloads, imports, updates and installations by status. Failed tasks show the cause and next action inline. The shortcut to Task Center stays visible while scrolling the status-bar task list.
- New Windows mod caches avoid C: and the system volume. Moving verified files is separate from changing the destination. Preview cleanup by drive; older online versions are optional.
- Fixed a Windows cache lock that blocked verified mod downloads while game plugins were running. Retrying the same file can reuse the complete download checkpoint.
- Skip unchanged managed files and release intermediate backups after a safe commit. Keep originals for uninstall and recovery. New partial downloads and build scratch follow the cache location.
- Moved previous installations to Settings → Storage, grouped by game folder with dates and file counts. Install & package shows only the current deployment and its uninstall action.
- Show actionable storage, authorization, lock and task errors. Keep Windows socket initialization working in the isolated proxy process.
- Failed downloads and installs name the affected mod when known and link to the original profile, authorization, storage or recovery. File and version changes are reported only when confirmed. Clearing finished tasks keeps records with an unknown outcome or pending recovery.
- Authorize a source directly in search. Keep settings drafts on a save conflict. A disconnected service no longer reports a successful load or sends repeated alerts. Technical details start collapsed; diagnostic exports exclude database snapshots by default.
- Fixed `TARGET_MISMATCH` when moving or reordering mods after creating a group in the same Agent conversation. The assistant follows the bound profile's content revision without bypassing concurrent-edit checks.

### 桌面包标识

- 桌面开发、验证与发布构建统一使用 `work.mintcat.vnext`；正式版默认直接使用该应用数据根目录（不再嵌套 `vnext`），调试版使用 `dev`，配置目录和默认缓存目录精简为一级 `config/` 与 `cache/`。升级启动时在目标为空且后台空闲的前提下带锁自动迁移已有旧目录布局（含 WAL、自定义缓存记录与断点路径），不覆盖非空新数据，也不删除旧包标识的数据。

### Windows 开发启动

- 修复 `pnpm dev` 在无 `Cargo.lock` 的新检出中无法构建守护进程、在 Windows 无法调用 Tauri CLI，以及新版 ZIP 依赖导致的编译错误。
- 修复 Windows 守护进程初始化 Agent 和 Library 数据时误用 Unix 目录同步的问题；文件同步和原子重命名仍在各平台执行。
- `pnpm dev` 首次启动从杭州／新加坡 OSS 下载固定版本的 DRG 与 Rogue Core 补丁，校验 SHA-256 后构建并签发两款本地插件。再次启动复用本地签名仓库；手动配置优先，生产签名流程不变。
- 修复 Windows 旧版 SQLite 快照同步失败；导入时可明确排除旧 OAuth 凭据，获批迁移的凭据仅写入系统凭据库。
- 修复 Windows 游戏文件事务同步与目录锁冲突识别；重复发布同一内容时保留已有工件。可恢复导入配置的旧 ZIP/PAK 缓存，保留配置顺序和版本选择。
- DRG 重新登记时保留旧安装 ID；启用签名 UE4SS 后，同一 ZIP 内的 PAK、DLL 和 JS 均纳入安装计划。
- Windows 上的签名游戏插件改为无窗口启动，避免在工作台旁弹出黑色控制台；插件通信和错误日志保持不变。
- 修复 Windows 安装版启动时桌面主程序弹出黑色控制台的问题；窗口材质不受支持时仍使用纯色背景。
- Windows 安装器在覆盖安装或卸载前检查当前安装目录中的桌面与后台进程，避免残留的 `mintcatd.exe` 锁住安装文件；其他目录的实例不受影响。
- Windows 上的 `pnpm package` 默认生成包含 DRG 与 Rogue Core 的本地 NSIS 安装包。没有缓存时准备两款已签名插件，缺少任一插件或验签失败时不生成默认安装包。
- 桌面自动启动的后台在没有客户端连接且没有执行中的任务时，会在短暂空闲后正常退出并回收游戏插件进程。手动启动的后台不受影响。
- 自动生成的开发配置补齐 mod.io、ModCat 和 Nexus Mods 在线来源。未授权时，「在线模组」恢复官方密钥获取入口和保存引导；已有插件签名和手动配置不变。
- 模组 ZIP 归档扫描与导入（UE4SS 加载器、Unreal Pak 引擎、本地导入）支持非 UTF-8 编码条目名（优先严格 UTF-8，回退 GB18030/GBK、Shift-JIS、EUC-KR、Windows-1252），同时保留路径穿越、NUL 字节、保留文件名与大小写冲突校验，修复中文 Windows 打包模组在 `install.plan` 时报 `ZIP entry name is not UTF-8` 或误判重名冲突的问题。
- 覆盖安装新版后，DRG、Rogue Core 等所有内置签名游戏插件在后台启动时升级到同频道的更新版本，不降级、不切换频道，保留模组库、缓存与安装记录。原先被旧插件拒绝的 GBK 等旧编码 ZIP 模组无需重新压缩或导入。
- 修复 Windows 覆盖安装后，插件缓存或旧安装收据引用的插件缺失时，DRG 和 Rogue Core 都不显示的问题。后台从安装包恢复当前签名插件；缺少旧插件只阻止依赖该版本的操作，保留安装收据和模组库。
- 安装与打包失败时在后台结构化错误（`details.failedMod`）与前端提示卡片/技术详情中明确展示出错模组名称与标识（含游戏适配器错误与配置输入校验错误），便于快速定位问题模组。
- DRG 兼容包构建失败时，「技术详情」保留底层错误原因和相关资源路径，可区分蓝图序列化、PAK 路径冲突和写入错误，不再只显示 `Failed to write MI_SpawnMods asset` 等外层提示。
- 修复 DRG 一键安装遇到模组自带旧版 `MI_SpawnMods` 等集成资产时报 PAK 路径重复的问题。安装以签名补丁和重建的游戏蓝图为准，保留模组的其他内容；仅打包不受影响。

### 首次启动

- 首次启动引导改为嵌入主窗口内的三步专注流程（欢迎与方式选择、导入旧数据、关联游戏目录），不再弹出独立窗口；内置实时主题与语言切换，可随时跳过并在空模组库或用户菜单重新打开。
- 主窗口以只读元数据方式扫描本机历史版本 MintCat / MINT 数据目录（0.5/0.6 SQLite、0.4/0.3/0.2 JSON 及旧版 vNext），支持在可迁移的旧版 SQLite 条目旁一键发起导入或打开对应目录，也可通过顶部按钮选择其他数据库或恢复便携 `.json` 归档；所有导入动作统一使用单次应用内确认弹框（默认不导入凭据，取消时自动拒绝后台动作），完成后展示迁移数量汇总与提醒。
- 精简全局操作确认体验：旧版导入、便携归档恢复、配置应用与卸载、安装/打包、Agent 助手及代理系统操作均统一使用轻量应用内确认弹框替代原有双重审阅卡片、原始 JSON 弹窗与浏览器原生 `window.confirm`，底层仍保留后台 `actions.approve` / `actions.reject` 与修订号校验安全机制。
- 游戏目录步骤改为先通过顶部选择器切换游戏，再按需扫描当前所选游戏的 Steam 安装目录并支持一键注册或手动浏览；进入已注册游戏的模组管理或在线模组页且尚无配置时，自动创建并选中「默认配置」，无需先手动新建配置即可直接添加与部署模组。
- 游戏目录引导以常规路径格式显示 Steam 候选和已关联目录，长路径可换行，提交给后台的路径保持原样；关联失败时可展开技术详情查看原因。
- 已登记游戏目录、但尚未创建模组配置时，仍可迁移 0.5 的 SQLite 数据。迁移保留已验证的安装目录，不覆盖现有配置，并在后台完成后显示结果。

### 在线模组

- 在线模组列表点击「添加」直接一键加入当前配置并开始下载缓存，不再每次弹出配置窗口，卡片实时显示「已添加」状态并在底部提供「前往模组管理一键安装」快捷跳转；如需指定子分组或调整前置依赖，仍可点旁边的分组选项按钮。
- 模组下载遇到超时或断流时会自动重连最多两次。服务器确认文件和续传区间有效时从已下载位置继续；重试耗尽后仍保留可用断点。
- 修复 ModCat 版本状态为空、审核结果位于嵌套字段时无法添加和下载的问题。
- 简化全流程模组安装为真正的一键安装：在「模组管理」点击「一键安装」或在「安装与打包」点击「一键安装到游戏」，自动完成旧版缓存复用、缺失在线模组补下载、格式识别、打包与写入游戏目录，常规安装不再中途弹出多余确认框（仅在检测到需接管非 MintCat 遗留文件时提醒确认）。
- 重构「安装与打包」页为简洁的一键安装/打包/卸载工作台，移除「生成不可变安装计划」「凭收据 ID 手动卸载」与默认暴露的格式下拉和底层任务框，将高级格式覆写与任务排查收进折叠区；在「模组管理 → 模组维护」菜单补齐「卸载已安装模组」一键入口，本地文件拖拽支持一次拖入多个模组顺序导入。
- 未设置游戏安装目录时（包括旧版导入的未关联记录），安装前直接提示如何关联目录；「模组管理」可一键打开当前游戏的设置页。
- 修复旧版导入把主 `.pak` 文件路径当成游戏目录、以及游戏更新后重新关联被旧指纹拒绝的问题。验证同一安装目录时保留原有关联；路径无效时，安装失败提示可直接打开对应游戏的设置重新选择目录。
- 未保存游戏设置时，首次生成 DRG 或 Rogue Core 安装计划会按已安装扩展是否携带签名 UE4SS 资源补齐默认设置（未携带时默认关闭 UE4SS），不覆盖已保存的设置；同时修复快速一键卸载时审批唤醒丢失的并发竞态，并在安装失败提示中透出具体 worker 错误原因。
- 移除《Deep Rock Galactic》的 Nexus Mods 渠道绑定，保留 mod.io、ModCat 与本地模组渠道；《Rogue Core》渠道保持不变。
- 合并设置栏中的「游戏安装目录」与各游戏运行参数页：安装游戏插件后，直接在设置左侧各游戏页内统一管理该游戏的安装目录、版本变体与运行参数，去掉多余的游戏二次切换下拉框，旧路由链接自动跳转至对应游戏设置页。
- Windows 游戏设置以常规盘符或网络共享路径显示已关联目录、查找结果和浏览选中的目录，不再显示 `\\?\` 前缀；查找和关联仍使用原始路径。
- 优化桌面启动速度与切页稳定性：后端按已验证代际缓存只读模块离线校验结果并并发恢复游戏插件作用域，开发构建启用哈希/压缩依赖优化，Tauri 宿主启动时后台并行预热 `mintcatd`；「模组管理」接入工作台级暖快照、静默刷新与滚动位置记忆，并在切页时跳过自带顶栏页面的 fallback 占位，消除切换标签返回模组管理时的闪烁和布局跳动。
- 整理「添加模组」弹窗与「Agent 助手」聊天布局：修复弹窗内拖拽区样式失效并收紧信息层级；Agent 助手分离对话与模型设置子视图，支持快捷提问与首条消息自动建会话。
- 统一全桌面端视觉样式与中英文文案：补齐 5 套主题（浅色、深色、草莓奶霜、湛蓝、夜城霓虹）的语义状态色与主按钮前景/开关/卡片圆角 Token，修复夜城霓虹主按钮悬停白字黄底、暗色状态色漏配、导入弹窗拖拽区和 Agent 工具输出样式层叠冲突、空态双卡栅格留白及窄屏模组名挤压；统一二级页面标题与顶栏控件尺寸，并将页面内残留的原始字段键、模组源 ID、旧版导入英文警告和混杂术语（模组/配置/安装/移除/游戏安装目录/系统凭据库/API 密钥/后台服务）全面对齐本地化。
- 强化「模组管理」主界面一键安装、卸载与启动游戏的进度感知与视觉特效：新增吸顶实时进度 HUD（4 步阶段指示、6px 主题流光进度条、实时百分比、完成庆祝态与「立即启动」快捷按钮），联动游戏横幅底部能量进度轨与扫光/点火波纹，优化安装按钮进行中斜纹流光与完成弹跳扫光，并在全部 5 套主题（含夜城霓虹）与减少动态效果下保持清晰可读。
- 补全 Mint 0.2/0.3（`config.json` + `mod_data.json`）与 MintCat 0.4（`settings.json` + `mods.json` + `profile.json` + `profile_*.json`）旧版存档导入：后端支持直接从目录、`.zip` 压缩包（含单层嵌套与中文配置名）或单文件以只读冻结方式导入并保留审批与凭据授权门禁，自动修复未解析 `mod.io` 链接、去重配置内重复模组并跳过悬空引用；引导页与「备份与恢复」同步支持直接选择 `.sqlite` / `.zip` / `.json` 文件或旧版配置目录导入。

### 夜城霓虹主题

- 新增可独立切换的「夜城霓虹」。参考 [CD Projekt RED 的界面设计演讲](https://media.gdcvault.com/2023+Showcase/Arkadiusz_Antonik_User_Interface_In_Cyberpunk_2077_Challanges_And_Optimizations.pdf#page=24)，DRG 横幅采用电黄黑字标题、珊瑚与青色斜切边和紫色矿区插画。侧栏以矿轨线图和珊瑚色标记当前页面；冰青标记筛选、分组方式和启用开关，模组列表保留深紫底色。
- 夜城 DRG 横幅参考[序章字标动画作者的过程演示](https://adamblumert.pl/work/cp2077)：标题每 7.2 秒出现一组三段式笔画错位，约 1.3 秒后归位。鼠标移入可立即重播，并伴随青红分色和矿区扫描线。启用系统「减少动态效果」时保留静态海报。

### 草莓奶霜主题

- 「草莓奶霜」替换原粉色皮肤：奶霜白工作区、莓果粉按钮和手绘草莓侧栏。DRG 在此皮肤下使用专属粉晶矿洞插画，四位 Q 版矮人与矿骡 Molly 同行；其他皮肤保留原画。扫光、拖拽和导入高亮随皮肤配色，原有粉色偏好继续生效。

### 2026-11-21：矿物图谱工作台

- 《Deep Rock Galactic》的霍克斯 IV 横幅采用深矿绿阴影和琥珀色矿灯。坡道前的 [矿骡 Molly](https://deeprockgalactic.wiki.gg/images/Molly_05.png?a6a8fa) 收腿伏地，呈铁灰与暗锈红色；矿镐保留直柄和弯曲镐尖。插画随应用离线加载，其他游戏保留石英标本页眉。
- 顶栏使用 [官方媒体包](https://www.deeprockgalactic.com/press-kits) 的 DRG 双行字标，随主题呈黄铜金色。配置名与管理铅笔合为一组；菜单左对齐，用对勾标出当前选项。切换游戏、数据就绪后，只有横幅播放 350 毫秒的矿层切换。
- 点击配置选择器旁的编辑图标管理配置，在设置中管理游戏安装目录。列表栏的漏斗、排序和扳手按钮仅显示图标，悬停可见名称，启用筛选后漏斗高亮。顶栏主按钮在需要部署时显示「应用配置」，应用成功后显示「启动游戏」；未应用变更提示移至窗口最底部。
- 游戏横幅以所选游戏名为主标题，不再重复顶栏配置名。配置管理弹窗突出当前方案，可在同一表单编辑名称和说明；复制和删除收进更多菜单。
- DRG 顶栏只保留字标作为游戏切换入口，不再重复显示全名。后台任务与下载操作移至窗口底部状态栏，点击可查看进度和管理任务。模组列表向下滚动时横幅让出空间，筛选栏和列标题保持置顶；回到顶部可再次看到横幅。
- 底部状态栏与「批量选择」栏使用相同的行高；DRG 字标旁的游戏下拉箭头向字标靠拢。
- 顶栏常驻 Agent、通知、帮助、皮肤、云同步和头像；通知记录本次会话的操作摘要，头像菜单提供模组源凭据和安装任务入口。云同步定位到快照区，不自动上传。
- 设置分类改为工作区左侧的纵向导航，保留外观、安装目录、备份、扩展及各游戏设置入口；顶栏保留「返回模组管理」。
- 桌面界面新增简体中文与 English。可在外观偏好或首次启动引导选择，应用后重新加载当前页面并记住所选语言。模组、游戏、用户和外部来源的原始内容保持不变。
- 外观偏好新增原生窗口毛玻璃开关。关闭时即时切换至纯色背景；开启时仍遵循系统「减弱透明度」，不支持原生材质的平台继续使用纯色背景。
- 修复点击左侧主菜单时的切页闪烁：保留菜单和键盘焦点，切换内容时不再播放整页淡入。
- 矿洞横幅中央保留岩壁，洞口暖光与浮尘随场景缓缓移动，悬停可移动探照光；细金角标勾勒画框。皮肤切换从顶栏向全窗扩散。启用系统「减少动态效果」时保留静态图形。
- 适配的游戏版本和模组自身版本分列显示。适配版本跨分组左对齐，悬停可查看全部标注版本。列表工具栏按状态、搜索筛选和视图控制分区；拖动模组时，黄铜双菱形线表示插入位置，角框表示移进分组。
- 启用状态变化时，开关与来源标记同步反馈。拖入本地模组时显示扫描框，导入后只高亮本次实际新增的行。
- 「应用配置」显示部署任务的实际阶段；仅在有工作量数据时显示百分比。成功且收据与当前配置匹配后，主按钮扫过一道金光并切换为「启动游戏」。
- 顶栏机器人是 Agent 的唯一入口。等待回复时双眼交替亮起；关闭抽屉后收到新回复，机器人显示未读点，再次打开即清除。
- 左侧栏顶部常驻分栏图标，悬停可查看「收起侧栏」或「展开侧栏」。macOS 展开时图标与窗口控制键同排；折叠后，MintCat 猫标居中显示在窄栏顶部，展开按钮紧随其下。应用会记住侧栏状态。
- 在设置的「外观偏好」中可切换矿纸白、石墨黑、草莓奶霜和青金蓝。晶面在进入页面与悬停时折光；开启系统「减少动态效果」后保持静态。小窗口会压缩页眉，为模组列表留出空间。
- 修复 macOS 默认开发目录的 Unix 套接字路径过长导致的启动失败。保留原路径下的套接字、数据和实例锁，长路径仅在绑定与连接期间使用短地址。已用 `pnpm dev` 验证默认目录启动，并用新版 macOS 应用打开原配置。

### 2026-11-18：内置业务与独立游戏插件

- 官方 UI/CSS、Library、ModCat/mod.io/Nexus 来源、Agent 与备份随应用构建；删除业务 worker、签名 UI/ESM、UI generation/session/barrier 及 platform 激活入口。Proxy 改为显式 `experimental-proxy`。
- 仅 DRG、Rogue Core 作为自包含签名游戏包独立安装、更新和回滚。Unreal PAK/UE4SS 为共享 Rust 库或包内资源；保留宿主人工审批、原子文件事务、历史任务/receipt 闭包和卸载恢复。游戏路由在确认后原子发布。
- 来源任务冻结精确应用 executable digest、配置和已验证游戏描述；旧 worker/异构 executable 的远端下载进入恢复状态，需取消重提，不借当前代码偷偷续跑。来源仍经真实 NetworkBroker、凭据/Origin 与文件身份校验。
- 默认 Cargo/应用构建只包含 Desktop、CLI、daemon；`pnpm dev` 启原生宿主，`pnpm game check/pack` 只构建目标游戏，`pnpm package:app` 默认无需游戏或签名基线。Node native optional 锁记录补全并保留既有版本。
- 保留旧库元数据的无插件读取/编辑与 format2/Library4→5 备份恢复。审批前不写、目标变化/非空目标拒绝、完整数据与 Agent owner 恢复及重启持久化已由真实 CLI 验证；不复制凭据或任务执行权限。
- 修正打包 CLI 遗留 Schema1 校验与精确签名 receipt 的 worker grant 查找。真实双游戏 worker 握手、描述、发现、验证、规划、准备及权限拒绝通过；TEST-ONLY marker archive 在执行输出/部署前明确拒绝。
- 备份与 Agent 的 Application API 错误复用安全 UI 呈现；云服务未配置显示明确的非重试提示，离线备份不受阻。保留 Agent 六字段冻结目标与独立审批契约，不将安装 ID 改为可选。
- 最新共享 UI 回归 15 项通过，重新组装最终 `.app` 并取得实际原生窗口截图。真实 UI 验证旧库显示、离线导出任务重开、Agent 会话/失败任务持久化、双游戏独立草稿、深浅主题，以及后台诊断、游戏清单、本地恢复集合、Safe mode 与工作台重载。
- 修正 Safe mode 后工作台已重载却仍显示“已关闭”的恢复状态；成功重载同步终态，旧 shell generation 不覆盖新状态。实际 UI 修复前复现、修复后确认模组恢复且关闭提示消失。
- 验证真实 ModCat/mod.io HTTP 搜索、元数据、版本和精确字节下载，跨 Origin 与 Nexus 缺凭据拒绝；新完整 ad-hoc 签名 macOS `.app` 已组装并实际显示内置工作台。真实游戏 patch/UE4SS 输入与 Windows 实机验证仍缺；未修改产品版本或正式发布清单。

### 2026-10-25：新增完整 macOS app 打包脚本

- 新增 `scripts/build-app.mjs` 和 `pnpm package:app`：构建前端及 Desktop、CLI、daemon、模块验证器，生成二进制 digest、immutable stage 和 assembly plan，复用现有验证器与 assembler，仅输出本地 ad-hoc 签名 `.app`，并检查最终签名和内嵌入口。
- 默认读取已有完整 `MintCat.app` 的签名基线，也支持通过 `--baseline` 指定 stage 或 Resources；保留模块版本、信任根和来源配置，不读取签名私钥、不清空数据、不隐式激活新 scope。业务模块变更须显式提供新签名基线。
- 输出默认使用时间戳目录；`--output` 只接受新目录，拒绝覆盖已有产物或写入输入 app／基线。缺少基线会在构建前报错，避免再次交付仅有桌面主程序的包。
- 验证：新命令完整构建 `target/app-script-smoke/assembled/bundles/macos/MintCat.app`；实际原生 WebKit 在独立测试目录加载已签名 Library 页面且未进入恢复模式，后台诊断 `healthy: true`。已验证帮助、缺失基线、已有输出和基线内部输出的错误边界；使用说明已加入 README。

### 2026-10-25：补齐本地 app 运行时并验证启动

- 修正本次构建交付中仅封装桌面主程序的不完整 `.app`：实际启动在创建窗口前报 `Packaged signed baseline runtime configuration is missing`。没有移除或绕过签名基线检查。
- 补编 CLI、daemon 和模块验证器，从现有本地缓存恢复 13 个已签名模块，保留信任根、模块版本和已确认 scope 内容；通过完整 immutable stage 与标准 assembler 打包运行时配置、模块基线、信任资源及配套可执行文件。未清空或迁移本地数据，未修改应用版本或生产更新清单。
- 已替换 `target/release/bundle/macos/MintCat.app`，完整组装产物位于 `target/mac-app-startup-fixed/assembled/bundles`。验证实际原生窗口启动、WebKit 中已签名在线模组页挂载和后台连接、`modules.list` 及 `doctor` 的 `healthy: true`，并保存原生 UI 快照；不是仅凭 CodeSign 或内嵌资源自检判断可运行。本地包采用 ad-hoc 签名，未进行 Apple 公证。

### 2026-10-10：来源初始化与用户报错提示修正

- 定位仍报错的真实本地运行状态：活跃 platform 仍为第一包，搜索页和来源 worker 没有随应用替换而切换；mod.io / Nexus 构造器又把下载域名白名单误当成浏览前提。只读搜索、详情和版本查询不再要求配置下载域名，解析和宿主验证仍拒绝所有未获准的二进制下载。
- 原生 worker 保留错误类别和安全原因，`INVALID_ARGUMENT` 不再被包装成来源不可用；鉴权、限流、配置、返回数据及网络错误分开处理。worker / daemon 的诊断使用静态原因，不反射来源响应、凭据或 URL；保留请求关联。
- 新增共享 UI 错误呈现，搜索页和宿主复用中文原因及操作提示。技术错误码、消息键与请求标识默认折叠，错误不再与“没有找到模组”混用；配置读取失败结束加载，过期请求不覆盖用户手动切换后的状态。仅提供已启用、已绑定来源的显式切换，不自动回退。
- 当前本地包未配置 mod.io / Nexus 凭据。真实 mod.io 请求返回 `SOURCE_UNAUTHORIZED / credential_missing_or_invalid`；界面说明需要有效凭据，并允许手动切换 ModCat。没有虚构密钥、绕过鉴权或把授权失败伪装成成功。
- 重签搜索 UI `0.1.2`、mod.io / Nexus `1.0.1`、ModCat `1.0.2`；应用版本保留 `0.1.0`，最终 platform 序号 4、元数据版本 6，游戏 scope 及其余 9 个模块保留。旧界面留下的 7 个过期会话导致首次升级准备受阻：先正常回滚准备、释放维护锁，再关闭已退出会话并发布新的签名候选；没有伪造 UI 快照、清空库或清除发布隔离记录。用户本地目录已实际确认最终候选并选中四个新模块。
- 验证：共享 UI / Desktop 类型检查、17 项前端回归、source / daemon / supervisor 31 项库回归、3 项真实 worker 集成、ModCat 5 项及显式 `--features fixtures` IPC lifecycle 4 项通过。最终 `.app` 签名、嵌入资源与 DMG 校验通过；最终 DMG 内原生 WebKit 验证手动切换 ModCat 展示 50 条真实结果，Nexus 缺少凭据显示授权提示。隔离旧库的 Profile ID、revision、contentRevision 不变，原生跨未登记游戏切换恢复原配置且继续展示 50 条结果。升级入口在屏障阻塞时正常回滚并保留配置，重复已确认升级不新增操作；证据保存在 `target/mac-source-errors-fixed/smoke-evidence`。本地包为 ad-hoc 签名、未公证，生产更新清单未修改。

### 2026-10-10：在线模组修复的 macOS 本地重打包

- 重建 Apple Silicon 原生桌面、ModCat worker 与 daemon；应用版本保留 `0.1.0`，搜索 UI 签发为 `0.1.1`，ModCat 签发为 `1.0.1`，platform 发布序号提升到 2、元数据版本到 4，两款游戏 scope 与其余 11 个模块保持不变。复用包外 `0600` 本地签名私钥和现有信任根，继续使用 `com.mint.cat.vnext.local` 隔离数据身份。
- 保留数据的真实签名升级另复现：`updates.activate` 已持久化 probation，却因刷新来源路由重新申请 Service admission 而失败，错误为 `maintenance lock held`。platform probation 期间保留上一套已确认的原生路由，待 `updates.confirm` 完成健康检查、打开 owner 写入并释放迁移锁后再发布新路由；未提前释放锁、跳过确认或放宽 UI 屏障。
- 本地包提供显式 `activate-local-platform.mjs --yes` 升级入口：检查声明数据目录的 daemon 锁和可执行文件，必要时正常重启旧后台，再执行已签名 platform 的 stage/prepare/activate/confirm；不清空 Library、不伪造 UI 快照或销毁确认。仅覆盖 `.app` 不会自动替换已登记的活跃 scope。
- 最终 `.app` 的 deep/strict CodeSign、离线嵌入入口、DMG 校验和签名 stage 均通过；daemon 5 项库测试通过。最终 DMG 内实际原生 WebKit 验证未登记游戏无初始化错误，并通过真正的已签名 worker/daemon 展示 50 条 ModCat 结果；无图片模组保持在结果中。隔离旧库副本通过交付升级入口正常切换，已有 Profile 的 ID、revision 与 contentRevision 完全保留；原生界面跨未登记游戏切换后恢复配置，继续展示 50 条结果。重复升级入口不产生额外升级；本轮未修改用户原库或生产更新清单，macOS 本地包采用 ad-hoc 签名、未公证。

### 2026-10-09：在线模组初始化与搜索结果修正

- 修复在线模组页首次启动和选择未登记游戏时的 `mintcat.ui.search: library.not_found`：先通过 `games.list` 查询 Library 登记，仅对已登记游戏调用 `profiles.list`。已签名游戏支持与 Library 登记不再混为一谈；已有配置的选择、分页和跨游戏切换仍保留。
- 未登记游戏仍可浏览已签名来源；在注册真实安装目录并创建配置前，禁用目标配置和添加操作，显示不会被搜索结果状态覆盖的引导。配置加载失败结束加载状态，过期游戏查询的成功或失败不会覆盖当前选择。
- Application API 失败由搜索页就地展示原因、错误码和请求 ID，不再把整段 AppError JSON 当作提示，也不重复上抛到宿主显示未翻译的错误键；失败时不误显示“没有找到模组”。
- 真实 ModCat 首屏另复现 `INVALID_RESULT / $.result.items[10].logoUrl`：来源返回空图片地址导致整页违反非空契约。搜索和详情解析将缺省、null、空字符串及纯空白图片规范化为 `None`，canonical 搜索结果省略缺失的 `logoUrl`；不删除模组、不缩小分页、不放宽契约。
- 验证 shared SDK / Desktop TypeScript 检查与 ModCat 5 项回归；新增缺失图片回归修复前失败、修复后通过。Chromium 中当前构建的搜索 UI 使用真实 daemon 验证未登记、已有配置及跨游戏切换；新版 provider 的只读直连冒烟完整返回并展示 50 条真实结果，其中 6 条没有图片。受控异步查询验证加载失败、过期查询成功/失败及登记变化后的 generation 刷新；本轮未重签或重打包原生应用，未注册游戏或修改原库。

### 2026-10-09：macOS 本地应用打包

- 修正桌面原生图标配置：移除指向已删除旧目录的 `icons/icon.ico` 软链接，改用当前 `apps/desktop/src/assets/icon.ico`，避免 Tauri 因缺失图标中止 `.app` / DMG 生成。
- development macOS assembly 显式使用 ad-hoc bundle identity，确保 `Contents/Resources` 与 sidecar 一起写入 CodeResources；不再生成“可执行文件有签名、应用资源未封装”的无效本地包。生产签名与公证仍要求 Apple Developer 身份和凭据。
- 用户提供的新包 UUID 与红色关闭按钮崩溃报告推翻了此前的关闭验收结论：`NSWindow.performClose:` 调试调用不能替代真实 `mouseDown` / `mouseUp`。原生鼠标事件配合 NSZombie 追踪确认失效对象为 `WryWebViewParent`，不是旧包或仅调试清理时的问题。
- 修正 macOS 材质同步的 content view 所有权：在主线程同步回调内借用 `contentView` 的 +0 返回值，不生成会在回调结束时释放该视图的 owning wrapper。修复前追踪到两次材质同步对应的额外 release，窗口关闭时在 autorelease pool 中触发 `SIGSEGV`；修复后重复切换材质保持窗口内容视图的引用平衡。
- 删除此前用于绕过崩溃的原生 `NSWindow` 保留表、手动清空 content view 和解挂 WebView 操作，将窗口层级的销毁交还 Tauri / Wry / AppKit。`CloseRequested` 与应用级 `RunEvent::Exit` 仅释放辅助功能监听器。
- 修复首次启动和切换未注册游戏时的 `mintcat.library: library.not_found`：先查询 Library 中的游戏登记，仅对已登记游戏加载配置；未登记游戏进入真实安装目录注册引导，不再把它误报为数据库丢失。游戏切换或模块 generation 变化后的旧查询结果不会覆盖当前选择。
- 按用户选择重新签发本地模块基线并隔离数据：development 应用标识改为 `com.mint.cat.vnext.local`，macOS release 默认使用 `~/Library/Application Support/com.mint.cat.vnext.local/vnext`，不读取或修改旧 `com.mint.cat.vnext.dev` 与正式版数据。新的模块签名私钥以 `0600` 权限保存在包外，后续更新复用，不能再当构建临时文件删除。
- 已验证 TypeScript 检查与 8 项 Library 模型测试；最终原生包中两款未注册游戏均显示安装引导，隔离测试库中的已有配置可加载并在跨游戏切换后恢复；36 次材质切换后分别通过真实红色按钮鼠标事件和菜单 Quit 正常退出。

### 2026-10-01：毛玻璃遮挡修正

- 用户整屏截图显示前一版仍像实色灰白面板。检查实际窗口确认 NSWindow / WKWebView 已透明、`drawsBackground=false`、降低透明度未启用，但 Light 根染色 58% 与页面面板 28% 叠成约 70% 遮罩；仅检查材质 API 状态不足以验收真实透色。
- macOS 全窗材质由 Sidebar 切换为 `UnderWindowBackground / BehindWindow`；Light 根 / 面板染色降至 18% / 16%，Dark 降至 32% / 14%，基础叠层约为 31% / 42%（不含系统材质、高光与交替行）。保留文字和整个窗口 `opacity=1`，表头、菜单继续使用更实的背景。
- 前端生产构建、原生 custom-protocol 构建与嵌入入口检查通过；实际预览窗口确认材质为 21、透明原生背景和新 CSS 染色，Light / Dark 切换保留 68 条数据并恢复 Light。真实桌面合成截图仍受屏幕录制授权限制，未把这些属性检查或 WebKit 内容截图宣称为可见透色验收；保留当前预览窗口供实屏检查。

### 2026-10-01：浅色 / 深色原生毛玻璃 UI

- macOS 使用真实 Overlay 标题栏、系统窗口按钮和 `NSVisualEffectView` Sidebar / BehindWindow 材质；根背景改为乳白 / 蓝灰半透明染色，不添加模拟壁纸、不降低文字与图标整体透明度。
- 原生材质跟随保存的 Light / Dark 主题；串行合并主题与透明度变化，成功后才启用透明根背景。支持 `prefers-reduced-transparency` 和 macOS 系统辅助功能通知，关闭页面 / 窗口时释放监听器；降低透明度或材质不可用时回到实色。
- 统一轻玻璃工具栏、面板、粉色主操作 / 筛选胶囊 / 开关、圆角选中行和元数据色签；类别与认证仍来自真实 tags / approvalStatus，未知值保持 `—`。粘性表头与浮层使用更实的背景，表格行不重复 blur；主题颜色即时切换，保留阴影 / 位移动效。
- Windows 11 22H2+ 配置公共 DWM Acrylic 并检查 HRESULT；更旧 Windows 与 Linux 使用实色回退。Windows 效果未在本轮实机验证。macOS 透明 WKWebView 需要 Tauri private API，不适用于 Mac App Store 分发。
- `pnpm check`（workspace Rust / TypeScript / 契约）、桌面生产构建、原生 custom-protocol 构建与嵌入离线入口验证通过。隔离签名基线使用当前 `mintcat.game-adapter@2` worker 与脱敏原库副本，真实 DRG 68 条正常显示；验证搜索、深 / 浅主题切换时输入保留、选中行、材质清除 / 恢复及 960×620 窗口下工具栏可达、表格横向滚动和粘性表头。原生浅 / 深色截图与计算样式确认主操作文字、侧栏文字 / 图标不滞留旧主题。未修改原库或迁移凭据。
- 截图是实际 WebKit 内容，不包含系统标题栏或桌面合成；窗口材质、appearance、透明背景与系统按钮由 AppKit 分别检查，不把内容截图当作桌面透视或物理鼠标操作的验收。

### 2026-10-01：原库数据与原生窗口

- 去掉参考图外部桌面背景、窗口外边距和 HTML 三颗窗口按钮。macOS 使用真实系统 decorations/Transparent 标题栏；内容区 1500×900，logo 位于左上角 `(14,16)`，不再为假窗口按钮留空。
- 在独立 daemon/签名模块中导入原库的只读一致副本：2 个游戏、2 个 Profile、232 个 Mod、84 条 Profile membership、303 条版本记录。真实 DRG 68 条、Rogue Core 16 条；原数据库与 WAL hash 不变，凭据只在副本中脱敏，实际迁移凭据为 0。
- Library 合约与 UI 使用真实 tags、approvalStatus、单一 currentVersionId；展示类别/多人要求/认证，未知游戏版本为 `—`。旧库 sentinel 和歧义 current 不显示为真实版本，缓存路径不冒充已验证产物或安装 receipt。
- 实际 native UI 验证搜索、开关关闭/恢复、两游戏切换、Profile 克隆 68 条/重命名/删除验证副本，以及安装路径设置页。本地文件/目录选择经 UI 取消后，持久任务返回 `INTERACTION_REJECTED`，未导入未选择文件。
- 按产品决定停止继续接入 Proxy，保留实验实现；证书/hosts/高权限/该实验许可不再是当前验收前置条件。修正旧库导入/便携备份对未准入 Proxy 的隐式依赖：仅省略从未写入的空 owner；已有 Proxy 状态仍拒绝静默遗漏，批准/schema/epoch 围栏不变。
- 8 个签名包/7 个 UI 的隔离 native baseline 完成真实导入、无 Proxy 离线备份与遗留状态拒绝冒烟。Light/Dark 内容截图已验证并发布；系统按钮另由公开 AppKit API 验证，内容截图不伪称包含系统标题栏。证据：`/tmp/mintcat-original-data-ui.ngOCtt/native-real-data-ui-evidence.json`。
- `pnpm check`、Library 22 项、桌面 11 项、daemon lib 5 项通过；IPC lifecycle 显式 `--features fixtures` 4/4，通过 native custom-protocol desktop/daemon/CLI/Library worker 构建。未开放生产 fixture gate，也不宣称真实游戏资源/安装、Windows 发布或生产凭据迁移完成。
- 修正 Library 拖动排序：根据目标行上/下半区插入到前/后，按移除拖动项后的完整同组成员计算位置；分组普通拖动调整同级顺序，只有 Shift 拖动才移入目标分组，并显示插入线/嵌套落点。来源分组仅允许同来源、同实际配置分组排序；跨配置分组移动通过“配置分组”视图，不再偷偷改变隐藏分组。
- 拖拽回归修复前2项失败，修复后桌面3文件16项与 `pnpm check` 通过。使用原库副本、独立签名 Library 0.1.2 验证原生 WebKit 拖拽事件、canonical 写入、防循环嵌套及后台重启/原生窗口重开后的顺序保留；原库未修改。证据：`/tmp/mintcat-drag-order-proof.zJy2VQ/native-drag-order-evidence.json`，不将标准事件注入冒充物理鼠标拖动验证。
- 清理已退役的根目录 `src/`、`src-tauri/`，删除约14GB旧编译缓存及重复图标；保留 `apps/desktop/src`、`apps/desktop/src-tauri` 和 `public`。唯一旧 `oo2core_9_win64.dll` 已归档到仓库外 `/Users/bytedance/Project/mintcat-legacy-assets.x5vNEx/`，通过逐字节比较与 SHA-256 一致性检查，不作为已批准的运行时 codec。
- 移除旧 WebView2 路径的 ignore 项和失效源码链接；历史文档明确标记已移除实现，固定 WebView2 打包说明切换到签名 stage/assembly plan 的当前入口。清理后 `pnpm check`、Desktop生产构建、原生 custom-protocol 构建与 `--verify-embedded-ui` 通过；重新构建的真实 native 窗口与 canonical API 均证明原库副本 DRG 68条/全部启用、contentRevision8不变。证据：`/tmp/mintcat-legacy-cleanup-proof.YEas8h/cleanup-evidence.json`；未修改生产数据库或当前签名模块。
- 将前端 Logo 从根目录 `public/icon.ico` 移到 `apps/desktop/src/assets/icon.ico`，通过显式 `?url` 导入交给 Vite 指纹打包；README 改为引用应用内资产，`publicDir: false`，删除根目录 `public/` 及4个未引用旧主题 CSS。不覆盖原生 bundle 图标，也不保留旧 `/icon.ico` 兼容资源。
- Logo 原文件、迁移文件、生产资产及开发页面实际加载字节的 SHA-256 一致。开发页面与重新构建的 native 窗口实际显示正常；native 从嵌入的 `/assets/icon-DMk7PdSg.ico` 解码256×256原图，布局不变。`pnpm check`、Desktop生产构建、native custom-protocol构建和离线入口验证通过；证据：`/tmp/mintcat-desktop-assets-proof.Xrng9Q/asset-relocation-evidence.json`。
- 将 DRG 与 Rogue Core 专属安装算法分别移入 `modules/game-drg/src/integrator`、`modules/game-rogue-core/src/integrator`；RC UE5.6 UE4SS 策略与行为回归随插件迁移。共享 `mintcat-integrator-core` 删除游戏模块/export/builder feature 及废弃发现路径，仅保留通用工具；两款插件分别构建，正常依赖图互不包含。
- 通用 `WorkerGameAdapter` 按游戏签名 manifest 声明绑定固定闭包 provider，删除强制 Unreal 与宿主 UE4SS 规划；两款游戏 worker 的 `build.prepare` 复用共享 Unreal/loader 能力，prepared 文件经 output grant 校验发布，安装审批、文件事务、journal 与 receipt 仍共享。worker 契约切换为 `mintcat.game-adapter@2`，service/UI 与 scope locks 需重新签名发布，不混装旧 `@1` 基线、不保留兼容别名；不新增或宣称 Unity 安装器。
- 拆分相关回归51项、daemon lib5项、显式 fixtures 的 IPC lifecycle4项通过；真实签名 DRG/RC worker 验证 first-wins 输出字节、UE4SS/JS 制品 grant、脚本审批、禁用 loader 拒绝及不写游戏根，受控 manifest 验证没有隐式 Unreal 绑定。证据：`/tmp/mintcat-game-algorithm-split-proof.3pOiZy/worker-evidence.json`；合成 fixture 不替代真实 Windows 游戏/资源版本矩阵。

### 此前模块化实施记录

- 将产品入口切换为独立 `mintcat` CLI、`mintcatd` 和 contribution 驱动的桌面框架；删除旧 renderer CLI bridge、FFI 安装器和前端业务数据库写入路径。
- 游戏/Unreal PAK 引擎通过签名包、固定 digest 闭包和独立 worker 调用；安装使用不可变 plan、持久批准、文件 journal 和 receipt。
- 使用统一 `mintcat-module` 开发及签名发布工作流；已完成隔离本地 `new/dev/check/pack/compose/verify/publish` 与原生 CLI staging 演练。
- Agent 已用真实 native owner、受控 HTTP 模型和统一 Application API 验证持久会话、目标绑定、断连查询、取消及独立人工审批；模型不能自行批准 action，canonical 错误结果不再含非法 null details。
- 逻辑备份升级为 format2：Library/Agent/Proxy owner 快照、签名版本与 schema、epoch 批准围栏和显式恢复；不转移凭据、任务/审批、outbox/lease、安装 receipt、Proxy 私钥/hosts 或缓存文件。已实际验证多 owner 往返及进程中断后不重放恢复。
- 修复备份检查持有共享 Kernel 锁后调用其他 owner 导致的死锁；本地签名 stage 的验签/哈希/复制移入 blocking pool，真实六包 staging 时单线程 executor 的 timer 仍持续运行。
- Rust/TS SDK 对 canonical nullable result 增加严格 null 类型支持；旧 `rc` 游戏标识只在 legacy 导入边界迁为 `rogue-core`，不新增 API 别名。
- 桌面发行要求实际嵌入离线入口：`custom-protocol` 构建和 `--verify-embedded-ui` 检查，assembler 拒绝依赖开发服务器的 GUI 工件。
- 修复 scope 确认状态未参与 generation 缓存键导致的新任务继续使用旧插件；实际 DRG/engine 更新、RC 独立更新及局部回退的 native 打包闭包已验证。
- GC 合并 Library/transfer 与 prepared/applying/active receipt 的 module/input/deploy 引用；修复 GC 后缓存 Mod 输入被删除导致的重打包失败，两个游戏 GC 后均已重新打包并验证产物 hash。
- 真实 APFS 磁盘满只拒绝当前更新，不隔离合法签名版本；清除 I/O 故障后可重试同一 release。已实际运行 error 28 且 active scope 不变。
- 发行采用唯一验签 staging、显式原生 verifier 与独立权限/hash pin；只读 DMG 消费者不再创建 publisher lock，解压 CLI 与只读 `.app` 内 CLI 在无开发环境变量时均启动完整签名离线基线。
- 按后续深/浅参考图重写模块化 UI，替代此前沿用旧样式的方向：172px 文字侧栏、72px 顶部工具栏、毛玻璃圆角框架、紧凑来源分组表格和统一粉色强调；本地导入/下载管理为真实 Library 页面，搜索工具栏通过共享 React portal 挂入宿主槽，未知元数据不造假。现有主动作仍为真实“安装模组”，不伪造“启动游戏”API。
- UI 模块共用宿主 React/ReactDOM/Ant Design 单实例；初始 React commit 同步纳入挂载验收，后续渲染错误隔离，普通 API 操作失败不卸载页面。修复原生 bridge 固定 5 秒预算拒绝实际 5.83 秒合法模块查询的问题，使用统一 120 秒 Application envelope deadline，不增加重试或降低验签。
- 原生并发实跑复现 `modules.list` 同步校验签名包耗时 6.49 秒、饿死 IPC hello 的独立 5 秒握手预算；将验签 inventory/序列化放到 blocking worker，并在 worker 完成前保留 `UiCallAdmission` fence。真实 9 包 inventory 期间六条并发握手均在 0–1ms 接受，未延长握手、删 hash 校验或增加重试。
- 独立 module-dev 宿主按已签名 page route 只挂一个页面，页面导航/重载保留 scoped state；真实 worker 的两页面切换与旧页清除已运行，不再对同一容器挂全部 page exports。
- 深/浅主题隔离 CSS variable palette key，并同步提交主题事件而不 remount 页面；实际 Chromium 的三个共享 React/Ant Design root 与跨 DOM portal 验证选择器两套文字颜色、已编辑 draft 保留和无渲染错误。
- macOS 14+ 原生工作台用公开 BackgroundThrottlingPolicy::Disabled 保持后台 lease heartbeat/更新 barrier 应答；真实隐藏 WebKit 默认 suspend 曾造成 session 失效，不修改可见性、动画或期限。深/浅原生图使用真实保存偏好、签名 UI 和 canonical 导入数据；前台激活受当前运行环境限制，隐藏 CSS 过渡不冒充前台验证。
- 更新 prepare 使用唯一 native StateOwner drain/一致备份/迁移/health 流程，删除对 stateless supervisor 重复排空 native owner 的旧路径；durable update 生命周期的同步验签/owner 工作不再阻塞 IPC executor。
- UI barrier 的 READY/FAILED 对该 session 完成投递，其他 participant 与 Probation gate 仍保留；修复 READY 后重复 dispose/remount 导致页面状态反复卸载，增加两客户端、重启与确认门禁的行为回归。
- Library native owner 的 probation health 建立经过当前 schema/integrity 检查的只读连接，让已发布 UI 可查询真实 Profile/设置；不重开 writer、不迁移旧库、不借 reader 允许变更。8 个 native owner 行为回归及实际签名 UI probation 查询通过。
- 修复同一路由更新时仍被 paused 标记挡住、等待页却被确认 READY 的问题：只挂精确匹配已发布新 generation 的候选页，挂载成功后才 READY，保持 context 与后端写入围栏。真实原生窗口不重启即恢复 v2 页面的输入草稿/SAVED，同 participant 恰好一次 Disposed/Ready，最终 confirmed。
- 在线模组样式适配 Ant Design 6 的实际 Select DOM，统一 12px 字号、共享 10px 圆角和玻璃边框；真实签名 Light 控件通过。当前环境的隐藏原生 Dark CSS transition 停在首帧，目标样式/签名 bytes 均正确，但未将该中间帧记为 settled Dark 视觉验收。
- Proxy 已通过 canonical Application 的独立 CA 批准、真实 CA 校验 TLS 转发、停用 UI 后保留 service identity、原版本 stop 与占用端口失败清理；未修改系统证书或 hosts，系统授权与再分发许可仍未验收。
- 验收仍以 `docs/design/modular-refactor-todo.md` 的逐项记录为准；不将本地测试根、合法合成游戏输入或 macOS 演练记为生产/Windows 发布。

**Full Changelog**: https://github.com/iris-cat-dev/mintcat/compare/v0.5.3...v0.5.5

下载地址 / Download：https://github.com/iris-cat-dev/mintcat/releases

# 中文

## 新增

1. 新增框架（Framework）设置，可以禁用 UE4SS 提高部分掉帧玩家体验。
2. 新增前端资源与安装器运行时更新机制，支持独立热更新前端和 runtime。
3. 前端 Mod 列表新增序号方便用户定位 Mod。
4. 新增侧边栏 Agent 助手，支持通过 OpenAI 兼容模型查询、在线搜索和确认后管理当前 Profile 的 Mod。
5. 新增面向外部 AI agent 的 `mintcat-cli`，支持工具发现、结构化 JSON 输出和变更操作二次确认。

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
6. 修复 Agent 无法读取当前 Profile 中已有 Mod 列表的问题。
7. 修复 Agent 请求未使用系统代理且网络错误缺少底层原因的问题。

## 重构

1. 重构 runtime 加载、校验、更新与资源路径处理，支持后续 DLL/独立运行时热更新。
2. 重构 Pak 资源集成、冲突序列化与音频 Pak 处理流程。
3. 重构网络层，新增 `NetworkClient`、路由策略、认证解析和统一请求类型。
4. 重构 ModMapper、资源处理和部分 ViewModel 初始化流程。

# English

## New

1. Add Framework settings, allowing UE4SS to be disabled to improve the experience for some players affected by frame drops.
2. Add frontend asset and installer runtime update mechanisms, supporting independent hot updates for the frontend and runtime.
3. Add a side-panel Agent assistant that uses OpenAI-compatible models to query, search, and manage active-profile mods after explicit confirmation.
4. Add `mintcat-cli` for external AI agents with tool discovery, structured JSON output, and two-step mutation confirmation.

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
6. Fix the Agent failing to read the populated Mod list in the active profile.
7. Fix Agent requests not using the system proxy and network errors hiding their underlying cause.

## Refactoring

1. Refactor runtime loading, validation, update handling, and asset paths to support future DLL/standalone runtime hot updates.
2. Refactor Pak asset integration, conflict serialization, and audio Pak handling.
3. Refactor the network layer with `NetworkClient`, route policies, auth resolving, and unified request types.
4. Refactor ModMapper, asset handling, and parts of ViewModel initialization.
