import type { ActionRequired, AppError, JobRef, JobSnapshot } from '@mintcat/sdk-ts';
import { getSharedRuntime, mountReactView, openConfirmDialog, presentUiError, tr, UserFacingError } from '@mintcat/sdk-ui';
import type { Disposable, UiContext, UiErrorPresentation } from '@mintcat/sdk-ui';
import { backupOperation, BackupView, formatDate, ImportProfileList, isLegacyCloudDownload, isLegacyImportAction, isLegacyReplacementAction, isTerminalJob, legacyReplacementScope, parseLegacyImportReport } from './view';
import type { BackupModel, PendingRequest, TaskView, TrackedTask } from './view';

export type { BackupModel, TrackedTask, TaskView, PendingRequest, LibraryCountSummary, LegacyImportSummary, PortableRestoreSummary } from './view';
export {
  isLegacyImportAction, isCompletedLegacyImport, parseLegacyImportReport, parsePortableRestoreReport, formatBytes, formatDate,
  ImportPendingBar, ImportResultCard, legacyImportScope, portableRestoreScope,
} from './view';
export interface BackupController {
  model: BackupModel;
  start(): void;
  dispose(): void;
}

type MutationParams = {
  'backup.export': { targetPath: string };
  'backup.restore': { sourcePath: string };
  'backup.recover': Record<string, never>;
  'backup.cloud.upload': { metadata: { createdAt: string; size: number; note?: string } };
  'backup.cloud.download': { backupId: string; targetPath: string };
  'backup.cloud.delete': { backupId: string; confirmed: true };
  'backup.cloud.rename': { backupId: string; note: string };
  'backup.cloud.restore': { backupId: string };
  'library.import-legacy': { sourcePath: string; replaceExisting?: boolean };
  'library.config-import': { sourcePath: string; format: 'backup' | 'legacy-sqlite' };
};
const mutationMethods: Record<keyof MutationParams, true> = {
  'backup.export': true, 'backup.restore': true, 'backup.recover': true,
  'backup.cloud.upload': true, 'backup.cloud.download': true,
  'backup.cloud.delete': true, 'backup.cloud.rename': true, 'backup.cloud.restore': true,
  'library.import-legacy': true, 'library.config-import': true,
};

const libraryNotEmptyMessage = tr(
  '当前模组库已有数据，不会覆盖已有配置。请在空模组库中导入；如要用旧版数据库替换，先导出备份，再打开「更多恢复选项」。',
  'Nothing was overwritten. Import into an empty library. To replace this library with a legacy database, export a backup first, then open More recovery options.',
);
function appError(error: unknown): AppError | undefined {
  if (typeof error === 'object' && error !== null && 'appError' in error) error = error.appError;
  return typeof error === 'object' && error !== null && 'messageKey' in error && typeof error.messageKey === 'string'
    ? error as AppError : undefined;
}

// jobs.not_found is also used by actions.get. Only a lookup of this job can expire it.
function isMissingJob(error: unknown, jobId: string): boolean {
  const failure = appError(error);
  return failure?.messageKey === 'jobs.not_found' && failure.code === 'NOT_FOUND'
    && (failure.jobId === undefined || failure.jobId === jobId)
    && (failure.details?.resource === undefined || failure.details.resource === jobId);
}

function backupFailure(cause: unknown, operation: string): UiErrorPresentation {
  const failure = presentUiError(cause, 'host', { operation });
  if (appError(cause)?.messageKey === 'library.not_empty') {
    return { ...failure, description: libraryNotEmptyMessage };
  }
  return failure;
}

function describeFailure(failure: UiErrorPresentation): string {
  return tr(`${failure.title}：${failure.description}`, `${failure.title}: ${failure.description}`);
}

