import type { ActionRequired, JobEvent, JobSnapshot } from '@mintcat/sdk-ts';
import type { Json } from '@mintcat/sdk-ui';
import { getSharedRuntime, getUiLanguage, pickLocalPath, pickSavePath, tr } from '@mintcat/sdk-ui';
import type { TableColumnsType } from 'antd';
import type { ReactElement } from 'react';

type BackupMethod = 'backup.export' | 'backup.restore' | 'backup.recover' | 'backup.cloud.upload' | 'backup.cloud.download' | 'library.import-legacy' | 'library.config-import';
export type TrackedTask = { jobId: string; actionId: string; targetPath: string; replaceExisting?: true };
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
  replaceLegacy(): Promise<void>;
  importConfig(): Promise<void>;
  upload(): Promise<void>;
  refresh(): Promise<void>;
  download(backupId: string): Promise<void>;
  recover(): Promise<void>;
  resolvePending(request: PendingRequest): Promise<void>;
  reject(task: TrackedTask, reviewed: ActionRequired): Promise<void>;
  restoreDownload(task: TrackedTask): Promise<void>;
  poll(): Promise<void>;
  attach(): Promise<void>;
  removeJob(jobId: string): void;
  clearCompletedTasks(): void;
}

export const legacyImportScope = tr('导入旧版 SQLite 数据库中的模组库数据，保留已关联的游戏安装目录，不改动旧版数据库，也不会覆盖已有配置或其他库数据。', 'Import mod library data from a legacy SQLite database. Linked game installation folders and the old database are left unchanged, and existing profiles or other library data are not overwritten.');
export const legacyReplacementScope = tr(
  '当前模组库的配置、分组、模组记录及模组库设置将被替换。已验证关联的游戏安装目录及游戏文件不会改动，旧版 SQLite 数据库保持只读。建议先导出便携备份。',
  'This will replace the current library’s profiles, groups, mod records, and mod library settings. Verified linked game folders and game files will remain unchanged, and the legacy SQLite database is read-only. Export a portable backup first.',
);
export const portableRestoreScope = tr('将便携备份恢复到空模组库。便携备份不包含账号凭据。', 'Restore a portable backup to an empty mod library. Portable backups do not contain account credentials.');
export function isLegacyImportAction(action: ActionRequired): boolean {
  return action.kind === 'backup-owner-import' && (action.target.method === 'library.import-legacy'
    || (action.target.method === 'library.config-import' && action.target.ownerId === 'mintcat.library'));
}

export function isLegacyReplacementAction(action: ActionRequired): boolean {
  return action.kind === 'backup-owner-import' && action.target.method === 'library.import-legacy' && action.target.replaceExisting === true;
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
  succeeded: tr('已完成', 'Completed'), failed: tr('失败', 'Failed'), cancelled: tr('已取消', 'Canceled'),
  preparing: tr('准备中', 'Preparing'), committing: tr('提交中', 'Committing'),
  cancelling: tr('正在取消', 'Canceling'), 'recovery-required': tr('需要恢复', 'Recovery required'),
};
const commandLabels: Record<BackupMethod, string> = {
  'backup.export': tr('导出便携备份', 'Export backup'), 'backup.restore': tr('恢复便携备份', 'Restore backup'), 'backup.recover': tr('维护恢复', 'Maintenance recovery'),
  'backup.cloud.upload': tr('云端上传', 'Cloud upload'), 'backup.cloud.download': tr('云端下载', 'Cloud download'),
  'library.import-legacy': tr('旧版模组库导入', 'Legacy mod library import'), 'library.config-import': tr('配置快照导入', 'Configuration snapshot import'),
};
const replacementLabel = tr('替换当前模组库', 'Replace current mod library');

