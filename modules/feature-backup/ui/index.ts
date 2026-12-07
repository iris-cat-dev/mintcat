import type { ActionRequired, JobRef, JobSnapshot } from '@mintcat/sdk-ts';
import { getSharedRuntime, mountReactView, openConfirmDialog, presentUiError, tr } from '@mintcat/sdk-ui';
import type { Disposable, UiContext } from '@mintcat/sdk-ui';
import { BackupView, ImportProfileList, isLegacyImportAction, isLegacyReplacementAction, isTerminalJob, legacyReplacementScope, parseLegacyImportReport } from './view';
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
  'library.import-legacy': { sourcePath: string; replaceExisting?: boolean };
  'library.config-import': { sourcePath: string; format: 'backup' | 'legacy-sqlite' };
};
const mutationMethods: Record<keyof MutationParams, true> = {
  'backup.export': true, 'backup.restore': true, 'backup.recover': true,
  'backup.cloud.upload': true, 'backup.cloud.download': true,
  'library.import-legacy': true, 'library.config-import': true,
};

class ValidationError extends Error {}

const libraryNotEmptyMessage = tr(
  '当前模组库不符合导入条件：不会覆盖已有配置或其他库数据。请在独立的空模组库中重试。如果来源是便携备份（.json），请使用「恢复备份」，该流程同样要求目标模组库为空。',
  'Import cannot overwrite existing profiles or other library data. Try again in a separate, empty mod library. For a portable backup (.json), use Restore backup, which also requires an empty library.',
);
function isLibraryNotEmpty(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('appError' in error) error = error.appError;
  return typeof error === 'object' && error !== null && 'messageKey' in error && error.messageKey === 'library.not_empty';
}

