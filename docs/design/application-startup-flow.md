# MintCat 应用启动与失败重试

## 启动顺序

1. Rust 入口启动 Tauri，注册原生命令与插件。WebView 加载前端后，`src/main.tsx` 执行 `InitLog()` 和 `registerIoC()`，然后挂载 React、国际化、主题、消息框和路由。注册服务不等于服务已就绪。
2. 主窗口的 `App` 和独立路由 `/add_mod_dialog` 的 `AddModWindow` 都使用 `useStartup()`。状态只有加载中、已就绪或实际错误。未就绪时渲染 `EmptyPage`；不挂载依赖业务数据的页面。
3. `AppInitializer.initializeCore()` 在同一个 WebView 复用初始化 Promise。先取得 `StorageAPI`，再应用网络代理和 API 线路，初始化 `AppViewModel`。仅 `main` 在加载语言偏好后初始化资源节点和任务系统。主窗口在就绪前暂存收到的深链接，就绪后再处理。全部必要步骤完成才进入 `Complete`。
4. `src/tasks/index.ts` 发现 `*Task.ts`，等待装饰器登记，核对注册数量并绑定任务处理与开始事件。主窗口进入就绪界面后，`startMainWindow` 只执行一次：启动剪贴板监听、确认当前热更新版本，然后才提交下一次启动更新检查。
5. 添加窗口初始化成功后绑定关闭和 `add-mod-dialog-init-data` 监听，发送 `add-mod-dialog-ready` 给父窗口。父窗口收到后发送目标分组和输入内容。子窗口不确认前端热更新，也不启动主窗口任务队列。

启动更新任务预取资源清单，按渠道检查前端更新。清单不可用时记录警告，跳过本次前端检查，不影响启动。游戏实现随桌面程序构建，不下载或加载清单中的旧版集成器。`DRG.zip`、`RC.zip` 和 `UE4SSL.zip` 随桌面包提供，安装时由 `InternalAssetService` [按需检查更新](./mod-installation-order.md#安装流程)。

## 数据库与版本边界

`src-tauri/src/library_db.rs` 的 `prepare_library` 在原生端协调多个窗口。新库创建基础表和本机缓存表；旧库先检查，必要时在事务修改前生成 `mintcat.pre-migration-*.sqlite` 快照。快照含本机数据，不应直接用于分享。损坏库不会被自动重建。

`library_storage_v2` 在同一事务中规范旧来源名，按公开页面或历史记录恢复 Nexus Mods 的游戏域、Mod ID 和文件 ID。URL 归一后重名的记录以 `#mintcat-序号` 区分，保留原有配置关联。旧库快照仍可能包含原始授权信息。SQLite、便携 JSON 和云备份导入共用来源解析逻辑。

`src/storage/db/Client.ts` 打开已准备的数据库，检查 WAL、同步级别、外键、等待时间和配置锁定文件表。当前版本需要包含 `append_profile_mod`、`move_profile_mods`、`migrate_mod_cache`、`request_nexus_download`、`accept_nexus_callback`、新下载回执和 `network_request`、`set_network_route`、`updater_options`、`integrator_capabilities` 等命令并内置多 PAK 集成支持的完整客户端。发布前端热更新时，清单的 `minAppVersion` 不得早于提供这些能力的首个桌面版本。

## 失败与恢复

初始化失败时 `AppInitializer` 标记 `Failed`，释放失败的初始化 Promise。数据库尚未就绪时还会释放数据库客户端的失败缓存，不主动关闭其他窗口共享的连接池。界面显示错误和「重试」，而不是进入空列表。点击重试复用同一条初始化路径，旧挂载的回调不能覆盖新状态。

数据库或队列未就绪时，不得确认热更新，也不得安排下一次启动更新检查。非关键后台工作失败不会重置已就绪的数据库。任务开始监听与等待单个任务完成是不同职责：`runTask` 在提交之前监听，按 ID 匹配终态，完成后解除监听。

## 验收场景

- 阻断数据库准备：只显示加载状态；拒绝后显示错误与重试；主窗口尚未发送 `mark_frontend_update_ok`。
- 解除故障再重试：可以正常加载配置；热更新主窗口确认一次，再提交启动检查。添加窗口独立重试后只发送自己的就绪事件。
- 同时打开两个窗口：数据库只迁移一次；原生回归用例在 `src-tauri/src/library_db.rs`。

相关：[前端分层](./architecture-layers.md) · [安装顺序和状态](./mod-installation-order.md)
