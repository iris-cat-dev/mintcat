import type { ChangeEvent, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode, SyntheticEvent } from 'react';
import type { GroupSummary, ModRef, ProfileSummary, SourceSearchItem } from '@mintcat/sdk-ts';
import {
  copyTextToClipboard,
  getLastUiSelection,
  getSearchShortcutLabel,
  getSharedRuntime,
  getUiLanguage,
  getSourceAuthGuide,
  getSourceDisplayName,
  isRemoteSourceId,
  mountReactView,
  navigateUi,
  openExternalUrl,
  presentUiError,
  publishUiSelection,
  safeDiagnosticText,
  tr,
  UiErrorAction,
  UiErrorDetails,
  UiErrorNotice,
  validateSourceCredentialInput,
  waitForInstallJob,
} from '@mintcat/sdk-ui';
import type {
  Disposable,
  GameModuleList,
  GameUiDescriptor,
  RemoteSourceId,
  UiContext,
  UiErrorContext,
  UiErrorPresentation,
} from '@mintcat/sdk-ui';

function publicWebUrl(value?: string): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
    if (url.username || url.password || /(?:token|signature|api[_-]?key|secret|auth)=/i.test(url.hash)) return;
    for (const key of url.searchParams.keys()) if (/token|signature|api[_-]?key|secret|auth/i.test(key)) return;
    return url.href;
  } catch { return; }
}

