import { invoke } from '@tauri-apps/api/core';
import './ui-runtime';
import { createDiagnosticExportControl, presentUiError, renderUiError, tr } from '@mintcat/sdk-ui';
import { mountChrome } from './chrome';
import { callDaemon, hasNativeDaemonConnector, readDaemonStatus, requestApplication, runDaemonDoctor } from './daemon';
import type { LegacyDataDirectory } from './onboarding';
import type { Workbench } from './workbench';
import { initializeWindowSurface } from './window-surface';

export async function mountDesktop(app: HTMLElement, configuredDataDir?: string): Promise<void> {
const native = hasNativeDaemonConnector();
const disposeWindowSurface = initializeWindowSurface(native);
window.addEventListener('pagehide', disposeWindowSurface, { once: true });
const shell = document.createElement('section'); shell.className = 'app';
const header = document.createElement('header'); header.className = 'app-header';
const sidebar = document.createElement('aside'); sidebar.className = 'app-sidebar-host';
const brand = document.createElement('div'); brand.className = 'sidebar-brand-host';
const navigation = document.createElement('div'); navigation.className = 'sidebar-navigation-host';
navigation.id = 'mc-sidebar-navigation';
sidebar.append(brand, navigation);
const surface = document.createElement('main'); surface.className = 'app-workspace';
const footer = document.createElement('footer'); footer.className = 'app-footer';
const rescue = document.createElement('details'); rescue.className = 'rescue';
const summary = document.createElement('summary'); summary.textContent = tr('后台状态与恢复', 'Background service status & recovery');
summary.dataset.collapseLabel = tr('点击收起', 'Collapse');
const description = document.createElement('p'); description.className = 'rescue-directory';
description.textContent = tr(`独立数据目录：${configuredDataDir || '未配置'}。不会修改旧版桌面数据库。`, `Dedicated data directory: ${configuredDataDir || 'Not configured'}. No legacy desktop database is modified.`);
const status = document.createElement('div'); status.role = 'status'; status.className = 'rescue-status';
const recoveryActions = document.createElement('div'); recoveryActions.className = 'rescue-recovery-actions';
const output = document.createElement('pre'); output.className = 'rescue-output';
const controls = document.createElement('div'); controls.className = 'controls';
const exportDiagnostics = createDiagnosticExportControl();
if (exportDiagnostics) controls.append(exportDiagnostics);
const modules = document.createElement('div'); modules.className = 'rescue-modules';
rescue.append(summary, description, status, controls, modules, recoveryActions, output);
shell.append(sidebar, header, surface, footer, rescue); app.append(shell);
const chrome = mountChrome(header, footer, brand, () => { rescue.open = !rescue.open; }, native);
const openRescueHandler = (): void => { rescue.open = true; };
window.addEventListener('mintcat-open-rescue', openRescueHandler);
const placeholder = document.createElement('div'); placeholder.className = 'workbench-loading';
placeholder.textContent = native ? tr('正在加载工作台…', 'Loading the workbench…') : tr('浏览器预览只显示桌面框架；游戏、模组与任务需要连接后台服务。', 'Browser preview shows the desktop shell only. Games, mods, and tasks require the background service.');
surface.append(placeholder);
let workbench: Workbench | undefined;
let shellGeneration = 0;
let starting: Promise<void> | undefined;
let prefetchedWorkbench: Promise<{ Workbench: typeof Workbench } | undefined> | undefined =
  native && !configuredDataDir ? import('./workbench').catch(() => undefined) : undefined;
if (native && !configuredDataDir) {
  try {
    const environment = await invoke<{ dataDir: string }>('desktop_environment');
    configuredDataDir = environment.dataDir;
    description.textContent = tr(`独立数据目录：${configuredDataDir}。不会修改旧版桌面数据库。`, `Dedicated data directory: ${configuredDataDir}. No legacy desktop database is modified.`);
  } catch (error) {
    renderUiError(status, presentUiError(error));
    rescue.open = true;
    return;
  }
}
if (!native || !configuredDataDir) {
  status.textContent = native
    ? tr('使用桌面客户端前，请先配置独立数据目录环境变量 VITE_MINTCAT_VNEXT_DATA_DIR。', 'Set VITE_MINTCAT_VNEXT_DATA_DIR to a dedicated data directory before native use.')
    : tr('浏览器预览仅显示桌面框架与恢复布局；读写后台数据需要桌面客户端。', 'Browser preview shows the shell and recovery layout only. Reading and writing data requires the desktop app.');
  placeholder.textContent = status.textContent;
  window.dispatchEvent(new CustomEvent('mintcat-ui-notice', { detail: status.textContent }));
} else {
  const dataDir = configuredDataDir;
  const showError = (cause: unknown): void => {
    rescue.open = true;
    const error = presentUiError(cause);
    renderUiError(status, error);
    window.dispatchEvent(new CustomEvent('mintcat-ui-notice', { detail: tr(`${error.title}：${error.description}`, `${error.title}: ${error.description}`) }));
  };
  const button = (label: string, action: () => Promise<unknown>, variant?: 'primary' | 'warn'): HTMLButtonElement => {
    const element = document.createElement('button'); element.type = 'button'; element.textContent = label;
    if (variant) element.className = `rescue-btn--${variant}`;
    element.addEventListener('click', () => {
      element.disabled = true;
      action().catch(showError).finally(() => { element.disabled = false; });
    });
    controls.append(element); return element;
  };
  const startWorkbench = (): Promise<void> => {
    if (starting) return starting;
    const epoch = shellGeneration;
    let pending: Promise<void>;
    pending = (async () => {
      if (!workbench) {
        // Rescue must survive failure to fetch or initialize the workbench chunk.
        const prefetched = prefetchedWorkbench;
        prefetchedWorkbench = undefined;
        const framework = (await prefetched) ?? await import('./workbench');
        if (epoch !== shellGeneration) return;
        surface.replaceChildren();
        workbench = new framework.Workbench(surface, dataDir, showError, modules, navigation, header.querySelector<HTMLElement>('#mc-page-toolbar') ?? undefined, {
          firstRunSetup: true,
          detectLegacyDirectories: () => invoke<LegacyDataDirectory[]>('detect_legacy_data_directories').catch(() => []),
          openLegacyDirectory: directoryPath => invoke<void>('open_legacy_data_dir', { directoryPath }),
        });
      }
      await workbench.refresh();
      if (epoch === shellGeneration) status.textContent = tr('工作台已加载。后台任务会继续在后台服务中运行。', 'Workbench loaded. Background tasks continue running in the background service.');
    })().finally(() => { if (starting === pending) starting = undefined; });
    starting = pending;
    return pending;
  };
  button(tr('状态', 'Status'), async () => { recoveryActions.replaceChildren(); const result = await readDaemonStatus(dataDir); status.textContent = tr(`后台服务就绪 · ${result.generationId}`, `Background service ready · ${result.generationId}`); output.textContent = JSON.stringify(result, null, 2); });
  button(tr('启动并诊断', 'Start and diagnose'), async () => { recoveryActions.replaceChildren(); const result = await runDaemonDoctor(dataDir); output.textContent = JSON.stringify(result, null, 2); status.textContent = result.healthy ? tr('后台服务诊断通过', 'Background service diagnostics passed') : tr('后台服务需要恢复', 'Background service needs recovery'); });
  button(tr('查看后台日志', 'View service log'), async () => {
    recoveryActions.replaceChildren();
    const log = await invoke<{ text: string; truncated: boolean }>('rescue_log', { dataDir });
    output.textContent = `${log.truncated ? tr('[最后 64 KiB]\\n', '[Last 64 KiB]\\n') : ''}${log.text}`;
  });
  button(tr('本机已确认恢复点', 'Confirmed local recovery points'), async () => {
    recoveryActions.replaceChildren();
    const result = await callDaemon(dataDir, 'updates.operations', {});
    output.replaceChildren(document.createTextNode(JSON.stringify(result, null, 2)));
    for (const operation of result.operations) {
      const { operationId, scopeId, previous } = operation;
      if (typeof operationId !== 'string' || typeof scopeId !== 'string') throw new Error('Invalid recovery operation identity');
      if (previous == null) continue;
      if (typeof previous !== 'object' || !('confirmed' in previous) || typeof previous.confirmed !== 'boolean') throw new Error('Invalid previous recovery snapshot');
      if (!previous.confirmed) continue;
      if (!('generationId' in previous) || typeof previous.generationId !== 'string') throw new Error('Missing confirmed recovery generation');
      const restore = document.createElement('button'); restore.type = 'button';
      restore.className = 'rescue-restore-btn';
      restore.textContent = tr(`恢复本机已确认版本 ${scopeId}：${previous.generationId}`, `Restore confirmed local version ${scopeId}: ${previous.generationId}`);
      restore.addEventListener('click', () => {
        if (!window.confirm(tr(`确定将 ${scopeId} 恢复到本机已确认版本？系统仍会校验运行时版本与数据兼容性。`, `Restore ${scopeId} to its confirmed local version? Runtime and data compatibility checks will still be enforced.`))) return;
        restore.disabled = true;
        callDaemon(dataDir, 'updates.rollback', { operationId, reason: 'Human rescue UI selected confirmed local recovery set' }, crypto.randomUUID())
          .then(job => { status.textContent = tr(`已启动后台恢复任务 ${job.jobId}，完成后请重新加载工作台。`, `Recovery task ${job.jobId} started in the background service. Reload the workbench after it completes.`); })
          .catch(showError).finally(() => { restore.disabled = false; });
      });
      recoveryActions.append(restore);
    }
  }).dataset.recoveryControl = 'recovery-points';
  button(tr('加载工作台', 'Load workbench'), startWorkbench, 'primary');
  button(tr('安全模式', 'Safe mode'), async () => { shellGeneration++; starting = undefined; workbench?.dispose(); workbench = undefined; status.textContent = tr('安全模式：工作台已关闭，后台服务中的任务不受影响。', 'Safe mode: workbench closed. Tasks in the background service are unaffected.'); }, 'warn').dataset.recoveryControl = 'safe-mode';
  button(tr('游戏支持插件清单', 'Game support plugin inventory'), async () => {
    recoveryActions.replaceChildren();
    const list = await requestApplication(dataDir, 'modules.list', {});
    output.replaceChildren(document.createTextNode(JSON.stringify(list, null, 2)));
  });
  void startWorkbench().catch(showError);
}
window.addEventListener('pagehide', () => { window.removeEventListener('mintcat-open-rescue', openRescueHandler); shellGeneration++; starting = undefined; workbench?.dispose(); chrome.dispose(); }, { once: true });
}
