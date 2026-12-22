import type {
  ActionRequired,
  DetectedInstallInput,
  JobEvent,
  JobRef,
  JobSnapshot,
  ProfilesContentStateResult,
  ReinstallReason,
} from '@mintcat/sdk-ts';
import type { ReactElement } from 'react';
import { openConfirmDialog } from './confirm-dialog';
import { safeDiagnosticText } from './diagnostic-export';
import { UserFacingError, presentUiError } from './error-presentation';
import { tr } from './language';
import { getSharedRuntime, type Json, type UiContext } from './index';

type InstallCommandContext = Pick<UiContext, 'call' | 'request' | 'signal'>;

export interface InstallFlowProgress {
  label: string;
  command?: JobSnapshot['command'];
  jobId?: string;
  messageKey?: string;
  displayName?: string;
  profileModId?: string;
  completedUnits?: number;
  totalUnits?: number;
  percent?: number;
}

export interface InstallInputMetadataOverride {
  format?: string;
  audioOnlyHint?: boolean;
}

export interface PreparedInstallInputs {
  contentRevision: number;
  items: DetectedInstallInput[];
  inputMetadata: Array<{
    profileModId: string;
    format: string;
    audioOnlyHint: boolean;
  }>;
}

export interface PrepareInstallInputsOptions {
  profileId: string;
  contentRevision: number;
  isSelected?: () => boolean;
  onProgress?: (progress: InstallFlowProgress) => void;
  onTrackDownload?: (jobId: string) => void;
  resolveSourceId?: (item: DetectedInstallInput) => string | undefined;
  resolveModName?: (profileModId: string) => string | undefined;
  overrides?: Record<string, InstallInputMetadataOverride>;
}

export interface OneClickInstallOptions extends PrepareInstallInputsOptions {
  gameId: string;
  installationId: string;
  variantId: string;
  profileRevision: number;
  profileDisplayName: string;
  onTrackPlan?: (jobId: string) => void;
  onPlanFinished?: (jobId: string) => void;
  onApplySubmitted?: (applyJob: JobRef, details: { planId: string; planHash: string; contentRevision: number }) => void;
  waitForCompletion?: boolean;
}

export type OneClickInstallResult =
  | { outcome: 'aborted'; reason: 'unselected' | 'content-changed' }
  | { outcome: 'cancelled' }
  | {
    outcome: 'applied';
    applyJob: JobRef;
    planId: string;
    planHash: string;
    contentRevision: number;
    finalSnapshot?: JobSnapshot;
  };

export interface OneClickUninstallOptions {
  installationId: string;
  receiptId: string;
  profileRevision: number;
  fileCount?: number;
  onProgress?: (progress: InstallFlowProgress) => void;
  onTrackJob?: (jobId: string) => void;
  waitForCompletion?: boolean;
}

export type OneClickUninstallResult =
  | { outcome: 'cancelled' }
  | { outcome: 'uninstalled'; job: JobRef; finalSnapshot?: JobSnapshot };

interface PlanResultPayload {
  planId?: string;
  planHash?: string;
  requiredApprovals?: string[];
  preservedUe4ssModEntryPoints?: string[];
}

const TERMINAL_JOB_STATES: Record<string, true> = {
  succeeded: true,
  failed: true,
  cancelled: true,
  'recovery-required': true,
};

const ONLINE_DOWNLOAD_SOURCES: Record<string, true> = {
  modio: true,
  modcat: true,
  nexusmods: true,
};

const LEGACY_TAKEOVER_APPROVAL = 'legacy-install-takeover';

export function renderPreservedUe4ssModWarning(result: unknown): ReactElement | undefined {
  const paths = (result as PlanResultPayload | undefined)?.preservedUe4ssModEntryPoints;
  if (!Array.isArray(paths)) return undefined;
  const entryPoints = paths.filter(path => typeof path === 'string' && path.length > 0);
  if (!entryPoints.length) return undefined;
  const { React, Antd } = getSharedRuntime();
  const h = React.createElement;
  return h(Antd.Alert, {
    type: 'warning',
    showIcon: true,
    title: tr('检测到未接管的 UE4SS 模组', 'Unmanaged UE4SS mods detected'),
    description: h('div', null,
      h('p', null, tr(
        'MintCat 会原样保留以下路径，对应模组仍可能被游戏加载。如果确认某个目录是已不再使用的旧模组，请关闭游戏后，手动将该模组目录移到 ue4ss/mods 之外备份；不要移动整个 mods 目录。',
        'MintCat will leave these paths untouched, and the game may still load these mods. If you recognize a mod you no longer use, close the game and move that mod’s folder outside ue4ss/mods as a backup. Do not move the entire mods folder.',
      )),
      h('ul', { style: { maxHeight: '8rem', overflow: 'auto', overflowWrap: 'anywhere', paddingInlineStart: '1.25rem' } },
        ...entryPoints.map(path => h('li', { key: path }, h('code', null, path))))),
  });
}

