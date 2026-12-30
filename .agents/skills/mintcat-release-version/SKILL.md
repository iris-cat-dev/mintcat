---
name: mintcat-release-version
description: 准备 MintCat 发版、同步版本号、维护 ChangeLog.md 和 latest.json 更新说明，或执行 release/package 打包与签名。用户要求这些操作时使用；普通开发、类型检查和前端构建不需要此技能。
---

# MintCat 版本与打包

从仓库根目录执行命令。先区分用户要的是更新说明、改版本、测试安装包，还是正式发版。只执行对应步骤；打包不等于上传或发布。

## 版本与更新说明

1. 只记录未发布变更时，在 `ChangeLog.md` 的 `## 未发布 / Unreleased` 下补充中英双语说明，不改线上更新清单。
2. 升级版本时，从请求或对话确定目标版本。无法确定时先询问，不自行递增。精确修改以下字段，保留预发布后缀，不改依赖版本或其他 crate 的版本：

   | 文件 | 版本字段 |
   | --- | --- |
   | `package.json` | 顶层 `version` |
   | `src-tauri/tauri.conf.json` | 顶层 `version` |
   | `src-tauri/Cargo.toml` | `[package]` 下的 `version` |
   | `latest.json` | 顶层 `version` |

3. 正式发版时，将本次变更整理到 `ChangeLog.md` 对应版本，保留历史记录。沿用中文和英文分段；有 `Full Changelog` 时核对仓库及 `v旧版...v新版` 标签。
4. 将该版本的完整 Markdown 正文同步至 `latest.json` 的 `notes`，不混入其他版本。使用 JSON 序列化保留换行和引号。`pub_date` 使用实际发布时间的 ISO 8601 UTC 字符串。核对 `platforms.windows-x86_64.url` 对应本次实际分发的安装包。

## 选择打包方式

先检查 `package.json` 和 `scripts/build-release.sh`。Windows x64 安装包使用 Cargo、MinGW-w64 和 NSIS，Rust 目标为 `x86_64-pc-windows-gnu`。桌面构建直接链接两个游戏 crate，`mintcat-game-drg` 同时构建 WinGDK hook，无需单独打包集成器。

| 用户需求 | 命令 | 产物 |
| --- | --- | --- |
| 本地测试安装包 | `pnpm package --local` | `mintcat-local`，不生成更新签名，不改 `latest.json` |
| 正式安装包 | `pnpm package` | NSIS 安装包和 Tauri 更新签名 |
| 便携包 | `pnpm package:portable` | 便携 ZIP |
| 固定 WebView2 | `pnpm package:fixed-webview2` | 参见[固定版构建说明](../../../docs/design/build-fixed-webview2.md) |

正式打包前检查签名配置。脚本优先使用 `TAURI_SIGNING_PRIVATE_KEY`，否则依次查找 `TAURI_SIGNING_PRIVATE_KEY_PATH`、`TAURI_KEY_FILE`、`$HOME/.tauri/mintcat.key`。提示输入口令时由操作者在本地终端输入，不在对话或日志中传递私钥和口令。

## 正式更新签名与核验

1. 构建成功后，在 `src-tauri/target/x86_64-pc-windows-gnu/release/bundle/nsis/` 核对本次生成的 `mintcat_<版本>_x64-setup.exe` 和同名 `.exe.sig`。这份签名用于 Tauri 更新，不是 Windows Authenticode。
2. 仅将本次 `.sig` 的完整单行内容写入 `latest.json` 的 `platforms.windows-x86_64.signature`。不得复用旧签名、填写占位值或使用本地测试包。构建失败或缺少签名时，说明阻塞原因，不能发布清单。
3. 发布前解析 `latest.json`，核对四处版本一致、双语正文对应、日期正确、URL 文件名与安装包一致、签名与配套 `.sig` 一致。报告实际产物路径及未完成的步骤。
