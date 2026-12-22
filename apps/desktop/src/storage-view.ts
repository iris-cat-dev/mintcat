import type { GameSummary, InstallReceiptSummary, StorageCategory, StorageVolume, SystemSetCacheDirectoryResult, SystemStoragePreviewResult } from '@mintcat/sdk-ts';
import {
  getSharedRuntime, getUiLanguage, mountReactView, navigateUi, openConfirmDialog, openDataDir,
  pickLocalPath, presentUiError, tr, UiErrorNotice, type PageMount, type UiErrorPresentation,
} from '@mintcat/sdk-ui';
import { invoke } from '@tauri-apps/api/core';
import { formatBytes } from '../../../modules/feature-backup/ui';
import { displayGamePath } from '../../../modules/library/ui';

const categories: Record<StorageCategory['kind'], { clean: string; keep: string }> = {
  artifacts: {
    clean: tr('不再使用的缓存和旧构建文件', 'Unused cache and old builds'),
    keep: tr('本地导入、配置与安装仍需的文件', 'Local imports and files needed by profiles or installations'),
  },
  game: {
    clean: tr('已完成安装的中间备份', 'Intermediate backups from completed installations'),
    keep: tr('卸载还原与中断恢复所需的文件', 'Files kept for uninstall and recovery'),
  },
  temporary: {
    clean: tr('不再使用的临时文件', 'Unused temporary files'),
    keep: tr('正在使用或可续传的文件', 'Active or resumable downloads'),
  },
  online: {
    clean: tr('未使用的在线旧版本', 'Unused older online versions'),
    keep: tr('配置、下载或恢复仍需的在线版本', 'Online versions needed by profiles, downloads or recovery'),
  },
};

function exactSize(bytes: number): string {
  const size = formatBytes(bytes);
  return bytes < 1024 ? size : `${size} (${bytes.toLocaleString(getUiLanguage())} B)`;
}

function chooseVolume(volumes: StorageVolume[], target?: string): StorageVolume | undefined {
  if (!target) return volumes[0];
  const id = target.toUpperCase();
  return volumes.find(v => v.label.toUpperCase() === id || v.volumeId === target);
}

interface InstallationHistory {
  installationId: string;
  gameName: string;
  rootPath?: string;
  receipts: InstallReceiptSummary[];
}