function formatSnapshotFailure(snapshot: JobSnapshot): string {
  if (snapshot.error) {
    const { title, description, impact } = presentUiError(snapshot.error);
    return [tr(`${title}：${description}`, `${title}: ${description}`), impact].filter(Boolean).join(' ');
  }
  if (snapshot.state === 'cancelled') {
    return tr('任务已取消。', 'The task was canceled.');
  }
  if (snapshot.state === 'recovery-required') {
    return tr('请保留任务记录，在诊断与恢复中检查未完成的写入。恢复前不要重新提交。', 'Keep the task record and check pending writes in Diagnostics & recovery. Do not resubmit before recovery.');
  }
  if (snapshot.state === 'awaiting-approval') {
    return tr('请刷新原任务，核对最新的确认请求，不要重复提交。', 'Refresh the original task and review its current approval request. Do not submit it twice.');
  }
  return tr('请刷新任务状态，在诊断与恢复中检查后台是否就绪。确认上次结果后再继续。', 'Refresh task status and check service readiness in Diagnostics & recovery. Confirm the previous outcome before continuing.');
}

function installStageLabel(command: string, key: string | undefined): string | undefined {
  if (command === 'library.download.apply') {
    switch (key) {
      case 'download.resolving':
      case 'job.action.consumed': return tr('查询模组版本与下载地址', 'Checking mod versions and download links');
      case 'download.transferring': return tr('下载模组文件', 'Downloading mod files');
      case 'download.progress': return tr('处理模组下载', 'Processing mod downloads');
      default: return undefined;
    }
  }
  if (command !== 'mods.pack' && command !== 'install.plan') return undefined;
  switch (key) {
    case 'install.pack.game': return tr('读取游戏文件', 'Reading base game files');
    case 'install.pack.prepare': return tr('准备打包输入', 'Preparing package inputs');
    case 'install.pack.loader': return tr('准备 UE4SS', 'Preparing UE4SS');
    case 'install.pack.conflicts': return tr('检查模组冲突', 'Checking mod conflicts');
    case 'install.pack.scan': return tr('扫描模组', 'Scanning mods');
    case 'install.pack.materialize': return tr('准备模组文件', 'Preparing mod files');
    case 'install.pack.merge': return tr('合并模组', 'Merging mods');
    case 'install.pack.patch': return tr('应用游戏补丁', 'Applying game patches');
    case 'install.pack.write': return tr('写入 PAK', 'Writing PAK');
    case 'install.pack.verify': return tr('校验打包产物', 'Verifying package output');
    case 'install.pack.publish': return tr('发布打包产物', 'Publishing package output');
    case 'install.pack.plan': return tr('准备安装计划', 'Preparing deployment plan');
    default: return undefined;
  }
}

// Resuming a provider action can begin link resolution before the next download event.
// Carry the current mod through that one transition, never through a new wait or phase.
export function foldInstallJobProgressEvent(previous: JobEvent | undefined, event: JobEvent): JobEvent {
  if (event.messageKey !== 'job.action.consumed' || previous?.messageKey !== 'download.resolving'
    || event.jobId !== previous.jobId || event.generationId !== previous.generationId
    || event.seq !== previous.seq + 1) return event;
  return {
    ...event,
    completedUnits: previous.completedUnits,
    totalUnits: previous.totalUnits,
    details: { ...previous.details, ...event.details },
  };
}

export function formatReinstallReason(reason: ReinstallReason): string {
  switch (reason) {
    case 'deployed-file-missing': return tr('游戏目录缺少模组文件，请重新安装', 'Deployed files missing. Reinstall mods.');
    case 'local-source-missing': return tr('本地原件缺失，重新安装将使用导入副本', 'Local source missing. Reinstall to use the imported copy.');
    case 'local-source-changed': return tr('本地模组已变化，请重新安装', 'Local mods changed. Reinstall mods.');
    case 'settings-changed': return tr('游戏设置已变更，请重新打包安装', 'Game settings changed. Rebuild and reinstall mods.');
  }
}

