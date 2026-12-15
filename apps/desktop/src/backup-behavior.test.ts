// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import './ui-runtime';
import { MintcatRpcError, type JobSnapshot } from '@mintcat/sdk-ts';
import { getSharedRuntime, mountReactView, type Disposable, type UiContext } from '@mintcat/sdk-ui';
import { createBackupController, type BackupModel, type PendingRequest } from '../../../modules/feature-backup/ui';
import { BackupView } from '../../../modules/feature-backup/ui/view';

const { React } = getSharedRuntime();
let mounted: Disposable | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
});
afterEach(async () => {
  await React.act(async () => { mounted?.dispose(); mounted = undefined; });
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function setup(ids: string[], pending: PendingRequest[] = []) {
  const jobs = ids.map(jobId => ({ jobId, actionId: '', targetPath: '/private/archive.json' }));
  const call = vi.fn<(method: string, params: { jobId: string }) => Promise<unknown>>();
  const request = vi.fn();
  const stop = vi.fn();
  const context = {
    signal: new AbortController().signal,
    call, request, saveState: vi.fn(), interval: () => ({ dispose: stop }), onInventoryChanged: () => ({ dispose: vi.fn() }),
    guard: (fn: () => Promise<void>) => fn,
    state: (key: string, _version: number, fallback: unknown) => key === 'tasks' ? { jobs, pending, credentials: {} } : fallback,
  } as unknown as UiContext;
  const controller = createBackupController(context, { skipCloud: true });
  return { controller, model: controller.model, call, request, stop };
}

async function render(model: BackupModel) {
  const root = document.createElement('main');
  document.body.append(root);
  await React.act(async () => { mounted = mountReactView(root, React.createElement(BackupView, { model })); });
  return root;
}

function snapshot(jobId: string, state: JobSnapshot['state']): JobSnapshot {
  return { jobId, command: 'backup.export', state, generationId: 'builtins', lastSeq: 1,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
}
function missing(resource: string) {
  return new MintcatRpcError({ code: 'NOT_FOUND', messageKey: 'jobs.not_found', details: { resource },
    requestId: 'hidden-request', retryable: false, recoveryActions: [] });
}

it('stops following missing and finished jobs and lets the user remove stale history without exposing private data', async () => {
  const { controller, model, call, stop } = setup(['private-job-1', 'private-job-2', 'private-job-3']);
  call.mockImplementation(async (method, { jobId }) => {
    if (jobId === 'private-job-1' || method === 'jobs.watch') throw missing(jobId);
    return snapshot(jobId, jobId === 'private-job-2' ? 'running' : 'succeeded');
  });
  controller.start();
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  await model.poll();
  expect(call).toHaveBeenCalledTimes(4);
  const root = await render(model);
  const history = root.querySelector<HTMLDetailsElement>('.mintcat-backup-history')!;
  expect(history.open).toBe(false);
  expect(history.textContent).toContain('2 条记录已失效');
  await React.act(async () => { history.open = true; history.dispatchEvent(new Event('toggle')); });
  expect(root.textContent).not.toMatch(/读取中|失败|private-job|hidden-request|\/private\/|技术详情/);
  const remove = [...history.querySelectorAll('button')].find(button => button.textContent === '移除记录')!;
  await React.act(async () => { remove.click(); });
  expect(model.tasks.jobs.map(job => job.jobId)).toEqual(['private-job-2', 'private-job-3']);
  await React.act(async () => { model.clearCompletedTasks(); });
  expect(model.tasks.jobs).toEqual([]);
  controller.dispose();
});

it('distinguishes a lost connection, a different missing resource and an unavailable approval from a gone job', async () => {
  const { model, call, request } = setup(['disconnected', 'other', 'approval', 'recover']);
  let offline = true;
  call.mockImplementation(async (method, { jobId }) => {
    if (method === 'actions.get') {
      if (offline) throw missing('action-id');
      return { state: 'pending', kind: 'backup-owner-import', actionId: 'action-id', target: { method: 'backup.restore' } };
    }
    if (jobId === 'disconnected' && offline) throw new Error('network disconnected /private/path');
    if (jobId === 'other') throw missing('some-other-job');
    const job = snapshot(jobId, jobId === 'approval' ? 'awaiting-approval' : jobId === 'recover' ? 'recovery-required' : 'running');
    return method === 'jobs.get' ? job : { snapshot: job, events: [{ details: { actionId: 'action-id' } }], nextAfterSeq: 1 };
  });
  await model.poll();
  model.clearCompletedTasks();
  expect(model.tasks.jobs).toHaveLength(4);
  expect(model.views.get('approval')?.unavailable).toBe(true);
  const root = await render(model);
  expect(root.textContent?.match(/暂时无法读取状态/g)).toHaveLength(1);
  expect(root.textContent).not.toMatch(/读取中|状态失败|\/private\/|已失效|移除记录/);
  offline = false;
  await React.act(async () => { await model.poll(); model.clearCompletedTasks(); });
  expect(root.textContent).toContain('便携备份待确认恢复');
  expect(root.textContent).toContain('需要恢复');
  expect(model.views.get('disconnected')?.error).toBe('');
  offline = true;
  await React.act(async () => { await model.poll(); model.clearCompletedTasks(); });
  expect(root.textContent).not.toContain('便携备份待确认恢复');
  expect(model.views.get('approval')?.snapshot?.state).toBe('awaiting-approval');
  expect(model.tasks.jobs).toHaveLength(4);
  expect(request).not.toHaveBeenCalled();
  expect(call.mock.calls.some(([method]) => method === 'actions.approve')).toBe(false);
});

it('keeps an unknown submission until explicit reconciliation, then offers storage on the affected volume without replay', async () => {
  const pending: PendingRequest = { key: 'private-key', method: 'backup.export', params: { targetPath: '/private/archive.json' }, targetPath: '/private/archive.json' };
  const { model, call, request } = setup([], [pending]);
  await model.poll();
  model.clearCompletedTasks();
  expect(request).not.toHaveBeenCalled();
  expect(model.tasks.pending).toEqual([pending]);
  request.mockResolvedValue({ jobId: 'private-job' });
  call.mockResolvedValue({ ...snapshot('private-job', 'failed'), error: {
    code: 'INSUFFICIENT_SPACE', messageKey: 'storage.insufficient_space', details: { volume: 'D:', stage: 'backup', reason: 'insufficient_space' },
    requestId: 'private-request', retryable: false, recoveryActions: [],
  } });
  await model.resolvePending(pending);
  expect(request).toHaveBeenCalledWith('backup.export', pending.params, pending.key);
  const root = await render(model);
  expect(root.textContent).toContain('D 盘空间不足');
  expect(root.textContent).not.toMatch(/private-|\/private\/|读取中|尚未取得提交结果/);
  const navigate = vi.fn();
  window.addEventListener('mintcat-ui-navigate', navigate, { once: true });
  await React.act(async () => { root.querySelector<HTMLButtonElement>('.mintcat-backup-task .ant-btn-link')!.click(); });
  expect(navigate.mock.calls[0][0].detail).toMatchObject({ icon: 'storage', volume: 'D:' });
  await model.poll();
  expect(request).toHaveBeenCalledOnce();
});
