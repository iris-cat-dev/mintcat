import type { ActionRequired, JobSnapshot } from '@mintcat/sdk-ts';
import type { Json, UiErrorPresentation } from '@mintcat/sdk-ui';
import { getSharedRuntime, getUiLanguage, pickLocalPath, pickSavePath, tr, UiErrorNotice } from '@mintcat/sdk-ui';
import type { TableColumnsType } from 'antd';
import type { ReactElement } from 'react';

type BackupMethod = 'backup.export' | 'backup.restore' | 'backup.recover' | 'backup.cloud.upload' | 'backup.cloud.download'
  | 'backup.cloud.restore' | 'backup.cloud.rename' | 'backup.cloud.delete' | 'library.import-legacy' | 'library.config-import';
export type TrackedTask = { jobId: string; actionId: string; targetPath: string; backupId?: string; method?: BackupMethod; replaceExisting?: true; gone?: true };
export type PendingRequest = { key: string; method: BackupMethod; params: Record<string, Json>; targetPath: string };
export type CloudBackupRecord = { id: string; createdAt: string; size: number; checksum?: string; appVersion?: string; note?: string };
export type TaskView = {
  afterSeq: number;
  progress?: number;
  error: string;
  failure?: UiErrorPresentation;
  snapshot?: JobSnapshot;
  action?: ActionRequired;
  unavailable?: boolean;
  current?: boolean;
};
type Fields = { output: string; source: string; note: string; legacySource: string; configSource: string; configFormat: 'backup' | 'legacy-sqlite' };
export interface BackupModel {
  fields: Fields;
  tasks: { jobs: TrackedTask[]; pending: PendingRequest[]; credentials: Record<string, boolean> };
  records: CloudBackupRecord[];
  views: Map<string, TaskView>;
  busy: string;
  submitting?: PendingRequest;
  statusLibraryNotEmpty: boolean;
  statusFailure?: UiErrorPresentation;
  historyLoading: boolean;
  historyFailure?: UiErrorPresentation;
  existingJob: string;
  subscribe(listener: () => void): () => void;
  getRevision(): number;
  updateField(key: keyof Fields, value: string): void;
  updateExistingJob(value: string): void;
  confirmPending(task: TrackedTask, reviewed: ActionRequired): Promise<void>;
  perform(name: string, action: () => Promise<void>, operation: string): void;
  pendingFailure(request: PendingRequest): UiErrorPresentation;
  clearStatus(): void;
  exportArchive(): Promise<void>;
  restoreArchive(): Promise<void>;
  importLegacy(): Promise<void>;
  replaceLegacy(): Promise<void>;
  importConfig(): Promise<void>;
  upload(): Promise<void>;
  refresh(): Promise<void>;
  download(backupId: string): Promise<void>;
  restoreCloud(backupId: string): Promise<void>;
  renameCloud(backupId: string, note: string): Promise<void>;
  deleteCloud(record: CloudBackupRecord): Promise<void>;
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
    || ((action.target.method === 'library.config-import' || action.target.method === 'backup.cloud.restore') && action.target.ownerId === 'mintcat.library'));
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
  // Both configuration and cloud restores can contain SQLite or a portable backup.
  return (snapshot.command === 'library.config-import' || snapshot.command === 'backup.cloud.restore')
    && typeof asRecord(snapshot.result)?.alreadyImported === 'boolean';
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

export function isLegacyCloudDownload(snapshot?: JobSnapshot): boolean {
  return snapshot?.command === 'backup.cloud.download' && snapshot.state === 'succeeded'
    && asRecord(snapshot.result)?.sourceFormat === 'legacy-sqlite';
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
  if (snapshot.command !== 'backup.restore' && snapshot.command !== 'library.config-import' && snapshot.command !== 'backup.cloud.restore') return undefined;
  if (isCompletedLegacyImport(snapshot)) return undefined;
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
  'backup.cloud.restore': tr('恢复云端备份', 'Restore cloud backup'),
  'backup.cloud.rename': tr('重命名云端备份', 'Rename cloud backup'),
  'backup.cloud.delete': tr('删除云端备份', 'Delete cloud backup'),
  'library.import-legacy': tr('旧版模组库导入', 'Legacy mod library import'), 'library.config-import': tr('配置快照导入', 'Configuration snapshot import'),
};
const replacementLabel = tr('替换当前模组库', 'Replace current mod library');