export function formatInstallProgressDetail({ displayName, completedUnits, totalUnits }: InstallFlowProgress): string {
  const current = displayName ? tr(`当前模组：${displayName}`, `Current mod: ${displayName}`) : '';
  const count = completedUnits !== undefined && totalUnits !== undefined
    ? tr(`已完成 ${completedUnits} / ${totalUnits} 个模组`, `${completedUnits} / ${totalUnits} ${totalUnits === 1 ? 'mod' : 'mods'} complete`)
    : '';
  return [current, count].filter(Boolean).join(' · ');
}

export function formatInstallJobProgress(job: JobSnapshot, event?: JobEvent): InstallFlowProgress {
  const identity = { command: job.command, jobId: job.jobId };
  if (job.state === 'failed' && (job.error?.code === 'GAME_RUNNING' || job.error?.messageKey === 'game.installation.invalid_directory')) {
    return { ...identity, label: formatSnapshotFailure(job) };
  }
  const labels: Record<JobSnapshot['state'], string> = job.command === 'library.download.apply' ? {
    queued: tr('下载排队中', 'Download queued'),
    preparing: tr('准备下载缺失模组', 'Preparing to download missing mods'),
    running: tr('处理模组下载', 'Processing mod downloads'),
    'awaiting-approval': tr('下载等待手动操作', 'Download needs your attention'),
    committing: tr('写入模组缓存', 'Writing to the mod cache'),
    cancelling: tr('正在取消下载', 'Canceling download'),
    succeeded: tr('模组下载完成', 'Mod download complete'),
    cancelled: tr('下载已取消', 'Download canceled'),
    failed: tr('下载失败', 'Download failed'),
    'recovery-required': tr('下载需要恢复', 'Download needs recovery'),
  } : job.command === 'mods.pack' ? {
    queued: tr('准备打包模组', 'Preparing to package mods'),
    preparing: tr('准备打包模组', 'Preparing to package mods'),
    running: tr('打包模组', 'Packaging mods'),
    'awaiting-approval': tr('等待确认', 'Waiting for confirmation'),
    committing: tr('生成安装包', 'Finalizing package'),
    cancelling: tr('正在取消打包', 'Canceling packaging'),
    succeeded: tr('打包完成', 'Package ready'),
    cancelled: tr('打包已取消', 'Packaging canceled'),
    failed: tr('打包失败', 'Packaging failed'),
    'recovery-required': tr('需要恢复', 'Recovery required'),
  } : job.command === 'install.plan' ? {
    queued: tr('准备打包模组', 'Preparing to package mods'),
    preparing: tr('准备打包模组', 'Preparing to package mods'),
    running: tr('打包模组', 'Packaging mods'),
    'awaiting-approval': tr('准备写入游戏', 'Preparing installation'),
    committing: tr('生成安装包', 'Finalizing package'),
    cancelling: tr('正在取消', 'Canceling'),
    succeeded: tr('打包完成', 'Package ready'),
    cancelled: tr('安装已取消', 'Installation canceled'),
    failed: tr('打包失败', 'Packaging failed'),
    'recovery-required': tr('需要恢复', 'Recovery required'),
  } : job.command === 'install.uninstall' ? {
    queued: tr('准备卸载', 'Preparing uninstall'),
    preparing: tr('准备卸载', 'Preparing uninstall'),
    running: tr('卸载中', 'Uninstalling'),
    'awaiting-approval': tr('确认卸载', 'Confirming uninstall'),
    committing: tr('恢复游戏目录', 'Restoring game folder'),
    cancelling: tr('正在取消', 'Canceling'),
    succeeded: tr('卸载完成', 'Uninstall complete'),
    cancelled: tr('卸载已取消', 'Uninstall canceled'),
    failed: tr('卸载失败', 'Uninstall failed'),
    'recovery-required': tr('需要恢复', 'Recovery required'),
  } : {
    queued: tr('准备安装', 'Preparing installation'),
    preparing: tr('准备安装', 'Preparing installation'),
    running: tr('安装中', 'Installing'),
    'awaiting-approval': tr('等待确认', 'Waiting for confirmation'),
    committing: tr('写入游戏目录', 'Writing to the game folder'),
    cancelling: tr('正在取消', 'Canceling'),
    succeeded: tr('安装完成', 'Installation complete'),
    cancelled: tr('安装已取消', 'Installation canceled'),
    failed: tr('安装失败', 'Installation failed'),
    'recovery-required': tr('需要恢复', 'Recovery required'),
  };
  const fallback = { ...identity, label: labels[job.state] };
  // Units belong to one event, not to the whole deployment or a previous stage.
  if (!event || event.jobId !== job.jobId || event.generationId !== job.generationId
    || event.state !== job.state || event.seq !== job.lastSeq) return fallback;
  const active = job.state === 'preparing' || job.state === 'running' || job.state === 'committing'
    || (job.state === 'awaiting-approval' && event.messageKey === 'download.resolving');
  if (!active) return fallback;
  const stage = installStageLabel(job.command, event.messageKey);
  const progress: InstallFlowProgress = stage ? { ...identity, label: stage, messageKey: event.messageKey } : fallback;
  const activeMod = stage && (event.messageKey === 'download.resolving' || event.messageKey === 'download.transferring'
    || event.messageKey === 'job.action.consumed' || event.messageKey === 'install.pack.scan'
    || event.messageKey === 'install.pack.materialize' || event.messageKey === 'install.pack.merge');
  if (activeMod) {
    const { displayName, profileModId } = event.details ?? {};
    if (typeof displayName === 'string') progress.displayName = safeDiagnosticText(displayName);
    if (typeof profileModId === 'string' && profileModId) progress.profileModId = profileModId;
  }
  const { completedUnits: done, totalUnits: total } = event;
  if (done === undefined || total === undefined || !Number.isSafeInteger(done)
    || !Number.isSafeInteger(total) || total <= 0 || done < 0 || done > total) return progress;
  if (activeMod || (stage && event.messageKey === 'download.progress')) {
    progress.completedUnits = done;
    progress.totalUnits = total;
  } else if (stage) {
    return progress;
  }
  progress.percent = Math.floor(100 * done / total);
  return progress;
}