function localizeImportWarning(warning: string): string {
  if (warning === 'legacy OAuth credentials were not imported') {
    return tr('未导入旧版账号凭据。', 'Legacy account credentials were not imported.');
  }
  if (warning === 'legacy OAuth rows contained no credential secret') {
    return tr('旧版账号记录不含可导入的凭据。', 'Legacy account records contain no importable credentials.');
  }
  let match = /^legacy installation for (.+) was not mapped because multiple registered installations exist$/.exec(warning);
  if (match) {
    return tr(`未自动映射「${match[1]}」的旧版安装目录，因为当前存在多个已关联的安装目录。`, `The legacy installation for ${match[1]} was not mapped automatically because multiple linked installation folders exist.`);
  }
  match = /^game (.+) has no configured installation path$/.exec(warning);
  if (match) {
    return tr(`游戏「${match[1]}」未配置安装目录路径。`, `Game "${match[1]}" has no configured installation folder path.`);
  }
  match = /^legacy cache path for mod (.+) is unverified and is not an artifact or receipt$/.exec(warning);
  if (match) {
    return tr(`模组「${match[1]}」的旧版缓存路径尚未校验，将在安装时重新验证。`, `The legacy cache path for mod ${match[1]} is unverified and will be verified during installation.`);
  }
  match = /^legacy installedHash for game (.+) was retained only as an unverified hint$/.exec(warning);
  if (match) {
    return tr(`游戏「${match[1]}」的旧版安装摘要仅作为未校验参考保留。`, `The legacy install hash for game ${match[1]} was retained only as an unverified hint.`);
  }
  return warning;
}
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

export function ImportProfileList({ source }: { source: unknown }): ReactElement | null {
  const summaries = asRecord(source)?.profileSummaries;
  if (!Array.isArray(summaries)) return null;
  const profiles = summaries.flatMap(value => {
    const row = asRecord(value);
    if (!row) return [];
    const { name, game, mods, enabled } = row;
    return typeof name === 'string' && typeof game === 'string' && isCount(mods) && isCount(enabled) && enabled <= mods
      ? [{ name, game, mods, enabled }] : [];
  });
  if (profiles.length !== summaries.length) return null;
  const { React } = getSharedRuntime();
  const h = React.createElement;
  const title = tr('配置内模组', 'Mods by profile');
  const locale = getUiLanguage();
  return h('section', { className: 'mintcat-import-profiles', 'aria-label': title },
    h('p', { className: 'mintcat-import-profiles-title' }, title),
    profiles.length === 0 ? h('p', null, tr('来源中没有配置', 'No profiles in the source'))
      : h('ul', { className: 'mintcat-import-profile-rows', role: 'list', tabIndex: 0 },
        profiles.map(({ name, game, mods, enabled }, index) => h('li', { key: index },
          h('span', { className: 'mintcat-import-profile-name' }, h('strong', null, name),
            game ? h('small', null, game) : null),
          h('span', { className: 'mintcat-import-profile-count' },
            tr(`${mods.toLocaleString(locale)} 个模组 · ${enabled.toLocaleString(locale)} 已启用`,
              `${mods.toLocaleString(locale)} ${mods === 1 ? 'mod' : 'mods'} · ${enabled.toLocaleString(locale)} enabled`))))));
}

type ImportPendingProps = { model: BackupModel; task: TrackedTask; action: ActionRequired };

export function ImportPendingBar({ model, task, action }: ImportPendingProps): ReactElement | null {
  const { React, Antd, Icons } = getSharedRuntime();
  const h = React.createElement;
  React.useSyncExternalStore(model.subscribe, model.getRevision, model.getRevision);
  if (action.kind !== 'backup-owner-import' || action.state !== 'pending') return null;

  const legacy = isLegacyImportAction(action);
  const replacement = isLegacyReplacementAction(action);
  return h('section', { className: 'mintcat-import-card mintcat-import-pending-bar' },
    h('div', { className: 'mintcat-import-card-heading' },
      h('span', { className: 'mintcat-import-card-icon', 'aria-hidden': true }, h(Icons.SafetyCertificateOutlined)),
      h('div', null,
        h('h4', null, replacement ? tr('旧版模组库替换待确认', 'Legacy library replacement ready to confirm')
          : legacy ? tr('旧版数据待确认导入', 'Legacy import ready to confirm') : tr('便携备份待确认恢复', 'Portable backup ready to confirm')),
        h('p', null, replacement ? legacyReplacementScope : task.targetPath || (legacy ? legacyImportScope : portableRestoreScope)),
        replacement && task.targetPath ? h('p', null, task.targetPath) : null)),
    h(ImportProfileList, { source: action.target }),
    h('div', { className: 'mintcat-import-actions' },
      h(Antd.Button, {
        disabled: !!model.busy,
        loading: model.busy === `reject:${action.actionId}`,
        onClick: () => model.perform(`reject:${action.actionId}`, () => model.reject(task, action)),
      }, tr('取消', 'Cancel')),
      h(Antd.Button, {
        type: 'primary',
        danger: replacement,
        className: replacement ? undefined : 'glass-primary-action',
        disabled: !!model.busy,
        loading: model.busy === `confirm:${action.actionId}`,
        onClick: () => model.perform(`confirm:${action.actionId}`, () => model.confirmPending(task, action)),
      }, replacement ? tr('审阅替换', 'Review replacement') : legacy ? tr('确认导入', 'Import') : tr('确认恢复', 'Restore'))));
}