export async function mountSearch(root: HTMLElement, context: UiContext): Promise<Disposable> {
  const SEARCH_CACHE_TTL_MS = 60_000;
  const { React, Antd, Icons, createPortal } = getSharedRuntime();
  const h = React.createElement;
  const saved = context.state('search', 1, { gameId: '', profileId: '', sourceId: '', query: '', sort: 'default' });
  const gameHost = document.getElementById('mc-game-switcher');
  const lastSelection = getLastUiSelection();
  let alive = true;
  const active = (): boolean => alive && !context.signal.aborted;
  let gameId = lastSelection?.gameId || saved.gameId, profileId = lastSelection?.profileId ?? saved.profileId;
  let sourceId = saved.sourceId, query = saved.query, sort = saved.sort || 'default';
  let includeDependencies = true;
  let descriptors: GameUiDescriptor[] = [];
  let hasLoadedModules = false;
  let availableSources = new Set<string>();
  let sourceCredentials = new Map<string, boolean>();
  let profiles: ProfileSummary[] = [], items: SourceSearchItem[] = [];
  let targetGroups: GroupSummary[] = [], targetGroupsLoading = false, targetGroupId: string | undefined;
  let groupsGeneration = 0;
  let cursor: string | undefined, requestGeneration = 0, bindingGeneration = 0, existingModsGeneration = 0;
  let loading = false, bindingsLoading = false, adding = false, addingKey = '', searched = false, error: UiErrorPresentation | undefined, errorContext: UiErrorContext = 'search';
  let profileHint = '', enrolled = false, status = '', filter = '', selected: SourceSearchItem | undefined;
  let profileError: UiErrorPresentation | undefined, groupsError: UiErrorPresentation | undefined;
  let profileLoading = false, stopBatch = false;
  let existingModKeys = new Set<string>();
  const submitted = new Set<string>(), checked = new Set<string>();
  let anchor = '';
  const clearChecks = (): void => { checked.clear(); anchor = ''; };
  let copiedUrl = '', copyResetTimer: ReturnType<typeof setTimeout> | undefined;
  let credentialInput = '', credentialSaving = false, credentialClearing = false;
  let credentialError: '' | UiErrorPresentation = '';
  let credentialModalSource: RemoteSourceId | undefined;
  let redraw = (): void => {};
  const update = (): void => { if (active()) redraw(); };
  const clearCopyTimer = (): void => {
    if (copyResetTimer !== undefined) { clearTimeout(copyResetTimer); copyResetTimer = undefined; }
    copiedUrl = '';
  };
  const resetCredentialDraft = (): void => {
    credentialInput = '';
    credentialError = '';
  };
  const openPortalUrl = (url: string): void => {
    void openExternalUrl(url).catch(cause => {
      const target = credentialModalSource ?? sourceId;
      if (!active() || !isRemoteSourceId(target) || getSourceAuthGuide(target)?.portalUrl !== url) return;
      credentialError = {
        ...presentUiError(cause, 'host', { operation: tr('打开凭据获取页面', 'Open credential portal'), sensitive: true }),
        description: tr('无法自动打开浏览器。请复制链接后手动访问。', 'Could not open the browser. Copy the link and open it manually.'),
      };
      update();
    });
  };
  const copyPortalUrl = (url: string): void => {
    void copyTextToClipboard(url).then(copied => {
      if (!active()) return;
      if (!copied) { context.notify(tr('复制失败，请手动选中链接复制。', 'Could not copy the link. Select and copy it manually.')); return; }
      clearCopyTimer();
      copiedUrl = url;
      context.notify(tr('已复制凭据获取链接。', 'Credential portal link copied.'));
      update();
      copyResetTimer = setTimeout(() => { copyResetTimer = undefined; copiedUrl = ''; update(); }, 2_000);
    });
  };
  const persist = (): void => context.saveState('search', 1, { gameId, profileId, sourceId, query, sort });
  const selection = (): void => {
    const descriptor = descriptors.find(item => item.gameId === gameId);
    if (descriptor) publishUiSelection({ gameId, gameName: descriptor.displayName, profileId: profileId || undefined });
  };
  const clearResults = (): void => {
    ++requestGeneration;
    clearCopyTimer(); resetCredentialDraft(); clearChecks();
    credentialModalSource = undefined; filter = ''; loading = false; searched = false;
    cursor = undefined; items = []; selected = undefined; error = undefined; status = ''; update();
  };
  const fail = (cause: unknown, scope: UiErrorContext, operation?: string, modName?: string, impact?: string, sensitive = scope !== 'bindings'): void => {
    const name = sensitive && modName && safeDiagnosticText(modName);
    error = presentUiError(cause, scope, {
      operation: operation && name ? tr(`${operation}「${name}」`, `${operation} “${name}”`) : operation,
      modName: sensitive ? undefined : modName, impact, sensitive,
    });
    errorContext = scope; status = ''; update();
  };
  const run = (action: () => Promise<void>, operation: UiErrorContext = 'search'): void => context.guard(async () => {
    const generation = bindingGeneration, searchGeneration = requestGeneration, currentGame = gameId;
    try { await action(); } catch (cause) {
      if (active() && generation === bindingGeneration && searchGeneration === requestGeneration && currentGame === gameId) fail(cause, operation);
    }
  })();
  const saveCredential = async (targetSourceId: RemoteSourceId, autoReloadSearch: boolean): Promise<void> => {
    if (credentialSaving || credentialClearing) return;
    const validated = validateSourceCredentialInput(credentialInput);
    const name = getSourceDisplayName(targetSourceId);
    const operation = tr(`保存 ${name} 凭据`, `Save ${name} credentials`);
    if (!validated.ok) {
      credentialError = {
        kind: 'source-credential-invalid', title: tr(`${operation}：格式无效`, `${operation}: Invalid format`),
        description: validated.message, retryable: false, diagnostics: [],
      };
      update();
      return;
    }
    credentialSaving = true;
    credentialError = '';
    update();
    try {
      const result = await context.call('sources.credentials.set', { sourceId: targetSourceId, secret: validated.value }, crypto.randomUUID());
      if (!active()) { resetCredentialDraft(); return; }
      sourceCredentials.set(result.sourceId, result.credentialConfigured);
      resetCredentialDraft();
      credentialModalSource = undefined;
      context.invalidate('');
      context.notify(tr(`已保存 ${getSourceDisplayName(targetSourceId)} 凭据到系统凭据库。`, `Saved the ${getSourceDisplayName(targetSourceId)} credentials to the system credential store.`));
      if (errorContext === 'add' && error?.kind === 'source-unauthorized') error = undefined;
      credentialSaving = false;
      update();
      if (autoReloadSearch && sourceId === targetSourceId && gameId) {
        await search();
      }
    } catch (cause) {
      if (!active()) return;
      const presented = presentUiError(cause, 'host', { operation, sensitive: true });
      credentialError = presented.kind === 'generic' ? {
        ...presented, description: tr('无法确认凭据是否已保存。请解锁系统凭据库，检查后台连接后再保存。', 'Could not confirm the credential was saved. Unlock the credential store and check the background connection before saving again.'),
      } : presented;
      credentialSaving = false;
      update();
    }
  };
  const clearCredential = async (targetSourceId: RemoteSourceId): Promise<void> => {
    if (credentialSaving || credentialClearing) return;
    credentialClearing = true;
    credentialError = '';
    update();
    try {
      const result = await context.call('sources.credentials.clear', { sourceId: targetSourceId }, crypto.randomUUID());
      if (!active()) return;
      sourceCredentials.set(result.sourceId, result.credentialConfigured);
      resetCredentialDraft();
      context.invalidate('');
      context.notify(tr(`已清除 ${getSourceDisplayName(targetSourceId)} 已保存的凭据。`, `Cleared the saved ${getSourceDisplayName(targetSourceId)} credential.`));
      credentialClearing = false;
      update();
    } catch (cause) {
      if (!active()) return;
      const name = getSourceDisplayName(targetSourceId);
      const presented = presentUiError(cause, 'host', { operation: tr(`清除 ${name} 凭据`, `Clear ${name} credentials`), sensitive: true });
      credentialError = presented.kind === 'generic' ? {
        ...presented, description: tr('请解锁系统凭据库，重新读取游戏与来源，核对凭据状态。', 'Unlock the system credential store, then reload games and sources to check credential status.'),
      } : presented;
      credentialClearing = false;
      update();
    }
  };
  const openCredentialModal = (targetSourceId: RemoteSourceId): void => {
    resetCredentialDraft();
    credentialModalSource = targetSourceId;
    update();
  };
  const closeCredentialModal = (): void => {
    if (credentialSaving || credentialClearing) return;
    resetCredentialDraft();
    credentialModalSource = undefined;
    update();
  };
  const loadBindings = async (): Promise<void> => {
    const generation = ++bindingGeneration;
    ++existingModsGeneration; ++groupsGeneration;
    clearResults(); profiles = []; profileHint = ''; profileError = undefined; profileLoading = false;
    existingModKeys.clear(); submitted.clear();
    const descriptor = descriptors.find(item => item.gameId === gameId);
    const currentGame = gameId, desiredProfile = profileId || saved.profileId, desiredSource = sourceId || saved.sourceId;
    profileId = ''; sourceId = descriptor?.sourceBindings.find(item => item.sourceId === desiredSource)?.sourceId ?? descriptor?.sourceBindings[0]?.sourceId ?? '';
    bindingsLoading = Boolean(descriptor);
    persist(); selection(); update();
    if (!descriptor) return;
    try {
      const games = await context.call('games.list', { gameId: currentGame, pageSize: 100 });
      if (!active() || generation !== bindingGeneration || currentGame !== gameId) return;
      const game = games.items.find(item => item.gameId === currentGame);
      enrolled = Boolean(game);
      let profileCursor: string | undefined;
      const loaded: ProfileSummary[] = [];
      // Signed game support allows browsing before an installation is enrolled.
      // Only enrolled games can have Library profiles.
      if (enrolled) {
        do {
          const result = await context.call('profiles.list', { gameId: currentGame, pageSize: 100, ...(profileCursor ? { cursor: profileCursor } : {}) });
          if (!active() || generation !== bindingGeneration || currentGame !== gameId) return;
          loaded.push(...result.items); profileCursor = result.nextCursor;
        } while (profileCursor);
        if (loaded.length === 0 && game && game.installations.length > 0) {
          try {
            const created = await context.call('profiles.create', {
              gameId: currentGame,
              name: 'Default',
              displayName: tr('默认配置', 'Default'),
              active: true,
            }, crypto.randomUUID());
            if (!active() || generation !== bindingGeneration || currentGame !== gameId) return;
            loaded.push(created);
          } catch (cause) {
            if (!active() || generation !== bindingGeneration || currentGame !== gameId) return;
            try {
              const retry = await context.call('profiles.list', { gameId: currentGame, pageSize: 100 });
              if (!active() || generation !== bindingGeneration || currentGame !== gameId) return;
              loaded.push(...retry.items);
              if (!loaded.length) profileError = presentUiError(cause, 'bindings', { operation: tr('创建默认配置', 'Create default profile') });
            } catch (lookupError) {
              if (!active() || generation !== bindingGeneration || currentGame !== gameId) return;
              profileError = presentUiError(lookupError, 'bindings');
            }
          }
        }
      }
      profiles = loaded; profileId = (profiles.find(item => item.profileId === desiredProfile) ?? profiles.find(item => item.active) ?? profiles[0])?.profileId ?? '';
      profileHint = profileId || profileError ? '' : enrolled
        ? tr('可浏览模组；当前暂无可用配置，请在模组管理中检查配置后再添加。', 'You can browse mods now. Open the Mod Library to check your profile before adding mods.')
        : tr('可浏览模组；请先在游戏设置中关联游戏安装目录，即可自动创建默认配置并添加模组。', 'You can browse mods now. Link your game installation folder in Game Settings to create a default profile and add mods.');
      persist(); selection(); update();
      if (profileId) void loadProfileMods(profileId);
      if (gameId && sourceId) {
        bindingsLoading = false;
        update();
        await search();
      }
    } catch (cause) {
      if (active() && generation === bindingGeneration && currentGame === gameId) fail(cause, 'bindings');
    } finally {
      if (active() && generation === bindingGeneration && currentGame === gameId) { bindingsLoading = false; update(); }
    }
  };
  const parseSort = (value: string): { sortField?: 'updated' | 'downloads' | 'subscribers' | 'rating' | 'name'; sortDirection?: 'ascending' | 'descending' } => {
    if (!value || value === 'default') return {};
    const [field, direction] = value.split(':');
    return {
      sortField: field as 'updated' | 'downloads' | 'subscribers' | 'rating' | 'name',
      sortDirection: direction as 'ascending' | 'descending',
    };
  };
  const formatCompactNumber = (value: number): string => {
    const language = getUiLanguage();
    if (language === 'en-US') return value.toLocaleString(language, { notation: 'compact' });
    if (value >= 100_000) return `${(value / 10_000).toFixed(1)}万`;
    if (value >= 10_000) return `${(value / 10_000).toFixed(2)}万`;
    if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
    return String(value);
  };
  const formatUnixDate = (seconds: number): string => {
    const ms = seconds > 10_000_000_000 ? seconds : seconds * 1000;
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return '';
    const language = getUiLanguage();
    return language === 'zh-CN'
      ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
      : date.toLocaleDateString(language);
  };
  const search = async (next = false): Promise<void> => {
    if (!gameId || !sourceId || adding) return;
    if (loading || (next && !cursor)) return;
    const generation = ++requestGeneration;
    const binding = descriptors.find(item => item.gameId === gameId)?.sourceBindings.find(item => item.sourceId === sourceId);
    const sortParams = parseSort(sort);
    const params = { sourceId, gameId, query, pageSize: 50, ...sortParams, ...(binding?.remoteGameKey ? { remoteGameKey: binding.remoteGameKey } : {}), ...(next && cursor ? { cursor } : {}) };
    loading = true; searched = true; error = undefined; status = '';
    if (!next) { items = []; cursor = undefined; clearChecks(); }
    update(); persist();
    try {
      const response = await context.query(JSON.stringify(params), () => context.call('sources.search', params), SEARCH_CACHE_TTL_MS);
      if (!active() || generation !== requestGeneration) return;
      const results = new Map((next ? items : []).map(item => [modRefKey(item.reference), item]));
      for (const item of response.items) results.set(modRefKey(item.reference), item);
      items = Array.from(results.values()); cursor = response.nextCursor;
    } catch (cause) {
      if (active() && generation === requestGeneration) fail(cause, 'search', next ? tr('加载更多模组', 'Load more mods') : tr('搜索模组', 'Search mods'));
    } finally { if (active() && generation === requestGeneration) { loading = false; update(); } }
  };
  const ROOT_GROUP_VALUE = '__root__';
  const modRefKey = (reference: ModRef): string => JSON.stringify([reference.sourceId, reference.remoteGameKey, reference.remoteModId]);
  const loadProfileMods = async (forProfileId: string): Promise<void> => {
    const gen = ++existingModsGeneration;
    profileLoading = true; profileError = undefined; existingModKeys.clear(); clearChecks(); update();
    try {
      let pageCursor: string | undefined;
      const keys = new Set<string>();
      do {
        const result = await context.call('mods.list', { profileId: forProfileId, pageSize: 100, ...(pageCursor ? { cursor: pageCursor } : {}) });
        if (!active() || gen !== existingModsGeneration || profileId !== forProfileId) return;
        for (const mod of result.items) keys.add(modRefKey(mod.mod));
        pageCursor = result.nextCursor;
      } while (pageCursor);
      existingModKeys = keys;
      for (const key of keys) submitted.delete(key);
    } catch (cause) {
      if (active() && gen === existingModsGeneration && profileId === forProfileId) profileError = presentUiError(cause, 'bindings', { operation: tr('读取配置中的模组', 'Load profile mods') });
    } finally {
      if (active() && gen === existingModsGeneration && profileId === forProfileId) { profileLoading = false; update(); }
    }
  };
  const loadTargetGroups = async (forProfileId: string): Promise<void> => {
    const gen = ++groupsGeneration;
    targetGroupId = undefined; groupsError = undefined; targetGroups = [];
    if (!forProfileId) {
      targetGroups = [];
      targetGroupsLoading = false;
      update();
      return;
    }
    targetGroupsLoading = true;
    update();
    try {
      const result = await context.call('groups.list', { profileId: forProfileId });
      if (!active() || gen !== groupsGeneration) return;
      targetGroups = result.items;
    } catch (cause) {
      if (!active() || gen !== groupsGeneration) return;
      groupsError = presentUiError(cause, 'bindings', { operation: tr('读取分组', 'Load groups') });
    } finally {
      if (active() && gen === groupsGeneration) {
        targetGroupsLoading = false;
        update();
      }
    }
  };
  interface GroupTreeNode {
    value: string;
    title: ReactNode;
    children?: GroupTreeNode[];
  }
  const buildGroupTree = (): GroupTreeNode[] => {
    const visited = new Set<string>();
    const walk = (parentId?: string): GroupTreeNode[] => targetGroups
      .filter(group => group.parentGroupId === parentId)
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .flatMap(group => {
        if (visited.has(group.groupId)) return [];
        visited.add(group.groupId);
        const children = walk(group.groupId);
        return [{
          value: group.groupId,
          title: h('span', { className: 'mintcat-search-tree-opt' }, h(Icons.FolderOutlined), ' ', group.name),
          ...(children.length ? { children } : {}),
        }];
      });
    return [{
      value: ROOT_GROUP_VALUE,
      title: h('span', { className: 'mintcat-search-tree-opt' }, h(Icons.HomeOutlined), tr(' 未分组', ' Ungrouped')),
      children: walk(undefined),
    }];
  };
  const changeProfile = (value: string): void => {
    profileId = value; submitted.clear(); status = '';
    if (errorContext === 'add') { error = undefined; resetCredentialDraft(); }
    persist(); selection(); void loadProfileMods(value);
    if (selected) void loadTargetGroups(value);
  };
  const add = async (batch: SourceSearchItem[]): Promise<void> => {
    const target = profiles.find(item => item.profileId === profileId);
    if (!target || adding || profileLoading || profileError || !batch.length || credentialSaving || credentialClearing) return;
    const groupId = selected ? targetGroupId : undefined;
    const dependencies = selected ? includeDependencies : true;
    const searchGeneration = requestGeneration;
    const current = (): boolean => active() && searchGeneration === requestGeneration && target.profileId === profileId && !stopBatch;
    adding = true; stopBatch = false; error = undefined;
    let modName: string | undefined, operation = '', impact: string | undefined;
    const pause = (message: string): void => {
      errorContext = 'add'; status = '';
      error = {
        kind: 'resource-busy',
        title: tr(`${operation}「${modName}」：添加已暂停`, `${operation} “${modName}”: Adding paused`),
        description: message,
        diagnostics: [], retryable: false, action: 'downloads', actionLabel: tr('打开任务中心', 'Open Task Center'),
      };
    };
    try {
      for (const [index, item] of batch.entries()) {
        const key = modRefKey(item.reference);
        if (!current()) return;
        if (existingModKeys.has(key) || submitted.has(key)) continue;
        addingKey = key;
        modName = item.displayName;
        operation = tr('检查目标配置', 'Check target profile');
        impact = undefined;
        status = batch.length > 1 ? tr(`正在提交 ${index + 1} / ${batch.length}：${item.displayName}`, `Submitting ${index + 1} of ${batch.length}: ${item.displayName}`) : '';
        update();
        const content = await context.call('profiles.contentState', { profileId: target.profileId });
        if (!current()) return;
        if (!content.writable || content.recoveryRequired) {
          pause(content.recoveryRequired
            ? tr('当前配置有未恢复的任务。先检查任务状态并完成恢复，再添加模组。', 'This profile requires recovery. Check its tasks and complete recovery before adding mods.')
            : tr('其他任务正在修改此配置。请先处理待确认的任务，或切换目标配置。', 'Another task is changing this profile. Resolve pending approvals or choose another profile.'));
          return;
        }
        operation = tr('添加模组', 'Add mod');
        const job = await context.call('mods.add', {
          profileId: target.profileId, reference: item.reference, expectedContentRevision: content.contentRevision,
          includeDependencies: dependencies, ...(groupId ? { groupId } : {}),
        }, crypto.randomUUID());
        // Track accepted writes even if the user left the page while submitting.
        context.onlineModJobs.track(job.jobId, target.profileId);
        if (!active() || searchGeneration !== requestGeneration || profileId !== target.profileId) return;
        submitted.add(key); checked.delete(key); selected = undefined;
        if (!current()) return;
        if (index + 1 === batch.length) break;
        // Both the add and its optional child download may hold the profile lock.
        const waitOptions = { isSelected: current, maxAttempts: Infinity, pollIntervalMs: 750 };
        status = tr(`已提交 ${index + 1} / ${batch.length}，正在等待当前任务完成。`, `Submitted ${index + 1} of ${batch.length}. Waiting for the current task to finish.`);
        update();
        operation = tr('查询添加进度', 'Check add progress');
        let { snapshot } = await waitForInstallJob(context, job.jobId, waitOptions);
        if (!current()) return;
        if (snapshot.state === 'succeeded') {
          existingModKeys.add(key); submitted.delete(key);
          impact = tr('模组已添加到配置。', 'The mod was added to the profile.');
          const result = snapshot.result;
          if (result && typeof result === 'object' && 'downloadJobId' in result && typeof result.downloadJobId === 'string' && result.downloadJobId) {
            context.onlineModJobs.followDownload(job.jobId, result.downloadJobId);
            operation = tr('查询下载进度', 'Check download progress');
            ({ snapshot } = await waitForInstallJob(context, result.downloadJobId, waitOptions));
            operation = tr('下载', 'Download');
          } else if (result && typeof result === 'object' && 'downloadErrorCode' in result && result.downloadErrorCode) {
            fail({ code: result.downloadErrorCode }, 'add', tr('启动下载', 'Start download'), modName, impact);
            return;
          }
        } else operation = tr('添加模组', 'Add mod');
        if (!current()) return;
        if (snapshot.state !== 'succeeded') {
          if (snapshot.error) fail(snapshot.error, 'add', operation, modName, impact);
          else pause(snapshot.state === 'awaiting-approval'
            ? tr('请先在「任务中心」确认或取消任务，再添加其余模组。', 'Approve or cancel the pending task in Task Center before adding the remaining mods.')
            : tr('上一个任务未完成。请先在「任务中心」核对结果，未提交的模组仍保持选中。', 'Check the previous task in Task Center. Unsubmitted mods remain selected.'));
          return;
        }
      }
      status = '';
      context.notify(tr(
        `已提交添加到“${target.displayName}”的任务，将尝试下载模组文件。可在「任务中心」查看进度。`,
        `Submitted to “${target.displayName}” for addition and download. Check Task Center for progress.`,
      ), tr('已提交模组添加任务', 'Mod add job submitted'));
    } catch (cause) {
      if (current()) fail(cause, 'add', operation, modName, impact);
    } finally {
      if (active()) {
        if (stopBatch) status = tr('已停止提交。已提交的任务仍可在「任务中心」查看。', 'Stopped submitting. Previously submitted tasks remain in Task Center.');
        adding = false;
        addingKey = '';
        update();
      }
    }
  };
  function View() {
    const [, setTick] = React.useState(0); redraw = () => setTick(value => value + 1);
    React.useEffect(() => {
      if (!selected && (error || profileError)) {
        root.querySelector<HTMLElement>('.mintcat-search-alert')?.scrollIntoView?.({ block: 'nearest' });
      }
    }, [error, profileError, selected]);
    const descriptor = descriptors.find(item => item.gameId === gameId);
    const needle = filter.trim().toLocaleLowerCase();
    const visible = needle ? items.filter(item => `${item.displayName} ${item.summary ?? ''}`.toLocaleLowerCase().includes(needle)) : items;
    const hasSubmission = submitted.size > 0 && visible.some(item => submitted.has(modRefKey(item.reference)));
    const canAdd = !!profileId && !profileError && !profileLoading && !bindingsLoading && !loading && !adding && !credentialSaving && !credentialClearing;
    const eligible = visible.filter(item => {
      const key = modRefKey(item.reference);
      return !existingModKeys.has(key) && !submitted.has(key);
    });
    const marked = eligible.filter(item => checked.has(modRefKey(item.reference)));
    const toggle = (key: string, range: boolean): void => {
      if (!canAdd || existingModKeys.has(key) || submitted.has(key)) return;
      const first = range ? eligible.findIndex(item => modRefKey(item.reference) === anchor) : -1;
      if (first >= 0) {
        const last = eligible.findIndex(item => modRefKey(item.reference) === key);
        for (const item of eligible.slice(Math.min(first, last), Math.max(first, last) + 1)) checked.add(modRefKey(item.reference));
      } else {
        if (!checked.delete(key)) checked.add(key);
        anchor = key;
      }
      update();
    };
    const markAll = (value: boolean): void => {
      if (adding) return;
      clearChecks();
      if (value && canAdd) for (const item of eligible) checked.add(modRefKey(item.reference));
      update();
    };
    const pageKey = (event: ReactKeyboardEvent<HTMLElement>): void => {
      if (selected || credentialModalSource || event.defaultPrevented || event.nativeEvent.isComposing || adding) return;
      const target = event.target as HTMLElement;
      if (target.closest('input:not([type=checkbox]), textarea, [contenteditable=true], .ant-select')) return;
      if (event.key === 'Escape' && marked.length) { event.preventDefault(); markAll(false); }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a' && canAdd) { event.preventDefault(); markAll(true); }
      const row = target.closest<HTMLElement>('.mintcat-search-row');
      if (!row || target.closest('a, button')) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const next = event.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling;
        if (next instanceof HTMLElement && next.classList.contains('mintcat-search-row')) next.focus();
      } else if (event.key === ' ' && row.dataset.key) {
        event.preventDefault(); toggle(row.dataset.key, event.shiftKey);
      } else if (event.key === 'Enter' && canAdd && marked.length) {
        event.preventDefault(); run(() => add(marked), 'add');
      }
    };
    const sourceBindings = descriptor?.sourceBindings ?? [];
    const alternatives = sourceBindings.filter(binding => binding.sourceId !== sourceId);
    const switchSource = (value: string): void => {
      if (adding || credentialSaving || credentialClearing) return;
      sourceId = value; clearResults(); persist(); run(() => search());
    };
    const activeRemoteSource = isRemoteSourceId(sourceId) ? sourceId : undefined;
    const hasSavedCredential = Boolean(activeRemoteSource && sourceCredentials.get(activeRemoteSource));
    const isAuthFailure = error?.kind === 'source-unauthorized';
    const showAuthGuide = isAuthFailure && !!activeRemoteSource;
    const activeSourceLabel = getSourceDisplayName(sourceId);
    const credentialBusy = credentialSaving || credentialClearing;
    const renderCredentialEntry = (targetSource: RemoteSourceId, autoReload: boolean, submitLabel: string) => {
      const targetGuide = getSourceAuthGuide(targetSource);
      return h('div', { className: 'mintcat-auth-form' },
        h('div', { className: 'mintcat-auth-form-head' },
          h('label', { className: 'mintcat-auth-form-label', htmlFor: `mintcat-cred-input-${targetSource}` }, tr(`直接填入 ${targetGuide?.credentialLabel ?? '来源凭据'}`, `Enter your ${targetGuide?.credentialLabel ?? 'source credential'}`)),
          h('span', { className: 'mintcat-auth-form-hint' }, tr('仅保存在系统凭据库，不要在聊天中分享。', 'Stored in the system credential store. Keep it out of chats.'))),
        h('div', { className: 'mintcat-auth-form-row' },
          h(Antd.Input.Password, {
            id: `mintcat-cred-input-${targetSource}`,
            className: 'mintcat-auth-input',
            value: credentialInput,
            placeholder: targetGuide?.placeholder ?? tr('粘贴官方生成的访问令牌或 API 密钥', 'Paste an access token or API key from the official source'),
            'aria-label': tr('来源凭据输入框', 'Source credential'),
            autoComplete: 'off',
            visibilityToggle: false,
            spellCheck: false,
            allowClear: true,
            disabled: credentialBusy,
            onChange: (event: { target: { value: string } }) => {
              credentialInput = event.target.value;
              if (credentialError) credentialError = '';
              update();
            },
            onPressEnter: () => {
              if (!credentialBusy && credentialInput.trim()) {
                context.guard(() => saveCredential(targetSource, autoReload))();
              }
            },
          }),
          h(Antd.Button, {
            type: 'primary',
            className: 'glass-primary-action mintcat-auth-save-btn',
            icon: h(Icons.SafetyCertificateOutlined),
            loading: credentialSaving,
            disabled: credentialBusy || !credentialInput.trim(),
            onClick: () => context.guard(() => saveCredential(targetSource, autoReload))(),
          }, submitLabel)),
        credentialError ? h(UiErrorNotice, { error: credentialError }) : null);
    };
    const credentialPanel = (source: RemoteSourceId, reload: boolean) => {
      const guide = getSourceAuthGuide(source)!;
      return h('div', { className: 'mintcat-auth-guide' },
        h('div', { className: 'mintcat-auth-actions' },
          h(Antd.Button, { icon: h(Icons.ExportOutlined), onClick: () => openPortalUrl(guide.portalUrl) }, guide.actionLabel),
          h('a', {
            className: 'mintcat-auth-portal-url', href: guide.portalUrl, target: '_blank', rel: 'noopener noreferrer',
            onClick: (event: { preventDefault(): void }) => { event.preventDefault(); openPortalUrl(guide.portalUrl); },
          }, guide.portalUrl),
          h(Antd.Button, { type: 'link', icon: h(Icons.CopyOutlined), onClick: () => copyPortalUrl(guide.portalUrl) },
            copiedUrl === guide.portalUrl ? tr('已复制', 'Copied') : tr('复制链接', 'Copy link'))),
        renderCredentialEntry(source, reload, reload ? tr('保存并重新加载', 'Save and reload') : tr('保存凭据', 'Save credentials')),
        h('details', null, h('summary', null, tr('获取步骤与凭据安全', 'How to get and protect your credential')),
          h('ol', null, ...guide.steps.map(step => h('li', { key: step }, step)))),
        sourceCredentials.get(source) ? h(Antd.Button, {
          danger: true, type: 'link', size: 'small', disabled: credentialBusy, loading: credentialClearing,
          onClick: () => context.guard(() => clearCredential(source))(),
        }, tr('清除凭据', 'Clear credentials')) : null);
    };
    const errorAlert = error ? h('section', { className: 'mintcat-search-alert', role: 'alert' },
      h('strong', null, errorContext === 'bindings' || errorContext === 'add' && !error.kind.startsWith('source-')
        ? error.title : tr(`${activeSourceLabel}：${error.title}`, `${activeSourceLabel}: ${error.title}`)),
      h('p', null, !showAuthGuide ? error.description : hasSavedCredential
        ? tr('已保存凭据 · 可能已失效。请确认账户有访问权限，并用新凭据替换或清除旧凭据。', 'Your saved credential may have expired. Check account permissions and replace or clear the credential.')
        : tr('还没有可用的授权。打开下方链接获取凭据，粘贴到输入框后保存。', 'Authorization is required. Use the link below to get a credential, then paste it here and save.')),
      error.impact ? h('p', null, error.impact) : null,
      showAuthGuide && activeRemoteSource ? credentialPanel(activeRemoteSource, errorContext === 'search') : null,
      h('div', { className: 'mintcat-auth-actions' },
        h(UiErrorAction, { error }),
        errorContext === 'bindings' ? h(Antd.Button, { disabled: bindingsLoading, onClick: () => run(() => refreshModules(true), 'bindings') },
          tr('刷新配置', 'Refresh profiles')) : null,
        errorContext === 'search' && (error.retryable || showAuthGuide) ? h(Antd.Button, {
          disabled: credentialBusy || loading, onClick: () => { context.invalidate(''); run(() => search(Boolean(cursor && items.length))); },
        }, tr('重新检测', 'Check again')) : null,
        errorContext === 'search' ? alternatives.map(binding => h(Antd.Button, {
          key: binding.sourceId, disabled: credentialBusy, onClick: () => switchSource(binding.sourceId),
        }, tr(`切换到 ${getSourceDisplayName(binding.sourceId)}`, `Switch to ${getSourceDisplayName(binding.sourceId)}`))) : null,
        errorContext === 'search' ? h(Antd.Button, { onClick: () => navigateUi('local') }, tr('前往本地导入', 'Go to Local Import')) : null,
        errorContext === 'add' && error.action !== 'downloads'
          ? h(Antd.Button, { onClick: () => navigateUi('downloads') }, tr('打开任务中心', 'Open Task Center')) : null),
      h(UiErrorDetails, { error })) : null;
    const profileAlert = profileError ? h(UiErrorNotice, {
      className: 'mintcat-search-alert', error: profileError,
      actions: h(Antd.Button, { onClick: () => profileId ? void loadProfileMods(profileId) : run(loadBindings, 'bindings') },
        tr('刷新配置', 'Refresh profiles')),
    }) : null;
    const controlsBusy = adding || credentialBusy || bindingsLoading;
    const gamePicker = h('div', { className: gameHost ? 'library-game-picker' : 'mintcat-search-game-control', title: descriptor?.displayName },
      h(Antd.Select<string>, {
        className: 'library-picker library-game-select', variant: 'borderless', 'aria-label': tr('游戏', 'Game'),
        prefix: h('span', { className: `library-game-emblem${gameId === 'game:drg' ? ' library-game-emblem--drg' : ''}`, 'aria-hidden': true },
          gameId === 'game:drg' ? null : h(Icons.AppstoreOutlined)),
        value: gameId || undefined, placeholder: tr('选择游戏', 'Select a game'), popupMatchSelectWidth: false,
        disabled: controlsBusy || !descriptors.length, options: descriptors.map(item => ({ value: item.gameId, label: item.displayName })),
        onChange: (value: string) => { gameId = value; run(loadBindings, 'bindings'); },
      }));
    const toolbar = h('div', { className: `mintcat-search-header${context.toolbar ? ' mintcat-search-header--portal' : ''}` },
      gameHost ? createPortal(gamePicker, gameHost) : gamePicker,
      h('div', { className: 'mintcat-search-profile-control' },
        h('span', { className: 'mintcat-search-profile-label' }, h(Icons.ProfileOutlined), tr('配置', 'Profile')),
        h(Antd.Select<string>, {
          variant: 'borderless', value: profileId || undefined, placeholder: tr('选择目标配置', 'Select a profile'),
          'aria-label': tr('目标配置', 'Target profile'), popupMatchSelectWidth: false, loading: bindingsLoading || profileLoading,
          disabled: controlsBusy || !profiles.length, options: profiles.map(item => ({ value: item.profileId, label: item.displayName })),
          className: 'mintcat-search-profile-select', onChange: changeProfile,
        })));
    const browse = (): void => { query = ''; clearResults(); run(() => search()); };
    const searchBox = h('label', { className: 'mintcat-search-box' },
      h(Icons.SearchOutlined),
      h('input', {
        type: 'search', value: query, placeholder: tr('搜索在线模组', 'Search online mods'),
        'aria-label': tr('搜索在线模组名称或关键词', 'Search online mods by name or keyword'),
        disabled: controlsBusy || !sourceId,
        onChange: (event: { target: { value: string } }) => { query = event.target.value; clearResults(); persist(); },
        onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter' && sourceId && !loading) { event.preventDefault(); run(() => search()); }
          if (event.key === 'ArrowDown') root.querySelector<HTMLElement>('.mintcat-search-row')?.focus();
        },
      }),
      query ? h('button', { type: 'button', className: 'mintcat-search-box-clear', disabled: controlsBusy, 'aria-label': tr('清除关键词', 'Clear search'), onClick: browse }, '×')
        : h('kbd', { 'aria-hidden': true }, getSearchShortcutLabel()));
    return h('div', { className: 'mintcat-search-page', onKeyDown: pageKey },
      context.toolbar ? createPortal(toolbar, context.toolbar) : toolbar,
      h('div', { className: 'mintcat-search-titlebar' },
        h('h1', null, tr('在线模组', 'Online mods')),
        h('div', { className: 'mintcat-search-tools' },
          activeRemoteSource && !showAuthGuide ? h(Antd.Button, {
            className: 'mintcat-search-cred-btn', type: 'text', icon: h(Icons.KeyOutlined), disabled: controlsBusy || loading,
            onClick: () => openCredentialModal(activeRemoteSource),
          }, hasSavedCredential ? tr('更换凭据', 'Replace credentials') : tr('配置凭据', 'Set credentials')) : null,
          h(Antd.Button, { type: 'text', icon: h(Icons.HomeOutlined), title: tr('浏览首页', 'Browse home'), 'aria-label': tr('浏览首页', 'Browse home'), disabled: controlsBusy || !sourceId, onClick: browse }),
          h(Antd.Button, {
            type: 'text', icon: h(Icons.ReloadOutlined, { spin: loading }), title: tr('刷新搜索', 'Refresh search'),
            'aria-label': tr('刷新搜索', 'Refresh search'), disabled: controlsBusy || loading || !sourceId,
            onClick: () => {
              context.invalidate('');
              if (profileId) void loadProfileMods(profileId);
              run(() => search());
            },
          }),
          h(Antd.Button, { type: 'text', icon: h(Icons.SyncOutlined), title: tr('重新读取游戏与来源', 'Reload games and sources'), 'aria-label': tr('重新读取游戏与来源', 'Reload games and sources'), disabled: controlsBusy || loading, onClick: () => run(() => refreshModules(true), 'bindings') }))),
      sourceBindings.length ? h('div', { className: 'mintcat-search-subbar' },
        h(Antd.Tabs, { activeKey: sourceId, size: 'small', className: 'mintcat-search-tabs', items: sourceBindings.map(binding => ({ key: binding.sourceId, disabled: controlsBusy, label: getSourceDisplayName(binding.sourceId) })), onChange: switchSource }),
        h('div', { className: 'mintcat-search-filters' },
          searchBox,
          h(Antd.Select<string>, {
            value: sort,
            'aria-label': tr('搜索排序方式', 'Search sort order'),
            popupMatchSelectWidth: false,
            disabled: controlsBusy || loading || !sourceId,
            className: 'mintcat-search-sort',
            options: [
              { value: 'default', label: tr('默认排序', 'Default order') },
              { value: 'updated:descending', label: tr('最新更新', 'Recently updated') },
              { value: 'downloads:descending', label: tr('下载最多', 'Most downloaded') },
              { value: 'subscribers:descending', label: tr('订阅最多', 'Most subscribed') },
              { value: 'rating:descending', label: tr('评分最高', 'Highest rated') },
              { value: 'name:ascending', label: tr('名称 A → Z', 'Name A → Z') },
              { value: 'name:descending', label: tr('名称 Z → A', 'Name Z → A') },
            ],
            onChange: (value: string) => { sort = value; clearResults(); persist(); run(() => search()); },
          }),
          items.length || filter ? h(Antd.Input, {
            value: filter, allowClear: true, prefix: h(Icons.FilterOutlined), disabled: controlsBusy,
            placeholder: tr('筛选当前结果', 'Filter results'), 'aria-label': tr('筛选已加载结果', 'Filter loaded results'),
            onChange: (event: { target: { value: string } }) => { filter = event.target.value; clearChecks(); update(); },
            className: 'mintcat-search-filter-input',
          }) : null)) : null,
      !selected ? errorAlert ?? profileAlert : null,
      !error && !profileError && profileHint && sourceId ? h('div', { className: 'mintcat-search-note' },
        h('span', null, profileHint),
        h(Antd.Button, { size: 'small', type: 'link', onClick: () => navigateUi(enrolled ? 'home' : 'settings') },
          enrolled ? tr('管理配置', 'Manage profiles') : tr('关联游戏', 'Link game'))) : null,
      !error && !bindingsLoading && !sourceId ? h('section', { className: 'mintcat-search-empty' },
        h('h2', null, descriptors.length ? tr('当前游戏暂无可用在线来源', 'No online sources are available for this game') : tr('尚未安装游戏支持插件', 'No game support plugins installed')),
        h('p', null, descriptors.length
          ? tr('请检查网络与来源中已启用的来源，或从本地导入模组文件。', 'Check enabled sources in Network & Sources, or import local files.')
          : tr('安装并启用对应的游戏支持插件，再重新读取游戏与来源。备份和 Agent 仍可使用。', 'Install and enable a game support plugin, then reload games and sources. Backups and Agent are still available.')),
        h('div', { className: 'mintcat-auth-actions' },
          h(Antd.Button, { onClick: () => navigateUi('proxy') }, tr('网络与来源', 'Network & sources')),
          descriptors.length
            ? h(Antd.Button, { onClick: () => navigateUi('local') }, tr('前往本地导入', 'Go to Local Import'))
            : h(Antd.Button, { onClick: () => navigateUi('cloud') }, tr('备份与恢复', 'Backup & restore')))) : null,
      !error && (bindingsLoading || loading && !items.length) ? h('div', { className: 'mintcat-search-note', role: 'status' },
        bindingsLoading ? tr('正在加载配置…', 'Loading profiles…') : tr('正在查询来源…', 'Searching the source…')) : null,
      !loading && !bindingsLoading && !error && sourceId && !visible.length ? h('section', { className: 'mintcat-search-empty' },
        h('h2', null, searched ? tr('没有找到模组', 'No mods found') : tr('按 Enter 搜索', 'Press Enter to search')),
        needle ? h(Antd.Button, { onClick: () => { filter = ''; update(); } }, tr('清除筛选', 'Clear filter'))
          : h('p', null, searched ? tr('请更换关键词或切换来源。', 'Change the keyword or switch sources.') : tr('输入模组名称或关键词。', 'Enter a mod name or keyword.')),
        query ? h(Antd.Button, { onClick: browse }, tr('浏览热门模组', 'Browse popular mods')) : null) : null,
      status || hasSubmission ? h('div', { className: 'mintcat-search-note', role: 'status' },
        status ? h('span', null, status) : null,
        hasSubmission ? h(Antd.Button, { size: 'small', type: 'link', onClick: () => navigateUi('home') }, tr('前往模组管理一键安装', 'Go to Mod Library to install')) : null,
        hasSubmission && !error ? h(Antd.Button, { size: 'small', type: 'link', onClick: () => navigateUi('downloads') }, tr('打开任务中心', 'Open Task Center')) : null) : null,
      visible.length ? h('div', { className: 'mintcat-search-results' },
        h('div', { className: 'mintcat-search-table-head' },
          h('input', {
            type: 'checkbox',
            'aria-label': tr('全选可添加的可见模组', 'Select all visible mods available to add'),
            disabled: !canAdd || !eligible.length, checked: !!marked.length && marked.length === eligible.length,
            ref: (input: HTMLInputElement | null) => { if (input) input.indeterminate = !!marked.length && marked.length < eligible.length; },
            onChange: (event: { target: { checked: boolean } }) => markAll(event.target.checked),
          }),
          marked.length ? h(React.Fragment, null,
            h('strong', null, tr(`已选 ${marked.length} 项`, `${marked.length} selected`)),
            h(Antd.Button, { size: 'small', type: 'primary', disabled: !canAdd, onClick: () => run(() => add(marked), 'add') }, tr('添加所选', 'Add selected')),
            adding ? h(Antd.Button, { size: 'small', disabled: stopBatch, onClick: () => { stopBatch = true; update(); } },
              tr('停止提交剩余项', 'Stop submitting remaining mods'))
              : h(Antd.Button, { size: 'small', type: 'text', onClick: () => markAll(false) }, tr('取消选择', 'Clear selection')))
            : h('span', null, tr(`${visible.length} / ${items.length} 个结果`, `${visible.length} of ${items.length} results`))),
        ...visible.map((item, index) => {
          const key = modRefKey(item.reference);
          const alreadyAdded = existingModKeys.has(key), pending = submitted.has(key);
          const logo = publicWebUrl(item.logoUrl), url = publicWebUrl(item.profileUrl);
          return h('article', {
            key, className: `mintcat-search-row${checked.has(key) ? ' is-checked' : ''}`,
            'data-key': key, tabIndex: 0, 'aria-label': item.displayName,
            onClick: (event: ReactMouseEvent<HTMLElement>) => {
              if ((event.target as HTMLElement).closest('a, button, input, label')) return;
              event.currentTarget.focus();
              if (event.ctrlKey || event.metaKey || event.shiftKey || marked.length) toggle(key, event.shiftKey);
            },
          },
          h('label', { className: 'mintcat-search-pick' },
            h('span', { 'aria-hidden': true }, index + 1),
            !alreadyAdded && !pending ? h('input', {
              type: 'checkbox', disabled: !canAdd, checked: checked.has(key), 'aria-label': tr(`选择 ${item.displayName}`, `Select ${item.displayName}`),
              onChange: (event: ChangeEvent<HTMLInputElement>) => toggle(key, (event.nativeEvent as MouseEvent).shiftKey),
            }) : null),
          h('div', { className: 'mintcat-search-media', 'aria-hidden': true },
            h(Icons.AppstoreOutlined),
            logo ? h('img', { key: logo, src: logo, alt: '', loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer',
              onError: (event: SyntheticEvent<HTMLImageElement>) => { event.currentTarget.hidden = true; } }) : null),
          h('div', { className: 'mintcat-search-info' },
            h('div', { className: 'mintcat-search-row-title', title: item.displayName },
              url ? h('a', {
                href: url, target: '_blank', rel: 'noopener noreferrer',
                onClick: url.startsWith('https://') ? (event: ReactMouseEvent<HTMLAnchorElement>) => { event.preventDefault(); openPortalUrl(url); } : undefined,
              }, item.displayName, ' ', h(Icons.ExportOutlined, { className: 'mintcat-search-ext-icon' })) : item.displayName),
            h('div', { className: 'mintcat-search-summary', title: item.summary }, item.summary || tr('此来源未提供模组简介。', 'This source did not provide a description.')),
            h('div', { className: 'mintcat-search-meta-tags' },
            h('span', { className: `mintcat-search-source-tag mintcat-search-source-tag--${item.reference.sourceId}` }, getSourceDisplayName(item.reference.sourceId)),
            item.author ? h('span', { className: 'mintcat-search-meta-chip' }, tr(`作者 ${item.author}`, `By ${item.author}`)) : null,
            typeof item.downloads === 'number' ? h('span', { className: 'mintcat-search-meta-chip', title: tr(`总下载量 ${item.downloads}`, `Total downloads: ${item.downloads.toLocaleString(getUiLanguage())}`) }, h(Icons.DownloadOutlined), ' ', formatCompactNumber(item.downloads)) : null,
            typeof item.subscribers === 'number' ? h('span', { className: 'mintcat-search-meta-chip', title: tr(`订阅数 ${item.subscribers}`, `Subscribers: ${item.subscribers.toLocaleString(getUiLanguage())}`) }, h(Icons.StarOutlined), ' ', formatCompactNumber(item.subscribers)) : null,
            typeof item.rating === 'number' && item.rating > 0 ? h('span', { className: 'mintcat-search-meta-chip', title: tr(`评分 ${item.rating}`, `Rating: ${item.rating}`) }, `${tr('评分', 'Rating')} ${item.rating <= 1 ? `${Math.round(item.rating * 100)}%` : item.rating.toFixed(1)}`) : null,
            typeof item.updatedAt === 'number' && formatUnixDate(item.updatedAt) ? h('span', { className: 'mintcat-search-meta-chip' }, formatUnixDate(item.updatedAt)) : null,
            h('span', { className: 'mintcat-search-meta-chip' }, `#${item.reference.remoteModId}`))),
          h('div', { className: 'mintcat-search-row-actions' },
            alreadyAdded ? h('span', null, h(Icons.CheckOutlined), ' ', tr('已添加', 'Added'))
              : pending ? h(Antd.Button, { type: 'link', size: 'small', onClick: () => navigateUi('downloads') }, tr('已提交', 'Submitted'))
                : h(React.Fragment, null,
                  h(Antd.Button, {
                    type: 'link', className: 'mintcat-search-add-btn', icon: h(Icons.PlusOutlined),
                    loading: adding && addingKey === key, disabled: !canAdd,
                    title: tr('一键添加到当前配置并下载', 'Add to current profile and download'),
                    onClick: () => run(() => add([item]), 'add'),
                  }, tr('添加', 'Add')),
                  h(Antd.Button, {
                    type: 'text', icon: h(Icons.FolderAddOutlined), disabled: !canAdd,
                    title: tr('选择分组或依赖选项', 'Choose group or dependency options'),
                    'aria-label': tr(`自定义添加 ${item.displayName}`, `Add options for ${item.displayName}`),
                    onClick: () => { error = undefined; selected = item; void loadTargetGroups(profileId); },
                  }))));
        })) : null,
      cursor ? h(Antd.Button, { block: true, className: 'mintcat-search-more-btn', disabled: controlsBusy, loading, onClick: () => run(() => search(true)) }, tr('加载更多结果', 'Load more results')) : null,
      h(Antd.Modal, {
        open: Boolean(selected), destroyOnHidden: true, title: tr('添加模组到配置', 'Add mod to profile'),
        okText: tr('添加并下载', 'Add and download'), cancelText: tr('取消', 'Cancel'), confirmLoading: adding,
        okButtonProps: { disabled: !canAdd || credentialBusy || targetGroupsLoading || !!groupsError || showAuthGuide || !!selected && existingModKeys.has(modRefKey(selected.reference)) },
        onCancel: () => { if (!adding && !credentialBusy) { selected = undefined; if (errorContext === 'add') error = undefined; resetCredentialDraft(); update(); } },
        onOk: () => { const item = selected; if (item) run(() => add([item]), 'add'); },
      },
        h('div', { className: 'mintcat-add-modal-body' },
          h('div', { className: 'mintcat-add-modal-name' }, selected?.displayName),
          h(Antd.Typography.Text, { type: 'secondary' }, tr('添加后会尝试将模组文件下载到本地缓存，不会自动安装到游戏。', 'MintCat will try to download the mod files to the local cache. They will not be installed into the game automatically.')),
          selected ? errorAlert : null,
          selected ? profileAlert : null,
          selected && groupsError ? h(UiErrorNotice, {
            className: 'mintcat-search-alert', error: groupsError,
            actions: h(Antd.Button, { onClick: () => void loadTargetGroups(profileId) }, tr('刷新分组', 'Refresh groups')),
          }) : null,
          selected && existingModKeys.has(modRefKey(selected.reference)) ? h('span', null, tr('此配置已添加该模组。', 'This profile already contains the mod.')) : null,
          h('div', { className: 'mintcat-add-field' },
            h('span', { className: 'mintcat-add-field-label' }, tr('目标配置', 'Target profile')),
            h(Antd.Select<string>, {
              style: { width: '100%' },
              value: profileId || undefined,
              placeholder: tr('选择目标配置', 'Select a target profile'),
              'aria-label': tr('目标配置', 'Target profile'),
              options: profiles.map(item => ({ value: item.profileId, label: item.displayName })),
              disabled: controlsBusy, onChange: changeProfile,
            })),
          h('div', { className: 'mintcat-add-field' },
            h('span', { className: 'mintcat-add-field-label' }, tr('目标分组', 'Target group')),
            h(Antd.TreeSelect<string>, {
              style: { width: '100%' },
              'aria-label': tr('目标分组', 'Target group'),
              loading: targetGroupsLoading,
              disabled: controlsBusy || targetGroupsLoading || !!groupsError,
              value: targetGroupId ?? ROOT_GROUP_VALUE,
              treeData: buildGroupTree(),
              treeDefaultExpandAll: true,
              showSearch: true,
              treeNodeFilterProp: 'title',
              placeholder: tr('选择目标分组', 'Select a target group'),
              onChange: (value: string) => { targetGroupId = !value || value === ROOT_GROUP_VALUE ? undefined : value; update(); },
            })),
          h(Antd.Checkbox, {
            checked: includeDependencies,
            disabled: controlsBusy,
            onChange: (event: { target: { checked: boolean } }) => { includeDependencies = event.target.checked; update(); },
          }, tr('自动解析并添加所需前置依赖模组', 'Automatically find and add required mods')))),
      h(Antd.Modal, {
        open: Boolean(credentialModalSource),
        title: hasSavedCredential ? tr(`更换 ${activeSourceLabel} 凭据`, `Replace ${activeSourceLabel} credentials`) : tr(`配置 ${activeSourceLabel} 凭据`, `Set ${activeSourceLabel} credentials`),
        footer: null,
        destroyOnHidden: true,
        onCancel: closeCredentialModal,
        styles: { body: { maxHeight: '65vh', overflowY: 'auto' } },
      }, credentialModalSource ? credentialPanel(credentialModalSource, searched && (!error || errorContext !== 'add')) : null));
  }
  const view = mountReactView(root, h(View));
  const refreshModules = async (invalidateCache = false): Promise<void> => {
    const generation = ++bindingGeneration;
    if (errorContext === 'bindings') error = undefined;
    bindingsLoading = true; update();
    try {
      const [current, sources] = await Promise.all([
        context.request<GameModuleList>('modules.list', {}), context.call('sources.list', {}),
      ]);
      if (!active() || generation !== bindingGeneration) return;
      const previous = hasLoadedModules ? JSON.stringify(descriptors.find(item => item.gameId === gameId)) : undefined;
      availableSources = new Set(sources.sources.map(source => source.sourceId));
      sourceCredentials = new Map(sources.sources.map(source => [source.sourceId, Boolean(source.credentialConfigured)]));
      descriptors = current.modules.flatMap(module => module.enabled && module.game?.descriptor ? [{ ...module.game.descriptor, sourceBindings: module.game.descriptor.sourceBindings.filter(binding => availableSources.has(binding.sourceId)) }] : []);
      gameId = descriptors.some(item => item.gameId === gameId) ? gameId : descriptors[0]?.gameId ?? '';
      const nextDescriptor = JSON.stringify(descriptors.find(item => item.gameId === gameId));
      const descriptorChanged = hasLoadedModules && previous !== nextDescriptor;
      const firstLoad = !hasLoadedModules;
      hasLoadedModules = true;
      if (invalidateCache || descriptorChanged) context.invalidate('');
      if (firstLoad || invalidateCache || descriptorChanged || !profiles.length) {
        await loadBindings();
      } else {
        update();
      }
    } catch (cause) {
      if (active() && generation === bindingGeneration) fail(cause, 'bindings', tr('读取游戏与来源', 'Load games and sources'), undefined, undefined, true);
    } finally {
      if (active() && generation === bindingGeneration) { bindingsLoading = false; update(); }
    }
  };
  const subscription = context.onInventoryChanged(() => { run(() => refreshModules(false)); });
  run(() => refreshModules(false));
  return { dispose() { persist(); clearCopyTimer(); resetCredentialDraft(); alive = false; ++requestGeneration; ++bindingGeneration; subscription.dispose(); view.dispose(); } };
}