export async function waitForInstallJob(
  context: Pick<InstallCommandContext, 'call' | 'signal'>,
  jobId: string,
  options: {
    progress?: (value: InstallFlowProgress) => void;
    maxAttempts?: number;
    isSelected?: () => boolean;
    stopOnAwaitingApproval?: boolean;
    pollIntervalMs?: number;
  } = {},
): Promise<{ snapshot: JobSnapshot; action?: ActionRequired }> {
  const stopOnAwaitingApproval = options.stopOnAwaitingApproval ?? true;
  const pollIntervalMs = options.pollIntervalMs ?? 250;
  const checkSelection = (): void => {
    if (context.signal.aborted) throw new UserFacingError(tr('页面已关闭。', 'The page has been closed.'));
    if (options.isSelected?.() === false) throw new UserFacingError(tr('安装目标已切换。', 'The installation target has changed.'));
  };
  let afterSeq = 0;
  let actionId: string | undefined;
  let lastEvent: JobEvent | undefined;
  for (let attempt = 0; attempt < (options.maxAttempts ?? 240); attempt++) {
    checkSelection();
    let pageResult = await context.call('jobs.watch', { jobId, afterSeq, limit: 200 });
    for (;;) {
      checkSelection();
      for (const event of pageResult.events) {
        lastEvent = foldInstallJobProgressEvent(lastEvent, event);
        if (typeof event.details?.actionId === 'string') actionId = event.details.actionId;
      }
      const previous = afterSeq;
      afterSeq = pageResult.nextAfterSeq;
      if (pageResult.nextAfterSeq >= pageResult.snapshot.lastSeq || pageResult.nextAfterSeq <= previous) break;
      pageResult = await context.call('jobs.watch', { jobId, afterSeq, limit: 200 });
    }
    options.progress?.(formatInstallJobProgress(pageResult.snapshot, lastEvent));
    if (stopOnAwaitingApproval) {
      if (pageResult.snapshot.command === 'library.download.apply' && pageResult.snapshot.state === 'awaiting-approval') {
        return { snapshot: pageResult.snapshot };
      }
      // install.plan publishes the pending action before appending its verified plan result.
      if (pageResult.snapshot.state === 'awaiting-approval' && actionId
        && (pageResult.snapshot.command !== 'install.plan' || pageResult.snapshot.result != null)) {
        const action = await context.call('actions.get', { actionId });
        return { snapshot: pageResult.snapshot, action };
      }
    }
    if (TERMINAL_JOB_STATES[pageResult.snapshot.state]) {
      return { snapshot: pageResult.snapshot };
    }
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
  }
  throw new UserFacingError(tr('等待任务响应超时，任务可能仍在运行。请检查后台连接并刷新任务状态，确认结果前不要重复提交。', 'The task may still be running. Check the background connection and refresh its status before submitting again.'), undefined, 'diagnostics');
}

