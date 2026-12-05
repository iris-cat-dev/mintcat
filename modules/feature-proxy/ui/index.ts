import { getSharedRuntime, mountReactView, openConfirmDialog, tr } from '@mintcat/sdk-ui';
import type { Disposable, UiContext } from '@mintcat/sdk-ui';
import type { ActionRequired, JobEvent, JobRef } from '@mintcat/sdk-ts';
import { ProxyView } from './view';
import type { ProxyModel, ProxyOperation } from './view';

type PrivilegeOperation = { operation: 'create-credentials' | 'install-certificate' | 'remove-certificate' | 'apply-hosts' | 'cleanup-hosts' } | { operation: 'authorize-listen-port'; port: number };

export async function mountProxyPage(root: HTMLElement, context: UiContext): Promise<Disposable> {
  let disposed = false;
  let polling = false;
  let busy = false;
  const active = (): boolean => !disposed && !context.signal.aborted;
  const jobs = context.state('jobs', 1, [] as string[]);
  let model: ProxyModel = {
    status: null, loading: true, busy: null, error: '', result: '', tasks: [],
    digest: context.state('digest', 1, ''), port: context.state('port', 1, 443),
    offline: context.state('offline', 1, false), existing: '',
  };
  const listeners = new Set<(value: ProxyModel) => void>();
  const update = (value: Partial<ProxyModel>): void => {
    if (!active()) return;
    model = { ...model, ...value };
    for (const listener of listeners) listener(model);
  };
  const errorText = (error: unknown): string => {
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error);
    return tr(`操作失败：${message}。若提示权限不足，请检查系统权限设置。`, `Operation failed: ${message}. If permission was denied, check your OS permissions.`);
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
      update({ status });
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
          const task = { snapshot: page.snapshot, reviewed, events };
          const tasks = model.tasks.filter(item => item.snapshot.jobId !== jobId);
          tasks.push(task);
          update({ tasks });
        } catch (error) {
          if (active()) { const message = `${tr(`代理任务 ${jobId}：`, `Proxy job ${jobId}: `)}${errorText(error)}`; update({ error: message }); context.notify(message); }
        }
      }
    } catch (error) {
      if (active()) update({ error: errorText(error) });
    } finally {
      polling = false;
      update({ loading: false });
    }
  };
  const run = async (key: string, operation: () => Promise<unknown>): Promise<void> => {
    if (busy || !active()) return;
    busy = true;
    update({ busy: key, error: '' });
    try {
      save();
      const value = await operation();
      if (active()) { update({ result: JSON.stringify(value, null, 2) ?? '' }); await refresh(); }
    } catch (error) {
      if (active()) update({ error: errorText(error) });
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
      'create-credentials': tr('创建本机代理 CA 凭据', 'Create local proxy CA credentials'),
      'install-certificate': tr('安装并信任代理 CA 证书', 'Install and trust the proxy CA certificate'),
      'remove-certificate': tr('移除代理 CA 信任', 'Remove proxy CA trust'),
      'apply-hosts': tr('应用代理 hosts 规则', 'Apply proxy hosts rules'),
      'cleanup-hosts': tr('清理代理 hosts 规则', 'Clean up proxy hosts rules'),
      'authorize-listen-port': tr('授权监听代理端口', 'Authorize proxy listen port'),
    }[op] ?? tr('执行代理系统操作', 'Run proxy system operation'));
  };
  const approve = async (reviewed: ActionRequired, jobId: string): Promise<unknown> => {
    const current = await context.call('actions.get', { actionId: reviewed.actionId });
    if (!active()) return;
    if (current.state !== 'pending' || current.kind !== 'proxy-system-operation' || current.operationId !== `proxy:${jobId}` || JSON.stringify(current) !== JSON.stringify(reviewed)) throw new Error(tr('代理操作内容已变化，请刷新后重试。', 'The proxy operation details changed. Refresh and try again.'));
    const label = proxyActionLabel(current);
    const { confirmed } = await openConfirmDialog({
      title: tr('确认代理系统操作', 'Confirm proxy system operation?'),
      description: tr(`确认执行「${label}」？系统可能会弹出原生权限提示。`, `Proceed with “${label}”? Your operating system may prompt for permission.`),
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
      const snapshot = await context.call('jobs.get', { jobId: model.existing.trim() });
      if (!active()) return;
      if (!snapshot.command.startsWith('proxy.')) throw new Error(tr('此任务不是代理操作', 'This is not a proxy job.'));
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
    change(value: Partial<Pick<ProxyModel, 'digest' | 'port' | 'offline' | 'existing'>>) { update(value); if (active()) save(); },
    operate: context.guard((operation: ProxyOperation) => run(operation, operations[operation])),
    approve: context.guard((reviewed: ActionRequired, jobId: string) => run(`approve:${jobId}`, () => approve(reviewed, jobId))),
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
