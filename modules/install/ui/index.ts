import type { DetectedInstallInput, InstallationSummary, InstallReceiptSummary, JobEvent, JobRef, JobSnapshot, ModSummary, ProfileSummary } from '@mintcat/sdk-ts';
import {
  foldInstallJobProgressEvent,
  formatInstallJobProgress,
  formatInstallProgressDetail,
  formatReinstallReason,
  getLastUiSelection,
  getSharedRuntime,
  getUiLanguage,
  mountReactView,
  navigateUi,
  openConfirmDialog,
  prepareInstallInputs,
  presentUiError,
  publishUiSelection,
  renderPreservedUe4ssModWarning,
  runOneClickInstall,
  runOneClickUninstall,
  subscribeUiSelection,
  tr,
  UiErrorNotice,
  UserFacingError,
  waitForInstallJob,
} from '@mintcat/sdk-ui';
import type {
  Disposable,
  GameModuleList,
  GameUiDescriptor,
  InstallFlowProgress,
  InstallInputMetadataOverride,
  Json,
  UiContext,
  UiErrorPresentation,
} from '@mintcat/sdk-ui';

type TrackedTask = { jobId: string; actionId: string };
interface InstallPlanResult { planId: string; planHash: string }
type InputMetadata = { profileModId: string; format: string; audioOnlyHint: boolean };

const ONLINE_SOURCES: Record<string, true> = { modio: true, modcat: true, nexusmods: true };

const jobStateLabels: Record<JobSnapshot['state'], string> = {
  queued: tr('排队中', 'Queued'),
  preparing: tr('准备中', 'Preparing'),
  'awaiting-approval': tr('等待确认', 'Awaiting confirmation'),
  running: tr('进行中', 'Running'),
  committing: tr('正在写入', 'Writing'),
  succeeded: tr('已完成', 'Completed'),
  cancelling: tr('正在取消', 'Canceling'),
  cancelled: tr('已取消', 'Canceled'),
  failed: tr('失败', 'Failed'),
  'recovery-required': tr('需要恢复', 'Recovery required'),
};

const jobCommandLabels: Partial<Record<string, string>> = {
  'install.plan': tr('准备安装包', 'Prepare mod package'),
  'mods.pack': tr('打包模组', 'Package mods'),
  'install.apply': tr('安装模组到游戏', 'Install mods to game'),
  'install.uninstall': tr('卸载已安装模组', 'Uninstall installed mods'),
  'library.download.apply': tr('下载缺失模组', 'Download missing mods'),
};

function jobFailure(snapshot: JobSnapshot): UiErrorPresentation {
  const operation = jobCommandLabels[snapshot.command] ?? tr('执行后台任务', 'Run background task');
  const cause = snapshot.error ?? (snapshot.state === 'recovery-required'
    ? { code: 'RECOVERY_REQUIRED' }
    : new UserFacingError(tr('后台没有返回具体原因。请检查任务记录和后台连接，核对结果后再继续。', 'The service did not report a cause. Check the task history and connection, then confirm the outcome before continuing.'), undefined, 'diagnostics'));
  return presentUiError(cause, 'host', { operation });
}

function formatReceiptFiles(item: InstallReceiptSummary): string {
  const language = getUiLanguage();
  const date = new Date(item.committedAtMs).toLocaleString(language);
  const count = item.fileCount.toLocaleString(language);
  return tr(`共 ${item.fileCount} 个文件 · 安装于 ${date}`, `${count} ${item.fileCount === 1 ? 'file' : 'files'} · Installed ${date}`);
}

function formatModInputFormat(format: string | undefined): string {
  if (!format) return '';
  if (format === 'directory-snapshot') return tr('目录快照', 'Directory snapshot');
  return format.toUpperCase();
}

function finished(snapshot?: JobSnapshot): boolean {
  return snapshot?.state === 'succeeded' || snapshot?.state === 'failed' || snapshot?.state === 'cancelled';
}