export async function prepareInstallInputs(
  context: Pick<InstallCommandContext, 'call' | 'signal'>,
  options: PrepareInstallInputsOptions,
): Promise<PreparedInstallInputs | undefined> {
  const { profileId, onProgress, onTrackDownload, resolveSourceId, resolveModName, overrides } = options;
  let contentRevision = options.contentRevision;
  const isSelected = (): boolean => !context.signal.aborted && (options.isSelected ? options.isSelected() : true);
  const matchesContent = (content: ProfilesContentStateResult | undefined): boolean =>
    content?.writable === true && content.profileId === profileId && content.contentRevision === contentRevision;
  const refreshCurrentContent = async (): Promise<boolean> => {
    if (!isSelected()) return false;
    const live = await context.call('profiles.contentState', { profileId });
    if (!isSelected()) return false;
    if (!matchesContent(live)) {
      throw new UserFacingError(tr('配置内容或锁定状态已变化，请刷新后重试。', 'The profile contents or lock status have changed. Refresh and try again.'));
    }
    return true;
  };
  const detectAtRevision = async (refresh = false) => {
    if (refresh) {
      onProgress?.({ label: tr('校验模组', 'Verifying mods') });
      if (!await refreshCurrentContent()) return;
    }
    const result = await context.call('install.detectInputs', { profileId });
    if (!await refreshCurrentContent()) return;
    return result;
  };

  onProgress?.({ label: tr('准备模组', 'Preparing mods') });
  let detected = await detectAtRevision();
  if (!detected) return;

  if (detected.items.some(item => !item.verified && item.legacyCacheAvailable)) {
    onProgress?.({ label: tr('恢复旧版模组缓存', 'Restoring legacy mod cache') });
    const restored = await context.call('install.restoreLegacyCache', {
      profileId,
      expectedContentRevision: contentRevision,
    }, crypto.randomUUID());
    if (!isSelected()) return;
    if (restored.restoredCount > 0) {
      contentRevision = restored.contentRevision;
      detected = await detectAtRevision(true);
      if (!detected) return;
    } else if (restored.contentRevision !== contentRevision) {
      throw new UserFacingError(tr('配置内容已变化，请刷新后重试。', 'The profile contents have changed. Refresh and try again.'));
    }
  }

  const sourceOf = (item: DetectedInstallInput): string | undefined =>
    item.sourceId ?? resolveSourceId?.(item);

  const downloadIds = detected.items.filter(item => {
    const source = sourceOf(item);
    return !item.verified && Boolean(source && ONLINE_DOWNLOAD_SOURCES[source]);
  }).map(item => item.profileModId);

  if (downloadIds.length) {
    onProgress?.({ command: 'library.download.apply', label: tr('准备下载缺失模组', 'Preparing to download missing mods') });
    const job = await context.call('mods.updateBatch', {
      profileId,
      expectedContentRevision: contentRevision,
      profileModIds: downloadIds,
      mode: 'prepare-and-apply',
      versionPolicy: 'selected',
    }, crypto.randomUUID());
    onTrackDownload?.(job.jobId);
    if (!isSelected()) return;
    const { snapshot } = await waitForInstallJob(context, job.jobId, {
      progress: onProgress,
      maxAttempts: Infinity,
      isSelected,
    });
    if (!isSelected()) return;
    if (snapshot.state === 'awaiting-approval') {
      throw new UserFacingError(tr('下载需要手动操作。请在「任务中心」核对来源和文件，按提示完成操作或取消。只在信任文件时确认风险，下载完成后再安装。', 'The download needs your input. Review the source and file in Task Center, then complete the prompt or cancel. Accept risks only for files you trust. Install after the download finishes.'), undefined, 'downloads');
    }
    if (snapshot.state === 'cancelled') {
      throw new UserFacingError(tr('下载已取消，未安装模组。请在「任务中心」确认需要的文件后再继续。', 'The download was canceled. No mods were installed. Review the files in Task Center before continuing.'), undefined, 'downloads');
    }
    if (snapshot.state !== 'succeeded') {
      const recovery = snapshot.state === 'recovery-required';
      const reason = snapshot.error || recovery ? formatSnapshotFailure(snapshot)
        : tr('请在「任务中心」检查失败的文件和来源。', 'Check the failed file and source in Task Center.');
      throw new UserFacingError(tr(`下载失败，未安装模组。${reason}`, `The download failed. No mods were installed. ${reason}`), snapshot.error,
        recovery ? 'diagnostics' : 'downloads');
    }
    const result = snapshot.result;
    if (snapshot.command !== 'library.download.apply' || !result || typeof result !== 'object'
      || !('applied' in result) || result.applied !== true || !('contentRevision' in result)
      || typeof result.contentRevision !== 'number' || !Number.isSafeInteger(result.contentRevision)
      || result.contentRevision < contentRevision) {
      throw new UserFacingError(tr('无法确认下载已写入当前配置，请在「任务中心」核对结果后再继续。', 'Could not confirm that the download was saved to the current profile. Check the result in Task Center before continuing.'), undefined, 'downloads');
    }
    contentRevision = result.contentRevision;
    detected = await detectAtRevision(true);
    if (!detected) return;
  }

  const effectiveFormat = (item: DetectedInstallInput): string | undefined =>
    overrides?.[item.profileModId]?.format || item.format;

  const blockers = [
    {
      items: detected.items.filter(item => item.verified && !effectiveFormat(item)),
      issue: tr('格式无法识别', 'unrecognized file format'),
      fix: tr('请改用受支持的模组文件或禁用这些模组', 'Use supported mod files or disable the affected mods'),
      action: 'home',
    },
    {
      items: detected.items.filter(item => !item.verified && sourceOf(item) === 'local'),
      issue: tr('本地文件缺失或无法验证', 'local files missing or unverifiable'),
      fix: tr('请重新导入本地文件或禁用这些模组', 'Reimport the local files or disable the affected mods'),
      action: 'local',
    },
    {
      items: detected.items.filter(item => !item.verified && sourceOf(item) !== 'local'),
      issue: tr('仍缺少可用的下载缓存', 'no usable cached download'),
      fix: tr('请在「任务中心」核对下载结果，或禁用无法下载的模组', 'Check Task Center or disable the mods that cannot be downloaded'),
      action: 'downloads',
    },
  ] as const;
  const blocked = blockers.filter(({ items }) => items.length);
  const problems = blocked.map(({ items, issue, fix }) => {
    const names = items.slice(0, 3).map(item => safeDiagnosticText(resolveModName?.(item.profileModId) ?? '')?.slice(0, 40)).filter(Boolean).join(tr('、', ', '));
    return tr(`${items.length} 个已启用模组${issue}${names ? `（如 ${names}）` : ''}，${fix}。`,
      `${items.length} enabled ${items.length === 1 ? 'mod' : 'mods'}: ${issue}${names ? ` (e.g., ${names})` : ''}. ${fix}.`);
  });
  if (problems.length) throw new UserFacingError(problems.join(tr('', ' ')), undefined, blocked[0].action);

  const inputMetadata = detected.items.map(item => ({
    profileModId: item.profileModId,
    format: effectiveFormat(item)!,
    audioOnlyHint: overrides?.[item.profileModId]?.audioOnlyHint ?? item.audioOnlyHint,
  }));

  return { contentRevision, items: detected.items, inputMetadata };
}

