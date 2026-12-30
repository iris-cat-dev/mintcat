# MintCat 前端分层与状态归属

## 哪一层负责什么

| 入口 | 责任 | 不应该做的事 |
| --- | --- | --- |
| `src/main.tsx`、`App.tsx`、`useStartup` | 窗口初始化、路由、加载和错误状态 | 在每个页面重新启动数据库和队列 |
| `src/pages/HomePage/index.tsx`、`TreeView.tsx`、`TreeViewItem.tsx` | 选择、展开、拖动命中、筛选和用户确认 | 把当前挂载的行当作完整配置持久化 |
| `ModListStore` | 单个配置的成员、分组、元数据索引、启用计数与行订阅 | 在组件外复制另一份待写入的行状态 |
| `HomeActions`、`HomeService`、`ProfileService` | 用户操作、导入校验、配置切换和树编辑 | 依赖某个 DOM 节点仍在视口内 |
| `InstallService`、`ModDownloads`、`ModVersions` | 固定目标、解析文件、准备安装输入、重试 | 在任务执行中重新选择当前活动游戏作为写入目标 |
| `src-tauri/src/integrator` | 根据提交的游戏路径选择静态链接的游戏实现，把进度和结果转成 Tauri 事件 | 在宿主中执行具体游戏的 PAK 补丁或安装策略 |
| `mintcat-game-core` | 定义 `GameIntegrator` 和有序安装输入，共享 PAK、UAsset、UE4SS、压缩包和冲突检测逻辑 | 依赖 Tauri、查询当前配置或引用任一游戏实现 |
| `mintcat-game-drg`、`mintcat-game-drgrc` | 各自实现游戏路径、安装、检查和卸载；DRG 负责 WinGDK 和房间同步，RC 负责专用 UE4SS 配置 | 依赖对方或直接向窗口发事件 |
| `NetworkApi`、`DownloadApi` | 认证、请求与响应类型、文件任务进度和终态 | 在前端重试传输或拼装反代地址 |
| `src-tauri/src/network` | 跨窗口共享代理、连接池、超时、反代与重试策略 | 决定下载哪个 Mod 版本或刷新业务链接 |
| `src/storage/dao`、`src-tauri/src` | 查询、受约束的单语句写入和原生事务 | 跨网络请求持有 SQLite 事务 |

IoC 管理数据库、共享配置服务、网络客户端和需要初始化的 ViewModel。首页不再注册 `HomeViewModel` 或 `TreeViewModel`。`ProfileViewModel` 服务于配置编辑对话框。窗口间不共享 JS 单例。

## 网络请求与文件传输

`NetworkApi` 保留前端业务入口。`NetworkClient` 通过 `network_request` 传递请求，双向格式为 4 字节小端元数据长度、UTF-8 JSON 元数据、原始正文。图片缓存和云备份上传走这条路径。大文件用 `DownloadApi`，原生下载器负责落盘、续传、校验与取消，不把文件传给 WebView。

- **网络代理**：`NetworkService` 优先使用应用代理，留空时读取系统代理。允许和禁止重定向的请求分别复用客户端。代理变更只影响新传输。更新清单、前端 ZIP 和签名备份也由该服务传输。桌面更新由 Tauri Updater 执行检查、验签和安装，使用 `updater_options` 提供的代理与超时。
- **资源节点**：杭州和新加坡提供更新清单，测速和拉取都走 Rust `fetch_update_manifest`。自动模式并发探测，选延迟最低且清单有效的节点，全失败时按语言回退。手动测速不切换节点。清单和相对资源地址共用同一基址，切换节点时未完成的清单请求跟随新选择。此选项不修改业务 API、代理或反代设置。
- **MintCat 反代**：仅适用于允许反代的外部目标。自动模式首次请求原站，遇到可重试错误且还有次数时改用反代；强制开启只用反代，强制关闭只用原站。直连仍使用网络代理。MintCat 自身接口、节点测速、更新清单和云备份不走反代。Nexus API 密钥请求及签名 CDN 下载也不经反代，且禁止重定向。云备份禁止重定向，签名链接不附加账号凭证。
- **传输预算**：普通 GET/HEAD 默认共 2 次尝试、5 秒，下载默认共 4 次尝试、300 秒。超时覆盖响应正文与退避等待。仅网络中断、超时和 HTTP 408、500、502、503、504 可自动重试。切换线路不重置次数，其他请求方法不自动重放。日志和诊断不应包含完整签名链接、令牌或代理密码。

## 列表的三种 ID

- `mods.mod_id` 标识库里的 Mod，同一个 Mod 可以加入多份配置。平台 ID 不能代替它，本地文件和 ModCat 都可能使用数值 0。
- `profile_mods.id` 标识某一份配置中的成员。开关、房间同步、版本选择和行订阅使用它。拖动不会删除重建该记录。
- 拖动键为 `mod-<mod_id>` 或 `folder-<id>`，与配置 ID 一起提交。不能直接把拖动键当作关联记录 ID。

`ModListStore.load` 从 `ProfileDAO.getProfileTree` 获取完整树，按需批量加载元数据。搜索和折叠只是投影。组件通过 `useSyncExternalStore` 订阅行，未改变的行复用快照。排序或移动后，如果配置与成员身份未变，可只重读结构。加载代次和写入修订号阻止旧读取覆盖新操作；搜索页同样不采纳过期查询。

## 操作与错误边界

1. `ListWrites` 串行提交短写入，版本下载按配置单独跟踪。启用开关可以先显示用户意图；确认后更新已提交的值，失败只回滚没有更新意图的行，并从库中核对。
2. 拖动、排序、导入和复制由 Rust 校验。单项导入包含新 Mod 及关联；整批文件允许部分成功。批量启用和批量移除则要求目标集合完整。详见[树和文件拖放](./tree-drag-and-drop.md)。
3. `InstallActions` 和 `components/LibraryImport.tsx` 处理确认框；服务处理操作顺序与持久化。安装、文件下载和备份替换不是同一笔事务。详见[安装顺序](./mod-installation-order.md)和[版本选择](./mod-version-update-logic.md)。
4. `OperationReport` 维护当前窗口的诊断队列，`OperationDiagnostics` 分页显示摘要、逐项原因和可展开的脱敏详情。重试回调绑定原配置成员，不能从页面当前选区重建任务。

## 通知方式

`ModUpdateService` 向同窗口订阅者发布已提交的元数据；传输进度按 Mod ID 单独订阅。避免广播带签名地址的完整记录。跨窗口添加完成、配置替换、游戏切换、原生任务状态等仍通过类型化 Tauri 事件。`StatusBar` 显示进度，`runTask` 只负责等待发起方的任务终态。
