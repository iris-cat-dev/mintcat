import type { ActionRequired, JobEvent, JobSnapshot } from '@mintcat/sdk-ts';
import type { Json } from '@mintcat/sdk-ui';
import { getSharedRuntime, getUiLanguage, pickLocalPath, pickSavePath, tr } from '@mintcat/sdk-ui';
import type { TableColumnsType } from 'antd';
import type { ReactElement } from 'react';

type BackupMethod = 'backup.export' | 'backup.restore' | 'backup.recover' | 'backup.cloud.upload' | 'backup.cloud.download' | 'library.import-legacy' | 'library.config-import';
export type TrackedTask = { jobId: string; actionId: string; targetPath: string };
export type PendingRequest = { key: string; method: BackupMethod; params: Record<string, Json>; targetPath: string };
export type CloudBackupRecord = { id: string; createdAt: string; size: number; checksum?: string; appVersion?: string; note?: string };
export type TaskView = { afterSeq: number; events: JobEvent[]; error: string; snapshot?: JobSnapshot; action?: ActionRequired };
type Fields = { output: string; source: string; note: string; legacySource: string; configSource: string; configFormat: 'backup' | 'legacy-sqlite' };
export interface BackupModel {
  fields: Fields;
  tasks: { jobs: TrackedTask[]; pending: PendingRequest[]; credentials: Record<string, boolean> };
  records: CloudBackupRecord[];
  views: Map<string, TaskView>;
  expandedJobs: Set<string>;
  busy: string;
  status: string;
  statusError: boolean;
  statusLibraryNotEmpty: boolean;
  historyLoading: boolean;
  historyError: string;
  cloudUnconfigured: boolean;
  existingJob: string;
  subscribe(listener: () => void): () => void;
  getRevision(): number;
  updateField(key: keyof Fields, value: string): void;
  updateExistingJob(value: string): void;
  expandJobs(keys: string[]): void;
  confirmPending(task: TrackedTask, reviewed: ActionRequired): Promise<void>;
  perform(name: string, action: () => Promise<void>): void;
  clearStatus(): void;
  exportArchive(): Promise<void>;
  restoreArchive(): Promise<void>;
  importLegacy(): Promise<void>;
  importConfig(): Promise<void>;
  upload(): Promise<void>;
  refresh(): Promise<void>;
  download(backupId: string): Promise<void>;
  recover(): Promise<void>;
  resolvePending(request: PendingRequest): Promise<void>;
  approve(task: TrackedTask, reviewed: ActionRequired, importCredentials: boolean): Promise<void>;
  reject(task: TrackedTask, reviewed: ActionRequired): Promise<void>;
  restoreDownload(task: TrackedTask): Promise<void>;
  poll(): Promise<void>;
  attach(): Promise<void>;
  removeJob(jobId: string): void;
  clearCompletedTasks(): void;
}

export const legacyImportScope = tr('导入旧版 SQLite 中的模组库数据，保留已注册的游戏目录，不改动旧版数据库，也不覆盖已有配置档案或其他库数据。', 'Import mod library data from a legacy SQLite database. Registered game folders and the old database are left unchanged, and existing profiles or other library data are not overwritten.');
export const portableRestoreScope = tr('将便携归档恢复到空模组库。便携归档不包含凭据。', 'Restore a portable archive to an empty mod library. Portable archives do not contain credentials.');
export function isLegacyImportAction(action: ActionRequired): boolean {
  return action.kind === 'backup-owner-import' && (action.target.method === 'library.import-legacy'
    || (action.target.method === 'library.config-import' && action.target.ownerId === 'mintcat.library'));
}

export function isTerminalJob(snapshot?: JobSnapshot): boolean {
  return snapshot?.state === 'succeeded' || snapshot?.state === 'failed' || snapshot?.state === 'cancelled';
}

export function isCompletedLegacyImport(snapshot?: JobSnapshot): boolean {
  if (snapshot?.state !== 'succeeded') return false;
  if (snapshot.command === 'library.import-legacy') return true;
  // Configuration imports share a command; only SQLite jobs return a legacy import report.
  return snapshot.command === 'library.config-import' && typeof asRecord(snapshot.result)?.alreadyImported === 'boolean';
}