export function ImportResultCard({ snapshot, footer, replacement }: { snapshot: JobSnapshot; footer?: ReactElement; replacement?: boolean }): ReactElement | null {
  const legacy = isCompletedLegacyImport(snapshot);
  const report = legacy ? parseLegacyImportReport(snapshot) : undefined;
  const restore = legacy ? undefined : parsePortableRestoreReport(snapshot);
  if (!legacy && !restore) return null;
  const counts = report?.counts ?? restore?.counts;
  const { React, Icons } = getSharedRuntime();
  const h = React.createElement;
  const stats: [string, number][] = counts ? [
    [tr('游戏', 'Games'), counts.games], [tr('配置', 'Profiles'), counts.profiles],
    [tr('模组库记录', 'Library mod records'), counts.mods], [tr('分组', 'Groups'), counts.groups],
  ] : [];
  if (report && report.importedCredentials > 0) stats.push([tr('已导入凭据', 'Imported credentials'), report.importedCredentials]);
  return h('section', { className: 'mintcat-import-card mintcat-import-result' },
    h('header', { className: 'mintcat-import-card-heading' },
      h('span', { className: 'mintcat-import-card-icon', 'aria-hidden': true }, h(Icons.CheckCircleOutlined)),
      h('div', null,
        h('h4', null, replacement ? tr('模组库替换完成', 'Mod library replaced') : legacy
          ? report?.alreadyImported ? tr('此旧版数据已导入过', 'This legacy data was already imported') : tr('旧版数据导入完成', 'Legacy data imported')
          : tr('便携备份恢复完成', 'Portable backup restored')),
        h('p', null, tr('已关联的游戏安装目录不会被改动。安装配置时，会自动尝试复用可用的旧版缓存。', 'Linked game installation folders are left untouched. When you install a profile, MintCat automatically tries to reuse any available legacy cache.')))),
    stats.length ? h('dl', { className: 'mintcat-import-facts mintcat-import-stats' },
      ...stats.map(([label, count]) => h('div', { key: label },
        h('dt', null, label), h('dd', null, count.toLocaleString(getUiLanguage()))))) : null,
    h(ImportProfileList, { source: snapshot.result }),
    report?.warnings.length ? h('details', { className: 'mintcat-import-disclosure' },
      h('summary', null, tr(`查看导入警告（${report.warnings.length}）`, `View import warnings (${report.warnings.length})`)),
      h('ul', null, ...report.warnings.map((warning, index) => h('li', { key: index }, localizeImportWarning(warning))))) : null,
    footer ? h('div', { className: 'mintcat-import-result-footer' }, footer) : null);
}