export async function runOneClickInstall(
  context: InstallCommandContext,
  options: OneClickInstallOptions,
): Promise<OneClickInstallResult> {
  const {
    gameId,
    installationId,
    variantId,
    profileId,
    profileRevision,
    profileDisplayName,
    onProgress,
    onTrackPlan,
    onPlanFinished,
    onApplySubmitted,
    waitForCompletion = false,
  } = options;
  const isSelected = (): boolean => !context.signal.aborted && (options.isSelected ? options.isSelected() : true);
  const prepared = await prepareInstallInputs(context, options);
  if (!prepared) return { outcome: 'aborted', reason: 'unselected' };

  const { contentRevision, items, inputMetadata } = prepared;
  const matchesContent = (content: ProfilesContentStateResult | undefined): boolean =>
    content?.writable === true && content.profileId === profileId && content.contentRevision === contentRevision;

  onProgress?.({ command: 'install.plan', label: tr('准备打包模组', 'Preparing to package mods') });
  const settings = await context.request<{ values: Record<string, Json>; revision: number }>('settings.get', {
    scope: { kind: 'game', gameId },
    section: 'game',
  });
  if (!isSelected()) return { outcome: 'aborted', reason: 'unselected' };
  const beforePlanContent = await context.call('profiles.contentState', { profileId });
  if (!isSelected()) return { outcome: 'aborted', reason: 'unselected' };
  if (!matchesContent(beforePlanContent)) {
    throw new UserFacingError(tr('配置内容或锁定状态已变化，请刷新后重试。', 'The profile contents or lock status have changed. Refresh and try again.'));
  }

  const planJob = await context.call('install.plan', {
    profileId,
    revision: profileRevision,
    contentRevision,
    gameId,
    installationId,
    options: {
      variantId,
      settingsRevision: settings.revision,
      settings: settings.values,
      inputMetadata,
    },
  }, crypto.randomUUID());
  onTrackPlan?.(planJob.jobId);

  // Keep the approval consumer alive while the backend prepares large packages.
  const { snapshot, action } = await waitForInstallJob(context, planJob.jobId, {
    progress: onProgress,
    maxAttempts: Infinity,
  });
  if (snapshot.state === 'cancelled') {
    onPlanFinished?.(planJob.jobId);
    return { outcome: 'cancelled' };
  }
  if (!action || action.kind !== 'install-approval' || action.state !== 'pending') {
    const reason = formatSnapshotFailure(snapshot);
    throw new UserFacingError(tr(`打包模组失败。${reason}`, `Could not prepare mod installation. ${reason}`), snapshot.error,
      snapshot.state === 'recovery-required' ? 'diagnostics' : undefined);
  }

  const plan = snapshot.result as PlanResultPayload | undefined;
  if (!plan?.planId || !plan.planHash || plan.planHash !== action.planHash || action.operationId !== plan.planId) {
    await context.call('actions.reject', {
      actionId: action.actionId,
      expectedRevision: action.revision,
      reason: '安装目标校验不一致',
    }, crypto.randomUUID()).catch(() => undefined);
    onPlanFinished?.(planJob.jobId);
    throw new UserFacingError(tr('安装包与确认请求不匹配，已停止安装。请刷新任务，核对游戏目录和配置后再继续。', 'The package did not match the approval request. Installation stopped. Refresh the task and review the game folder and profile before continuing.'));
  }

  const liveContent = isSelected()
    ? await context.call('profiles.contentState', { profileId }).catch(() => undefined)
    : undefined;
  const stillSelected = isSelected();
  const stillMatches = stillSelected && matchesContent(liveContent);
  if (!stillMatches) {
    await context.call('actions.reject', {
      actionId: action.actionId,
      expectedRevision: action.revision,
      reason: '配置内容变化或目标已切换',
    }, crypto.randomUUID()).catch(() => undefined);
    onPlanFinished?.(planJob.jobId);
    return { outcome: 'aborted', reason: stillSelected ? 'content-changed' : 'unselected' };
  }

  const needsLegacyTakeoverConfirm = Array.isArray(plan.requiredApprovals)
    && plan.requiredApprovals.includes(LEGACY_TAKEOVER_APPROVAL);
  const preservedWarning = renderPreservedUe4ssModWarning(plan);
  if (needsLegacyTakeoverConfirm || preservedWarning) {
    const { confirmed } = await openConfirmDialog({
      title: needsLegacyTakeoverConfirm
        ? tr('检测到现有模组文件', 'Existing mod files detected')
        : tr('确认安装模组到游戏', 'Install mods to game folder?'),
      description: needsLegacyTakeoverConfirm ? tr(
        `继续安装配置「${profileDisplayName}」将接管并替换安装计划中已识别的旧版文件。`,
        `Installing “${profileDisplayName}” will take over and replace the legacy files identified in the install plan.`,
      ) : tr(`是否继续安装配置「${profileDisplayName}」？`, `Continue installing “${profileDisplayName}”?`),
      details: [
        { label: tr('配置', 'Profile'), value: profileDisplayName },
        { label: tr('启用模组', 'Enabled mods'), value: tr(`${items.length} 个`, String(items.length)) },
      ],
      content: preservedWarning,
      confirmText: needsLegacyTakeoverConfirm ? tr('接管并安装', 'Take over & install') : tr('继续安装', 'Continue installation'),
      cancelText: tr('取消', 'Cancel'),
      signal: context.signal,
    });
    const afterConfirmContent = confirmed && isSelected()
      ? await context.call('profiles.contentState', { profileId }).catch(() => undefined)
      : undefined;
    if (!confirmed || !isSelected() || !matchesContent(afterConfirmContent)) {
      await context.call('actions.reject', {
        actionId: action.actionId,
        expectedRevision: action.revision,
        reason: confirmed ? '配置内容变化或目标已切换' : '用户取消安装',
      }, crypto.randomUUID()).catch(() => undefined);
      onPlanFinished?.(planJob.jobId);
      if (!confirmed) return { outcome: 'cancelled' };
      return { outcome: 'aborted', reason: isSelected() ? 'content-changed' : 'unselected' };
    }
  }

  onProgress?.({ command: 'install.apply', label: tr('安装中', 'Installing') });
  await context.call('actions.approve', {
    actionId: action.actionId,
    expectedRevision: action.revision,
    response: { approved: true },
  }, crypto.randomUUID());
  if (!isSelected()) return { outcome: 'aborted', reason: 'unselected' };

  const applyJob = await context.call('install.apply', {
    planId: plan.planId,
    planHash: plan.planHash,
    approvalRef: action.actionId,
  }, crypto.randomUUID());
  onPlanFinished?.(planJob.jobId);
  onApplySubmitted?.(applyJob, { planId: plan.planId, planHash: plan.planHash, contentRevision });

  if (!waitForCompletion) {
    return { outcome: 'applied', applyJob, planId: plan.planId, planHash: plan.planHash, contentRevision };
  }
  const { snapshot: finalSnapshot } = await waitForInstallJob(context, applyJob.jobId, {
    progress: onProgress,
    stopOnAwaitingApproval: false,
    maxAttempts: Infinity,
  });
  return {
    outcome: 'applied',
    applyJob,
    planId: plan.planId,
    planHash: plan.planHash,
    contentRevision,
    finalSnapshot,
  };
}