export type LibraryCountSummary = { games: number; profiles: number; mods: number; groups: number };
export type LegacyImportSummary = {
  sourceDigest?: string;
  alreadyImported: boolean;
  counts?: LibraryCountSummary;
  importedCredentials: number;
  warnings: string[];
};
export type PortableRestoreSummary = { counts?: LibraryCountSummary };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseCounts(value: unknown): LibraryCountSummary | undefined {
  const counts = asRecord(value);
  if (!counts) return undefined;
  const { games, profiles, mods, groups } = counts;
  if (isCount(games) && isCount(profiles) && isCount(mods) && isCount(groups)) return { games, profiles, mods, groups };
  return undefined;
}

export function parseLegacyImportReport(snapshot?: JobSnapshot): LegacyImportSummary | undefined {
  if (!isCompletedLegacyImport(snapshot)) return undefined;
  const report = asRecord(snapshot?.result);
  if (!report) return undefined;
  return {
    sourceDigest: typeof report.sourceDigest === 'string' ? report.sourceDigest : undefined,
    alreadyImported: report.alreadyImported === true,
    counts: parseCounts(report.counts),
    importedCredentials: isCount(report.importedCredentials) ? report.importedCredentials : 0,
    warnings: Array.isArray(report.warnings) ? report.warnings.filter((warning): warning is string => typeof warning === 'string') : [],
  };
}

