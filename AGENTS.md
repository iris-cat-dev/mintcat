# MintCat 桌面端开发指南

本文件适用于整个仓库。MintCat 是《深岩银河》的 Mod 管理与集成工具，使用 React 19、TypeScript、Vite、Ant Design 和 Tauri 2。桌面端直接使用 SQLite，不依赖 1.0 的 CLI 或插件宿主。

## 开发与验证

在仓库根目录运行 `pnpm`，在 `src-tauri/` 运行 `cargo`。根目录不是 Cargo 工作区。

| 任务 | 命令 | 说明 |
| --- | --- | --- |
| 安装依赖 | `pnpm install` | 首次开发或依赖变化时运行 |
| 启动桌面端 | `pnpm tauri dev` | 自动启动 Vite；涉及窗口、原生命令、数据库或文件操作时用此入口 |
| 仅启动前端 | `pnpm dev` | Vite 固定使用端口 1420，不要与桌面开发命令重复启动 |
| 检查前端 | `pnpm exec tsc --noEmit` | `pnpm build` 会先检查类型，再构建 `dist/`；`pnpm preview` 只预览前端 |
| 生成 SQL | `pnpm gen-sql` | 根据 `src/storage/db/Schema.ts` 生成到 `migrations-sql/`，不代表已迁移用户数据库 |
| 测试 Rust | `cargo test --workspace` | 可用 `cargo test <测试名> -- --nocapture` 定位失败用例 |

按改动范围选择检查，并实际走一遍受影响的操作。涉及前后端交互时，单独通过类型检查不够。交付时说明运行了哪些检查、结果和未验证项。

## 修改入口与约束

- **启动和窗口**：从 `src/main.tsx`、`src/App.tsx`、`src/hooks/useStartup.ts` 追踪启动。沿用 `src/core/AppInitializer.ts` 和 `src/core/IoCRegistration.ts`，不要在页面重复初始化数据库或队列。跨窗口用 `src/events/` 中的类型化事件，不依赖共享 JS 单例。
- **界面**：页面、弹窗和通用组件分别放在 `src/pages/`、`src/dialogs/`、`src/components/`。`@/` 指向 `src/`。保留现有装饰器和 React Compiler 配置；界面文案同步维护 `src/locales/zh-CN.json` 和 `src/locales/en.json`。
- **配置与列表**：以 `ModListStore` 中的完整配置树为准，搜索、折叠和可见行只是展示。区分库中的 `mods.mod_id`、配置成员 `profile_mods.id` 和拖动键。切换配置、排序或重试时保留成员身份。
- **存储**：Drizzle 表定义在 `src/storage/db/Schema.ts`，查询走 `src/storage/dao/`，配置升级在 `src/storage/migration/`。多步原子写入沿用 Rust 事务，不在事务内等待网络请求。
- **下载与安装**：`src/apis/` 对接 mod.io、ModCat 等来源，`src/services/` 负责业务顺序，`src/tasks/` 负责长任务。安装沿用提交时的游戏路径、配置、成员顺序和锁定版本；准备失败或目标变化时不得先卸载。保留任务进度、取消和错误反馈。
- **原生能力**：`src-tauri/src/network/` 统一处理代理、超时和重试，`src-tauri/src/download/` 负责文件下载。不要在前端重复重试或记录令牌、代理密码和完整签名链接。
- **游戏集成**：从 `src/apis/IntegrateApi.ts` 追到 `src-tauri/src/integrator/`。`src-tauri/crates/` 下的 `mintcat-game-core` 定义 `GameIntegrator` 和公共能力，`mintcat-game-drg`、`mintcat-game-drgrc` 分别实现两款游戏，由宿主静态链接。修改共享接口时核对两个实现和宿主。

详细约束见[分层与状态归属](docs/design/architecture-layers.md)、[启动与重试](docs/design/application-startup-flow.md)和[安装顺序](docs/design/mod-installation-order.md)。配置、日志、缓存位置见 [README 的 App Path](README.md#app-path)。

## 版本与打包

用户要求发版、同步版本、维护 `ChangeLog.md` 或 `latest.json`、制作安装包时，使用 `$mintcat-release-version`（[技能说明](.agents/skills/mintcat-release-version/SKILL.md)）。普通开发验证不改版本、不签名、不发布。