export function backupOperation(method?: string, replacement = false): string {
  if (replacement) return replacementLabel;
  return method && Object.prototype.hasOwnProperty.call(commandLabels, method) ? commandLabels[method as BackupMethod]
    : tr('备份或导入任务', 'Backup or import job');
}

function localizeImportWarning(warning: string): string {
  if (warning === 'legacy OAuth credentials were not imported') {
    return tr('未导入旧版账号凭据。', 'Legacy account credentials were not imported.');
  }
  if (warning === 'legacy OAuth rows contained no credential secret') {
    return tr('旧版账号记录不含可导入的凭据。', 'Legacy account records contain no importable credentials.');
  }
  if (/[\\/{\[\r\n]|authorization|bearer|secret|token|password|api[-_ ]?key|cookie|credential|密钥|密码|令牌/i.test(warning)) {
    return tr('部分旧版数据未能完整导入，请核对配置和模组列表。', 'Some legacy data may be incomplete. Check the imported profiles and mod list.');
  }
  if (/^legacy installation for .+ was not mapped because multiple registered installations exist$/.test(warning)) {
    return tr('同一游戏关联了多个目录，未能自动匹配旧版安装目录。请在游戏设置中核对目标目录。', 'Multiple folders are linked to the same game. Check the target in Game settings because the legacy folder could not be matched automatically.');
  }
  if (/^game .+ has no configured installation path$/.test(warning)) {
    return tr('部分游戏尚未配置安装目录，请在游戏设置中关联目录。', 'Some games have no installation folder. Link them in Game settings.');
  }
  if (/^legacy cache path for mod .+ is unverified and is not an artifact or receipt$/.test(warning)) {
    return tr('部分模组的旧版缓存尚未校验，将在安装时重新验证。', 'Some legacy mod files are unverified. They will be checked during installation.');
  }
  if (/^legacy installedHash for game .+ was retained only as an unverified hint$/.test(warning)) {
    return tr('旧版安装记录尚未校验，请在安装与打包中核对实际安装状态。', 'The legacy installation record is unverified. Check the actual status in Install & package.');
  }
  return /^[\p{Script=Han}，。；、：！？\s]+$/u.test(warning) && warning.length <= 180
    ? warning : tr('部分旧版记录未能完整导入，请核对配置和模组列表。', 'Some legacy records may be incomplete. Check the imported profiles and mod list.');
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
  const date = new Date(typeof value === 'string' && value.startsWith('unix-ms:') ? Number(value.slice('unix-ms:'.length)) : value);
  return Number.isNaN(date.getTime()) ? String(value) || '-' : date.toLocaleString(getUiLanguage());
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
        h('p', null, replacement ? legacyReplacementScope : legacy ? legacyImportScope : portableRestoreScope))),
    h(ImportProfileList, { source: action.target }),
    h('div', { className: 'mintcat-import-actions' },
      h(Antd.Button, {
        disabled: !!model.busy,
        loading: model.busy === `reject:${action.actionId}`,
        onClick: () => model.perform(`reject:${action.actionId}`, () => model.reject(task, action), tr('取消导入', 'Cancel import')),
      }, tr('取消', 'Cancel')),
      h(Antd.Button, {
        type: 'primary',
        danger: replacement,
        className: replacement ? undefined : 'glass-primary-action',
        disabled: !!model.busy,
        loading: model.busy === `confirm:${action.actionId}`,
        onClick: () => model.perform(`confirm:${action.actionId}`, () => model.confirmPending(task, action), tr('处理导入确认', 'Review import request')),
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
  const { Button, Input, Select, Table } = Antd;
  React.useSyncExternalStore(model.subscribe, model.getRevision, model.getRevision);
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const [cloudOpen, setCloudOpen] = React.useState(false);
  const [renaming, setRenaming] = React.useState<CloudBackupRecord>();
  const [newName, setNewName] = React.useState('');
  const [diagnosing, setDiagnosing] = React.useState(false);
  const cloudSection = React.useRef<HTMLDetailsElement>(null);

  const button = (name: string, label: string, action: () => Promise<void>, style?: 'primary' | 'text' | 'danger', operation = label) => h(Button, {
    type: style === 'danger' ? 'default' : style,
    danger: style === 'danger',
    disabled: !!model.busy,
    loading: model.busy === name,
    onClick: () => model.perform(name, action, operation),
  }, label);
  const row = (title: string, description: string, ...controls: ReactElement[]) => h('div', { className: 'mintcat-backup-row' },
    h('div', { className: 'mintcat-backup-info' }, h('strong', null, title), h('p', null, description)),
    h('div', { className: 'mintcat-backup-controls' }, ...controls));
  const pathInput = (key: Exclude<keyof Fields, 'configFormat'>, label: string) => h(Input, {
    value: model.fields[key], 'aria-label': label, placeholder: label,
    disabled: !!model.busy,
    onChange: (event: { target: { value: string } }) => model.updateField(key, event.target.value),
  });
  const save = async (action: () => Promise<void>, legacy = false) => {
    const path = await pickSavePath({
      title: tr('选择备份保存位置', 'Save backup as'),
      defaultName: legacy ? 'mintcat-backup.sqlite' : 'mintcat-backup.json',
      extensions: legacy ? ['sqlite'] : ['json'],
    });
    if (!path) return;
    model.updateField('output', path);
    await action();
  };
  const legacyExtensions = ['sqlite', 'sqlite3', 'db', 'zip', 'json'];
  const choose = async (key: 'source' | 'legacySource' | 'configSource', title: string, extensions?: string[], then?: () => Promise<void>) => {
    const path = await pickLocalPath(extensions ? { kind: 'file', title, extensions } : { kind: 'directory', title });
    if (!path) return;
    model.updateField(key, path);
    await then?.();
  };
  const exportBackup = button('export', tr('导出备份', 'Export backup'), () => save(model.exportArchive), 'primary');
  const recover = button('recover', tr('检查并恢复维护状态', 'Check & recover'), model.recover);
  const solution = (failure: UiErrorPresentation) => {
    if (failure.action !== 'cloud') return null;
    if (failure.kind === 'recovery-required') return recover;
    if (failure.kind === 'cloud-prerequisite') return exportBackup;
    return null;
  };

  const current: TrackedTask[] = [];
  const history: TrackedTask[] = [];
  let gone = 0;
  let checking = 0;
  let unavailable = 0;
  let connectionFailure: UiErrorPresentation | undefined;
  let latest: TrackedTask | undefined;
  for (const task of model.tasks.jobs) {
    const view = model.views.get(task.jobId);
    if (task.gone) ++gone;
    if (task.gone || (isTerminalJob(view?.snapshot) && !view?.current)) history.push(task);
    else if (isTerminalJob(view?.snapshot)) {
      if (latest) history.push(latest);
      latest = task;
    } else if (view?.unavailable && view.failure && ['job-not-found', 'generic', 'daemon-unavailable', 'source-network'].includes(view.failure.kind)) {
      ++unavailable;
      connectionFailure ??= view.failure;
    } else if (!view?.snapshot && !view?.error) ++checking;
    else current.push(task);
  }
  if (latest) current.push(latest);
  const taskRow = (task: TrackedTask) => {
    const view = model.views.get(task.jobId);
    const snapshot = view?.snapshot;
    const declined = snapshot?.state === 'failed' && snapshot.error?.code === 'INTERACTION_REJECTED';
    const state = declined ? 'cancelled' : snapshot?.state;
    const method = task.method ?? (snapshot?.command as BackupMethod | undefined);
    const title = backupOperation(method, task.replaceExisting);
    const remove = h(Button, { type: 'text', onClick: () => model.removeJob(task.jobId) }, tr('移除记录', 'Remove record'));
    if (task.gone) return h('div', { key: task.jobId },
      row(tr(`${title}记录已失效`, `${title} record expired`),
        tr('后台已找不到此任务，无法据此判断结果。移除记录不会删除文件。', 'The job is no longer available. Its outcome is unknown. Removing the record keeps your files.'), remove));
    const action = view?.action;
    if (!view?.unavailable && action?.kind === 'backup-owner-import' && action.state === 'pending') {
      return h(ImportPendingBar, { key: task.jobId, model, task, action });
    }
    const done = isTerminalJob(snapshot);
    const downloaded = state === 'succeeded' && method === 'backup.cloud.download' && task.targetPath;
    const progress = !view?.unavailable && view?.progress !== undefined && state === 'running' ? ` · ${view.progress}%` : '';
    const recovery = !view?.unavailable && state === 'recovery-required';
    const uncertainCloud = recovery && (method === 'backup.cloud.upload' || method === 'backup.cloud.rename' || method === 'backup.cloud.delete');
    if (view?.failure && !declined) {
      const failure = uncertainCloud ? {
        ...view.failure, title: tr(`${title}结果未知`, `${title}: outcome unknown`),
        description: tr('请刷新云端列表并核对名称和创建时间，确认结果前不要重复操作。', 'Refresh the cloud list and check names and creation times before repeating this action.'),
      } : view.failure;
      return h('div', { key: task.jobId, className: 'mintcat-backup-task' },
        h(UiErrorNotice, {
          error: failure, hideAction: uncertainCloud || failure.action === 'cloud',
          actions: h(React.Fragment, null,
            uncertainCloud ? h(Button, { onClick: () => {
              model.perform('cloud-refresh', model.refresh, tr('刷新云端备份', 'Refresh cloud backups'));
              cloudSection.current?.focus();
              cloudSection.current?.scrollIntoView({ block: 'start' });
            } }, tr('核对云端快照', 'Check cloud snapshots'))
              : recovery ? recover : solution(failure),
            done ? remove : null),
        }),
        done && snapshot ? h('small', null, formatDate(snapshot.updatedAt)) : null);
    }
    return h('div', { key: task.jobId, className: 'mintcat-backup-task' },
      h('div', { className: 'mintcat-backup-row' },
        h('div', { className: 'mintcat-backup-info' },
          h('strong', null, title),
          h('p', { role: 'status' }, state ? stateLabels[state] : '', progress),
          done && snapshot ? h('small', null, formatDate(snapshot.updatedAt)) : null),
        h('div', { className: 'mintcat-backup-controls' },
          downloaded ? button(`restore:${task.jobId}`, isLegacyCloudDownload(snapshot)
            ? tr('导入已下载的旧版备份', 'Import downloaded legacy backup')
            : tr('恢复已下载的备份', 'Restore downloaded backup'), () => model.restoreDownload(task)) : null,
          done ? remove : null)),
      snapshot && done ? h(ImportResultCard, { snapshot, replacement: task.replaceExisting }) : null);
  };
  const canRename = !!renaming && !model.busy && !!newName.trim() && newName.trim() !== renaming.note?.trim()
    && model.records.some(record => record.id === renaming.id && record.note === renaming.note);
  const saveName = () => {
    if (!canRename || !renaming) return;
    model.perform(`rename:${renaming.id}`, () => model.renameCloud(renaming.id, newName), commandLabels['backup.cloud.rename']);
    setRenaming(undefined);
  };
  const columns: TableColumnsType<CloudBackupRecord> = [
    { title: tr('名称 / 创建时间', 'Name / Created'), key: 'name', ellipsis: true, render: (_, record) =>
      h('div', { className: 'mintcat-backup-info' },
        h('strong', { className: 'mintcat-cloud-name', title: record.note }, record.note || tr('未命名备份', 'Untitled backup')),
        h('small', null, formatDate(record.createdAt))) },
    { title: tr('大小', 'Size'), dataIndex: 'size', width: 98, render: (value: number) => formatBytes(value) },
    { title: tr('版本', 'Version'), dataIndex: 'appVersion', width: 90, ellipsis: true },
    { title: tr('操作', 'Actions'), key: 'actions', width: getUiLanguage() === 'en-US' ? 330 : 244, render: (_, record) => {
      const pending = model.tasks.pending.some(request => request.params.backupId === record.id)
        || model.tasks.jobs.some(task => task.backupId === record.id && !task.gone && !isTerminalJob(model.views.get(task.jobId)?.snapshot)
          && model.views.get(task.jobId)?.snapshot?.state !== 'recovery-required');
      const disabled = !!model.busy || model.historyLoading || pending;
      const action = (kind: 'download' | 'restore' | 'delete', label: string, execute: () => Promise<void>) => {
        const key = `${kind}:${record.id}`;
        return h(Button, { size: 'small', type: 'text', danger: kind === 'delete', disabled, loading: model.busy === key,
          onClick: () => model.perform(key, execute, commandLabels[`backup.cloud.${kind}`]) }, label);
      };
      return h('div', { className: 'mintcat-cloud-actions' },
        action('download', tr('下载', 'Download'), () => save(() => model.download(record.id), record.appVersion?.startsWith('0.'))),
        action('restore', tr('恢复', 'Restore'), () => model.restoreCloud(record.id)),
        h(Button, { type: 'text', size: 'small', disabled, loading: model.busy === `rename:${record.id}`,
          onClick: () => { setNewName(record.note ?? ''); setRenaming(record); } }, tr('重命名', 'Rename')),
        action('delete', tr('删除', 'Delete'), () => model.deleteCloud(record)));
    } },
  ];
  const cloudFailure = model.historyFailure;
  const legacyConfig = model.fields.configFormat === 'legacy-sqlite';
  const legacyFile = tr('选择旧版数据库或配置文件', 'Choose a legacy database or configuration file');
  const legacyFolder = tr('选择旧版配置目录', 'Choose a legacy configuration folder');
  const localTitle = tr('本机备份', 'Local backup');
  const cloudTitle = tr('云端快照同步', 'Cloud snapshot sync');
  return h('section', { className: 'mintcat-backup-page', 'aria-label': tr('备份恢复', 'Backup & restore') },
    h('h3', null, localTitle),
    row(tr('导出备份', 'Export backup'),
      tr('将模组列表、分组、顺序和设置保存为便携备份（.json），不包含模组文件或登录凭据。',
        'Save your mod list, groups, load order and settings as a portable backup (.json). Mod files and login credentials are not included.'),
      exportBackup),
    row(tr('从备份恢复', 'Restore from backup'),
      tr('选择之前导出的 .json 文件，核对配置后恢复到空模组库。', 'Choose an exported .json file and review the profiles before restoring into an empty library.'),
      button('restore', tr('选择文件', 'Choose file'), () => choose('source', tr('选择便携备份', 'Choose a portable backup'), ['json'], model.restoreArchive), undefined, commandLabels['backup.restore'])),

    h('h3', null, tr('旧版数据', 'Legacy data')),
    row(tr('导入旧版 MintCat 数据', 'Import legacy MintCat data'),
      tr('支持 0.2–0.6 版数据库、ZIP、配置文件或目录。只读原文件，不覆盖已有配置。', 'Choose a 0.2–0.6 database, ZIP, configuration file or folder. Source files and existing profiles are not overwritten.'),
      button('legacy-folder', tr('选择目录', 'Choose folder'), () => choose('legacySource', legacyFolder, undefined, model.importLegacy), 'text', commandLabels['library.import-legacy']),
      button('legacy-import', tr('导入旧版数据', 'Import legacy data'), () => choose('legacySource', legacyFile, legacyExtensions, model.importLegacy))),

    model.statusFailure ? h(UiErrorNotice, {
      error: model.statusFailure, onClose: model.clearStatus,
      hideAction: model.statusFailure.action === 'cloud', actions: solution(model.statusFailure),
    }) : null,
    checking || unavailable || current.length || model.tasks.pending.length
      ? h('section', { className: 'mintcat-backup-tasks', 'aria-label': tr('当前任务', 'Current jobs') },
        h('div', { className: 'mintcat-backup-task-heading' },
          h('h3', null, tr('当前任务', 'Current jobs')),
          unavailable || current.some(task => !isTerminalJob(model.views.get(task.jobId)?.snapshot))
            ? button('jobs-refresh', tr('刷新状态', 'Refresh status'), model.poll, 'text') : null),
        checking && !unavailable ? h('p', { role: 'status' }, tr('正在检查任务状态…', 'Checking job status…')) : null,
        connectionFailure ? h(UiErrorNotice, { error: {
          ...connectionFailure,
          title: tr(`暂时无法读取状态（${unavailable} 项备份或导入任务）`, `Status unavailable for ${unavailable} backup or import ${unavailable === 1 ? 'task' : 'tasks'}`),
        } }) : null,
        ...model.tasks.pending.map(request => {
          const operation = backupOperation(request.method, request.params.replaceExisting === true);
          if (model.submitting === request) return h('p', { key: request.key, role: 'status' },
            tr(`正在提交：${operation}…`, `Submitting: ${operation}…`));
          return h(UiErrorNotice, {
            key: request.key, error: model.pendingFailure(request),
            actions: button(`pending:${request.key}`, tr('重新获取任务', 'Reconnect to task'), () => model.resolvePending(request)),
          });
        }),
        ...current.map(taskRow)) : null,
    history.length ? h('details', { className: 'mintcat-backup-history', onToggle: event => setHistoryOpen(event.currentTarget.hasAttribute('open')) },
      h('summary', null, tr(`历史记录（${history.length}）`, `History (${history.length})`),
        gone ? h('span', null, tr(`${gone} 条记录已失效`, `${gone} expired`)) : null),
      historyOpen ? h('div', null,
        row(tr('仅清除本机记录', 'Clear local records only'),
          tr('移除所有已结束和失效的记录，不删除备份文件。', 'Remove all finished and expired records without deleting backup files.'),
          h(Button, { onClick: model.clearCompletedTasks }, tr('清除已结束记录', 'Clear finished records'))),
        ...history.map(taskRow)) : null) : null,

    h('details', {
      id: 'cloud-snapshot-sync', ref: cloudSection, tabIndex: -1, 'aria-label': cloudTitle,
      onFocus: event => { if (event.target === event.currentTarget) event.currentTarget.setAttribute('open', ''); },
      onToggle: event => setCloudOpen(event.currentTarget.hasAttribute('open')),
    },
    h('summary', null, h(Icons.CloudOutlined), cloudTitle,
      !cloudOpen && cloudFailure?.kind === 'cloud-prerequisite' ? h('span', null, cloudFailure.title) : null),
    cloudOpen ? h('div', { className: 'mintcat-backup-stack' },
      h('div', { className: 'mintcat-backup-controls' },
        pathInput('note', tr('云端备份名称（可选）', 'Cloud backup name (optional)')),
        button('upload', tr('立即备份至云端', 'Back up to cloud'), model.upload),
        button('cloud-refresh', tr('刷新', 'Refresh'), model.refresh, 'text')),
      cloudFailure
        ? model.statusFailure?.kind === 'cloud-prerequisite' && cloudFailure.kind === 'cloud-prerequisite' ? null
          : h(UiErrorNotice, { error: cloudFailure, hideAction: cloudFailure.action === 'cloud', actions: solution(cloudFailure) })
        : h(Table<CloudBackupRecord>, {
          columns, dataSource: model.records, rowKey: 'id', size: 'small', loading: model.historyLoading, pagination: false,
          scroll: { x: getUiLanguage() === 'en-US' ? 720 : 620 }, locale: { emptyText: tr('暂无云端备份记录', 'No cloud backups yet') },
        })) : null),
    renaming ? h(Antd.Modal, {
      open: true, centered: true, width: 440, rootClassName: 'mc-confirm-dialog',
      title: commandLabels['backup.cloud.rename'], okText: tr('保存', 'Save'), cancelText: tr('取消', 'Cancel'),
      okButtonProps: { disabled: !canRename }, onOk: saveName, onCancel: () => setRenaming(undefined),
    }, h('div', { className: 'mc-confirm-body' },
      h('p', { className: 'mc-confirm-desc' }, tr('创建时间', 'Created'), ' · ', formatDate(renaming.createdAt)),
      h(Input, { autoFocus: true, value: newName, 'aria-label': tr('新名称', 'New name'), placeholder: tr('输入新名称', 'Enter a new name'),
        onChange: event => setNewName(event.target.value),
        onPressEnter: event => { if (!event.nativeEvent.isComposing) saveName(); },
      }))) : null,

    h('details', { className: 'mintcat-backup-advanced' },
      h('summary', { className: 'mintcat-backup-advanced-label' }, tr('更多恢复选项', 'More recovery options')),
      h('h3', null, tr('手动输入路径', 'Enter paths manually')),
      h('div', { className: 'mintcat-backup-stack' },
        h('div', { className: 'mintcat-backup-controls' },
          pathInput('output', tr('备份导出路径', 'Backup export path')),
          button('export-path', tr('导出到指定路径', 'Export to path'), model.exportArchive)),
        h('div', { className: 'mintcat-backup-controls' },
          pathInput('source', tr('待恢复备份路径', 'Backup path to restore')),
          button('restore-path', tr('恢复备份', 'Restore backup'), model.restoreArchive)),
        h('div', { className: 'mintcat-backup-controls' },
          pathInput('legacySource', tr('旧版数据路径', 'Legacy data path')),
          button('legacy-select', tr('浏览', 'Browse'), () => choose('legacySource', legacyFile, legacyExtensions), undefined, legacyFile),
          button('legacy-path', tr('从指定路径导入', 'Import from path'), model.importLegacy))),
      h('div', { className: 'mintcat-backup-replace' },
        row(replacementLabel,
          tr('将用上方指定的旧版 SQLite 数据库覆盖当前配置、分组和模组记录。请先导出备份、卸载已部署的模组，再核对来源并确认替换。',
            'Use the legacy SQLite path above to overwrite current profiles, groups and mod records. Export a backup and uninstall deployed mods before reviewing and confirming the replacement.'),
          button('legacy-replace', replacementLabel, model.replaceLegacy, 'danger'))),
      h('h3', null, tr('导入配置快照', 'Import configuration snapshot')),
      h('div', { className: 'mintcat-backup-controls' },
        h(Select<string>, {
          value: model.fields.configFormat, 'aria-label': tr('配置导入格式', 'Configuration import format'),
          options: [
            { value: 'backup', label: tr('便携备份（.json）', 'Portable backup (.json)') },
            { value: 'legacy-sqlite', label: tr('旧版存档', 'Legacy archive') },
          ],
          onChange: (value: string) => model.updateField('configFormat', value),
        }),
        pathInput('configSource', tr('配置快照路径', 'Configuration snapshot path')),
        button('config-file', tr('选文件', 'File'), () => choose('configSource', tr('选择配置快照文件', 'Select a configuration snapshot'), legacyConfig ? legacyExtensions : ['json']), undefined, tr('选择配置快照文件', 'Select a configuration snapshot')),
        legacyConfig ? button('config-folder', tr('选目录', 'Folder'), () => choose('configSource', legacyFolder), undefined, legacyFolder) : null,
        button('config-import', tr('导入快照', 'Import snapshot'), model.importConfig)),
      row(tr('维护状态自检与恢复', 'Maintenance check & recovery'),
        tr('检查中断的写入，仅在确认数据安全后清除维护锁。', 'Inspect interrupted writes. Maintenance locks are cleared only when safe.'),
        recover),
      h('details', { onToggle: event => setDiagnosing(event.currentTarget.hasAttribute('open')) },
        h('summary', null, tr('排障：找回未跟踪的任务', 'Troubleshoot: reconnect to an untracked job')),
        diagnosing ? h('div', { className: 'mintcat-backup-controls' },
          h(Input, {
            value: model.existingJob, placeholder: tr('后台任务 ID', 'Background job ID'), 'aria-label': tr('后台任务 ID', 'Background job ID'),
            onChange: (event: { target: { value: string } }) => model.updateExistingJob(event.target.value),
          }),
          button('attach', tr('跟踪任务', 'Track job'), model.attach)) : null)));
}