export function parsePortableRestoreReport(snapshot?: JobSnapshot): PortableRestoreSummary | undefined {
  if (snapshot?.state !== 'succeeded') return undefined;
  if (snapshot.command !== 'backup.restore' && (snapshot.command !== 'library.config-import' || isCompletedLegacyImport(snapshot))) return undefined;
  const counts = parseCounts(asRecord(snapshot.result)?.counts);
  return snapshot.command === 'backup.restore' || counts ? { counts } : undefined;
}
const stateLabels: Record<string, string> = {
  queued: tr('排队中', 'Queued'), running: tr('执行中', 'Running'), 'awaiting-approval': tr('等待确认', 'Awaiting confirmation'),
  succeeded: tr('已完成', 'Completed'), failed: tr('失败', 'Failed'), cancelled: tr('已取消', 'Cancelled'),
  preparing: tr('准备中', 'Preparing'), committing: tr('提交中', 'Committing'),
  cancelling: tr('正在取消', 'Cancelling'), 'recovery-required': tr('需要恢复', 'Recovery required'),
};
const commandLabels: Record<BackupMethod, string> = {
  'backup.export': tr('离线导出', 'Offline export'), 'backup.restore': tr('归档恢复', 'Archive restore'), 'backup.recover': tr('维护恢复', 'Maintenance recovery'),
  'backup.cloud.upload': tr('云端上传', 'Cloud upload'), 'backup.cloud.download': tr('云端下载', 'Cloud download'),
  'library.import-legacy': tr('旧版 Library 导入', 'Legacy library import'), 'library.config-import': tr('配置导入', 'Configuration import'),
};
export function formatBytes(value: string | number): string {
  const bytes = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes < 1024) return `${bytes.toLocaleString(getUiLanguage(), { useGrouping: false })} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let amount = bytes / 1024;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) { amount /= 1024; ++unit; }
  return `${amount.toLocaleString(getUiLanguage(), { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${units[unit]}`;
}
export function formatDate(value: string | number): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) || '-' : date.toLocaleString(getUiLanguage());
}

function JsonDisclosure({ label, value }: { label: string; value: unknown }): ReactElement {
  const { React } = getSharedRuntime();
  const [open, setOpen] = React.useState(false);
  return React.createElement('details', { className: 'mintcat-import-disclosure', onToggle: event => setOpen(event.currentTarget.hasAttribute('open')) },
    React.createElement('summary', null, label),
    open ? React.createElement('pre', { className: 'mintcat-backup-json' }, JSON.stringify(value, null, 2)) : null);
}

type ImportPendingProps = { model: BackupModel; task: TrackedTask; action: ActionRequired };

export function ImportPendingBar({ model, task, action }: ImportPendingProps): ReactElement | null {
  const { React, Antd, Icons } = getSharedRuntime();
  const h = React.createElement;
  React.useSyncExternalStore(model.subscribe, model.getRevision, model.getRevision);
  if (action.kind !== 'backup-owner-import' || action.state !== 'pending') return null;

  const legacy = isLegacyImportAction(action);
  return h('section', { className: 'mintcat-import-card mintcat-import-pending-bar' },
    h('div', { className: 'mintcat-import-card-heading' },
      h('span', { className: 'mintcat-import-card-icon', 'aria-hidden': true }, h(Icons.SafetyCertificateOutlined)),
      h('div', null,
        h('h4', null, legacy ? tr('旧版数据待确认导入', 'Legacy import ready to confirm') : tr('便携归档待确认恢复', 'Portable restore ready to confirm')),
        h('p', null, task.targetPath || (legacy ? legacyImportScope : portableRestoreScope)))),
    h('div', { className: 'mintcat-import-actions' },
      h(Antd.Button, {
        disabled: !!model.busy,
        loading: model.busy === `reject:${action.actionId}`,
        onClick: () => model.perform(`reject:${action.actionId}`, () => model.reject(task, action)),
      }, tr('取消', 'Cancel')),
      h(Antd.Button, {
        type: 'primary',
        className: 'glass-primary-action',
        disabled: !!model.busy,
        loading: model.busy === `confirm:${action.actionId}`,
        onClick: () => model.perform(`confirm:${action.actionId}`, () => model.confirmPending(task, action)),
      }, legacy ? tr('确认导入', 'Import') : tr('确认恢复', 'Restore'))));
}

export function ImportResultCard({ snapshot, footer }: { snapshot: JobSnapshot; footer?: ReactElement }): ReactElement | null {
  const legacy = isCompletedLegacyImport(snapshot);
  const report = legacy ? parseLegacyImportReport(snapshot) : undefined;
  const restore = legacy ? undefined : parsePortableRestoreReport(snapshot);
  if (!legacy && !restore) return null;
  const counts = report?.counts ?? restore?.counts;
  const { React, Icons } = getSharedRuntime();
  const h = React.createElement;
  const stats: [string, number][] = counts ? [
    [tr('游戏', 'Games'), counts.games], [tr('配置档案', 'Profiles'), counts.profiles],
    [tr('模组', 'Mods'), counts.mods], [tr('分组', 'Groups'), counts.groups],
  ] : [];
  if (report && report.importedCredentials > 0) stats.push([tr('已导入凭据', 'Imported Credentials'), report.importedCredentials]);
  return h('section', { className: 'mintcat-import-card mintcat-import-result' },
    h('header', { className: 'mintcat-import-card-heading' },
      h('span', { className: 'mintcat-import-card-icon', 'aria-hidden': true }, h(Icons.CheckCircleOutlined)),
      h('div', null,
        h('h4', null, legacy
          ? report?.alreadyImported ? tr('此旧版数据已导入过', 'This legacy data was already imported') : tr('旧版数据导入完成', 'Legacy data imported')
          : tr('便携归档恢复完成', 'Portable archive restored')),
        h('p', null, tr('已注册的游戏文件夹不会被改动。应用配置档案时，会自动尝试复用可用的旧版缓存。', 'Registered game folders are left untouched. When you apply profiles, MintCat automatically tries to reuse any available legacy cache.')))),
    stats.length ? h('dl', { className: 'mintcat-import-facts mintcat-import-stats' },
      ...stats.map(([label, count]) => h('div', { key: label },
        h('dt', null, label), h('dd', null, count.toLocaleString(getUiLanguage()))))) : null,
    report?.warnings.length ? h('details', { className: 'mintcat-import-disclosure' },
      h('summary', null, tr(`查看导入提醒（${report.warnings.length}）`, `View import warnings (${report.warnings.length})`)),
      h('ul', null, ...report.warnings.map((warning, index) => h('li', { key: index }, warning)))) : null,
    footer ? h('div', { className: 'mintcat-import-result-footer' }, footer) : null);
}

export function BackupView({ model }: { model: BackupModel }) {
  const { React, Antd, Icons } = getSharedRuntime();
  const h = React.createElement;
  const { Alert, Button, Collapse, Flex, Input, Select, Space, Table, Tag, Typography } = Antd;
  React.useSyncExternalStore(model.subscribe, model.getRevision, model.getRevision);
  const [showCloudDetails, setShowCloudDetails] = React.useState(false);

  const icon = (name: keyof typeof Icons) => h(Icons[name] as typeof Icons.CloudOutlined);
  const actionButton = (name: string, label: string, action: () => Promise<void>, options: { primary?: boolean; icon?: ReactElement; text?: boolean; small?: boolean } = {}) => h(Button, {
    type: options.primary ? 'primary' : options.text ? 'text' : 'default',
    size: options.text || options.small ? 'small' : 'middle',
    className: options.primary ? 'glass-primary-action' : undefined,
    icon: options.icon,
    disabled: !!model.busy,
    loading: model.busy === name,
    onClick: () => model.perform(name, action),
  }, label);
  const pathInput = (key: Exclude<keyof Fields, 'configFormat'>, label: string, placeholder: string) => h(Input, {
    value: model.fields[key], 'aria-label': label, placeholder,
    onChange: (event: { target: { value: string } }) => model.updateField(key, event.target.value),
  });
  const browseSave = async (key: 'output'): Promise<void> => {
    const picked = await pickSavePath({ title: tr('选择离线备份导出位置', 'Choose where to save the offline backup'), defaultName: 'mintcat-backup.json', extensions: ['json'] });
    if (picked) model.updateField(key, picked);
  };
  const browseOpen = async (key: 'source' | 'legacySource' | 'configSource', title: string, extensions: string[]): Promise<void> => {
    const picked = await pickLocalPath({ kind: 'file', title, extensions });
    if (picked) model.updateField(key, picked);
  };
  const hasTerminalJobs = model.tasks.jobs.some(task => isTerminalJob(model.views.get(task.jobId)?.snapshot));
  const error = (message: string) => message ? h(Alert, { type: 'error', showIcon: true, message, role: 'alert', className: 'mintcat-backup-feedback' }) : null;

  const columns: TableColumnsType<CloudBackupRecord> = [
    { title: tr('创建时间', 'Created'), dataIndex: 'createdAt', key: 'createdAt', width: 172, render: (value: string) => formatDate(value) },
    { title: tr('体积', 'Size'), dataIndex: 'size', key: 'size', width: 92, render: (value: number) => formatBytes(value) },
    { title: tr('版本', 'Version'), dataIndex: 'appVersion', key: 'appVersion', width: 84, render: (value?: string) => value ? h(Tag, { color: 'purple' }, value) : '-' },
    { title: tr('备注', 'Note'), dataIndex: 'note', key: 'note', ellipsis: true, render: (value?: string) => value || '-' },
    { title: tr('操作', 'Actions'), key: 'actions', width: 108, render: (_, record) => actionButton(`download:${record.id}`, tr('下载', 'Download'), () => model.download(record.id), { text: true, icon: icon('DownloadOutlined') }) },
  ];

  const jobItems = model.tasks.jobs.map(task => {
    const view = model.views.get(task.jobId);
    const snapshot = view?.snapshot;
    const action = view?.action;
    const state = snapshot?.state;
    const pendingImport = action?.state === 'pending' && action.kind === 'backup-owner-import';
    const legacyCompleted = isCompletedLegacyImport(snapshot);
    return {
      key: task.jobId,
      label: h(Space, { size: 8, wrap: true },
        h(Typography.Text, { strong: true }, snapshot ? commandLabels[snapshot.command as BackupMethod] ?? snapshot.command : tr('后台任务', 'Background job')),
        h(Tag, { color: state === 'succeeded' ? 'success' : state === 'failed' ? 'error' : state === 'awaiting-approval' ? 'warning' : 'processing' }, legacyCompleted ? tr('旧版数据已导入', 'Legacy data imported') : state ? stateLabels[state] ?? state : tr('读取中', 'Loading')),
        h(Typography.Text, { type: 'secondary', code: true }, task.jobId)),
      children: h(Flex, { vertical: true, gap: 12 },
        error(view?.error ?? ''),
        snapshot ? h(ImportResultCard, { snapshot }) : null,
        pendingImport ? h(ImportPendingBar, { key: action.actionId, model, task, action })
          : state === 'awaiting-approval' && !action ? h(Alert, { type: 'warning', showIcon: true, message: tr('正在准备确认信息，请稍候。', 'Preparing confirmation details…') }) : null,
        h(JsonDisclosure, { label: tr('任务技术详情 (JSON)', 'Technical job details (JSON)'), value: {
          targetPath: task.targetPath || undefined, snapshot, events: view?.events ?? [], ...(action && !pendingImport ? { action } : {}),
        } }),
        state === 'succeeded' && snapshot?.command === 'backup.cloud.download' && task.targetPath
          ? h(Flex, { vertical: true, gap: 8 },
            h(Typography.Text, { type: 'secondary' }, tr(`已下载至 ${task.targetPath}。点击下方按钮并在确认弹窗中同意后开始恢复。`, `Downloaded to ${task.targetPath}. Click below and confirm in the dialog to restore.`)),
            actionButton(`restore:${task.jobId}`, tr('恢复已下载的归档', 'Restore Downloaded Archive'), () => model.restoreDownload(task), { icon: icon('RollbackOutlined') })) : null),
    };
  });

  const hasActiveOrPendingTasks = model.tasks.pending.length > 0 || jobItems.length > 0;
  const cloudUnconfigured = model.cloudUnconfigured && model.records.length === 0;

  const restoreRow = h('div', { className: 'mintcat-backup-row' },
    h('div', { className: 'mintcat-backup-row-info' },
      h('div', { className: 'mintcat-backup-row-title' }, tr('从归档文件恢复', 'Restore from Archive')),
      h('div', { className: 'mintcat-backup-row-desc' }, tr('将便携 .json 归档恢复至当前空模组库，弹框确认后开始恢复。', 'Restore a portable .json archive to the current empty mod library after confirming in the dialog.'))),
    h(Space.Compact, { className: 'mintcat-backup-row-control' },
      pathInput('source', tr('待恢复归档路径', 'Archive path to restore'), tr('输入待恢复的 .json 归档完整路径', 'Enter the full .json archive path')),
      h(Button, { icon: icon('FolderOpenOutlined'), disabled: !!model.busy, onClick: () => void browseOpen('source', tr('选择便携备份归档 (.json)', 'Select a portable backup archive (.json)'), ['json']) }, tr('浏览', 'Browse')),
      actionButton('restore', tr('恢复归档', 'Restore Archive'), model.restoreArchive, { icon: icon('RollbackOutlined') })));
  const legacyRow = h('div', { className: 'mintcat-backup-row' },
    h('div', { className: 'mintcat-backup-row-info' },
      h('div', { className: 'mintcat-backup-row-title' }, tr('旧版数据库迁移 (SQLite)', 'Legacy database migration (SQLite)')),
      h('div', { className: 'mintcat-backup-row-desc' }, tr('从旧版 MintCat 数据库只读导入模组列表与配置，可在确认弹窗中按需勾选账号凭据。', 'Import the mod list and profiles from an older MintCat database in read-only mode. Opt into account credentials in the confirmation dialog if needed.'))),
    h(Space.Compact, { className: 'mintcat-backup-row-control' },
      pathInput('legacySource', tr('旧版 SQLite 路径', 'Legacy SQLite path'), tr('旧版 SQLite 数据库完整路径', 'Full path to the legacy SQLite database')),
      h(Button, { icon: icon('FolderOpenOutlined'), disabled: !!model.busy, onClick: () => void browseOpen('legacySource', tr('选择旧版 MintCat SQLite 数据库', 'Select a legacy MintCat SQLite database'), ['sqlite', 'db', 'sqlite3']) }, tr('浏览', 'Browse')),
      actionButton('legacy-import', tr('迁移旧版数据', 'Migrate Legacy Data'), model.importLegacy)));

  return h('section', { className: 'mintcat-backup-page', 'aria-label': tr('备份设置', 'Backup settings') },
    h('div', { className: 'mintcat-backup-header' },
      h('div', { className: 'mintcat-backup-heading' },
        h('h2', { className: 'mintcat-backup-title' }, tr('备份与恢复', 'Backup and Restore')),
        h('p', { className: 'mintcat-backup-subtitle' }, tr('导出或恢复本机便携备份文件，按需同步云端快照或从旧版迁移配置。', 'Export or restore portable backups, sync cloud snapshots on demand, or migrate settings from an older version.')))),

    model.status ? h(Alert, {
      type: model.statusError ? 'error' : 'info',
      showIcon: true,
      closable: true,
      onClose: model.clearStatus,
      message: model.status,
      role: model.statusError ? 'alert' : 'status',
      className: 'mintcat-backup-feedback',
    }) : null,

    hasActiveOrPendingTasks ? h('div', { className: 'mintcat-backup-group mintcat-backup-group--highlight' },
      h('div', { className: 'mintcat-backup-group-header' },
        h('div', { className: 'mintcat-backup-group-title-row' },
          h('h3', { className: 'mintcat-backup-group-title' }, tr('当前备份与恢复任务', 'Current Backup and Restore Jobs')),
          h(Tag, { color: 'processing' }, tr(`${model.tasks.pending.length + jobItems.length} 项`, `${model.tasks.pending.length + jobItems.length} total`))),
        h(Space, { size: 6 },
          hasTerminalJobs ? h(Button, { size: 'small', onClick: () => model.clearCompletedTasks() }, tr('清除已完成', 'Clear Finished')) : null,
          actionButton('jobs-refresh', tr('刷新状态', 'Refresh Status'), model.poll, { small: true, icon: icon('ReloadOutlined') }))),
      h('div', { className: 'mintcat-backup-group-body' },
        ...model.tasks.pending.map(request => h('div', { key: request.key, className: 'mintcat-backup-pending' },
          h('div', { className: 'mintcat-backup-pending-head' },
            h('strong', null, `${commandLabels[request.method]} · ${tr('响应尚未确定', 'Response not yet confirmed')}`),
            h(Typography.Text, { code: true }, request.key)),
          h(JsonDisclosure, { label: tr('请求技术详情 (JSON)', 'Technical request details (JSON)'), value: request.params }),
          actionButton(`pending:${request.key}`, tr('使用原幂等键恢复请求', 'Retry with Original Idempotency Key'), () => model.resolvePending(request), { primary: true }))),
        jobItems.length ? h(Collapse, {
          size: 'small',
          items: jobItems,
          activeKey: [...model.expandedJobs],
          onChange: (keys: string | string[]) => model.expandJobs(typeof keys === 'string' ? [keys] : keys),
        }) : null)) : null,

    /* Group 1: Clean Flat Rows for Local Portable Archive */
    h('div', { className: 'mintcat-backup-group' },
      h('div', { className: 'mintcat-backup-group-header' },
        h('div', { className: 'mintcat-backup-group-title-row' },
          h('h3', { className: 'mintcat-backup-group-title' }, tr('离线便携归档', 'Portable Offline Archives')),
          h(Tag, { color: 'success' }, tr('推荐 · 本机可用', 'Recommended · Works offline')))),
      h('div', { className: 'mintcat-backup-rows' },
        h('div', { className: 'mintcat-backup-row' },
          h('div', { className: 'mintcat-backup-row-info' },
            h('div', { className: 'mintcat-backup-row-title' }, tr('导出本机备份', 'Export a Local Backup')),
            h('div', { className: 'mintcat-backup-row-desc' }, tr('将模组配置、排序与对话记录保存为单个 .json 文件（亦作为云下载保存路径）。', 'Save mod profiles, load order, and conversations in one .json file. This path is also used for cloud downloads.'))),
          h(Space.Compact, { className: 'mintcat-backup-row-control' },
            pathInput('output', tr('输出归档路径', 'Output archive path'), '/Users/name/Backups/mintcat-backup.json'),
            h(Button, { icon: icon('FolderOpenOutlined'), disabled: !!model.busy, onClick: () => void browseSave('output') }, tr('浏览', 'Browse')),
            actionButton('export', tr('导出离线备份', 'Export Offline Backup'), model.exportArchive, { primary: true, icon: icon('DownloadOutlined') }))),

        restoreRow)),

    /* Group 2: Cloud Backup */
    h('div', { className: 'mintcat-backup-group', id: 'cloud-snapshot-sync', role: 'region', 'aria-label': tr('云端快照同步', 'Cloud snapshot sync'), tabIndex: -1 },
      h('div', { className: 'mintcat-backup-group-header' },
        h('div', { className: 'mintcat-backup-group-title-row' },
          h('h3', { className: 'mintcat-backup-group-title' }, tr('云端快照同步', 'Cloud Snapshot Sync')),
          cloudUnconfigured ? h(Tag, null, tr('未启用', 'Not enabled')) : null),
        (!cloudUnconfigured || showCloudDetails) ? actionButton('cloud-refresh', tr('刷新', 'Refresh'), model.refresh, { small: true, icon: icon('ReloadOutlined') }) : null),
      cloudUnconfigured && !showCloudDetails
        ? h('div', { className: 'mintcat-backup-rows' },
          h('div', { className: 'mintcat-backup-row' },
            h('div', { className: 'mintcat-backup-row-info' },
              h('div', { className: 'mintcat-backup-row-title' }, tr('当前环境未配置远程云备份服务', 'Cloud backup is not configured')),
              h('div', { className: 'mintcat-backup-row-desc' }, tr('日常备份与换机迁移直接使用上方「离线便携归档」即可完整保存所有配置。', 'Use Portable Offline Archives above to save all settings for regular backups or to move to a new computer.'))),
            h(Button, { size: 'small', onClick: () => setShowCloudDetails(true) }, tr('展开云端选项', 'Show Cloud Options'))))
        : h('div', { className: 'mintcat-backup-group-body' },
          h(Space.Compact, { className: 'mintcat-backup-cloud-controls' },
            pathInput('note', tr('云备份备注', 'Cloud backup note'), tr('可选快照备注（例如：第五赛季更新前）', 'Optional note (e.g., before the Season 5 update)')),
            actionButton('upload', tr('立即备份至云端', 'Back Up to Cloud Now'), model.upload, { primary: true, icon: icon('CloudUploadOutlined') })),
          cloudUnconfigured
            ? h(Alert, { type: 'info', showIcon: true, message: model.historyError })
            : error(model.historyError),
          h(Table<CloudBackupRecord>, {
            columns,
            dataSource: model.records,
            rowKey: 'id',
            size: 'small',
            loading: model.historyLoading,
            pagination: false,
            scroll: { x: 600 },
            locale: { emptyText: tr('暂无云端备份记录', 'No cloud backups yet') },
            expandable: { expandedRowRender: record => h('pre', { className: 'mintcat-backup-json' }, JSON.stringify(record, null, 2)) },
          }))),

    /* Group 3: Folded Advanced Migration & Recovery Tools */
    h(Collapse, {
      className: 'mintcat-backup-advanced',
      items: [{
        key: 'advanced',
        label: h('div', { className: 'mintcat-backup-advanced-label' },
          h('span', { className: 'mintcat-backup-advanced-title' }, tr('高级数据迁移与维护工具', 'Advanced Migration and Maintenance')),
          h('span', { className: 'mintcat-backup-advanced-sub' }, tr('旧版 SQLite 数据库迁移 · 配置快照导入 · 维护状态自检 · 关联任务 ID', 'Migrate legacy SQLite · Import snapshots · Check maintenance state · Attach jobs'))),
        children: h('div', { className: 'mintcat-backup-rows mintcat-backup-rows--flush' },
          legacyRow,

          h('div', { className: 'mintcat-backup-row' },
            h('div', { className: 'mintcat-backup-row-info' },
              h('div', { className: 'mintcat-backup-row-title' }, tr('导入配置快照', 'Import a Configuration Snapshot')),
              h('div', { className: 'mintcat-backup-row-desc' }, tr('从便携备份或旧版 SQLite 文件单独导入配置结构。', 'Import just the configuration structure from a portable backup or legacy SQLite file.'))),
            h(Space.Compact, { className: 'mintcat-backup-row-control' },
              h(Select<string>, {
                value: model.fields.configFormat,
                'aria-label': tr('配置导入格式', 'Configuration import format'),
                style: { width: 126 },
                options: [{ value: 'backup', label: tr('便携备份', 'Portable backup') }, { value: 'legacy-sqlite', label: tr('旧版 SQLite', 'Legacy SQLite') }],
                onChange: (value: string) => model.updateField('configFormat', value),
              }),
              pathInput('configSource', tr('配置快照路径', 'Configuration snapshot path'), tr('配置快照完整路径', 'Full path to the configuration snapshot')),
              h(Button, { icon: icon('FolderOpenOutlined'), disabled: !!model.busy, onClick: () => void browseOpen('configSource', tr('选择配置快照文件', 'Select a configuration snapshot'), model.fields.configFormat === 'legacy-sqlite' ? ['sqlite', 'db', 'sqlite3'] : ['json']) }, tr('浏览', 'Browse')),
              actionButton('config-import', tr('导入快照', 'Import Snapshot'), model.importConfig))),

          h('div', { className: 'mintcat-backup-row' },
            h('div', { className: 'mintcat-backup-row-info' },
              h('div', { className: 'mintcat-backup-row-title' }, tr('维护状态自检与恢复', 'Maintenance Check and Recovery')),
              h('div', { className: 'mintcat-backup-row-desc' }, tr('检查并清理异常中断遗留的维护锁定状态，绝不覆盖较新的写入数据。', 'Check for and clear maintenance locks left by interrupted operations without overwriting newer data.'))),
            actionButton('recover', tr('检查并恢复维护状态', 'Check and Recover'), model.recover)),

          h('div', { className: 'mintcat-backup-row' },
            h('div', { className: 'mintcat-backup-row-info' },
              h('div', { className: 'mintcat-backup-row-title' }, tr('关联后台任务', 'Attach a Background Job')),
              h('div', { className: 'mintcat-backup-row-desc' }, tr('输入已知的守护进程备份或导入任务 ID 以查看进度与确认操作。', 'Enter an existing backup or import job ID to follow its progress and confirmations.'))),
            h(Space.Compact, { className: 'mintcat-backup-row-control' },
              h(Input, {
                value: model.existingJob,
                placeholder: tr('已有后台任务 ID', 'Existing background job ID'),
                'aria-label': tr('已有后台任务 ID', 'Existing background job ID'),
                onChange: (event: { target: { value: string } }) => model.updateExistingJob(event.target.value),
              }),
              actionButton('attach', tr('接入任务', 'Attach Job'), model.attach))),

          h('div', { className: 'mintcat-backup-row' },
            h('div', { className: 'mintcat-backup-row-info' },
              h('div', { className: 'mintcat-backup-row-desc' },
                tr('安全说明：便携归档不包含登录凭据或系统级授权记录；恢复要求当前模组库为空并经弹框确认。', 'Security note: Portable archives exclude login credentials and system authorization records. Restoring requires an empty mod library and confirmation in the dialog.'))))),
      }],
    }));
}