/** The controller observes durable daemon jobs; disposal never cancels them. */
export function createBackupController(context: UiContext, options?: { legacyPath?: string; skipCloud?: boolean }): BackupController {
  const skipCloud = options?.skipCloud === true;
  let alive = true;
  let subscriptions: Disposable[] | undefined;
  let polling: Disposable | undefined;
  let pollPending = false;
  let refreshGeneration = 0;
  let pageGeneration = 0;
  let revision = 0;
  const autoConfirmJobs = new Set<string>();
  const confirmingActions = new Set<string>();
  const submissionFailures = new WeakMap<PendingRequest, UiErrorPresentation>();
  const listeners = new Set<() => void>();
  const active = (): boolean => alive && !context.signal.aborted;
  const changed = (): void => {
    if (!active()) return;
    ++revision;
    for (const listener of listeners) listener();
  };
  // Keep the state versions and original request keys across view reattachment.
  const saved = context.state('paths', 1, { output: '', source: '', note: '', legacySource: '', configSource: '', configFormat: 'backup' });
  const fields = {
    output: saved.output ?? '', source: saved.source ?? '', note: saved.note ?? '',
    legacySource: saved.legacySource || options?.legacyPath || '', configSource: saved.configSource ?? '',
    configFormat: saved.configFormat === 'legacy-sqlite' ? 'legacy-sqlite' as const : 'backup' as const,
  };
  const tasks = context.state('tasks', 1, {
    jobs: [] as TrackedTask[], pending: [] as PendingRequest[], credentials: {} as Record<string, boolean>,
  });
  const persistTasks = (): void => { if (active()) context.saveState('tasks', 1, tasks); };
  const persistFields = (): void => {
    if (!active()) return;
    context.saveState('paths', 1, fields);
    if (!skipCloud) context.dirty(fields.note.trim().length > 0);
  };
  const setStatus = (failure?: UiErrorPresentation, libraryNotEmpty = false): void => {
    model.statusFailure = failure;
    model.statusLibraryNotEmpty = libraryNotEmpty;
    changed();
  };
  const showError = (cause: unknown, operation: string): void => {
    setStatus(backupFailure(cause, operation), appError(cause)?.messageKey === 'library.not_empty');
  };
  const required = (key: 'output' | 'source' | 'legacySource' | 'configSource'): string => {
    const labels = {
      output: tr('备份导出路径', 'backup export path'),
      source: tr('待恢复备份路径', 'backup path to restore'),
      legacySource: tr('旧版 SQLite 数据库路径', 'legacy SQLite database path'),
      configSource: tr('配置快照路径', 'configuration snapshot path'),
    };
    const value = fields[key].trim();
    if (!value) throw new UserFacingError(tr(`请填写${labels[key]}。`, `Enter the ${labels[key]}.`));
    return value;
  };
  const run = context.guard(async (name: string, action: () => Promise<void>, operation: string) => {
    if (model.busy || !active()) return;
    model.busy = name;
    const generation = pageGeneration;
    setStatus();
    try { await action(); }
    catch (error) {
      if (active() && generation === pageGeneration) showError(error, operation);
    } finally {
      if (active()) { model.busy = ''; changed(); }
    }
  });
  const track = (job: JobRef, method: PendingRequest['method'], targetPath = '', replacement = false, backupId?: string): void => {
    if (!active()) return;
    let task = tasks.jobs.find(task => task.jobId === job.jobId);
    if (!task) {
      task = { jobId: job.jobId, actionId: '', targetPath, method };
      tasks.jobs.push(task);
    } else if (targetPath) {
      task.targetPath = targetPath;
    }
    if (backupId) task.backupId = backupId;
    delete task.gone;
    viewFor(task).current = true;
    if (replacement) task.replaceExisting = true;
    syncPolling();
  };
  const resolve = async (request: PendingRequest): Promise<void> => {
    const generation = pageGeneration;
    const targetPath = request.targetPath || (typeof request.params.sourcePath === 'string' ? request.params.sourcePath : '');
    const replacement = request.method === 'library.import-legacy' && request.params.replaceExisting === true;
    const backupId = typeof request.params.backupId === 'string' ? request.params.backupId : undefined;
    model.submitting = request;
    changed();
    try {
      const job = await context.request<JobRef>(request.method, request.params, request.key);
      if (!active() || generation !== pageGeneration) return;
      track(job, request.method, targetPath, replacement, backupId);
      if (request.method === 'library.import-legacy' || request.method === 'backup.restore'
        || request.method === 'library.config-import' || request.method === 'backup.cloud.restore') {
        autoConfirmJobs.add(job.jobId);
      }
      tasks.pending = tasks.pending.filter(item => item.key !== request.key);
      persistTasks();
    } catch (error) {
      if (!active() || generation !== pageGeneration) return;
      const failure = appError(error);
      // With no definitive response, only an explicit user action may reuse the original key.
      const issue = presentUiError(error, 'host', { operation: backupOperation(request.method, replacement) });
      if (!failure || (!failure.jobId && issue.kind === 'daemon-unavailable')) {
        submissionFailures.set(request, issue);
        return;
      }
      tasks.pending = tasks.pending.filter(item => item.key !== request.key);
      if (failure.jobId) track({ jobId: failure.jobId }, request.method, targetPath, replacement, backupId);
      persistTasks();
      if (!failure.jobId) throw error;
    } finally {
      model.submitting = undefined;
      changed();
    }
  };
  const submit = async <M extends keyof MutationParams>(method: M, params: MutationParams[M], targetPath = ''): Promise<void> => {
    if (!active()) return;
    if (tasks.pending.some(request => request.method === method)) {
      throw new UserFacingError(tr('上次提交的结果仍不确定。请先重新获取原任务，核对结果后再继续。', 'The previous submission is unresolved. Reconnect to that task and check its result before continuing.'));
    }
    const request: PendingRequest = { key: crypto.randomUUID(), method, params, targetPath };
    tasks.pending.push(request); persistTasks();
    await resolve(request);
    await poll();
  };
  const refresh = async (): Promise<void> => {
    if (!active() || skipCloud) return;
    const generation = ++refreshGeneration;
    const page = pageGeneration;
    model.historyLoading = true; model.historyFailure = undefined; changed();
    try {
      const records = await context.query('cloud-history', () => context.request<BackupModel['records']>('backup.cloud.list', {}));
      if (!active() || generation !== refreshGeneration || page !== pageGeneration) return;
      model.records = records;
    } catch (error) {
      if (active() && generation === refreshGeneration && page === pageGeneration) {
        model.records = [];
        model.historyFailure = presentUiError(error, 'host', { operation: tr('读取云端备份列表', 'Load cloud backups') });
      }
    } finally {
      if (active() && generation === refreshGeneration && page === pageGeneration) { model.historyLoading = false; changed(); }
    }
  };
  const checkedAction = async (task: TrackedTask, reviewed: ActionRequired): Promise<ActionRequired | undefined> => {
    const generation = pageGeneration;
    const current = await context.call('actions.get', { actionId: reviewed.actionId });
    if (!active() || generation !== pageGeneration) return;
    if (current.state !== 'pending' || JSON.stringify(current) !== JSON.stringify(reviewed)) {
      await poll(); throw new UserFacingError(tr('导入请求已变更或不再等待确认，请重新检查当前任务。', 'The import request changed or is no longer pending. Review the current job again.'));
    }
    if (current.kind !== 'backup-owner-import' || task.actionId !== current.actionId) throw new UserFacingError(tr('该操作不是刚刚审阅的备份导入，请刷新任务并重新核对。', 'This is not the backup import you just reviewed. Refresh and review the task again.'));
    return current;
  };
  const approve = async (task: TrackedTask, reviewed: ActionRequired, importCredentials: boolean): Promise<void> => {
    const generation = pageGeneration;
    const current = await checkedAction(task, reviewed);
    if (!current || !active() || generation !== pageGeneration) return;
    const legacy = isLegacyImportAction(current);
    const replacement = isLegacyReplacementAction(current);
    await context.call('actions.approve', {
      actionId: current.actionId, expectedRevision: current.revision,
      response: { approved: true, importCredentials: legacy && importCredentials, ...(replacement ? { replaceExisting: true } : {}) },
    }, crypto.randomUUID());
    if (!active() || generation !== pageGeneration) return;
    await poll();
  };
  const reject = async (task: TrackedTask, reviewed: ActionRequired): Promise<void> => {
    const generation = pageGeneration;
    const current = await checkedAction(task, reviewed);
    if (!current || !active() || generation !== pageGeneration) return;
    await context.call('actions.reject', {
      actionId: current.actionId, expectedRevision: current.revision, reason: tr('用户取消导入', 'User canceled import'),
    }, crypto.randomUUID());
    if (!active() || generation !== pageGeneration) return;
    await poll();
  };
  const confirmPending = async (task: TrackedTask, reviewed: ActionRequired): Promise<void> => {
    if (!active() || reviewed.state !== 'pending' || reviewed.kind !== 'backup-owner-import') return;
    if (confirmingActions.has(reviewed.actionId)) return;
    const generation = pageGeneration;
    confirmingActions.add(reviewed.actionId);
    try {
      let action = reviewed;
      if (isLegacyReplacementAction(reviewed) || task.replaceExisting === true) {
        const current = await checkedAction(task, reviewed);
        if (!current || !active() || generation !== pageGeneration) return;
        if (!isLegacyReplacementAction(current)) throw new UserFacingError(tr('该任务没有待确认的模组库替换操作，请刷新任务并重新核对。', 'This job has no pending library replacement. Refresh and review the task again.'));
        action = current;
      }
      const legacy = isLegacyImportAction(action);
      const replacement = isLegacyReplacementAction(action);
      const cloudId = action.target.method === 'backup.cloud.restore' && typeof action.target.backupId === 'string' ? action.target.backupId : undefined;
      const cloudRecord = cloudId ? model.records.find(record => record.id === cloudId) : undefined;
      const { confirmed, checked } = await openConfirmDialog({
        title: replacement ? tr('确认替换当前模组库？', 'Replace the current mod library?')
          : legacy ? tr('确认导入旧版数据', 'Import legacy data?') : tr('确认恢复便携备份', 'Restore portable backup?'),
        description: replacement ? legacyReplacementScope : legacy
          ? tr('将以只读方式读取数据库并导入模组与配置，不会修改原文件或覆盖已有配置。', 'MintCat reads this database in read-only mode to import your mods and profiles. The original file will not be changed, and existing profiles will not be overwritten.')
          : tr('将把该便携备份恢复到当前空模组库。便携备份不包含账号凭据。', 'This portable backup will be restored into the current empty mod library. Portable backups do not contain account credentials.'),
        details: cloudId ? [{ label: tr('云端备份', 'Cloud backup'), value: cloudRecord?.note || cloudId },
          { label: tr('创建时间', 'Created'), value: cloudRecord ? formatDate(cloudRecord.createdAt) : '' }]
          : task.targetPath ? [{ label: legacy ? tr('来源文件', 'Source file') : tr('备份文件', 'Backup file'), value: task.targetPath }] : undefined,
        content: getSharedRuntime().React.createElement(ImportProfileList, { source: action.target }),
        checkbox: legacy ? {
          label: tr('同时导入旧版账号凭据', 'Also import legacy account credentials'),
          hint: tr('默认不导入，之后也可在设置中重新配置。', 'Off by default. You can always set up credentials later in Settings.'),
          defaultChecked: false,
        } : undefined,
        confirmText: replacement ? tr('确认替换', 'Replace') : legacy ? tr('确认导入', 'Import') : tr('确认恢复', 'Restore'),
        cancelText: tr('取消', 'Cancel'),
        danger: replacement,
        signal: context.signal,
      });
      if (!active() || generation !== pageGeneration) return;
      if (confirmed) await approve(task, action, legacy && checked);
      else await reject(task, action);
    } finally {
      confirmingActions.delete(reviewed.actionId);
    }
  };
  const maybePromptAutoConfirm = async (): Promise<void> => {
    if (!active() || autoConfirmJobs.size === 0) return;
    for (const task of tasks.jobs.slice()) {
      if (!autoConfirmJobs.has(task.jobId)) continue;
      const view = model.views.get(task.jobId);
      const state = view?.snapshot?.state;
      if (task.gone || isTerminalJob(view?.snapshot)) {
        autoConfirmJobs.delete(task.jobId);
        continue;
      }
      if (!view?.unavailable && state === 'awaiting-approval' && view?.action?.state === 'pending' && view.action.kind === 'backup-owner-import') {
        autoConfirmJobs.delete(task.jobId);
        try {
          await confirmPending(task, view.action);
        } catch (error) {
          if (active()) showError(error, tr('处理导入确认', 'Review import request'));
        }
      }
    }
  };
  const viewFor = (task: TrackedTask): TaskView => {
    let view = model.views.get(task.jobId);
    if (!view) { view = { afterSeq: 0, error: '' }; model.views.set(task.jobId, view); }
    return view;
  };
  const finished = (task: TrackedTask): boolean => !!task.gone || isTerminalJob(model.views.get(task.jobId)?.snapshot);
  const syncPolling = (): void => {
    if (!subscriptions || !active()) return;
    if (tasks.jobs.some(task => !finished(task))) polling ??= context.interval(poll, 1_000);
    else { polling?.dispose(); polling = undefined; }
  };
  const poll = async (): Promise<void> => {
    if (!active() || pollPending) return;
    pollPending = true;
    const generation = pageGeneration;
    try {
      for (const task of tasks.jobs.slice()) {
        if (finished(task)) continue;
        const view = viewFor(task);
        const previous = view.snapshot;
        let queryingJob = true;
        try {
          let snapshot: JobSnapshot = await context.call('jobs.get', { jobId: task.jobId });
          if (!active() || generation !== pageGeneration) return;
          while (!isTerminalJob(snapshot) && view.afterSeq < snapshot.lastSeq) {
            const page = await context.call('jobs.watch', { jobId: task.jobId, afterSeq: view.afterSeq, limit: 200 });
            if (!active() || generation !== pageGeneration) return;
            snapshot = page.snapshot;
            for (const event of page.events) {
              if (typeof event.details?.actionId === 'string') task.actionId = event.details.actionId;
              if (event.completedUnits !== undefined && event.totalUnits && event.totalUnits >= event.completedUnits) {
                view.progress = Math.round(100 * event.completedUnits / event.totalUnits);
              }
            }
            if (page.nextAfterSeq <= view.afterSeq) break;
            view.afterSeq = page.nextAfterSeq;
          }
          queryingJob = false;
          view.snapshot = snapshot;
          if (!isTerminalJob(snapshot)) view.current = true;
          if (snapshot.state === 'awaiting-approval' && task.actionId) {
            const action = await context.call('actions.get', { actionId: task.actionId });
            if (!active() || generation !== pageGeneration) return;
            view.action = action;
            if (isLegacyReplacementAction(action)) task.replaceExisting = true;
          } else {
            view.action = undefined;
          }
          view.unavailable = false;
          const refused = snapshot.error?.messageKey === 'library.not_empty';
          const cause = snapshot.error ?? (snapshot.state === 'recovery-required'
            ? { code: 'RECOVERY_REQUIRED', messageKey: 'backup.recovery_required' }
            : snapshot.state === 'failed' ? new UserFacingError(tr('后台没有返回具体原因。请检查后台连接，并核对备份文件和任务结果后再继续。', 'The service did not report a cause. Check the connection, backup file and task outcome before continuing.'), undefined, 'diagnostics') : undefined);
          view.failure = cause ? backupFailure(cause, backupOperation(snapshot.command, task.replaceExisting)) : undefined;
          view.error = view.failure ? describeFailure(view.failure) : '';
          if (skipCloud && view.current && refused) setStatus(view.failure, true);
          if (view.current && !skipCloud && snapshot.state === 'succeeded') {
            const { command, result } = snapshot;
            if (command === 'backup.cloud.upload' && result && typeof result === 'object' && 'note' in result
              && fields.note.trim() === result.note) model.updateField('note', '');
            if (command === 'backup.cloud.upload' || command === 'backup.cloud.delete' || command === 'backup.cloud.rename'
              || (parseLegacyImportReport(snapshot)?.importedCredentials ?? 0) > 0) {
              context.invalidate('cloud-history');
              void refresh();
            }
          }
          if (snapshot.state === 'awaiting-approval' && previous?.lastSeq !== snapshot.lastSeq) persistTasks();
          changed();
        } catch (error) {
          if (!active() || generation !== pageGeneration) return;
          view.action = undefined;
          if (queryingJob && isMissingJob(error, task.jobId)) {
            task.gone = true;
            view.snapshot = undefined;
            view.unavailable = false;
            view.error = '';
            view.failure = undefined;
            persistTasks();
          } else {
            view.unavailable = true;
            const failure = presentUiError(error, 'host', {
              operation: queryingJob ? tr('查询备份与导入任务', 'Check backup and import tasks') : tr('读取导入确认请求', 'Load import approval'),
            });
            view.failure = ['job-not-found', 'generic', 'daemon-unavailable', 'source-network'].includes(failure.kind)
              ? { ...failure, title: queryingJob
                  ? tr('暂时无法读取状态：备份或导入任务', 'Backup or import task status unavailable')
                  : tr('暂时无法读取状态：导入确认请求', 'Import approval status unavailable'),
                description: tr('请检查后台连接并刷新任务状态。记录已保留，确认结果前不要重新提交。', 'Check the connection and refresh task status. The record is kept. Do not resubmit until you know the outcome.'),
                action: 'diagnostics', actionLabel: tr('检查后台连接', 'Check service connection') }
              : failure;
            view.error = describeFailure(view.failure);
          }
          changed();
        }
      }
    } finally { pollPending = false; syncPolling(); }
    await maybePromptAutoConfirm();
  };
  const model: BackupModel = {
    fields, tasks, records: [], views: new Map(), busy: '', statusLibraryNotEmpty: false,
    historyLoading: false, existingJob: '',
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getRevision: () => revision,
    updateField: (key, value) => { if (active()) { Object.assign(fields, { [key]: value }); persistFields(); changed(); } },
    updateExistingJob: value => { if (active()) { model.existingJob = value; changed(); } },
    confirmPending,
    perform: run,
    clearStatus: () => { if (active()) setStatus(); },
    pendingFailure: request => {
      const operation = backupOperation(request.method, request.params.replaceExisting === true);
      return {
        kind: 'generic', retryable: false,
        title: tr(`${operation}：尚未取得提交结果`, `${operation}: submission outcome unknown`),
        description: tr('请先检查连接，再重新获取原任务。会沿用上次请求，请勿另行提交。', 'Check the connection, then reconnect using the original request. Do not start a new task.'),
        action: 'diagnostics', actionLabel: tr('检查后台连接', 'Check service connection'),
        diagnostics: submissionFailures.get(request)?.diagnostics ?? [],
      };
    },
    exportArchive: () => { const targetPath = required('output'); return submit('backup.export', { targetPath }, targetPath); },
    restoreArchive: () => { const sourcePath = required('source'); return submit('backup.restore', { sourcePath }, sourcePath); },
    importLegacy: () => { const sourcePath = required('legacySource'); return submit('library.import-legacy', { sourcePath }, sourcePath); },
    replaceLegacy: () => { const sourcePath = required('legacySource'); return submit('library.import-legacy', { sourcePath, replaceExisting: true }, sourcePath); },
    importConfig: () => {
      const sourcePath = required('configSource');
      return submit('library.config-import', { sourcePath, format: fields.configFormat }, sourcePath);
    },
    upload: () => submit('backup.cloud.upload', { metadata: { createdAt: new Date().toISOString(), size: 0, ...(fields.note.trim() ? { note: fields.note.trim() } : {}) } }),
    refresh: async () => { if (!skipCloud) { context.invalidate('cloud-history'); await refresh(); } },
    download: backupId => { const targetPath = required('output'); return submit('backup.cloud.download', { backupId, targetPath }, targetPath); },
    restoreCloud: backupId => submit('backup.cloud.restore', { backupId }),
    renameCloud: (backupId, note) => submit('backup.cloud.rename', { backupId, note: note.trim() }),
    deleteCloud: async record => {
      const generation = pageGeneration;
      const { confirmed } = await openConfirmDialog({
        title: tr('删除云端备份？', 'Delete cloud backup?'),
        description: tr('删除后无法恢复。已下载的文件和本机模组库不会受到影响。', 'This cannot be undone. Downloaded files and your local mod library will not be affected.'),
        details: [
          { label: tr('名称', 'Name'), value: record.note || tr('未命名备份', 'Untitled backup') },
          { label: tr('创建时间', 'Created'), value: formatDate(record.createdAt) },
          { label: tr('备份编号', 'Backup ID'), value: record.id },
        ],
        danger: true, confirmText: tr('永久删除', 'Delete permanently'), signal: context.signal,
      });
      if (confirmed && active() && generation === pageGeneration) {
        await submit('backup.cloud.delete', { backupId: record.id, confirmed: true });
      }
    },
    recover: () => submit('backup.recover', {}),
    resolvePending: async request => {
      if (!tasks.pending.includes(request)) return;
      await resolve(request);
      await poll();
    },
    reject,
    restoreDownload: task => isLegacyCloudDownload(model.views.get(task.jobId)?.snapshot)
      ? submit('library.import-legacy', { sourcePath: task.targetPath }, task.targetPath)
      : submit('backup.restore', { sourcePath: task.targetPath }, task.targetPath),
    poll,
    attach: async () => {
      const generation = pageGeneration;
      const jobId = model.existingJob.trim(); if (!jobId) throw new UserFacingError(tr('请填写后台任务编号。', 'Enter a background job ID.'));
      const snapshot = await context.call('jobs.get', { jobId });
      if (!active() || generation !== pageGeneration) return;
      if (!Object.prototype.hasOwnProperty.call(mutationMethods, snapshot.command)) throw new UserFacingError(tr('该任务不是备份或模组库导入任务，请核对任务编号。', 'This is not a backup or mod library import task. Check the task number.'));
      track(snapshot, snapshot.command as PendingRequest['method']);
      persistTasks(); changed();
      await poll();
    },
    removeJob: jobId => {
      if (!active() || !tasks.jobs.some(task => task.jobId === jobId && finished(task))) return;
      tasks.jobs = tasks.jobs.filter(task => task.jobId !== jobId);
      model.views.delete(jobId);
      persistTasks();
      changed();
    },
    clearCompletedTasks: () => {
      if (!active()) return;
      tasks.jobs = tasks.jobs.filter(task => {
        if (!finished(task)) return true;
        model.views.delete(task.jobId);
        return false;
      });
      persistTasks();
      changed();
    },
  };
  return {
    model,
    start() {
      if (!active() || subscriptions) return;
      persistFields();
      if (!skipCloud) context.invalidate('cloud-history');
      subscriptions = [context.onInventoryChanged(async () => {
        if (!active()) return;
        ++pageGeneration;
        if (!skipCloud) context.invalidate('cloud-history');
        await Promise.all([refresh(), poll()]);
      })];
      syncPolling();
      context.guard(async () => { await Promise.all([refresh(), poll()]); })();
    },
    dispose() {
      if (!alive) return;
      if (subscriptions) {
        persistTasks();
        polling?.dispose();
        for (const subscription of subscriptions) subscription.dispose();
        if (!skipCloud) context.dirty(false);
      }
      alive = false; ++pageGeneration; ++refreshGeneration;
      autoConfirmJobs.clear(); confirmingActions.clear();
      listeners.clear();
    },
  };
}

export async function mountBackupPage(root: HTMLElement, context: UiContext): Promise<Disposable> {
  const controller = createBackupController(context);
  const { React } = getSharedRuntime();
  const mounted = mountReactView(root, React.createElement(BackupView, { model: controller.model }));
  controller.start();
  return { dispose() { controller.dispose(); mounted.dispose(); } };
}