export const mountStorageSettings: PageMount = (root, context) => {
  const { React, Antd, Icons, createPortal } = getSharedRuntime();
  const h = React.createElement;
  const { storageBack, storageVolume } = document.documentElement.dataset;
  const windows = document.documentElement.dataset.windowPlatform === 'windows';
  const chooseLocation = windows
    ? tr('建议选择空间充足的非系统盘。只有 C 盘时，也可以选择 C 盘上的可写文件夹。', 'Prefer a drive with plenty of space outside the system drive. If you only have C:, you can use a writable folder there.')
    : tr('请选择有足够空间且可写入的文件夹。', 'Choose a writable folder with enough space.');
  let disposed = false;
  const active = () => !context.signal.aborted && !disposed;
  let preview: SystemStoragePreviewResult | undefined;
  let directory: SystemSetCacheDirectoryResult | undefined;
  let history: InstallationHistory[] = [];
  let historyFailure: UiErrorPresentation | undefined;
  let target = storageVolume;
  let includeOnline = false;
  let busy = false;
  let reading = false;
  let outcome = '';
  let failure: UiErrorPresentation | undefined;
  let redraw = (): void => {};

  async function loadHistory(): Promise<InstallationHistory[]> {
    const games: GameSummary[] = [];
    let cursor: string | undefined;
    do {
      const page = await context.call('games.list', { pageSize: 100, ...(cursor ? { cursor } : {}) });
      games.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor && active());

    const histories = await Promise.all(games.flatMap(game => game.installations.map(async ({ installationId, rootPath }) => {
      const { items } = await context.call('install.receipts', { installationId });
      // The newest receipt for each folder belongs to the current deployment.
      return { installationId, gameName: game.displayName, rootPath, receipts: items.slice(1) };
    })));
    return histories.filter(group => group.receipts.length > 0);
  }

  async function refresh(): Promise<void> {
    if (!active() || reading || busy) return;
    reading = true;
    includeOnline = false;
    preview = undefined;
    directory = undefined;
    redraw();
    const [usage, paths, records] = await Promise.allSettled([
      context.call('system.storagePreview', {}),
      context.call('system.status', {}).then(({ dataDir }) => invoke<SystemSetCacheDirectoryResult>('data_directories', { dataDir })),
      loadHistory(),
    ]);
    if (!active()) return;
    if (paths.status === 'fulfilled') directory = paths.value;
    history = records.status === 'fulfilled' ? records.value : [];
    historyFailure = records.status === 'rejected'
      ? presentUiError(records.reason, 'host', { operation: tr('读取安装历史', 'Read installation history') })
      : undefined;
    if (usage.status === 'fulfilled') {
      preview = usage.value;
      const selected = chooseVolume(preview.volumes, target);
      if (selected) target = selected.volumeId;
      if (paths.status === 'rejected' && !preview.cacheDir) {
        failure ??= presentUiError(paths.reason, 'host', { operation: tr('读取缓存目录', 'Read cache directory') });
      }
    } else {
      const error = presentUiError(usage.reason, 'host', { operation: tr('读取存储用量', 'Read storage usage') });
      failure ??= error.kind === 'generic' ? {
        ...error, action: 'diagnostics',
        description: tr('请在「诊断与恢复」检查后台连接，再刷新本页。', 'Check the background connection in Diagnostics & recovery, then refresh this page.'),
      } : error;
    }
    reading = false;
    redraw();
  }

  // Keep the confirmed preview immutable until the request settles. Even a failed write may have freed some files.
  async function run(label: string, operation: () => Promise<string | undefined>, fallback: string): Promise<void> {
    if (!active() || busy || reading) return;
    busy = true;
    redraw();
    let result: string | undefined;
    let problem: UiErrorPresentation | undefined;
    try {
      result = await operation();
    } catch (cause) {
      const error = presentUiError(cause, 'host', { operation: label });
      problem = error.kind === 'generic' || error.kind === 'invalid-input'
        ? { ...error, description: fallback } : error;
      if (error.action === 'storage' && error.volume) target = error.volume;
    } finally {
      busy = false;
    }
    if (!active()) return;
    if (!result && !problem) { redraw(); return; }
    failure = problem;
    outcome = result ?? '';
    await refresh();
  }

  const refreshStorage = (): void => { outcome = ''; failure = undefined; void refresh(); };

  function changeDirectory(reset: boolean): void {
    void run(reset ? tr('恢复默认缓存目录', 'Restore default cache directory') : tr('更改缓存目录', 'Change cache directory'), async () => {
      const folder = reset ? undefined : await pickLocalPath({
        kind: 'directory', title: chooseLocation,
      });
      if ((!reset && !folder) || !active()) return;
      const { confirmed } = await openConfirmDialog({
        title: reset ? tr('恢复默认缓存目录？', 'Restore the default cache directory?') : tr('将新下载保存到这里？', 'Save new downloads here?'),
        description: tr('新下载和临时文件将写入 MintCat 专用目录。已有缓存和下载断点留在原处，游戏安装仍需游戏盘空间。', 'New downloads and temporary files go to a dedicated MintCat folder. Existing files and partial downloads stay where they are. Installation still needs space on the game drive.'),
        details: folder ? [{ label: tr('所选位置', 'Selected location'), value: folder }] : undefined,
        confirmText: reset ? tr('恢复默认', 'Restore default') : tr('使用新位置', 'Use this location'),
        signal: context.signal,
      });
      if (!confirmed || !active()) return;
      const updated = await context.call('system.setCacheDirectory', folder ? { directory: folder } : {});
      return updated.cacheDir
        ? tr('已更改新下载的位置，已有文件未搬迁。如果已启动游戏支持插件，请重启 MintCat 让打包也使用新位置。', 'New download location updated. Existing files were not moved. If game support is already running, restart MintCat to use this location for packaging too.')
        : tr('没有可用的默认位置。', 'No default location is available. ') + chooseLocation;
    }, tr('请检查磁盘连接。', 'Check the drive connection. ') + chooseLocation);
  }

  function migrate({ cacheDir, migrationBytes }: SystemStoragePreviewResult): void {
    void run(tr('搬迁已有缓存', 'Move existing cache'), async () => {
      const { confirmed } = await openConfirmDialog({
        title: tr('搬迁已有缓存？', 'Move existing cache files?'),
        description: tr('从旧位置搬入当前缓存目录。每个文件校验通过后才会移除旧副本。', 'Move files from previous locations to the current cache directory. Old copies are removed only after verification.'),
        details: [
          { label: tr('目标目录', 'Destination'), value: cacheDir },
          { label: tr('预计搬迁', 'Estimated size'), value: exactSize(migrationBytes) },
        ],
        confirmText: tr('确认搬迁', 'Move files'), signal: context.signal,
      });
      if (!confirmed || !active()) return;
      const { movedBytes } = await context.call('system.migrateCache', { cacheDir }, crypto.randomUUID());
      const size = exactSize(movedBytes);
      return tr(`已搬迁 ${size} 缓存。`, `Moved ${size} of cached files.`);
    }, tr('请检查新旧磁盘的连接、目标可用空间和写入权限，再核对剩余文件。', 'Check both drives, free space and write access at the destination, then review the remaining files.'));
  }

  function renderVolume(volume: StorageVolume) {
    const { label, availableBytes, totalBytes, paths, volumeId, fingerprint } = volume;
    const candidates = volume.categories.filter(item => item.cleanableBytes > 0);
    const online = candidates.find(item => item.kind === 'online');
    const selected = candidates.filter(item => includeOnline || item.kind !== 'online');
    const cleanable = selected.reduce((sum, item) => sum + item.cleanableBytes, 0);
    const measured = formatBytes(volume.categories.reduce((sum, item) => sum + item.usedBytes, 0));
    const retained = volume.categories.filter(item => item.usedBytes > item.cleanableBytes);
    const size = formatBytes(cleanable);
    const free = availableBytes === undefined ? tr('可用空间未知', 'Free space unknown')
      : tr(`可用 ${formatBytes(availableBytes)}`, `${formatBytes(availableBytes)} free`);
    const cleanup = (): void => {
      const withOnline = Boolean(online && includeOnline);
      void run(tr(`清理 ${label} 上的文件`, `Clean up files on ${label}`), async () => {
        const { confirmed } = await openConfirmDialog({
          title: tr(`清理 ${label} 上的 ${size} 文件？`, `Clean up ${size} on ${label}?`),
          description: withOnline
            ? tr('包含在线旧版本，再次使用时需要重新下载。不会删除配置、本地导入或还原所需的原件。', 'Includes older online versions. You will need to download them again to use them. Profiles, local imports and originals needed for recovery are kept.')
            : tr('只清理下列文件。保留配置、本地导入、在线旧版本和还原所需的原件。', 'Only the files listed below will be removed. Profiles, local imports, older online versions and originals needed for recovery are kept.'),
          details: selected.map(item => ({ label: categories[item.kind].clean, value: exactSize(item.cleanableBytes) })),
          confirmText: tr('确认清理', 'Confirm cleanup'), danger: withOnline, signal: context.signal,
        });
        if (!confirmed || !active()) { includeOnline = false; return; }
        const { removedBytes } = await context.call('system.storageCleanup', { volumeId, fingerprint, includeOnline: withOnline }, crypto.randomUUID());
        const released = exactSize(removedBytes);
        return tr(`${label} 已释放 ${released}。`, `Freed ${released} on ${label}.`);
      }, tr('未能确认清理结果。请核对刷新后的文件范围和磁盘权限，再决定是否清理。', 'Cleanup could not be confirmed. Review the refreshed list and drive permissions before deciding whether to clean up.'));
    };
    return h(React.Fragment, null,
      h('section', { className: 'settings-row-list' },
        h('div', { className: 'settings-flat-row mc-storage-summary' },
          h('div', { className: 'settings-flat-row-info' },
            h('strong', null, cleanable ? tr(`可清理 ${size}`, `${size} to clean up`)
              : online ? tr('可选择清理在线旧版本', 'Older online versions are optional')
                : tr('没有可安全清理的文件', 'No files to clean up safely')),
            h('span', { className: 'settings-flat-row-desc' }, `${label} · ${free}`,
              totalBytes === undefined ? '' : tr(` · 共 ${formatBytes(totalBytes)}`, ` · ${formatBytes(totalBytes)} total`),
              volume.categories.length ? tr(` · 已统计 ${measured}`, ` · ${measured} measured`) : null)),
          h(Antd.Button, { className: 'glass-primary-action mc-storage-clean', type: 'primary', disabled: !cleanable || busy, onClick: cleanup },
            cleanable ? tr(`清理 ${size}`, `Clean up ${size}`) : tr('清理', 'Clean up'))),
        ...candidates.map(item => h('div', { className: 'settings-flat-row', key: item.kind },
          item.kind === 'online' ? h('div', { className: 'settings-flat-row-info' },
            h(Antd.Checkbox, { className: 'mc-storage-online', checked: includeOnline, disabled: busy,
              onChange: (event: { target: { checked: boolean } }) => { includeOnline = event.target.checked; redraw(); } }, categories.online.clean),
            h('span', { className: 'settings-flat-row-desc' }, tr('默认保留。清理后再次使用需要重新下载。', 'Kept by default. If removed, you must download these versions again to use them.')))
            : h('span', null, categories[item.kind].clean),
          h('span', { className: 'mc-storage-size' }, formatBytes(item.cleanableBytes))))),
      retained.length ? h('section', { className: 'settings-row-list' },
        h('h3', { className: 'settings-group-title' }, tr('不会清理', 'Files to keep')),
        ...retained.map(item => h('div', { className: 'settings-flat-row', key: item.kind },
          h('span', null, categories[item.kind].keep),
          h('span', { className: 'mc-storage-size' }, formatBytes(item.usedBytes - item.cleanableBytes))))) : null,
      paths.length ? h('section', { className: 'settings-row-list' },
        h('h3', { className: 'settings-group-title settings-item-title-row' }, tr('文件位置', 'File locations'),
          volume.categories.some(item => item.kind === 'game')
            ? h(Antd.Button, { size: 'small', type: 'link', disabled: busy, onClick: () => navigateUi('settings') }, tr('游戏设置', 'Game settings')) : null),
        ...paths.map(path => h('div', { key: path, className: 'settings-directory-path' }, path))) : null);
  }

  function renderHistory() {
    const language = getUiLanguage();
    return h('section', { className: 'settings-row-list' },
      h('h3', { className: 'settings-group-title' }, tr('安装历史', 'Installation history')),
      historyFailure ? h(UiErrorNotice, { error: historyFailure })
        : history.length ? h(React.Fragment, null,
          h('p', { className: 'settings-flat-row-desc' }, tr(
            '显示所有已关联游戏目录的安装历史。记录里的文件数不代表可清理的文件数。',
            'Shows previous installations across all linked game folders. The file counts do not indicate what can be cleaned up.')),
          h(Antd.Collapse, { size: 'small', items: history.map(({ installationId, gameName, rootPath, receipts }) => ({
            key: installationId,
            label: h('div', { className: 'settings-flat-row-info' },
              h('strong', null, gameName),
              rootPath ? h('span', { className: 'settings-directory-path' }, displayGamePath(rootPath)) : null),
            children: receipts.map(({ receiptId, committedAtMs, fileCount }) => {
              const date = new Date(committedAtMs);
              const count = fileCount.toLocaleString(language);
              return h('div', { key: receiptId, className: 'settings-flat-row' },
                h('time', { dateTime: date.toISOString() }, date.toLocaleString(language)),
                h('span', { className: 'mc-storage-size' },
                  tr(`${count} 个文件`, `${count} ${fileCount === 1 ? 'file' : 'files'}`)));
            }),
          })) }))
        : h('p', { className: 'settings-flat-row-desc' }, tr('暂无安装历史。', 'No previous installations.')));
  }

  function StorageView() {
    const [, update] = React.useState(0);
    redraw = () => update(value => value + 1);
    const volume = preview && chooseVolume(preview.volumes, target);
    const cacheDir = preview?.cacheDir ?? directory?.cacheDir;
    const cache = !reading ? h('section', { className: 'mc-storage-cache settings-row-list' },
      h('h3', { className: 'settings-group-title' }, tr('新下载与临时文件', 'New downloads and temporary files')),
      h('div', { className: 'settings-flat-row' },
        h('div', { className: 'settings-flat-row-info' },
          cacheDir ? h('span', { className: 'settings-directory-path' }, cacheDir) : null,
          h('span', { className: 'settings-flat-row-desc' }, cacheDir
            ? tr('更改目录不会搬迁已有文件，游戏安装仍需游戏盘空间。', 'Changing the folder does not move existing files. Installation still needs space on the game drive.')
            : tr('请先选择新下载和临时文件的保存位置。', 'Choose a location for downloads and temporary files.')),
          !cacheDir || windows ? h('span', { className: 'settings-flat-row-desc' }, chooseLocation) : null),
        h(Antd.Space, { wrap: true },
          cacheDir ? h(Antd.Button, { size: 'small', icon: h(Icons.FolderOpenOutlined), onClick: () => {
            void openDataDir(cacheDir).catch(cause => {
              if (!active()) return;
              failure = {
                ...presentUiError(cause, 'host', { operation: tr('打开缓存目录', 'Open cache directory') }),
                description: tr('无法自动打开目录，请手动打开显示的路径。', 'Could not open the folder. Open the displayed path manually.'),
              };
              redraw();
            });
          } }, tr('打开缓存目录', 'Open cache directory')) : null,
          h(Antd.Button, { size: 'small', disabled: busy, onClick: () => changeDirectory(false) }, tr('更改目录', 'Change directory')),
          directory?.cacheIsDefault === false ? h(Antd.Button, { size: 'small', disabled: busy, onClick: () => changeDirectory(true) }, tr('恢复默认', 'Restore default')) : null)),
      preview && cacheDir && preview.migrationBytes > 0 ? h('div', { className: 'settings-flat-row' },
        h('span', null, tr(`旧位置可搬迁 ${formatBytes(preview.migrationBytes)}`, `${formatBytes(preview.migrationBytes)} can be moved from previous locations`)),
        h(Antd.Button, { size: 'small', disabled: busy, onClick: () => { if (preview) migrate(preview); } }, tr('搬迁已有缓存', 'Move existing cache'))) : null) : null;
    const pageActionsNode = h(Antd.Space, { wrap: true },
      storageBack === 'true' ? h(Antd.Button, { size: 'small', disabled: busy, icon: h(Icons.ArrowLeftOutlined), onClick: () => window.dispatchEvent(new CustomEvent('mintcat-storage-back')) }, tr('返回上一步', 'Go back')) : null,
      h(Antd.Button, { size: 'small', icon: h(Icons.ReloadOutlined, { spin: reading }), disabled: reading || busy, onClick: refreshStorage }, tr('刷新', 'Refresh')));
    return h('div', { className: 'settings-page-shell mc-settings-sheet mc-storage' },
      context.pageActions
        ? createPortal(pageActionsNode, context.pageActions)
        : h('div', { className: 'settings-section-header' }, pageActionsNode),
      storageBack === 'true' ? h('div', { className: 'settings-flat-row-desc' }, tr('核对剩余空间后返回原页，手动继续下载或安装。', 'Check the free space, then go back to resume the download or installation manually.')) : null,
      busy ? h('div', { role: 'status' }, tr('正在处理存储操作…', 'Storage operation in progress…')) : null,
      !busy && outcome ? h('div', { role: 'status', className: 'mc-storage-outcome' }, outcome) : null,
      !busy && failure ? h(UiErrorNotice, {
        error: failure, hideAction: failure.action === 'storage',
        actions: h(Antd.Button, { size: 'small', disabled: reading, onClick: refreshStorage }, tr('刷新存储用量', 'Refresh storage usage')),
        onClose: () => { failure = undefined; redraw(); },
      }) : null,
      reading ? h('div', { role: 'status' }, tr('正在读取文件用量…', 'Reading storage usage…')) : null,
      !cacheDir ? cache : null,
      preview?.volumes.length ? h('div', { className: 'mc-storage-volumes', role: 'group', 'aria-label': tr('磁盘', 'Volumes') },
        ...preview.volumes.map(item => h('button', { key: item.volumeId, type: 'button', disabled: busy,
          'aria-pressed': item.volumeId === volume?.volumeId, onClick: () => { target = item.volumeId; includeOnline = false; outcome = ''; failure = undefined; redraw(); } }, item.label))) : null,
      volume ? renderVolume(volume) : preview && target ? h('div', { role: 'status' },
        tr('未读到所选磁盘。请检查磁盘连接后刷新，或选择其他磁盘查看。', 'Could not read the selected drive. Check the connection and refresh, or select a different drive to inspect.')) : null,
      preview && !preview.volumes.length && !preview.unavailable.length && !target ? h('div', { role: 'status' }, tr('暂无可统计的受管文件。', 'No managed files to measure.')) : null,
      preview?.unavailable.length ? h('section', { className: 'settings-row-list' },
        h('h3', { className: 'settings-group-title' }, tr('无法读取的位置', 'Unavailable locations')),
        h('p', { className: 'settings-flat-row-desc' }, tr('未计入上方用量。请检查磁盘连接和读取权限后刷新。', 'Not included in the figures above. Check drive connections and read permissions, then refresh.')),
        ...preview.unavailable.map(path => h('div', { key: path, className: 'settings-directory-path' }, path))) : null,
      !reading ? renderHistory() : null,
      cacheDir ? cache : null,
      storageBack !== 'true' && outcome ? h(Antd.Space, { wrap: true },
        h(Antd.Button, { onClick: () => navigateUi('home') }, tr('返回模组管理', 'Go to Mod Library')),
        h(Antd.Button, { onClick: () => navigateUi('downloads') }, tr('打开任务中心', 'Open Task Center'))) : null);
  }

  const view = mountReactView(root, h(StorageView));
  void refresh();
  return { dispose() { disposed = true; view.dispose(); } };
};
