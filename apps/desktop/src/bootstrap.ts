import { invoke } from '@tauri-apps/api/core';
import './ui-runtime';
import { createDiagnosticExportControl, presentUiError, renderUiError, tr } from '@mintcat/sdk-ui';
import { mountChrome } from './chrome';
import { callDaemon, hasNativeDaemonConnector, readDaemonStatus, requestApplication, runDaemonDoctor } from './daemon';
import type { LegacyDataDirectory } from './onboarding';
import type { Workbench } from './workbench';
import { initializeWindowSurface } from './window-surface';
import { initializeAnimeBackdrop } from './anime-backdrop';

export async function mountDesktop(app: HTMLElement, configuredDataDir?: string): Promise<void> {
const native = hasNativeDaemonConnector();
const disposeWindowSurface = initializeWindowSurface(native);
window.addEventListener('pagehide', disposeWindowSurface, { once: true });
const disposeAnimeBackdrop = initializeAnimeBackdrop();
window.addEventListener('pagehide', disposeAnimeBackdrop, { once: true });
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
description.textContent = tr(`数据目录：${configuredDataDir || '未配置'}。不会修改旧版桌面数据库。`, `Data directory: ${configuredDataDir || 'Not configured'}. No legacy desktop database is modified.`);
const status = document.createElement('div'); status.role = 'status'; status.className = 'rescue-status';
const recoveryActions = document.createElement('div'); recoveryActions.className = 'rescue-recovery-actions';
const output = document.createElement('pre'); output.className = 'rescue-output';
const technical = document.createElement('details');
const technicalLabel = document.createElement('summary');
technicalLabel.className = 'mc-error-summary';
technicalLabel.textContent = tr('技术详情', 'Technical details');
technical.append(technicalLabel, output);
technical.hidden = true;
const showOutput = (text: string, expanded = false): void => {
  output.textContent = text;
  technical.hidden = !text;
  technical.open = expanded;
};
const controls = document.createElement('div'); controls.className = 'controls';
const exportDiagnostics = createDiagnosticExportControl();
if (exportDiagnostics) controls.append(exportDiagnostics);
const modules = document.createElement('div'); modules.className = 'rescue-modules';
rescue.append(summary, description, status, controls, modules, recoveryActions, technical);
shell.append(sidebar, header, surface, footer, rescue); app.append(shell);
const openRescueHandler = (): void => { rescue.open = true; summary.focus(); };
const closeRescue = (event: Event): void => {
  if (!rescue.open) return;
  if (event instanceof KeyboardEvent) {
    if (event.key !== 'Escape') return;
    footer.querySelector('button')?.focus();
  } else if (event.target instanceof Node && (rescue.contains(event.target) || footer.contains(event.target))) return;
  rescue.open = false;
};
const chrome = mountChrome(header, footer, brand, () => {
  if (rescue.open) rescue.open = false; else window.dispatchEvent(new Event('mintcat-open-rescue'));
}, native, () => configuredDataDir);
window.addEventListener('mintcat-open-rescue', openRescueHandler);
window.addEventListener('keydown', closeRescue);
window.addEventListener('pointerdown', closeRescue);
window.addEventListener('mintcat-ui-active-page', closeRescue);
const placeholder = document.createElement('div'); placeholder.className = 'workbench-loading';
placeholder.textContent = native ? tr('正在加载工作台…', 'Loading the workbench…') : tr('浏览器预览只显示桌面框架；游戏、模组与任务需要连接后台服务。', 'Browser preview shows the desktop shell only. Games, mods, and tasks require the background service.');
surface.append(placeholder);
let workbench: Workbench | undefined;
let shellGeneration = 0;
let starting: Promise<void> | undefined;
let awaitingWorkbench = false;
const onConnection = (event: Event) => {
  if (!workbench) return;
  if (!(event as CustomEvent<boolean>).detail) {
    if (!status.querySelector('.mc-error-title')) {
      status.textContent = tr('未能刷新工作台。请点「启动并诊断」检查后台连接。', 'The workbench could not refresh. Select Start and diagnose to check the connection.');
    }
    awaitingWorkbench = true;
    return;
  }
  if (!awaitingWorkbench) return;
  awaitingWorkbench = false;
  status.textContent = tr('工作台已加载。', 'Workbench loaded.');
};
window.addEventListener('mintcat-connection', onConnection);
window.addEventListener('pagehide', () => {
  window.removeEventListener('mintcat-connection', onConnection);
  window.removeEventListener('mintcat-open-rescue', openRescueHandler);
  window.removeEventListener('keydown', closeRescue);
  window.removeEventListener('pointerdown', closeRescue);
  window.removeEventListener('mintcat-ui-active-page', closeRescue);
  shellGeneration++; starting = undefined; workbench?.dispose(); chrome.dispose();
}, { once: true });
let prefetchedWorkbench: Promise<{ Workbench: typeof Workbench } | undefined> | undefined =
  native && !configuredDataDir ? import('./workbench').catch(() => undefined) : undefined;
if (native && !configuredDataDir) {
  try {
    const environment = await invoke<{ dataDir: string }>('desktop_environment');
    configuredDataDir = environment.dataDir;
    description.textContent = tr(`数据目录：${configuredDataDir}。不会修改旧版桌面数据库。`, `Data directory: ${configuredDataDir}. No legacy desktop database is modified.`);
  } catch (error) {
    const failure = presentUiError(error, 'host', { operation: tr('打开数据目录', 'Open the data folder') });
    const hint = failure.kind === 'generic'
      ? tr('请检查数据目录所在磁盘是否已连接，并确认有读写权限。不要删除原有数据。', 'Check that the data drive is connected and writable. Keep your existing data.')
      : failure.description;
    renderUiError(status, { ...failure, action: undefined, description: hint }, false);
    const reload = document.createElement('button');
    reload.type = 'button';
    reload.textContent = tr('重新打开工作台', 'Reload workbench');
    reload.addEventListener('click', () => window.location.reload());
    controls.prepend(reload);
    placeholder.textContent = failure.title;
    window.dispatchEvent(new CustomEvent('mintcat-connection', { detail: false }));
    rescue.open = true;
    return;
  }
}
if (!native || !configuredDataDir) {
  status.textContent = native
    ? tr('使用桌面客户端前，请先配置数据目录环境变量 VITE_MINTCAT_VNEXT_DATA_DIR。', 'Set VITE_MINTCAT_VNEXT_DATA_DIR to a data directory before native use.')
    : tr('浏览器预览仅显示桌面框架与恢复布局；读写后台数据需要桌面客户端。', 'Browser preview shows the shell and recovery layout only. Reading and writing data requires the desktop app.');
  placeholder.textContent = status.textContent;
} else {
  const dataDir = configuredDataDir;
  const showError = (cause: unknown, operation = tr('加载工作台', 'Load workbench')): void => {
    const error = presentUiError(cause, 'host', { operation });
    if (awaitingWorkbench && !starting && status.querySelector('.mc-error-title')?.textContent === error.title) return;
    rescue.open = true;
    showOutput('');
    // The recovery controls are already open. Never offer a link back to this same panel.
    renderUiError(status, error.action === 'diagnostics' || !workbench ? { ...error, action: undefined } : error, false);
    if (error.kind === 'daemon-unavailable') window.dispatchEvent(new CustomEvent('mintcat-connection', { detail: false }));
  };
  const button = (label: string, action: () => Promise<unknown>, variant?: 'primary' | 'warn'): HTMLButtonElement => {
    const element = document.createElement('button'); element.type = 'button'; element.textContent = label;
    if (variant) element.className = `rescue-btn--${variant}`;
    element.addEventListener('click', () => {
      element.disabled = true;
      action().catch(cause => showError(cause, label)).finally(() => { element.disabled = false; });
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
          actionsRoot: header.querySelector<HTMLElement>('#mc-page-actions') ?? undefined,
          detectLegacyDirectories: () => invoke<LegacyDataDirectory[]>('detect_legacy_data_directories'),
          openLegacyDirectory: directoryPath => invoke<void>('open_legacy_data_dir', { directoryPath }),
        });
      }
      // A failed initial inventory read opens rescue and resolves refresh as well.
      // Only a real connection event, including automatic recovery, means ready.
      awaitingWorkbench = true;
      await workbench.refresh();
    })().finally(() => { if (starting === pending) starting = undefined; });
    starting = pending;
    return pending;
  };
  button(tr('状态', 'Status'), async () => {
    recoveryActions.replaceChildren();
    const result = await readDaemonStatus(dataDir);
    status.textContent = tr('后台服务就绪', 'Background service ready');
    showOutput(JSON.stringify(result, null, 2));
  });
  button(tr('启动并诊断', 'Start and diagnose'), async () => {
    recoveryActions.replaceChildren();
    const result = await runDaemonDoctor(dataDir);
    showOutput(JSON.stringify(result, null, 2));
    status.textContent = result.healthy ? tr('后台服务诊断通过', 'Background service diagnostics passed')
      : tr('后台检查未通过。请查看后台日志，或检查本机已确认恢复点。确认恢复前不要删除文件。', 'Checks failed. Review the service log or local recovery points. Keep existing files until recovery is confirmed.');
  });
  button(tr('查看后台日志', 'View service log'), async () => {
    recoveryActions.replaceChildren();
    const log = await invoke<{ text: string; truncated: boolean }>('rescue_log', { dataDir });
    showOutput(`${log.truncated ? tr('[最后 64 KiB]\n', '[Last 64 KiB]\n') : ''}${log.text}`, true);
  });
  button(tr('本机已确认恢复点', 'Confirmed local recovery points'), async () => {
    recoveryActions.replaceChildren();
    const result = await callDaemon(dataDir, 'updates.operations', {});
    showOutput(JSON.stringify(result, null, 2));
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
          .catch(cause => showError(cause, tr('恢复本机版本', 'Restore local version'))).finally(() => { restore.disabled = false; });
      });
      recoveryActions.append(restore);
    }
    status.textContent = recoveryActions.childElementCount
      ? tr('请核对版本后选择恢复点。', 'Check the version before selecting a recovery point.')
      : tr('暂无已确认的本机恢复点。', 'No confirmed recovery point is available on this device.');
  }).dataset.recoveryControl = 'recovery-points';
  button(tr('加载工作台', 'Load workbench'), startWorkbench, 'primary');
  button(tr('安全模式', 'Safe mode'), async () => { shellGeneration++; starting = undefined; workbench?.dispose(); workbench = undefined; status.textContent = tr('安全模式：工作台已关闭，后台服务中的任务不受影响。', 'Safe mode: workbench closed. Tasks in the background service are unaffected.'); }, 'warn').dataset.recoveryControl = 'safe-mode';
  button(tr('游戏支持插件清单', 'Game support plugin inventory'), async () => {
    recoveryActions.replaceChildren();
    const list = await requestApplication(dataDir, 'modules.list', {});
    showOutput(JSON.stringify(list, null, 2), true);
  });
  void startWorkbench().catch(showError);
}
}
