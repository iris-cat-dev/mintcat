import * as React from 'react';
import * as ReactDOMClient from 'react-dom/client';
import { createPortal, flushSync } from 'react-dom';
import * as Antd from 'antd';
import * as Icons from '@ant-design/icons';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { bindDiagnosticExporter, bindSharedRuntime, kit, setUiTheme, getUiTheme, getUiLanguage, tr, UserFacingError } from '@mintcat/sdk-ui';
import type { FileDragEvent, PickLocalFilesOptions, PickLocalPathOptions, PickSavePathOptions } from '@mintcat/sdk-ui';

async function openExternalUrl(url: string): Promise<void> {
  if (isTauri()) {
    try { await invoke('open_external_url', { url }); }
    catch (cause) {
      throw new UserFacingError(tr('未能打开浏览器。请检查系统默认浏览器，或复制链接后在浏览器中打开。',
        'Check your default browser or copy the link and open it manually.'), cause);
    }
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

async function openDataDir(dataDir: string): Promise<void> {
  if (!isTauri()) throw new Error(tr('仅桌面客户端支持打开本地数据目录', 'Opening the local data folder requires the desktop app'));
  await invoke('open_data_dir', { dataDir });
}

async function pickLocalPath(options: PickLocalPathOptions): Promise<string | null> {
  if (!isTauri()) return null;
  return await invoke<string | null>('pick_local_path', {
    kind: options.kind,
    title: options.title ?? null,
    extensions: options.extensions ?? null,
  });
}

async function pickLocalFiles(options: PickLocalFilesOptions): Promise<string[] | null> {
  if (!isTauri()) return null;
  return await invoke<string[] | null>('pick_local_path', {
    kind: 'file',
    title: options.title ?? null,
    extensions: options.extensions ?? null,
    multiple: true,
  });
}

async function pickSavePath(options: PickSavePathOptions): Promise<string | null> {
  if (!isTauri()) return null;
  return await invoke<string | null>('pick_save_path', {
    title: options.title ?? null,
    defaultName: options.defaultName ?? null,
    extensions: options.extensions ?? null,
  });
}

async function launchSteamGame(appId: string): Promise<void> {
  if (!isTauri()) throw new Error(tr('仅桌面客户端支持直接启动 Steam 游戏', 'Launching Steam games requires the desktop app'));
  try { await invoke('launch_steam_game', { appId }); }
  catch (cause) {
    throw new UserFacingError(tr('无法启动游戏。请打开 Steam，确认已登录并安装了所选游戏，再从 Steam 库启动。',
      'Open Steam, check that you are signed in and the selected game is installed, then launch it from your library.'), cause);
  }
}

async function launchDrgMicrosoftStore(): Promise<void> {
  try { await invoke('launch_drg_microsoft_store'); }
  catch (cause) {
    throw new UserFacingError(tr('无法启动微软商店版。请在 Windows 的 Xbox 应用中确认已安装《深岩银河》，再从游戏库手动启动。',
      'Could not launch the Microsoft Store edition. Check that Deep Rock Galactic is installed in the Xbox app on Windows, then launch it manually from your library.'), cause);
  }
}

function onFileDrag(handler: (event: FileDragEvent) => void): () => void {
  if (!isTauri()) return () => {};
  let disposed = false;
  let carriesFiles = false;
  let unlisten: (() => void) | undefined;
  void getCurrentWebview().onDragDropEvent(event => {
    if (disposed) return;
    const payload = event.payload;
    if (payload.type === 'leave') {
      carriesFiles = false;
      handler({ type: 'leave' });
      return;
    }
    if (payload.type === 'enter' || payload.type === 'drop') carriesFiles = payload.paths.length > 0;
    if (!carriesFiles) return;
    // Wry 0.53's WKWebView sends NSDraggingInfo points, despite the PhysicalPosition type.
    // WebView2 sends device pixels; account for the Windows display scale there.
    const scale = /Win/i.test(navigator.platform) ? window.devicePixelRatio : 1;
    const x = payload.position.x / scale, y = payload.position.y / scale;
    if (payload.type === 'drop') {
      carriesFiles = false;
      handler({ type: 'drop', x, y, paths: payload.paths });
    } else handler({ type: payload.type, x, y });
  }).then(fn => {
    if (disposed) fn();
    else unlisten = fn;
  }).catch(() => { /* WebView drag-drop registration failed; manual picker remains available. */ });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

bindSharedRuntime({
  React,
  ReactDOMClient,
  createPortal,
  flushSync,
  Antd,
  Icons,
  kit,
  openExternalUrl,
  openDataDir,
  pickLocalPath,
  pickLocalFiles,
  pickSavePath,
  launchSteamGame,
  get launchDrgMicrosoftStore() {
    const platform = document.documentElement.dataset.windowPlatform ?? navigator.platform;
    return isTauri() && /^win/i.test(platform) ? launchDrgMicrosoftStore : undefined;
  },
  onFileDrag,
});
if (isTauri()) {
  bindDiagnosticExporter((incident, includeDatabases) => invoke<string | null>('export_diagnostics', {
    title: tr('保存诊断 ZIP', 'Save diagnostic ZIP'),
    incident: incident ?? null,
    includeDatabases,
  }));
}
setUiTheme(getUiTheme());
document.documentElement.lang = getUiLanguage();
