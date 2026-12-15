import { getSharedRuntime, mountReactView, openConfirmDialog, safeDiagnosticText, tr } from '@mintcat/sdk-ui';
import type { Disposable, UiContext, UiErrorPresentation } from '@mintcat/sdk-ui';
import type { ActionRequired, JobEvent, JobRef } from '@mintcat/sdk-ts';
import { commandLabels, operationLabels, proxyIssue, ProxyView } from './view';
import type { ProxyModel, ProxyOperation } from './view';

type PrivilegeOperation = { operation: 'create-credentials' | 'install-certificate' | 'remove-certificate' | 'apply-hosts' | 'cleanup-hosts' } | { operation: 'authorize-listen-port'; port: number };
class ValidationError extends Error {}

export async function mountProxyPage(root: HTMLElement, context: UiContext): Promise<Disposable> {
  let disposed = false;
  let polling = false;
  let busy = false;
  const active = (): boolean => !disposed && !context.signal.aborted;
  const jobs = context.state('jobs', 1, [] as string[]);
  let model: ProxyModel = {
    status: null, loading: true, busy: null, result: '', tasks: [],
    digest: context.state('digest', 1, ''), port: context.state('port', 1, 443),
    offline: context.state('offline', 1, false), existing: '',
  };
  const listeners = new Set<(value: ProxyModel) => void>();
  const update = (value: Partial<ProxyModel>): void => {
    if (!active()) return;
    model = { ...model, ...value };
    for (const listener of listeners) listener(model);
  };
  const save = (): void => {
    context.saveState('digest', 1, model.digest.trim());
    context.saveState('port', 1, model.port);
    context.saveState('offline', 1, model.offline);
  };
  const track = (job: JobRef): void => {
    const latest = context.state('jobs', 1, [] as string[]);
    if (!latest.includes(job.jobId)) { latest.push(job.jobId); context.saveState('jobs', 1, latest); }
    if (active() && !jobs.includes(job.jobId)) jobs.push(job.jobId);
  };
  const submit = async (method: string, params: Record<string, unknown>): Promise<JobRef> => {
    const job = await context.request<JobRef>(method, params, crypto.randomUUID());
    track(job);
    return job;
  };
  const privileged = (operation: PrivilegeOperation): Promise<JobRef> => submit('proxy.privilege', { digest: model.digest.trim(), operation });
  const refresh = async (): Promise<void> => {
    if (polling || !active()) return;
    polling = true;
    try {
      const status = await context.request<NonNullable<ProxyModel['status']>>('proxy.status', {});
      if (!active()) return;
      const tasks: ProxyModel['tasks'] = [];
      let pollError: UiErrorPresentation | undefined;
      for (const jobId of jobs.slice()) {
        if (!active()) return;
        try {
          let afterSeq = 0;
          let actionId = '';
          let page = await context.call('jobs.watch', { jobId, afterSeq, limit: 200 });
          const events: JobEvent[] = [];
          for (;;) {
            if (!active()) return;
            events.push(...page.events);
            if (events.length > 200) events.splice(0, events.length - 200);
            for (const event of page.events) if (typeof event.details?.actionId === 'string') actionId = event.details.actionId;
            if (page.nextAfterSeq >= page.snapshot.lastSeq || page.nextAfterSeq <= afterSeq) break;
            afterSeq = page.nextAfterSeq;
            page = await context.call('jobs.watch', { jobId, afterSeq, limit: 200 });
          }
          const reviewed = actionId ? await context.call('actions.get', { actionId }) : undefined;
          if (!active()) return;
          const { snapshot } = page;
          const label = reviewed ? proxyActionLabel(reviewed) : commandLabels[snapshot.command] ?? tr('执行代理任务', 'Run proxy job');
          const failure = snapshot.state === 'recovery-required'
            ? proxyIssue({ code: 'RECOVERY_REQUIRED' }, label)
            : snapshot.state === 'failed' ? proxyIssue(snapshot.error, label) : undefined;
          tasks.push({ snapshot, reviewed, events, failure });
        } catch (error) {
          pollError ??= proxyIssue(error, tr('读取代理任务', 'Load proxy job'));
        }
      }
      update({ status, tasks, pollError });
    } catch (error) {
      if (active()) update({ status: null, pollError: proxyIssue(error, operationLabels.refresh) });
    } finally {
      polling = false;
      update({ loading: false });
    }
  };
  const run = async (key: string, label: string, operation: () => Promise<unknown>): Promise<void> => {
    if (busy || !active()) return;
    busy = true;
    update({ busy: key, error: undefined, result: '' });
    try {
      save();
      const value = await operation();
      if (active() && key !== 'refresh') {
        if (value && typeof value === 'object' && 'jobId' in value && typeof value.jobId === 'string') {
          update({ result: JSON.stringify({ jobId: safeDiagnosticText(value.jobId) }, null, 2) });
        }
        await refresh();
      }
    } catch (error) {
      if (active()) {
        const issue = proxyIssue(error, label);
        if (error instanceof ValidationError) issue.description = error.message;
        update({ error: issue });
      }
    } finally {
      busy = false;
      update({ busy: null });
    }
  };
  const proxyActionLabel = (action: ActionRequired): string => {
    const rawOp = action.target?.operation;
    const op = typeof rawOp === 'object' && rawOp !== null && 'operation' in rawOp && typeof rawOp.operation === 'string'
      ? rawOp.operation : '';
    return ({
      'create-credentials': operationLabels.credentials,
      'install-certificate': operationLabels.installCertificate,
      'remove-certificate': operationLabels.removeCertificate,
      'apply-hosts': operationLabels.applyHosts,
      'cleanup-hosts': operationLabels.cleanupHosts,
      'authorize-listen-port': operationLabels.authorizePort,
    }[op] ?? tr('执行代理系统操作', 'Run proxy system operation'));
  };
  const approve = async (reviewed: ActionRequired, jobId: string): Promise<unknown> => {
    const current = await context.call('actions.get', { actionId: reviewed.actionId });
    if (!active()) return;
    if (current.state !== 'pending' || current.kind !== 'proxy-system-operation' || current.operationId !== `proxy:${jobId}` || JSON.stringify(current) !== JSON.stringify(reviewed)) throw new ValidationError(tr('代理操作内容已变化，请刷新后重试。', 'The proxy operation details changed. Refresh and try again.'));
    const operation = current.target?.operation;
    const port = typeof operation === 'object' && operation !== null && 'port' in operation && typeof operation.port === 'number'
      ? operation.port : undefined;
    const label = proxyActionLabel(current);
    const { confirmed } = await openConfirmDialog({
      title: tr('确认代理系统操作', 'Confirm proxy system operation?'),
      description: tr(`确认执行「${label}」？系统可能会弹出原生权限提示。`, `Proceed with “${label}”? Your operating system may prompt for permission.`),
      details: [
        { label: tr('模块', 'Module'), value: typeof current.target?.moduleId === 'string' ? current.target.moduleId : '' },
        { label: tr('签名制品摘要', 'Signed artifact digest'), value: typeof current.target?.digest === 'string' ? current.target.digest : '' },
        ...(port === undefined ? [] : [{ label: tr('监听端口', 'Listen port'), value: String(port) }]),
      ],
      confirmText: tr('确认执行', 'Confirm'),
      cancelText: tr('取消', 'Cancel'),
      signal: context.signal,
    });
    if (!active()) return;
    if (!confirmed) {
      const job = await context.call('actions.reject', { actionId: current.actionId, expectedRevision: current.revision, reason: tr('用户取消操作', 'User canceled operation') }, crypto.randomUUID());
      track(job);
      return job;
    }
    const job = await context.call('actions.approve', { actionId: current.actionId, expectedRevision: current.revision, response: { approved: true } }, crypto.randomUUID());
    track(job);
    return job;
  };
  const operations: Record<ProxyOperation, () => Promise<unknown>> = {
    start: () => submit('proxy.start', { digest: model.digest.trim(), options: { port: model.port, offline: model.offline, bind: '127.0.0.1' } }),
    stop: () => submit('proxy.stop', {}),
    credentials: () => privileged({ operation: 'create-credentials' }),
    installCertificate: () => privileged({ operation: 'install-certificate' }),
    removeCertificate: () => privileged({ operation: 'remove-certificate' }),
    cleanupHosts: () => privileged({ operation: 'cleanup-hosts' }),
    applyHosts: () => privileged({ operation: 'apply-hosts' }),
    authorizePort: () => privileged({ operation: 'authorize-listen-port', port: model.port }),
    attach: async () => {
      const jobId = model.existing.trim();
      if (!jobId) throw new ValidationError(tr('请输入后台代理任务 ID。', 'Enter a background proxy job ID.'));
      const snapshot = await context.call('jobs.get', { jobId });
      if (!active()) return;
      if (!snapshot.command.startsWith('proxy.')) throw new ValidationError(tr('此任务不是代理操作。', 'This is not a proxy job.'));
      track(snapshot);
      return snapshot;
    },
    refresh,
  };
  if (!active()) return { dispose() {} };
  const { React } = getSharedRuntime();
  const view = mountReactView(root, React.createElement(ProxyView, {
    initial: model,
    subscribe(listener: (value: ProxyModel) => void) {
      listeners.add(listener);
      if (active()) listener(model);
      return () => { listeners.delete(listener); };
    },
    change(value: Partial<Pick<ProxyModel, 'digest' | 'port' | 'offline' | 'existing'>>) { update({ ...value, error: undefined }); if (active()) save(); },
    operate: context.guard((operation: ProxyOperation) => run(operation, operationLabels[operation], operations[operation])),
    approve: context.guard((reviewed: ActionRequired, jobId: string) => run(`approve:${jobId}`,
      tr(`提交决定：${proxyActionLabel(reviewed)}`, `Submit decision: ${proxyActionLabel(reviewed)}`), () => approve(reviewed, jobId))),
  }));
  const timer = context.interval(refresh, 2000);
  const disposable = { dispose() {
    if (disposed) return;
    disposed = true;
    context.signal.removeEventListener('abort', disposable.dispose);
    timer.dispose();
    listeners.clear();
    view.dispose();
  } };
  context.signal.addEventListener('abort', disposable.dispose, { once: true });
  if (context.signal.aborted) disposable.dispose(); else void refresh();
  return disposable;
}