/** The controller observes durable daemon jobs; disposal never cancels them. */
export function createBackupController(context: UiContext, options?: { legacyPath?: string; skipCloud?: boolean }): BackupController {
  const skipCloud = options?.skipCloud === true;
  let alive = true;
  let subscriptions: Disposable[] | undefined;
  let pollPending = false;
  let refreshGeneration = 0;
  let pageGeneration = 0;
  let revision = 0;
  const autoConfirmJobs = new Set<string>();
  const confirmingActions = new Set<string>();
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
  const describeError = (error: unknown): string => {
    if (isLibraryNotEmpty(error)) return libraryNotEmptyMessage;
    if (error instanceof ValidationError) return error.message;
    const failure = presentUiError(error);
    return tr(`${failure.title}：${failure.description}`, `${failure.title}: ${failure.description}`);
  };
  const setStatus = (status: string, error = false, libraryNotEmpty = false): void => {
    model.status = status;
    model.statusError = error;
    model.statusLibraryNotEmpty = libraryNotEmpty;
    changed();
  };
  const showError = (error: unknown): void => {
    setStatus(describeError(error), true, isLibraryNotEmpty(error));
  };
  const required = (key: 'output' | 'source' | 'legacySource' | 'configSource'): string => {
    const labels = {
      output: tr('备份导出路径', 'backup export path'),
      source: tr('待恢复备份路径', 'backup path to restore'),
      legacySource: tr('旧版 SQLite 数据库路径', 'legacy SQLite database path'),
      configSource: tr('配置快照路径', 'configuration snapshot path'),
    };
    const value = fields[key].trim();
    if (!value) throw new ValidationError(tr(`请填写${labels[key]}。`, `Enter the ${labels[key]}.`));
    return value;
  };
  const run = context.guard(async (name: string, action: () => Promise<void>) => {
    if (model.busy || !active()) return;
    model.busy = name;
    const generation = pageGeneration;
    setStatus('');
    try { await action(); }
    catch (error) {
      if (active() && generation === pageGeneration) showError(error);
    } finally {
      if (active()) { model.busy = ''; changed(); }
    }
  });
  const track = (job: JobRef, targetPath = '', replacement = false): void => {
    if (!active()) return;
    let task = tasks.jobs.find(task => task.jobId === job.jobId);
    if (!task) {
      task = { jobId: job.jobId, actionId: '', targetPath };
      tasks.jobs.push(task);
    } else if (targetPath) {
      task.targetPath = targetPath;
    }
    if (replacement) task.replaceExisting = true;
    persistTasks(); changed();
  };
  const resolve = async (request: PendingRequest): Promise<JobRef | undefined> => {
    const generation = pageGeneration;
    const targetPath = request.targetPath || (typeof request.params.sourcePath === 'string' ? request.params.sourcePath : '');
    const replacement = request.method === 'library.import-legacy' && request.params.replaceExisting === true;
    try {
      const job = await context.request<JobRef>(request.method, request.params, request.key);
      if (!active() || generation !== pageGeneration) return undefined;
      track(job, targetPath, replacement);
      tasks.pending = tasks.pending.filter(item => item.key !== request.key);
      persistTasks();
      setStatus(tr(`已创建后台任务（${job.jobId}）。`, `Background job created (${job.jobId}).`));
      return job;
    } catch (error) {
      if (!active() || generation !== pageGeneration) return undefined;
      if (typeof error === 'object' && error !== null && 'appError' in error) {
        const appError = error.appError as { jobId?: string };
        if (appError?.jobId) track({ jobId: appError.jobId }, targetPath, replacement);
        tasks.pending = tasks.pending.filter(item => item.key !== request.key);
        persistTasks(); changed();
      }
      // An ambiguous transport failure must retain its original idempotency key.
      throw error;
    }
  };
  const submit = async <M extends keyof MutationParams>(method: M, params: MutationParams[M], targetPath = ''): Promise<void> => {
    if (!active()) return;
    const request: PendingRequest = { key: crypto.randomUUID(), method, params, targetPath };
    tasks.pending.push(request); persistTasks(); changed();
    const job = await resolve(request);
    if (job && (method === 'library.import-legacy' || method === 'backup.restore' || method === 'library.config-import')) {
      autoConfirmJobs.add(job.jobId);
    }
    await poll();
  };
  const refresh = async (): Promise<void> => {
    if (!active() || skipCloud) return;
    const generation = ++refreshGeneration;
    const page = pageGeneration;
    model.historyLoading = true; model.historyError = ''; model.cloudUnconfigured = false; changed();
    try {
      const records = await context.query('cloud-history', () => context.request<BackupModel['records']>('backup.cloud.list', {}));
      if (!active() || generation !== refreshGeneration || page !== pageGeneration) return;
      model.records = records;
    } catch (error) {
      if (active() && generation === refreshGeneration && page === pageGeneration) {
        model.records = []; model.historyError = describeError(error);
        model.cloudUnconfigured = presentUiError(error).kind === 'cloud-prerequisite';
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
      await poll(); throw new ValidationError(tr('导入请求已变更或不再等待确认，请重新检查当前任务。', 'The import request changed or is no longer pending. Review the current job again.'));
    }
    if (current.kind !== 'backup-owner-import' || task.actionId !== current.actionId) throw new ValidationError(tr('该操作不是刚刚审阅的备份导入。', 'This is not the backup import you just reviewed.'));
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
    setStatus(replacement ? tr('已确认替换，正在写入模组库…', 'Replacement confirmed. Writing to the mod library…')
      : tr('已确认导入，正在写入新模组库…', 'Import confirmed. Writing to the mod library…'));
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
    setStatus(tr('已取消导入。', 'Import canceled.'));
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
        if (!isLegacyReplacementAction(current)) throw new ValidationError(tr('该任务没有待确认的模组库替换操作。', 'This job does not have a pending mod library replacement.'));
        action = current;
      }
      const legacy = isLegacyImportAction(action);
      const replacement = isLegacyReplacementAction(action);
      const { confirmed, checked } = await openConfirmDialog({
        title: replacement ? tr('确认替换当前模组库？', 'Replace the current mod library?')
          : legacy ? tr('确认导入旧版数据', 'Import legacy data?') : tr('确认恢复便携备份', 'Restore portable backup?'),
        description: replacement ? legacyReplacementScope : legacy
          ? tr('将以只读方式读取数据库并导入模组与配置，不会修改原文件或覆盖已有配置。', 'MintCat reads this database in read-only mode to import your mods and profiles. The original file will not be changed, and existing profiles will not be overwritten.')
          : tr('将把该便携备份恢复到当前空模组库。便携备份不包含账号凭据。', 'This portable backup will be restored into the current empty mod library. Portable backups do not contain account credentials.'),
        details: task.targetPath ? [{ label: legacy ? tr('来源文件', 'Source file') : tr('备份文件', 'Backup file'), value: task.targetPath }] : undefined,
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
      if (state && isTerminalJob(view?.snapshot)) {
        autoConfirmJobs.delete(task.jobId);
        continue;
      }
      if (state === 'awaiting-approval' && view?.action?.state === 'pending' && view.action.kind === 'backup-owner-import') {
        autoConfirmJobs.delete(task.jobId);
        try {
          await confirmPending(task, view.action);
        } catch (error) {
          if (active()) showError(error);
        }
      }
    }
  };
  const viewFor = (task: TrackedTask): TaskView => {
    let view = model.views.get(task.jobId);
    if (!view) { view = { afterSeq: 0, events: [], error: '' }; model.views.set(task.jobId, view); }
    return view;
  };
  const poll = async (): Promise<void> => {
    if (!active() || pollPending) return;
    pollPending = true;
    const generation = pageGeneration;
    try {
      const jobs = tasks.jobs;
      job: for (const task of jobs.slice()) {
        if (jobs !== tasks.jobs && !tasks.jobs.includes(task)) continue;
        const view = viewFor(task);
        try {
          let afterSeq = view.afterSeq;
          let snapshot: JobSnapshot = await context.call('jobs.get', { jobId: task.jobId });
          if (!active() || generation !== pageGeneration) return;
          if (model.views.get(task.jobId) !== view) continue;
          const events: TaskView['events'] = [];
          for (;;) {
            const result = await context.call('jobs.watch', { jobId: task.jobId, afterSeq, limit: 200 });
            if (!active() || generation !== pageGeneration) return;
            if (model.views.get(task.jobId) !== view) continue job;
            snapshot = result.snapshot; events.push(...result.events);
            for (const event of result.events) if (typeof event.details?.actionId === 'string') task.actionId = event.details.actionId;
            if (result.nextAfterSeq >= snapshot.lastSeq || result.nextAfterSeq <= afterSeq) { afterSeq = result.nextAfterSeq; break; }
            afterSeq = result.nextAfterSeq;
          }
          const previous = view.snapshot;
          const refused = isLibraryNotEmpty(snapshot.error);
          view.afterSeq = afterSeq; view.snapshot = snapshot; view.events.push(...events);
          view.error = snapshot.error ? describeError(snapshot.error) : '';
          if (refused && !isLibraryNotEmpty(previous?.error)) {
            model.expandedJobs.add(task.jobId);
            showError(snapshot.error);
          }
          if (snapshot.state === 'awaiting-approval' && task.actionId) {
            const action = await context.call('actions.get', { actionId: task.actionId });
            if (!active() || generation !== pageGeneration) return;
            view.action = action;
            if (isLegacyReplacementAction(action)) task.replaceExisting = true;
            if (previous?.state !== snapshot.state) model.expandedJobs.add(task.jobId);
          } else {
            view.action = undefined;
          }
          if (!skipCloud && snapshot.state === 'succeeded' && previous?.state !== 'succeeded' && snapshot.command === 'backup.cloud.upload') {
            context.invalidate('cloud-history'); await refresh();
            if (!active() || generation !== pageGeneration) return;
          } else if (!skipCloud && previous?.state !== 'succeeded' && (parseLegacyImportReport(snapshot)?.importedCredentials ?? 0) > 0) {
            context.invalidate('cloud-history');
            void refresh();
          }
          persistTasks(); changed();
        } catch (error) {
          if (active() && generation === pageGeneration && model.views.get(task.jobId) === view) {
            view.error = describeError(error);
            if (isLibraryNotEmpty(error)) showError(error); else changed();
          }
        }
      }
    } finally { pollPending = false; }
    await maybePromptAutoConfirm();
  };
  const model: BackupModel = {
    fields, tasks, records: [], views: new Map(), expandedJobs: new Set(), busy: '', status: '', statusError: false, statusLibraryNotEmpty: false,
    historyLoading: false, historyError: '', cloudUnconfigured: false, existingJob: '',
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getRevision: () => revision,
    updateField: (key, value) => { if (active()) { Object.assign(fields, { [key]: value }); persistFields(); changed(); } },
    updateExistingJob: value => { if (active()) { model.existingJob = value; changed(); } },
    expandJobs: keys => { if (active()) { model.expandedJobs = new Set(keys); changed(); } },
    confirmPending,
    perform: run,
    clearStatus: () => { if (active()) setStatus(''); },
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
    recover: () => submit('backup.recover', {}),
    resolvePending: async request => {
      const job = await resolve(request);
      if (job && (request.method === 'library.import-legacy' || request.method === 'backup.restore' || request.method === 'library.config-import')) {
        autoConfirmJobs.add(job.jobId);
      }
      await poll();
    },
    reject,
    restoreDownload: task => submit('backup.restore', { sourcePath: task.targetPath }, task.targetPath),
    poll,
    attach: async () => {
      const generation = pageGeneration;
      const jobId = model.existingJob.trim(); if (!jobId) throw new ValidationError(tr('请填写后台任务 ID。', 'Enter a background job ID.'));
      const snapshot = await context.call('jobs.get', { jobId });
      if (!active() || generation !== pageGeneration) return;
      if (!Object.prototype.hasOwnProperty.call(mutationMethods, snapshot.command)) throw new ValidationError(tr('该任务不是备份或模组库导入任务。', 'This is not a backup or mod library import job.'));
      track({ jobId: snapshot.jobId }); await poll();
    },
    removeJob: jobId => {
      if (!active() || !isTerminalJob(model.views.get(jobId)?.snapshot)) return;
      tasks.jobs = tasks.jobs.filter(task => task.jobId !== jobId);
      model.views.delete(jobId);
      model.expandedJobs.delete(jobId);
      persistTasks();
      changed();
    },
    clearCompletedTasks: () => {
      if (!active()) return;
      tasks.jobs = tasks.jobs.filter(task => {
        if (!isTerminalJob(model.views.get(task.jobId)?.snapshot)) return true;
        model.views.delete(task.jobId);
        model.expandedJobs.delete(task.jobId);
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
      subscriptions = [context.interval(poll, 1_000), context.onInventoryChanged(async () => {
        if (!active()) return;
        ++pageGeneration;
        if (!skipCloud) context.invalidate('cloud-history');
        await Promise.all([refresh(), poll()]);
      })];
      context.guard(async () => { await Promise.all([refresh(), poll()]); })();
    },
    dispose() {
      if (!alive) return;
      if (subscriptions) {
        persistTasks();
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