export function BackupView({ model }: { model: BackupModel }) {
  const { React, Antd, Icons } = getSharedRuntime();
  const h = React.createElement;
  const { Alert, Button, Collapse, Flex, Input, Select, Space, Table, Tag, Typography } = Antd;
  React.useSyncExternalStore(model.subscribe, model.getRevision, model.getRevision);
  const [showCloudDetails, setShowCloudDetails] = React.useState(false);

  const icon = (name: keyof typeof Icons) => h(Icons[name] as typeof Icons.CloudOutlined);
  const actionButton = (name: string, label: string, action: () => Promise<void>, options: { primary?: boolean; icon?: ReactElement; text?: boolean; small?: boolean; danger?: boolean } = {}) => h(Button, {
    type: options.primary ? 'primary' : options.text ? 'text' : 'default',
    size: options.text || options.small ? 'small' : 'middle',
    className: options.primary ? 'glass-primary-action' : undefined,
    icon: options.icon,
    danger: options.danger,
    disabled: !!model.busy,
    loading: model.busy === name,
    onClick: () => model.perform(name, action),
  }, label);
  const pathInput = (key: Exclude<keyof Fields, 'configFormat'>, label: string, placeholder: string) => h(Input, {
    value: model.fields[key], 'aria-label': label, placeholder,
    onChange: (event: { target: { value: string } }) => model.updateField(key, event.target.value),
  });
  const browseSave = async (key: 'output'): Promise<void> => {
    const picked = await pickSavePath({ title: tr('选择便携备份导出位置', 'Choose where to save the portable backup'), defaultName: 'mintcat-backup.json', extensions: ['json'] });
    if (picked) model.updateField(key, picked);
  };
  const browseOpen = async (key: 'source' | 'legacySource' | 'configSource', title: string, extensions: string[]): Promise<void> => {
    const picked = await pickLocalPath({ kind: 'file', title, extensions });
    if (picked) model.updateField(key, picked);
  };
  const browseOpenDir = async (key: 'legacySource' | 'configSource', title: string): Promise<void> => {
    const picked = await pickLocalPath({ kind: 'directory', title });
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
    const replacement = task.replaceExisting === true || (action !== undefined && isLegacyReplacementAction(action));
    const legacyCompleted = isCompletedLegacyImport(snapshot);
    return {
      key: task.jobId,
      label: h(Space, { size: 8, wrap: true },
        h(Typography.Text, { strong: true }, replacement ? replacementLabel : snapshot ? commandLabels[snapshot.command as BackupMethod] ?? tr('备份或导入任务', 'Backup or import job') : tr('后台任务', 'Background job')),
        h(Tag, { color: state === 'succeeded' ? 'success' : state === 'failed' ? 'error' : state === 'awaiting-approval' ? 'warning' : 'processing' }, legacyCompleted && !replacement ? tr('旧版数据已导入', 'Legacy data imported') : state ? stateLabels[state] ?? state : tr('读取中', 'Loading')),
        h(Typography.Text, { type: 'secondary', code: true }, task.jobId)),
      children: h(Flex, { vertical: true, gap: 12 },
        error(view?.error ?? ''),
        snapshot ? h(ImportResultCard, { snapshot, replacement }) : null,
        pendingImport ? h(ImportPendingBar, { key: action.actionId, model, task, action })
          : state === 'awaiting-approval' && !action ? h(Alert, { type: 'warning', showIcon: true, message: tr('正在准备确认信息，请稍候。', 'Preparing confirmation details…') }) : null,
        h(JsonDisclosure, { label: tr('任务技术详情（JSON）', 'Technical job details (JSON)'), value: {
          targetPath: task.targetPath || undefined, snapshot, events: view?.events ?? [], ...(action && !pendingImport ? { action } : {}),
        } }),
        state === 'succeeded' && snapshot?.command === 'backup.cloud.download' && task.targetPath
          ? h(Flex, { vertical: true, gap: 8 },
            h(Typography.Text, { type: 'secondary' }, tr(`已下载至 ${task.targetPath}。点击下方按钮并在确认弹窗中同意后开始恢复。`, `Downloaded to ${task.targetPath}. Click below and confirm in the dialog to restore.`)),
            actionButton(`restore:${task.jobId}`, tr('恢复已下载的备份', 'Restore downloaded backup'), () => model.restoreDownload(task), { icon: icon('RollbackOutlined') })) : null),
    };
  });

  const hasActiveOrPendingTasks = model.tasks.pending.length > 0 || jobItems.length > 0;
  const cloudUnconfigured = model.cloudUnconfigured && model.records.length === 0;

  const restoreRow = h('div', { className: 'mintcat-backup-row' },
    h('div', { className: 'mintcat-backup-row-info' },
      h('div', { className: 'mintcat-backup-row-title' }, tr('恢复便携备份（.json）', 'Restore portable backup (.json)')),
      h('div', { className: 'mintcat-backup-row-desc' }, tr('将便携备份（.json）恢复至当前空模组库，弹窗确认后开始恢复。', 'Restore a portable backup (.json) into the current empty mod library after confirming in the dialog.'))),
    h('div', { className: 'mintcat-backup-row-control' },
      pathInput('source', tr('待恢复备份路径', 'Backup path to restore'), tr('输入待恢复的便携备份（.json）完整路径', 'Enter the full path to the portable backup (.json)')),
      h('div', { className: 'mintcat-backup-control-actions' },
        h(Button, { icon: icon('FolderOpenOutlined'), disabled: !!model.busy, onClick: () => void browseOpen('source', tr('选择便携备份（.json）', 'Select a portable backup (.json)'), ['json']) }, tr('浏览', 'Browse')),
        actionButton('restore', tr('恢复备份', 'Restore backup'), model.restoreArchive, { icon: icon('RollbackOutlined') }))));
  const legacyRow = h('div', { className: 'mintcat-backup-row' },
    h('div', { className: 'mintcat-backup-row-info' },
      h('div', { className: 'mintcat-backup-row-title' }, tr('导入旧版数据（SQLite / ZIP / 配置目录）', 'Import legacy data (SQLite / ZIP / folder)')),
      h('div', { className: 'mintcat-backup-row-desc' }, tr('以只读方式导入 0.2–0.6 旧版 MintCat 数据库（.sqlite）、配置压缩包（.zip）或配置目录，可在确认弹窗中按需勾选账号凭据。「替换当前模组库」仅支持 SQLite 数据库，须先卸载所有已部署的模组。', 'Import mods and profiles in read-only mode from MintCat 0.2–0.6 databases (.sqlite), archive zips (.zip), or configuration folders. Opt into credentials in the dialog if needed. Replacement requires a SQLite database and all active mod deployments must be uninstalled first.'))),
    h('div', { className: 'mintcat-backup-row-control' },
      pathInput('legacySource', tr('旧版数据路径', 'Legacy data path'), tr('输入旧版 .sqlite、.zip 或配置目录完整路径', 'Enter the full path to a legacy .sqlite, .zip, or configuration folder')),
      h('div', { className: 'mintcat-backup-control-actions' },
        h(Button, { icon: icon('FileOutlined'), disabled: !!model.busy, onClick: () => void browseOpen('legacySource', tr('选择旧版 MintCat 存档（.sqlite / .zip / .json）', 'Select a legacy MintCat archive (.sqlite / .zip / .json)'), ['sqlite', 'db', 'sqlite3', 'zip', 'json']) }, tr('选文件', 'File')),
        h(Button, { icon: icon('FolderOpenOutlined'), disabled: !!model.busy, onClick: () => void browseOpenDir('legacySource', tr('选择旧版 MintCat 配置目录', 'Select a legacy MintCat configuration folder')) }, tr('选目录', 'Folder')),
        actionButton('legacy-import', tr('导入旧版数据', 'Import legacy data'), model.importLegacy),
        actionButton('legacy-replace', replacementLabel, model.replaceLegacy, { danger: true }))));
  return h('section', { className: 'mintcat-backup-page', 'aria-label': tr('备份与恢复', 'Backup & restore') },
    h('div', { className: 'mintcat-backup-header' },
      h('div', { className: 'mintcat-backup-heading' },
        h('h2', { className: 'mintcat-backup-title' }, tr('备份与恢复', 'Backup & restore')),
        h('p', { className: 'mintcat-backup-subtitle' }, tr('导出或恢复本机便携备份（.json），按需同步云端快照或导入旧版数据。', 'Export or restore local portable backups (.json), sync cloud snapshots on demand, or import legacy data.')))),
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
          h('h3', { className: 'mintcat-backup-group-title' }, tr('当前备份与恢复任务', 'Current backup & restore jobs')),
          h(Tag, { color: 'processing' }, tr(`${model.tasks.pending.length + jobItems.length} 项`, `${model.tasks.pending.length + jobItems.length} total`))),
        h(Space, { size: 6 },
          hasTerminalJobs ? h(Button, { size: 'small', onClick: () => model.clearCompletedTasks() }, tr('清除已结束记录', 'Clear finished tasks')) : null,
          actionButton('jobs-refresh', tr('刷新状态', 'Refresh status'), model.poll, { small: true, icon: icon('ReloadOutlined') }))),
      h('div', { className: 'mintcat-backup-group-body' },
        ...model.tasks.pending.map(request => h('div', { key: request.key, className: 'mintcat-backup-pending' },
          h('div', { className: 'mintcat-backup-pending-head' },
            h('strong', null, `${request.method === 'library.import-legacy' && request.params.replaceExisting === true ? replacementLabel : commandLabels[request.method]} · ${tr('尚未取得提交结果', 'Submission result not yet received')}`),
            h(Typography.Text, { code: true }, request.key)),
          h(JsonDisclosure, { label: tr('请求技术详情（JSON）', 'Technical request details (JSON)'), value: request.params }),
          actionButton(`pending:${request.key}`, tr('重新获取任务', 'Reconnect to task'), () => model.resolvePending(request), { primary: true }))),
        jobItems.length ? h(Collapse, {
          size: 'small',
          items: jobItems,
          activeKey: [...model.expandedJobs],
          onChange: (keys: string | string[]) => model.expandJobs(typeof keys === 'string' ? [keys] : keys),
        }) : null)) : null,

    /* Group 1: Clean Flat Rows for Local Portable Backup */
    h('div', { className: 'mintcat-backup-group' },
      h('div', { className: 'mintcat-backup-group-header' },
        h('div', { className: 'mintcat-backup-group-title-row' },
          h('h3', { className: 'mintcat-backup-group-title' }, tr('便携备份（.json）', 'Portable backup (.json)')),
          h(Tag, { color: 'success' }, tr('推荐 · 离线可用', 'Recommended · Works offline')))),
      h('div', { className: 'mintcat-backup-rows' },
        h('div', { className: 'mintcat-backup-row' },
          h('div', { className: 'mintcat-backup-row-info' },
            h('div', { className: 'mintcat-backup-row-title' }, tr('导出便携备份（.json）', 'Export portable backup (.json)')),
            h('div', { className: 'mintcat-backup-row-desc' }, tr('将模组配置、排序与对话记录保存为单个便携备份（.json）文件（亦作为云端下载保存路径）。', 'Save mod profiles, load order, and conversations in one portable backup (.json) file. This path is also used for cloud downloads.'))),
          h('div', { className: 'mintcat-backup-row-control' },
            pathInput('output', tr('备份导出路径', 'Backup export path'), '/Users/name/Backups/mintcat-backup.json'),
            h('div', { className: 'mintcat-backup-control-actions' },
              h(Button, { icon: icon('FolderOpenOutlined'), disabled: !!model.busy, onClick: () => void browseSave('output') }, tr('浏览', 'Browse')),
              actionButton('export', tr('导出备份', 'Export backup'), model.exportArchive, { primary: true, icon: icon('DownloadOutlined') })))),

        restoreRow)),

    /* Group 2: Cloud Backup */
    h('div', { className: 'mintcat-backup-group', id: 'cloud-snapshot-sync', role: 'region', 'aria-label': tr('云端快照同步', 'Cloud snapshot sync'), tabIndex: -1 },
      h('div', { className: 'mintcat-backup-group-header' },
        h('div', { className: 'mintcat-backup-group-title-row' },
          h('h3', { className: 'mintcat-backup-group-title' }, tr('云端快照同步', 'Cloud snapshot sync')),
          cloudUnconfigured ? h(Tag, null, tr('未配置', 'Not configured')) : null),
        (!cloudUnconfigured || showCloudDetails) ? actionButton('cloud-refresh', tr('刷新', 'Refresh'), model.refresh, { small: true, icon: icon('ReloadOutlined') }) : null),
      cloudUnconfigured && !showCloudDetails
        ? h('div', { className: 'mintcat-backup-rows' },
          h('div', { className: 'mintcat-backup-row' },
            h('div', { className: 'mintcat-backup-row-info' },
              h('div', { className: 'mintcat-backup-row-title' }, tr('当前环境未配置远程云备份服务', 'Cloud backup is not configured')),
              h('div', { className: 'mintcat-backup-row-desc' }, tr('日常备份与换机迁移直接使用上方「便携备份（.json）」即可完整保存所有配置。', 'Use Portable backup (.json) above to save all profiles and settings for regular backups or moving to a new computer.'))),
            h(Button, { size: 'small', onClick: () => setShowCloudDetails(true) }, tr('展开云端选项', 'Show cloud options'))))
        : h('div', { className: 'mintcat-backup-group-body' },
          h('div', { className: 'mintcat-backup-cloud-controls' },
            pathInput('note', tr('云备份备注', 'Cloud backup note'), tr('可选快照备注（例如：第五赛季更新前）', 'Optional note (e.g., before the Season 5 update)')),
            actionButton('upload', tr('立即备份至云端', 'Back up to cloud now'), model.upload, { primary: true, icon: icon('CloudUploadOutlined') })),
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
          h('span', { className: 'mintcat-backup-advanced-title' }, tr('高级数据导入与维护工具', 'Advanced import & maintenance tools')),
          h('span', { className: 'mintcat-backup-advanced-sub' }, tr('导入旧版数据（0.2–0.6） · 配置快照导入 · 维护状态自检 · 跟踪后台任务', 'Import legacy data (0.2–0.6) · Import configuration snapshot · Maintenance check · Track background job'))),
        children: h('div', { className: 'mintcat-backup-rows mintcat-backup-rows--flush' },
          legacyRow,

          h('div', { className: 'mintcat-backup-row' },
            h('div', { className: 'mintcat-backup-row-info' },
              h('div', { className: 'mintcat-backup-row-title' }, tr('导入配置快照', 'Import configuration snapshot')),
              h('div', { className: 'mintcat-backup-row-desc' }, tr('从便携备份（.json）或旧版数据库（SQLite）单独导入配置结构。', 'Import only the profile and configuration structure from a portable backup (.json) or legacy database (SQLite).'))),
            h('div', { className: 'mintcat-backup-row-control mintcat-backup-row-control--multi' },
              h(Select<string>, {
                className: 'mintcat-backup-format-select',
                value: model.fields.configFormat,
                'aria-label': tr('配置导入格式', 'Configuration import format'),
                options: [
                  { value: 'backup', label: tr('便携备份（.json）', 'Portable backup (.json)') },
                  { value: 'legacy-sqlite', label: tr('旧版存档（SQLite / ZIP / 目录）', 'Legacy archive (SQLite / ZIP / folder)') },
                ],
                onChange: (value: string) => model.updateField('configFormat', value),
              }),
              h('div', { className: 'mintcat-backup-control-input-group' },
                pathInput('configSource', tr('配置快照路径', 'Configuration snapshot path'), tr('输入配置快照完整路径', 'Enter the full path to the configuration snapshot')),
                h('div', { className: 'mintcat-backup-control-actions' },
                  h(Button, { icon: icon('FolderOpenOutlined'), disabled: !!model.busy, onClick: () => void browseOpen('configSource', tr('选择配置快照文件', 'Select a configuration snapshot'), model.fields.configFormat === 'legacy-sqlite' ? ['sqlite', 'db', 'sqlite3', 'zip', 'json'] : ['json']) }, tr('浏览', 'Browse')),
                  actionButton('config-import', tr('导入快照', 'Import snapshot'), model.importConfig))))),

          h('div', { className: 'mintcat-backup-row' },
            h('div', { className: 'mintcat-backup-row-info' },
              h('div', { className: 'mintcat-backup-row-title' }, tr('维护状态自检与恢复', 'Maintenance check & recovery')),
              h('div', { className: 'mintcat-backup-row-desc' }, tr('检查并清理异常中断遗留的维护锁定状态，绝不覆盖较新的写入数据。', 'Check for and clear maintenance locks left by interrupted operations without overwriting newer data.'))),
            actionButton('recover', tr('检查并恢复维护状态', 'Check & recover'), model.recover)),

          h('div', { className: 'mintcat-backup-row' },
            h('div', { className: 'mintcat-backup-row-info' },
              h('div', { className: 'mintcat-backup-row-title' }, tr('跟踪后台任务', 'Track background job')),
              h('div', { className: 'mintcat-backup-row-desc' }, tr('输入已知的后台备份或导入任务 ID 以查看进度与确认操作。', 'Enter an existing background backup or import job ID to follow its progress and confirmations.'))),
            h('div', { className: 'mintcat-backup-row-control' },
              h(Input, {
                value: model.existingJob,
                placeholder: tr('后台任务 ID', 'Background job ID'),
                'aria-label': tr('后台任务 ID', 'Background job ID'),
                onChange: (event: { target: { value: string } }) => model.updateExistingJob(event.target.value),
              }),
              h('div', { className: 'mintcat-backup-control-actions' },
                actionButton('attach', tr('跟踪任务', 'Track job'), model.attach)))),

          h('div', { className: 'mintcat-backup-row' },
            h('div', { className: 'mintcat-backup-row-info' },
              h('div', { className: 'mintcat-backup-row-desc' },
                tr('安全说明：便携备份（.json）不包含登录凭据或系统级授权记录；恢复要求当前模组库为空并经弹窗确认。', 'Security note: Portable backups (.json) exclude login credentials and system authorization records. Restoring requires an empty mod library and confirmation in the dialog.'))))),
      }],
    }));
}