export async function runOneClickUninstall(
  context: UiContext,
  options: OneClickUninstallOptions,
): Promise<OneClickUninstallResult> {
  const {
    installationId,
    receiptId,
    profileRevision,
    fileCount,
    onProgress,
    onTrackJob,
    waitForCompletion = true,
  } = options;
  const { confirmed } = await openConfirmDialog({
    title: tr('卸载已安装模组', 'Uninstall installed mods?'),
    description: tr(
      '将移除游戏目录中由 MintCat 安装的模组文件，恢复到未安装模组状态。',
      'Mod files installed by MintCat will be removed and your game folder will be restored.',
    ),
    details: typeof fileCount === 'number'
      ? [{ label: tr('涉及文件', 'Files'), value: tr(`${fileCount} 个文件`, `${fileCount} ${fileCount === 1 ? 'file' : 'files'}`) }]
      : undefined,
    confirmText: tr('确认卸载', 'Uninstall'),
    cancelText: tr('取消', 'Cancel'),
    danger: true,
    signal: context.signal,
  });
  if (!confirmed || context.signal.aborted) return { outcome: 'cancelled' };

  onProgress?.({ label: tr('准备卸载', 'Preparing uninstall') });
  const job = await context.call('install.uninstall', {
    installationId,
    receiptId,
    revision: profileRevision,
  }, crypto.randomUUID());
  onTrackJob?.(job.jobId);

  const { snapshot, action } = await waitForInstallJob(context, job.jobId, { progress: onProgress });
  if (snapshot.state === 'cancelled') return { outcome: 'cancelled' };
  if (!action || action.kind !== 'uninstall-approval' || action.state !== 'pending') {
    const reason = formatSnapshotFailure(snapshot);
    throw new UserFacingError(tr(`卸载启动失败。${reason}`, `Could not start uninstall. ${reason}`), snapshot.error,
      snapshot.state === 'recovery-required' ? 'diagnostics' : undefined);
  }

  onProgress?.({ label: tr('卸载中', 'Uninstalling') });
  await context.call('actions.approve', {
    actionId: action.actionId,
    expectedRevision: action.revision,
    response: { approved: true },
  }, crypto.randomUUID());

  if (!waitForCompletion) return { outcome: 'uninstalled', job };

  const { snapshot: finalSnapshot } = await waitForInstallJob(context, job.jobId, {
    progress: onProgress,
    stopOnAwaitingApproval: false,
    maxAttempts: Infinity,
  });
  return { outcome: 'uninstalled', job, finalSnapshot };
}