export async function mountInstall(root: HTMLElement, context: UiContext): Promise<Disposable> {
  const { React, Antd, Icons, createPortal } = getSharedRuntime();
  const h = React.createElement;
  const saved = context.state('install', 1, {
    gameId: '',
    profileId: '',
    installationId: '',
    variantId: '',
    jobs: [] as TrackedTask[],
    inputMetadata: {} as Record<string, InputMetadata>,
  });
  let alive = true, busy = false, loading = false, selectionGeneration = 0, pollPending = false;
  const active = (): boolean => alive && !context.signal.aborted;
  const current = getLastUiSelection();
  let gameId = current?.gameId ?? saved.gameId, profileId = current?.profileId ?? saved.profileId;
  let installationId = saved.installationId, variantId = saved.variantId;
  let descriptors: GameUiDescriptor[] = [], profiles: ProfileSummary[] = [], mods: ModSummary[] = [];
  let installations: InstallationSummary[] = [];
  let installedReceipt: InstallReceiptSummary | null | undefined;
  let reinstallNotice: string | undefined;
  let receiptFailure: UiErrorPresentation | undefined;
  let detectionFailure: UiErrorPresentation | undefined;
  let detectedInputs: Record<string, DetectedInstallInput> = {};
  let metadataProfileId = '', status = '', existingJob = '';
  let error: UiErrorPresentation | undefined;
  let failedTaskId: string | undefined;
  let activeProgress: InstallFlowProgress | undefined;
  const metadata: Record<string, InputMetadata> = {};
  const tracked = saved.jobs;
  const savedTasks = new WeakSet(tracked);
  const snapshots: Record<string, JobSnapshot> = {};
  const progressEvents: Record<string, JobEvent> = {};
  const taskErrors: Record<string, UiErrorPresentation> = {};
  let redraw = (): void => {};
  const update = (): void => { if (active()) redraw(); };
  const persist = (): void => context.saveState('install', 1, {
    gameId,
    profileId,
    installationId,
    variantId,
    jobs: tracked.map(task => ({ ...task })),
    inputMetadata: metadataProfileId === profileId
      ? Object.fromEntries(Object.entries(metadata).map(([key, value]) => [key, { ...value }]))
      : {},
  });
  const selection = (): void => {
    const descriptor = descriptors.find(item => item.gameId === gameId);
    if (descriptor) publishUiSelection({ gameId, gameName: descriptor.displayName, profileId: profileId || undefined });
  };
  const rememberSnapshot = (snapshot: JobSnapshot): void => {
    if (tracked.some(task => task.jobId === snapshot.jobId)) {
      snapshots[snapshot.jobId] = snapshot;
      delete taskErrors[snapshot.jobId];
    }
  };
  const showJobFailure = (snapshot: JobSnapshot): void => {
    rememberSnapshot(snapshot);
    if (snapshot.state === 'cancelled') {
      status = jobStateLabels.cancelled;
      return;
    }
    failedTaskId = snapshot.jobId;
    error = jobFailure(snapshot);
  };
  const run = (action: () => Promise<void>, operation = tr('读取安装信息', 'Load installation information')): void => {
    if (busy || !active()) return;
    busy = true;
    error = undefined;
    failedTaskId = undefined;
    status = '';
    update();
    context.guard(async () => {
      try { await action(); }
      catch (cause) {
        if (active()) {
          const command = activeProgress?.command;
          error = presentUiError(cause, 'host', { operation: command ? jobCommandLabels[command] ?? operation : operation });
          update();
        }
      }
      finally {
        if (active()) {
          busy = false;
          activeProgress = undefined;
          update();
        }
      }
    })();
  };
  const loadReceipts = async (): Promise<void> => {
    const currentInstallation = installationId;
    installedReceipt = undefined;
    reinstallNotice = undefined;
    receiptFailure = undefined;
    if (!currentInstallation) return;
    try {
      const result = await context.call('install.receipts', { installationId: currentInstallation });
      if (!active() || installationId !== currentInstallation) return;
      installedReceipt = result.items[0] ?? null;
      const reason = result.deployedProfile?.reinstallReason;
      reinstallNotice = reason && formatReinstallReason(reason);
    } catch (cause) {
      if (active() && installationId === currentInstallation) {
        receiptFailure = presentUiError(cause, 'host', { operation: tr('读取安装记录', 'Load installation records') });
      }
    }
  };
  const loadProfile = async (): Promise<void> => {
    const current = profileId, generation = ++selectionGeneration;
    detectionFailure = undefined;
    loading = true;
    update();
    try {
      if (!current) {
        mods = [];
        detectedInputs = {};
        metadataProfileId = '';
        for (const key of Object.keys(metadata)) delete metadata[key];
        return;
      }
      let cursor: string | undefined;
      const loaded: ModSummary[] = [];
      do {
        const result = await context.call('mods.list', { profileId: current, pageSize: 100, ...(cursor ? { cursor } : {}) });
        if (!active() || generation !== selectionGeneration || profileId !== current) return;
        loaded.push(...result.items);
        cursor = result.nextCursor;
      } while (cursor);
      let detectedMap: Record<string, DetectedInstallInput> = {};
      try {
        const detected = await context.call('install.detectInputs', { profileId: current });
        if (!active() || generation !== selectionGeneration || profileId !== current) return;
        detectedMap = Object.fromEntries(detected.items.map(item => [item.profileModId, item]));
      } catch (cause) {
        if (!active() || generation !== selectionGeneration || profileId !== current) return;
        detectionFailure = presentUiError(cause, 'host', { operation: tr('检查模组文件', 'Check mod files') });
      }
      const previous = metadataProfileId === current ? { ...metadata } : saved.profileId === current ? saved.inputMetadata ?? {} : {};
      mods = loaded;
      detectedInputs = detectedMap;
      metadataProfileId = current;
      for (const key of Object.keys(metadata)) delete metadata[key];
      for (const mod of mods.filter(item => item.enabled)) {
        const auto = detectedMap[mod.profileModId];
        metadata[mod.profileModId] = {
          profileModId: mod.profileModId,
          format: auto?.format ?? previous[mod.profileModId]?.format ?? '',
          audioOnlyHint: auto?.verified ? auto.audioOnlyHint : previous[mod.profileModId]?.audioOnlyHint === true,
        };
      }
      persist();
      selection();
    } finally {
      if (active() && generation === selectionGeneration) { loading = false; update(); }
    }
  };
  const loadGame = async (): Promise<void> => {
    const current = gameId, generation = ++selectionGeneration;
    const desiredProfile = profileId || saved.profileId;
    const desiredVariant = variantId || saved.variantId;
    const desiredInstallation = installationId || saved.installationId;
    const previousProfile = metadataProfileId;
    const previousMetadata = structuredClone(metadata);
    loading = true;
    installedReceipt = undefined;
    receiptFailure = undefined;
    detectionFailure = undefined;
    profiles = [];
    installations = [];
    profileId = '';
    installationId = '';
    variantId = '';
    mods = [];
    metadataProfileId = '';
    for (const key of Object.keys(metadata)) delete metadata[key];
    update();
    try {
      const descriptor = descriptors.find(item => item.gameId === current);
      if (!descriptor) {
        status = tr('尚未启用游戏支持插件，请在“扩展与服务”中检查游戏支持插件状态。', 'No game support plugin is enabled yet. Check the game support plugin in Extensions & services.');
        return;
      }
      variantId = descriptor.variants.find(item => item.variantId === desiredVariant)?.variantId ?? descriptor.variants[0]?.variantId ?? '';
      const games = await context.call('games.list', { gameId: current, pageSize: 100 });
      if (!active() || generation !== selectionGeneration || current !== gameId) return;
      const enrolled = games.items.find(item => item.gameId === current);
      if (!enrolled || !enrolled.installations.length) {
        persist();
        selection();
        return;
      }
      installations = enrolled.installations;
      installationId = installations.find(item => item.installationId === desiredInstallation)?.installationId ?? installations[0]?.installationId ?? '';
      let cursor: string | undefined;
      const loaded: ProfileSummary[] = [];
      do {
        const result = await context.call('profiles.list', { gameId: current, pageSize: 100, ...(cursor ? { cursor } : {}) });
        if (!active() || generation !== selectionGeneration || current !== gameId) return;
        loaded.push(...result.items);
        cursor = result.nextCursor;
      } while (cursor);
      profiles = loaded;
      profileId = (profiles.find(item => item.profileId === desiredProfile) ?? profiles.find(item => item.active) ?? profiles[0])?.profileId ?? '';
      if (profileId === previousProfile) {
        metadataProfileId = previousProfile;
        Object.assign(metadata, previousMetadata);
      }
      persist();
      selection();
      await loadReceipts();
      if (profileId) await loadProfile();
      else status = tr('当前游戏还没有配置，请先在模组管理中打开该游戏以自动创建默认配置。', 'No profile exists for this game yet. Open Mod Library to create the default profile.');
    } finally {
      if (active() && generation === selectionGeneration) { loading = false; update(); }
    }
  };
  const track = (job: JobRef | { jobId: string }, notify = false): void => {
    if (!active()) {
      const latest = context.state('install', 1, saved);
      if (!latest.jobs.some(task => task.jobId === job.jobId)) latest.jobs.push({ jobId: job.jobId, actionId: '' });
      context.saveState('install', 1, latest);
      return;
    }
    if (!tracked.some(task => task.jobId === job.jobId)) tracked.unshift({ jobId: job.jobId, actionId: '' });
    persist();
    if (notify) {
      context.notify(tr('任务已提交到后台执行。', 'Task submitted to background runner.'));
    }
    update();
  };
  const untrack = (jobId: string): void => {
    const index = tracked.findIndex(item => item.jobId === jobId);
    if (index >= 0) {
      tracked.splice(index, 1);
      delete snapshots[jobId];
      delete progressEvents[jobId];
      delete taskErrors[jobId];
      persist();
    }
  };
  const poll = async (): Promise<void> => {
    if (pollPending || !active() || !tracked.length) return;
    const watched = tracked.filter(task => !finished(snapshots[task.jobId])
      && taskErrors[task.jobId]?.kind !== 'job-not-found'
      && activeProgress?.jobId !== task.jobId);
    if (!watched.length) return;
    pollPending = true;
    try {
      for (const task of watched) {
        try {
          let afterSeq = snapshots[task.jobId]?.lastSeq ?? 0;
          let lastEvent: JobEvent | undefined = progressEvents[task.jobId];
          let page = await context.call('jobs.watch', { jobId: task.jobId, afterSeq, limit: 200 });
          for (;;) {
            if (!active()) return;
            for (const event of page.events) {
              if (typeof event.details?.actionId === 'string') task.actionId = event.details.actionId;
              lastEvent = foldInstallJobProgressEvent(lastEvent, event);
            }
            if (page.nextAfterSeq >= page.snapshot.lastSeq || page.nextAfterSeq <= afterSeq) break;
            afterSeq = page.nextAfterSeq;
            page = await context.call('jobs.watch', { jobId: task.jobId, afterSeq, limit: 200 });
          }
          if (!tracked.includes(task) || finished(snapshots[task.jobId])) continue;
          if (lastEvent) progressEvents[task.jobId] = lastEvent;
          // Show failures observed here, not every historical failure on page load.
          if (page.snapshot.state === 'failed' && !error && !activeProgress && (snapshots[task.jobId] || !savedTasks.has(task))) {
            showJobFailure(page.snapshot);
          } else {
            snapshots[task.jobId] = page.snapshot;
            delete taskErrors[task.jobId];
          }
        } catch (cause) {
          if (active() && tracked.includes(task) && !finished(snapshots[task.jobId])) {
            taskErrors[task.jobId] = presentUiError(cause, 'host', { operation: tr('查询安装任务', 'Check installation task') });
          }
        }
      }
      if (active()) { persist(); update(); }
    } finally { pollPending = false; }
  };
  const buildMetadataOverrides = (): Record<string, InstallInputMetadataOverride> => {
    const overrides: Record<string, InstallInputMetadataOverride> = {};
    for (const [modId, item] of Object.entries(metadata)) {
      const auto = detectedInputs[modId];
      const override: InstallInputMetadataOverride = {};
      if (item.format && item.format !== auto?.format) override.format = item.format;
      if (auto?.verified ? item.audioOnlyHint !== auto.audioOnlyHint : item.audioOnlyHint) {
        override.audioOnlyHint = item.audioOnlyHint;
      }
      if (override.format !== undefined || override.audioOnlyHint !== undefined) {
        overrides[modId] = override;
      }
    }
    return overrides;
  };
  const oneClickInstall = async (): Promise<void> => {
    if (metadataProfileId !== profileId || loading) {
      throw new UserFacingError(tr('请等待当前配置读取完成。', 'Wait for the current profile to finish loading.'));
    }
    const selected = profiles.find(item => item.profileId === profileId);
    if (!selected || !installationId || !variantId) {
      throw new UserFacingError(tr('请先选择游戏配置和安装目录。', 'Select a profile and installation folder first.'));
    }
    const generation = selectionGeneration;
    const content = await context.call('profiles.contentState', { profileId: selected.profileId });
    if (!active() || generation !== selectionGeneration) return;
    if (!content.writable) {
      throw new UserFacingError(tr('其他任务正在修改此配置。请先完成或取消该任务，再安装。', 'Another task is modifying this profile. Finish or cancel that task before installing.'));
    }
    status = '';
    activeProgress = { label: tr('准备模组', 'Preparing mods') };
    update();
    const outcome = await runOneClickInstall(context, {
      gameId,
      installationId,
      variantId,
      profileId: selected.profileId,
      profileRevision: selected.revision,
      profileDisplayName: selected.displayName,
      contentRevision: content.contentRevision,
      overrides: buildMetadataOverrides(),
      isSelected: () => active() && generation === selectionGeneration,
      onProgress: progress => { activeProgress = progress; update(); },
      onTrackDownload: jobId => track({ jobId }),
      onTrackPlan: jobId => track({ jobId }),
      onPlanFinished: jobId => untrack(jobId),
      onApplySubmitted: applyJob => track(applyJob),
      resolveSourceId: item => mods.find(mod => mod.profileModId === item.profileModId)?.mod.sourceId,
      resolveModName: modId => mods.find(mod => mod.profileModId === modId)?.displayName,
      waitForCompletion: true,
    });
    if (!active()) return;
    if (outcome.outcome === 'cancelled') {
      status = tr('已取消安装。', 'Installation was canceled.');
      update();
      return;
    }
    if (outcome.outcome === 'aborted') {
      if (outcome.reason === 'content-changed') {
        throw new UserFacingError(tr('配置内容已变化，请刷新配置并核对启用的模组后再安装。', 'The profile changed. Refresh and review the enabled mods before installing.'));
      }
      update();
      return;
    }
    if (outcome.finalSnapshot && outcome.finalSnapshot.state !== 'succeeded') {
      showJobFailure(outcome.finalSnapshot);
      return;
    }
    if (outcome.finalSnapshot) rememberSnapshot(outcome.finalSnapshot);
    activeProgress = undefined;
    try {
      await Promise.all([loadReceipts(), loadProfile(), poll()]);
    } catch (cause) {
      if (active()) error = presentUiError(cause, 'host', { operation: tr('刷新安装后的配置', 'Refresh profile after installation') });
    }
    if (!active()) return;
    if (outcome.finalSnapshot?.state === 'succeeded') {
      status = tr(`已将「${selected.displayName}」成功安装到游戏目录。`, `Installed “${selected.displayName}” to your game folder.`);
      context.notify(status, tr('安装完成', 'Installation complete'));
    }
    update();
  };
  const oneClickPack = async (): Promise<void> => {
    if (metadataProfileId !== profileId || loading) {
      throw new UserFacingError(tr('请等待当前配置读取完成。', 'Wait for the current profile to finish loading.'));
    }
    const selected = profiles.find(item => item.profileId === profileId);
    if (!selected || !installationId || !variantId) {
      throw new UserFacingError(tr('请先选择游戏配置和安装目录。', 'Select a profile and installation folder first.'));
    }
    const generation = selectionGeneration;
    const content = await context.call('profiles.contentState', { profileId: selected.profileId });
    if (!active() || generation !== selectionGeneration) return;
    if (!content.writable) {
      throw new UserFacingError(tr('其他任务正在修改此配置。请先完成或取消该任务，再打包。', 'Another task is modifying this profile. Finish or cancel that task before packaging.'));
    }
    status = '';
    activeProgress = { label: tr('准备模组', 'Preparing mods') };
    update();
    const prepared = await prepareInstallInputs(context, {
      profileId: selected.profileId,
      contentRevision: content.contentRevision,
      overrides: buildMetadataOverrides(),
      isSelected: () => active() && generation === selectionGeneration,
      onProgress: progress => { activeProgress = progress; update(); },
      onTrackDownload: jobId => track({ jobId }),
      resolveSourceId: item => mods.find(mod => mod.profileModId === item.profileModId)?.mod.sourceId,
      resolveModName: modId => mods.find(mod => mod.profileModId === modId)?.displayName,
    });
    if (!prepared || !active()) return;
    activeProgress = { label: tr('准备打包模组', 'Preparing to package mods') };
    update();
    const settings = await context.request<{ values: Record<string, Json>; revision: number }>('settings.get', {
      scope: { kind: 'game', gameId },
      section: 'game',
    });
    if (!active() || generation !== selectionGeneration) return;
    const packJob = await context.request<JobRef>('mods.pack', {
      profileId: selected.profileId,
      revision: selected.revision,
      contentRevision: prepared.contentRevision,
      gameId,
      installationId,
      options: {
        variantId,
        settingsRevision: settings.revision,
        settings: settings.values,
        inputMetadata: prepared.inputMetadata,
      },
    }, crypto.randomUUID());
    track(packJob);
    const { snapshot } = await waitForInstallJob(context, packJob.jobId, {
      progress: progress => { activeProgress = progress; update(); },
      stopOnAwaitingApproval: false,
      maxAttempts: Infinity,
    });
    if (!active()) return;
    if (snapshot.state === 'succeeded') {
      rememberSnapshot(snapshot);
      status = tr(`已完成「${selected.displayName}」的独立打包（未写入游戏目录）。`, `Packaged “${selected.displayName}” without modifying the game folder.`);
      context.notify(status, tr('打包完成', 'Packaging complete'));
    } else {
      showJobFailure(snapshot);
    }
    update();
  };
  const oneClickUninstall = async (item: InstallReceiptSummary): Promise<void> => {
    if (!installationId) return;
    status = '';
    const outcome = await runOneClickUninstall(context, {
      installationId,
      receiptId: item.receiptId,
      profileRevision: item.profileRevision,
      fileCount: item.fileCount,
      onProgress: progress => { activeProgress = progress; update(); },
      onTrackJob: jobId => track({ jobId }),
      waitForCompletion: true,
    });
    if (!active() || outcome.outcome === 'cancelled') return;
    if (outcome.finalSnapshot) rememberSnapshot(outcome.finalSnapshot);
    await Promise.all([loadReceipts(), poll()]);
    if (!active()) return;
    if (outcome.finalSnapshot?.state === 'succeeded') {
      status = tr('已卸载模组并恢复游戏目录。', 'Mods were uninstalled and the game folder was restored.');
      context.notify(status, tr('卸载完成', 'Uninstall complete'));
    } else if (outcome.finalSnapshot) {
      showJobFailure(outcome.finalSnapshot);
    }
    update();
  };
  const approveExternal = async (task: TrackedTask, snapshot: JobSnapshot): Promise<void> => {
    const action = await context.call('actions.get', { actionId: task.actionId });
    if (!active()) return;
    if (action.state !== 'pending'
      || !['install-approval', 'uninstall-approval'].includes(action.kind)
      || (action.kind === 'install-approval' ? snapshot.command !== 'install.plan' : snapshot.command !== 'install.uninstall')) {
      throw new UserFacingError(tr('此确认请求已过期或与任务不符，请刷新任务状态并核对当前请求。', 'This approval expired or does not match the task. Refresh task status and check the current request.'));
    }
    const plan = snapshot.result as InstallPlanResult | undefined;
    if (action.kind === 'install-approval' && (!plan?.planId || plan.planHash !== action.planHash)) {
      throw new UserFacingError(tr('安装计划已失效。请刷新任务，确认旧任务已结束或取消后再安装。', 'This installation plan is out of date. Refresh and check that the old task has finished or been canceled before installing again.'));
    }
    const isInstall = action.kind === 'install-approval';
    const { confirmed } = await openConfirmDialog({
      title: isInstall ? tr('确认安装模组到游戏', 'Install mods to game folder?') : tr('确认卸载模组', 'Uninstall installed mods?'),
      description: isInstall
        ? tr('确认将此待执行任务中的模组写入游戏目录？', 'Install the mods from this pending task into your game folder?')
        : tr('确认移除已安装模组并恢复游戏原状？', 'Remove the installed mods and restore your game folder?'),
      confirmText: isInstall ? tr('确认安装', 'Install') : tr('确认卸载', 'Uninstall'),
      content: isInstall ? renderPreservedUe4ssModWarning(snapshot.result) : undefined,
      cancelText: tr('取消', 'Cancel'),
      danger: !isInstall,
      signal: context.signal,
    });
    if (!active()) return;
    if (!confirmed) {
      await context.call('actions.reject', {
        actionId: action.actionId,
        expectedRevision: action.revision,
        reason: tr('用户取消操作', 'User canceled operation'),
      }, crypto.randomUUID());
      await poll();
      return;
    }
    await context.call('actions.approve', {
      actionId: action.actionId,
      expectedRevision: action.revision,
      response: { approved: true },
    }, crypto.randomUUID());
    if (!active()) return;
    if (isInstall) {
      track(await context.call('install.apply', {
        planId: plan!.planId,
        planHash: plan!.planHash,
        approvalRef: action.actionId,
      }, crypto.randomUUID()));
    }
    await Promise.all([loadReceipts(), poll()]);
  };

  function renderModStatusTag(mod: ModSummary) {
    if (detectionFailure) return h(Antd.Tag, null, tr('未能检查', 'Not checked'));
    const info = detectedInputs[mod.profileModId];
    const overrideFormat = metadata[mod.profileModId]?.format;
    if (info?.verified) {
      const fmt = formatModInputFormat(overrideFormat || info.format);
      if (fmt) return h(Antd.Tag, { color: 'success' }, tr(`已就绪 · ${fmt}`, `Ready · ${fmt}`));
      return h(Antd.Tag, { color: 'warning' }, tr('格式未识别', 'Unrecognized format'));
    }
    if (info?.legacyCacheAvailable) {
      return h(Antd.Tag, { color: 'cyan' }, tr('安装时自动恢复缓存', 'Auto-restore cache'));
    }
    const source = info?.sourceId ?? mod.mod.sourceId;
    if (source && ONLINE_SOURCES[source]) {
      return h(Antd.Tag, { color: 'processing' }, tr('安装时自动下载', 'Auto-download on install'));
    }
    return h(Antd.Tag, { color: 'error' }, tr('文件缺失', 'Missing file'));
  }

  function View() {
    const [, setTick] = React.useState(0);
    redraw = () => setTick(value => value + 1);
    const descriptor = descriptors.find(item => item.gameId === gameId);
    const enabledMods = mods.filter(item => item.enabled);
    const selectedInstallation = installations.find(item => item.installationId === installationId);
    const hasInstallation = selectedInstallation?.state === 'configured' && Boolean(selectedInstallation.rootPath?.trim());
    const receipt = installedReceipt;
    const canInstall = Boolean(descriptor && profileId && hasInstallation && variantId && metadataProfileId === profileId && !loading);
    const pendingTasks = tracked.filter(task => !finished(snapshots[task.jobId])
      && task.jobId !== activeProgress?.jobId && task.jobId !== failedTaskId);
    const hasFinishedTasks = tracked.some(task => finished(snapshots[task.jobId]));
    const activeDetail = activeProgress ? formatInstallProgressDetail(activeProgress) : '';

    const pageActionsNode = h(Antd.Space, { wrap: false },
      h(Antd.Button, { icon: h(Icons.ReloadOutlined), disabled: busy, onClick: () => run(async () => { await loadGame(); await poll(); }) }, tr('刷新', 'Refresh')),
      h(Antd.Button, {
        icon: h(Icons.InboxOutlined),
        disabled: busy || !canInstall,
        onClick: () => run(oneClickPack, jobCommandLabels['mods.pack']),
      }, tr('仅打包', 'Package only')),
      h(Antd.Button, {
        type: 'primary',
        className: 'glass-primary-action',
        icon: h(Icons.DownloadOutlined),
        disabled: busy || !canInstall,
        onClick: () => run(oneClickInstall, jobCommandLabels['install.apply']),
      }, tr('一键安装到游戏', 'Install mods to game')));
    return h('div', { className: 'mintcat-install-page' },
      context.pageActions
        ? createPortal(pageActionsNode, context.pageActions)
        : h('div', { className: 'mintcat-install-header' }, pageActionsNode),
      error ? h(UiErrorNotice, { error, onClose: () => { error = undefined; failedTaskId = undefined; update(); } })
        : status ? h('div', { role: 'status', className: 'mintcat-install-status' }, status) : null,
      activeProgress && !error ? h('div', { className: 'mintcat-install-progress-banner', role: 'status', 'aria-live': 'polite' },
        h('div', { className: 'mintcat-install-progress-row' },
          h(Antd.Spin, { size: 'small' }),
          h('span', { className: 'mintcat-install-progress-label' }, activeProgress.label),
          activeProgress.percent !== undefined ? h('span', { className: 'mintcat-install-progress-pct' }, `${activeProgress.percent}%`) : null),
        activeDetail ? h('span', null, activeDetail) : null,
        activeProgress.percent !== undefined
          ? h(Antd.Progress, { percent: activeProgress.percent, size: 'small', showInfo: false })
          : null) : null,
      h('section', { className: 'mintcat-install-section' },
      h(Antd.Form, { layout: 'vertical' },
        h('div', { className: 'mintcat-install-targets' },
          !document.getElementById('mc-game-switcher') ? h(Antd.Form.Item, { label: tr('游戏', 'Game') }, h(Antd.Select<string>, {
            value: gameId || undefined,
            disabled: busy || loading,
            options: descriptors.map(item => ({ value: item.gameId, label: item.displayName })),
            placeholder: tr('没有可用游戏插件', 'No game plugins'),
            'aria-label': tr('游戏', 'Game'),
            onChange: (value: string) => { gameId = value; run(loadGame); },
          })) : null,
          h(Antd.Form.Item, { label: tr('配置', 'Profile') }, h(Antd.Select<string>, {
            value: profileId || undefined,
            disabled: busy || loading || !profiles.length,
            options: profiles.map(item => ({ value: item.profileId, label: item.displayName })),
            placeholder: tr('请选择配置', 'Select a profile'),
            'aria-label': tr('配置', 'Profile'),
            onChange: (value: string) => { profileId = value; run(loadProfile); },
          })),
          h(Antd.Form.Item, { label: tr('游戏安装目录', 'Game installation folder') }, h(Antd.Select<string>, {
            value: installationId || undefined,
            disabled: busy || loading || !installations.length,
            options: installations.map(item => ({ value: item.installationId, label: item.rootPath || tr('目录信息不可用', 'Folder information unavailable') })),
            placeholder: tr('尚未关联游戏安装目录', 'No game installation folder linked'),
            'aria-label': tr('游戏安装目录', 'Game installation folder'),
            onChange: (value: string) => { installationId = value; persist(); run(loadReceipts); },
          })),
          h(Antd.Form.Item, { label: tr('游戏版本', 'Game variant') }, h(Antd.Select<string>, {
            value: variantId || undefined,
            disabled: busy || loading || !descriptor,
            options: (descriptor?.variants ?? []).map(item => ({ value: item.variantId, label: item.displayName })),
            placeholder: tr('请选择游戏版本', 'Select a game variant'),
            'aria-label': tr('游戏版本', 'Game variant'),
            onChange: (value: string) => { variantId = value; error = undefined; failedTaskId = undefined; status = ''; persist(); update(); },
          })))),
      !error && descriptor && !loading && !hasInstallation ? h(Antd.Alert, {
        type: 'warning',
        showIcon: true,
        title: tr('尚未设置游戏安装目录', 'No game installation folder linked'),
        description: tr('选择游戏所在的文件夹，验证并关联后即可安装。', 'Choose the game folder, then verify and link it before installing.'),
        action: h(Antd.Button, { size: 'small', href: `#/mintcat.library/game-directories?gameId=${encodeURIComponent(gameId)}` },
          tr('关联游戏', 'Link game')),
      }) : !error && !canInstall && !loading && !status ? h(Antd.Alert, {
        type: 'info',
        showIcon: true,
        style: { marginBottom: 12 },
        title: tr('请先关联游戏安装目录并选择配置，即可一键安装。', 'Link a game installation folder and select a profile to enable one-click installation.'),
      }) : null,
      detectionFailure && !error ? h(UiErrorNotice, {
        error: detectionFailure,
        actions: h(Antd.Button, { size: 'small', disabled: busy || loading, onClick: () => run(loadProfile) }, tr('重新检查文件', 'Check files again')),
      }) : null,
      enabledMods.length ? h('details', { className: 'mintcat-install-inputs' },
        h('summary', null, tr(`已启用 ${enabledMods.length} 个模组`, `${enabledMods.length} enabled mods`)),
        h('div', { className: 'mintcat-install-mod-list' }, ...enabledMods.map(mod =>
        h('div', { key: mod.profileModId, className: 'mintcat-install-mod-row' },
          h('span', { className: 'mintcat-install-mod-name' }, mod.displayName),
          renderModStatusTag(mod)))))
        : canInstall ? h('div', { className: 'mintcat-install-empty-hint' }, tr('当前配置没有已启用的模组。安装前请确认是否要应用空配置。', 'No mods are enabled. Check that you want to apply an empty profile before installing.')) : null),
      hasInstallation ? h('section', { className: 'mintcat-install-section' },
      h('div', { className: 'mintcat-install-section-head' },
        h('h3', null, tr('安装状态', 'Installation status')),
        h(Antd.Button, { size: 'small', type: 'text', icon: h(Icons.ReloadOutlined), disabled: busy, onClick: () => run(loadReceipts) }, tr('刷新状态', 'Refresh status'))),
      receiptFailure && !error ? h(UiErrorNotice, { error: receiptFailure })
        : receipt === undefined ? null : receipt ? h(Antd.Flex, {
          align: 'center', justify: 'space-between', wrap: true, gap: 8,
        },
        h(Antd.Space, { size: 8 },
          h(Antd.Tag, { color: reinstallNotice ? 'warning' : 'success' }, reinstallNotice ?? tr('已安装', 'Installed')),
          h('span', null, formatReceiptFiles(receipt))),
        h(Antd.Button, {
          size: 'small',
          danger: true,
          icon: h(Icons.DeleteOutlined),
          disabled: busy || !installationId,
          onClick: () => run(() => oneClickUninstall(receipt), jobCommandLabels['install.uninstall']),
        }, tr('一键卸载', 'Uninstall')))
        : h('div', { className: 'mintcat-install-clean-state' },
        tr('当前游戏目录未安装模组', 'No mods installed in this game folder.'))) : null,
      pendingTasks.length ? h('section', { className: 'mintcat-install-section' },
        h('h3', null, tr('待处理任务', 'Pending tasks')),
        h('div', { className: 'mintcat-install-task-list' }, ...pendingTasks.map(task => {
        const snapshot = snapshots[task.jobId];
        const issue = taskErrors[task.jobId];
        const missing = issue?.kind === 'job-not-found';
        const protectedTask = task.actionId || (snapshot && ['awaiting-approval', 'recovery-required', 'committing'].includes(snapshot.state));
        if (issue) {
          const removable = missing && !protectedTask;
          return h(UiErrorNotice, {
            key: task.jobId, error: issue, hideAction: missing,
            actions: removable ? h(Antd.Button, { size: 'small', onClick: () => { untrack(task.jobId); update(); } },
              tr('移除本地记录', 'Dismiss local record'))
              : missing || issue.action !== 'diagnostics'
                ? h(Antd.Button, { size: 'small', onClick: () => navigateUi('diagnostics') }, tr('检查后台', 'Check connection')) : null,
          });
        }
        if (snapshot?.state === 'recovery-required') return h(UiErrorNotice, { key: task.jobId, error: jobFailure(snapshot) });
        const progress = snapshot ? formatInstallJobProgress(snapshot, progressEvents[task.jobId]) : undefined;
        const detail = progress ? formatInstallProgressDetail(progress) : '';
        return h('div', { key: task.jobId, className: 'mintcat-install-task-item' },
          h('div', { className: 'mintcat-install-task-meta' },
            h('strong', null, snapshot ? jobCommandLabels[snapshot.command] ?? tr('后台任务', 'Background task') : tr('后台任务', 'Background task')),
            h(Antd.Tag, {
              color: snapshot?.state === 'awaiting-approval' ? 'warning' : snapshot?.state === 'failed' ? 'error' : 'processing',
            }, progress?.messageKey ? progress.label : snapshot ? jobStateLabels[snapshot.state] : tr('读取中', 'Loading')),
            detail ? h('span', null, detail) : null),
          h(Antd.Space, { size: 8 },
            snapshot?.state === 'awaiting-approval' && snapshot.command === 'library.download.apply'
              ? h(Antd.Button, { size: 'small', onClick: () => navigateUi('downloads') }, tr('查看并确认', 'Review download'))
              : snapshot?.state === 'awaiting-approval' && task.actionId
              ? h(Antd.Button, {
                size: 'small',
                type: 'primary',
                disabled: busy,
                onClick: () => run(() => approveExternal(task, snapshot), snapshot.command === 'install.plan'
                  ? tr('确认安装', 'Confirm installation') : tr('确认卸载', 'Confirm uninstall')),
              }, tr('确认执行', 'Confirm')) : null,
            snapshot && !['succeeded', 'cancelled', 'failed', 'recovery-required'].includes(snapshot.state)
              ? h(Antd.Button, {
                size: 'small',
                disabled: busy,
                onClick: () => run(async () => {
                  await context.call('jobs.cancel', { jobId: task.jobId, expectedRevision: snapshot.lastSeq }, crypto.randomUUID());
                  await poll();
                }, tr('取消任务', 'Cancel task')),
              }, tr('取消', 'Cancel')) : null));
      }))) : null,
      h('details', { className: 'mintcat-install-advanced' },
        h('summary', null, tr('高级选项与排障', 'Advanced options & troubleshooting')),
        h('div', { className: 'mintcat-install-advanced-body' },
          enabledMods.length ? h('div', { className: 'mintcat-install-advanced-section' },
            h('div', { className: 'mintcat-install-advanced-title' }, tr('手动指定模组格式（通常无需修改）', 'Manual mod format overrides (usually automatic)')),
            h(Antd.Table<ModSummary>, {
              size: 'small',
              rowKey: 'profileModId',
              dataSource: enabledMods,
              pagination: false,
              columns: [
                { title: tr('模组', 'Mod'), dataIndex: 'displayName' },
                {
                  title: tr('输入格式', 'Format'),
                  width: 190,
                  render: (_: unknown, mod: ModSummary) => h(Antd.Select<string>, {
                    style: { width: '100%' },
                    size: 'small',
                    value: metadata[mod.profileModId]?.format || undefined,
                    placeholder: tr('自动识别', 'Auto'),
                    'aria-label': tr(`${mod.displayName} 的输入格式`, `Input format for ${mod.displayName}`),
                    disabled: busy,
                    options: [
                      { value: 'pak', label: tr('PAK 文件（.pak）', 'PAK file (.pak)') },
                      { value: 'zip', label: tr('ZIP 压缩包（.zip）', 'ZIP archive (.zip)') },
                      { value: 'directory-snapshot', label: tr('目录快照', 'Directory snapshot') },
                    ],
                    onChange: (value: string) => { metadata[mod.profileModId].format = value; persist(); update(); },
                  }),
                },
                {
                  title: tr('标记为纯音频模组', 'Mark as audio-only'),
                  width: 120,
                  align: 'center' as const,
                  render: (_: unknown, mod: ModSummary) => h(Antd.Checkbox, {
                    checked: metadata[mod.profileModId]?.audioOnlyHint,
                    ...{ 'aria-label': tr(`${mod.displayName} 标记为纯音频模组`, `Mark ${mod.displayName} as audio-only`) },
                    disabled: busy,
                    onChange: (event: { target: { checked: boolean } }) => { metadata[mod.profileModId].audioOnlyHint = event.target.checked; persist(); update(); },
                  }),
                },
              ],
            })) : null,
          h('div', { className: 'mintcat-install-advanced-section' },
            h('div', { className: 'mintcat-install-advanced-head' },
              h('span', { className: 'mintcat-install-advanced-title' }, tr('后台任务记录', 'Background job history')),
              hasFinishedTasks ? h(Antd.Button, {
                size: 'small',
                onClick: () => {
                  for (let index = tracked.length - 1; index >= 0; index--) {
                    const { jobId } = tracked[index];
                    if (!finished(snapshots[jobId])) continue;
                    tracked.splice(index, 1);
                    delete snapshots[jobId];
                    delete progressEvents[jobId];
                    delete taskErrors[jobId];
                  }
                  persist();
                  update();
                },
              }, tr('清除已结束记录', 'Clear finished tasks')) : null),
            h(Antd.Space.Compact, { style: { width: '100%', marginBottom: 10 } },
              h(Antd.Input, {
                size: 'small',
                value: existingJob,
                placeholder: tr('输入任务 ID 以查看详情', 'Enter a job ID to inspect'),
                'aria-label': tr('已有任务 ID', 'Existing job ID'),
                disabled: busy,
                onChange: (event: { target: { value: string } }) => { existingJob = event.target.value; update(); },
              }),
              h(Antd.Button, {
                size: 'small',
                disabled: busy || !existingJob.trim(),
                onClick: () => run(async () => {
                  const snapshot = await context.call('jobs.get', { jobId: existingJob.trim() });
                  if (!active()) return;
                  if (!['install.plan', 'mods.pack', 'install.apply', 'install.uninstall'].includes(snapshot.command)) {
                    throw new UserFacingError(tr('此任务不是安装或打包操作，请核对要查询的任务编号。', 'This is not an installation or packaging job. Check the task number.'));
                  }
                  track(snapshot);
                  existingJob = '';
                  if (snapshot.state === 'failed') showJobFailure(snapshot);
                  await poll();
                }, tr('查询安装任务', 'Check installation task')),
              }, tr('查询', 'Inspect'))),
            tracked.length ? h(Antd.Collapse, {
              size: 'small',
              items: tracked.map(task => {
                const snapshot = snapshots[task.jobId];
                return {
                  key: task.jobId,
                  label: h(Antd.Space, null,
                    h('strong', null, snapshot ? jobCommandLabels[snapshot.command] ?? tr('后台任务', 'Background task') : tr('后台任务', 'Background task')),
                    h(Antd.Tag, {
                      color: snapshot?.state === 'awaiting-approval' ? 'warning' : snapshot?.state === 'succeeded' ? 'success' : snapshot?.state === 'failed' ? 'error' : 'processing',
                    }, taskErrors[task.jobId] ? tr('状态未知', 'Status unknown') : snapshot ? jobStateLabels[snapshot.state] : tr('读取中', 'Loading'))),
                  children: h('div', null,
                    snapshot ? h('p', null, tr('更新时间：', 'Updated: '), new Date(snapshot.updatedAt).toLocaleString(getUiLanguage())) : null,
                    snapshot?.state === 'failed' && failedTaskId !== task.jobId
                      ? h(UiErrorNotice, { error: jobFailure(snapshot) }) : null),
                };
              }),
            }) : h(Antd.Typography.Text, { type: 'secondary' }, tr('暂无任务记录', 'No recent jobs'))))));
  }

  const view = mountReactView(root, h(View));
  const refreshModules = async (): Promise<void> => {
    const current = await context.request<GameModuleList>('modules.list', {});
    if (!active()) return;
    const previous = JSON.stringify(descriptors.find(item => item.gameId === gameId));
    descriptors = current.modules.flatMap(module => module.enabled && module.game?.descriptor ? [module.game.descriptor] : []);
    gameId = descriptors.some(item => item.gameId === gameId) ? gameId : descriptors[0]?.gameId ?? '';
    if (previous !== JSON.stringify(descriptors.find(item => item.gameId === gameId)) || !profiles.length) await loadGame();
    update();
  };
  const subscription = context.onInventoryChanged(refreshModules);
  const unsubscribe = subscribeUiSelection(next => {
    if (!active() || next.gameId === gameId || !descriptors.some(game => game.gameId === next.gameId)) return;
    if (busy || loading) { selection(); return; }
    gameId = next.gameId;
    profileId = next.profileId ?? '';
    run(loadGame);
  });
  const timer = context.interval(poll, 1000);
  run(async () => { await refreshModules(); await poll(); });
  return {
    dispose() {
      persist();
      alive = false;
      ++selectionGeneration;
      subscription.dispose();
      unsubscribe();
      timer.dispose();
      view.dispose();
    },
  };
}
