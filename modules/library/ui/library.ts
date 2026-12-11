import type {
  ActionRequired, DownloadOverlay, GameSummary, GroupSummary,
  InstallReceiptsResult, JobEvent, JobSnapshot, ModConflictItem, ModDetails, ModSummary,
  ModUpdateCheckItem, ModsImportLocalParams, ModsListResult, ProfileSummary, ProfilesContentStateResult,
  SourceSearchItem,
} from '@mintcat/sdk-ts';
import type { Disposable, InstallFlowProgress, UiContext, UiErrorPresentation, UiOnlineModJobs } from '@mintcat/sdk-ui';
import {
  UserFacingError,
  copyTextToClipboard,
  foldInstallJobProgressEvent,
  formatUserError,
  getSharedRuntime,
  launchSteamGame,
  mountReactView,
  openExternalUrl,
  pickLocalPath,
  pickLocalFiles,
  pickSavePath,
  presentUiError,
  publishUiSelection,
  runOneClickInstall,
  runOneClickUninstall,
  tr,
  waitForInstallJob,
} from '@mintcat/sdk-ui';
import {
  canEditProfileContent,
  compareModsForSort,
  downloadPhaseLabel,
  deploymentStatus,
  deployJobProgress,
  sameDeployTarget,
  modSourceUrl,
  pendingDownloadRisk,
  shouldRefreshLibrary,
} from './library-model';
import type { DeployProgress, DeployTarget, ModSortMode } from './library-model';
import { LibraryView } from './library-view';
import type { LibraryPage } from './library-view';

import { gameTargetPreference, librarySession, loadAvailableGames, selectedTarget } from './game-inventory';
import type { AvailableGame } from './game-inventory';

export interface LibraryTask {
  profileId: string;
  job: JobSnapshot;
  action?: ActionRequired;
  downloadErrorCode?: string;
  progress?: InstallFlowProgress;
}

interface TrackedTask {
  profileId: string;
  afterSeq: number;
  actionId?: string;
  refreshed?: boolean;
  deployTarget?: DeployTarget;
  lastEvent?: JobEvent;
  onlineMod?: true;
  downloadFollowed?: true;
}

export interface UrlBatchAddReport {
  added: number;
  failed: Array<{ url: string; reason: string }>;
}

type ActiveDeployment = DeployProgress & {
  target: DeployTarget;
  jobId?: string;
  apply?: { planHash: string; selection: number; contentRevision: number };
};

export interface LibraryState {
  games: AvailableGame[]; installations: GameSummary['installations']; profiles: ProfileSummary[];
  gameId: string; profileId: string; installationId: string; variantId: string; query: string;
  mods?: ModsListResult; groups: GroupSummary[]; content?: ProfilesContentStateResult;
  versions: Record<string, ModDetails>;
  tasks: LibraryTask[]; loading: boolean; initializing?: boolean; pending: boolean; message: string | UiErrorPresentation; generation: number;
  newImportRowId?: string;
  receipts?: InstallReceiptsResult;
  deployments: ReadonlyMap<string, ActiveDeployment>;
  deploySweep?: string;
  deployFeedback?: {
    kind: 'complete' | 'uninstalled' | 'launching';
    id: string;
    target: DeployTarget;
    title: string;
    subtitle: string;
    modCount?: number;
  };
  conflicts: ModConflictItem[];
  conflictChecked: boolean;
  conflictSkippedIds: string[];
  updateChecks: Record<string, ModUpdateCheckItem>;
  checkingUpdates: boolean;
  checkingConflicts: boolean;
  loadingSubscribed: boolean;
  subscribedItems: SourceSearchItem[];
  subscribedNextCursor?: string;
}

export interface LibraryActions {
  run(action: () => Promise<void>): void;
  selectGame(id: string): Promise<void>; selectProfile(id: string): Promise<void>;
  search(query: string): void;
  refresh(): Promise<void>;
  createProfile(name: string): Promise<void>; editProfile(name: string, description: string): Promise<void>;
  cloneProfile(name: string): Promise<void>; deleteProfile(): Promise<void>;
  createGroup(name: string, parentGroupId?: string): Promise<void>; renameGroup(group: GroupSummary, name: string): Promise<void>;
  expandGroup(group: GroupSummary, expanded: boolean): Promise<void>; deleteGroup(group: GroupSummary): Promise<void>;
  moveGroup(group: GroupSummary, parentGroupId: string | undefined, position: number): Promise<void>;
  setEnabled(mod: ModSummary, enabled: boolean): Promise<void>; setBatchEnabled(ids: string[], enabled: boolean): Promise<void>;
  setRoomSync(mod: ModSummary, syncToRoom: boolean): Promise<void>;
  removeMods(ids: string[]): Promise<void>; renameMod(mod: ModSummary, name: string): Promise<void>;
  moveMod(mod: ModSummary, position: number, groupId?: string): Promise<void>;
  moveModsBatch(ids: string[], groupId?: string): Promise<void>;
  sortMods(mode: ModSortMode): Promise<void>;
  loadVersions(mod: ModSummary, refreshRemote?: boolean): Promise<void>;
  setVersion(mod: ModSummary, value: string): Promise<void>;
  importLocal(kind: 'file' | 'directory', groupId?: string): Promise<void>;
  importLocalFiles(paths: string[], groupId?: string): Promise<void>;
  cleanupMissing(): Promise<void>;
  cancelDownload(operation: DownloadOverlay): Promise<void>;
  cancelTask(task: LibraryTask): Promise<void>; rejectSelection(task: LibraryTask): Promise<void>;
  approveDownloadRisk(task: LibraryTask): Promise<void>;
  approveSelection(task: LibraryTask, path: string): Promise<void>;
  dismissTask(jobId: string): void;
  clearCompletedTasks(): void;
  openModPage(mod: ModSummary): Promise<void>;
  revealLocalMod(mod: ModSummary): Promise<void>;
  copyModLinks(mods: ModSummary[]): Promise<void>;
  checkUpdates(profileModIds?: string[]): Promise<void>;
  updateMods(profileModIds?: string[]): Promise<void>;
  checkConflicts(): Promise<void>;
  exportMod(mod: ModSummary): Promise<void>;
  addModsFromUrls(urls: string[], groupId?: string): Promise<UrlBatchAddReport>;
  loadSubscribed(append?: boolean): Promise<void>;
  addSubscribedMods(items: SourceSearchItem[], groupId?: string): Promise<void>;
  launchGame(): Promise<void>;
  quickInstall(): Promise<void>;
  quickUninstall(): Promise<void>;
  getScrollTop(scrollKey: string): number;
  setScrollTop(scrollKey: string, top: number): void;
}

interface LibraryWarmSnapshot {
  games: AvailableGame[];
  installations: GameSummary['installations'];
  profiles: ProfileSummary[];
  gameId: string;
  profileId: string;
  installationId: string;
  variantId: string;
  mods?: ModsListResult;
  groups: GroupSummary[];
  content?: ProfilesContentStateResult;
  receipts?: InstallReceiptsResult;
  conflicts: ModConflictItem[];
  conflictChecked: boolean;
  conflictSkippedIds: string[];
  updateChecks: Record<string, ModUpdateCheckItem>;
  tasks: LibraryTask[];
  cache: Array<[string, { mods: ModsListResult; groups: GroupSummary[] }]>;
  scrollTops: Record<string, number>;
}

const warmSnapshots = new WeakMap<UiOnlineModJobs, LibraryWarmSnapshot>();

const TERMINAL_JOB_STATES = new Set(['succeeded', 'failed', 'cancelled', 'recovery-required']);

// Poll results are JSON snapshots. Compare the payload, not only its revision:
// downloads and write locks can change without editing the profile.
function samePollSnapshot(before: unknown, after: unknown): boolean {
  if (before === after) return true;
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return false;
  if (Array.isArray(before) || Array.isArray(after)) {
    return Array.isArray(before) && Array.isArray(after) && before.length === after.length
      && before.every((value, index) => samePollSnapshot(value, after[index]));
  }
  const left = before as Record<string, unknown>, right = after as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every(key => Object.prototype.hasOwnProperty.call(right, key) && samePollSnapshot(left[key], right[key]));
}

function onlineAddDownload(snapshot: JobSnapshot): { jobId?: string; errorCode?: string } {
  const result = snapshot.result;
  if (snapshot.command !== 'mods.add' || snapshot.state !== 'succeeded' || !result || typeof result !== 'object') return {};
  if ('downloadJobId' in result && typeof result.downloadJobId === 'string' && result.downloadJobId) {
    return { jobId: result.downloadJobId };
  }
  if ('downloadErrorCode' in result && typeof result.downloadErrorCode === 'string' && result.downloadErrorCode) {
    return { errorCode: result.downloadErrorCode };
  }
  return {};
}

interface LibraryRuntime {
  application: Pick<UiContext, 'call' | 'request' | 'signal'>;
  tracked: Map<string, TrackedTask>;
  deployments: ReadonlyMap<string, ActiveDeployment>;
  selection?: DeployTarget;
  selectionEpoch: number;
  installNotice?: { target: DeployTarget; message: LibraryState['message'] };
  view?: { update(patch: Partial<LibraryState>): void; poll(): Promise<void> };
}

export interface LibraryPages {
  mountLibrary(root: HTMLElement, context: UiContext): Disposable;
  mountDownloads(root: HTMLElement, context: UiContext): Disposable;
}

export function createLibraryPages(application: LibraryRuntime['application']): LibraryPages {
  // Page navigation detaches the view, not the install or its accepted jobs.
  let runtime: LibraryRuntime | undefined;
  const mount = (root: HTMLElement, context: UiContext, page: LibraryPage): Disposable => {
    if (!runtime) {
      const tracked = new Map<string, TrackedTask>();
      const deployments = new Map<string, ActiveDeployment>();
      for (const task of librarySession(context).jobs ?? []) {
        tracked.set(task.jobId, { ...task, afterSeq: 0 });
        if (task.deployTarget) {
          deployments.set(task.deployTarget.gameId, {
            target: task.deployTarget, jobId: task.jobId, label: tr('读取安装状态', 'Checking installation status'),
          });
        }
      }
      runtime = { application, tracked, deployments, selectionEpoch: 0 };
    }
    return mountLibraryPage(root, context, page, runtime);
  };
  return {
    mountLibrary: (root: HTMLElement, context: UiContext) => mount(root, context, 'mods'),
    mountDownloads: (root: HTMLElement, context: UiContext) => mount(root, context, 'downloads'),
  };
}

function mountLibraryPage(root: HTMLElement, context: UiContext, page: LibraryPage, runtime: LibraryRuntime): Disposable {
  root.classList.add('library');
  const saved = librarySession(context);
  const warm = warmSnapshots.get(context.onlineModJobs);
  const scrollTops: Record<string, number> = warm ? { ...warm.scrollTops } : {};
  let rememberedProfileId = saved.profileId || warm?.profileId || '';
  const warmGame = warm?.games.find(item => item.gameId === (saved.gameId || warm.gameId)) ?? warm?.games[0];
  const canUseWarm = Boolean(warm && warmGame);
  const warmTarget = warmGame ? selectedTarget(context, warmGame) : undefined;
  const preferredInstallationId = warmGame ? gameTargetPreference(context, warmGame.gameId).installationId : '';
  const sameWarmGame = Boolean(canUseWarm && warm && warmGame && warm.gameId === warmGame.gameId);
  const sameWarmInstall = Boolean(sameWarmGame && warm && warmTarget
    && (!preferredInstallationId || preferredInstallationId === warmTarget.installationId)
    && warm.installationId === warmTarget.installationId && warm.variantId === warmTarget.variantId);
  const { deployments, tracked } = runtime;
  let state: LibraryState = canUseWarm && warm && warmGame ? {
    games: warm.games,
    installations: sameWarmGame ? warm.installations : warmGame.installations,
    profiles: sameWarmGame ? warm.profiles : [],
    gameId: warmGame.gameId,
    profileId: sameWarmGame ? (warm.profiles.some(item => item.profileId === rememberedProfileId) ? rememberedProfileId : warm.profileId) : '',
    installationId: warmTarget?.installationId ?? '',
    variantId: warmTarget?.variantId ?? '',
    query: saved.query,
    mods: sameWarmGame && !saved.query.trim() ? warm.mods : undefined,
    groups: sameWarmGame ? warm.groups : [],
    content: sameWarmGame ? warm.content : undefined,
    versions: {},
    tasks: warm.tasks,
    loading: false,
    initializing: false,
    pending: false,
    message: '',
    generation: 0,
    receipts: sameWarmInstall ? warm.receipts : undefined,
    deployments,
    conflicts: sameWarmGame ? warm.conflicts : [],
    conflictChecked: sameWarmGame ? warm.conflictChecked : false,
    conflictSkippedIds: sameWarmGame ? warm.conflictSkippedIds : [],
    updateChecks: sameWarmGame ? warm.updateChecks : {},
    checkingUpdates: false,
    checkingConflicts: false,
    loadingSubscribed: false,
    subscribedItems: [],
  } : {
    games: [], installations: [], profiles: [], gameId: saved.gameId, profileId: '', installationId: '', variantId: '',
    query: saved.query, groups: [], versions: {}, tasks: [], loading: false, initializing: page === 'mods', pending: false, message: '', generation: 0,
    deployments,
    conflicts: [], conflictChecked: false, conflictSkippedIds: [], updateChecks: {},
    checkingUpdates: false, checkingConflicts: false, loadingSubscribed: false, subscribedItems: [],
  };
  let closed = false, epoch = 0, renderGeneration = 0, inventoryGeneration = 0, profileGeneration = 0;
  let expansionWrites = Promise.resolve();
  const expansionReaders = new Set<Map<string, boolean>>();
  let pollPending = false;
  let sweepTimer: number | undefined;
  let feedbackTimer: number | undefined;
  let receiptGeneration = 0, contentGeneration = 0, lastReceiptRead = 0;
  let searchTimer: number | undefined;
  let loadedModsQuery = '';
  let importJobs = new Set<string>(), importMarkTimer: number | undefined;
  const listeners = new Set<() => void>();
  const cache = new Map<string, { mods: ModsListResult; groups: GroupSummary[] }>(warm?.cache ?? []);
  const defaultProfileCreation = new Map<string, Promise<ProfileSummary | undefined>>();
  for (const task of tracked.values()) {
    // A new view needs its own initial job and receipt refresh.
    task.afterSeq = 0;
    task.actionId = undefined;
    task.refreshed = false;
  }
  const syncOnlineModJobs = (): void => {
    for (const { jobId, profileId, downloadFollowed } of context.onlineModJobs.list()) {
      const task = tracked.get(jobId);
      if (task) {
        task.onlineMod = true;
        task.downloadFollowed = downloadFollowed;
      } else {
        tracked.set(jobId, { profileId, afterSeq: 0, onlineMod: true, downloadFollowed });
      }
    }
  };
  const alive = (): boolean => !closed && !context.signal.aborted;
  const update = (patch: Partial<LibraryState>): void => {
    if (!alive()) return;
    if ((patch.profileId !== undefined && patch.profileId !== state.profileId)
      || (patch.gameId !== undefined && patch.gameId !== state.gameId)
      || (patch.generation !== undefined && patch.generation !== state.generation)) {
      importJobs = new Set();
      clearTimeout(importMarkTimer);
      patch.newImportRowId = undefined;
    }
    const next = { ...state, ...patch };
    if (!sameDeployTarget(state, next) || state.generation !== next.generation) {
      next.deploySweep = undefined;
      next.deployFeedback = undefined;
    } else if (next.deploySweep && deploymentStatus(next) !== 'applied') next.deploySweep = undefined;
    state = next;
    if (next.games.length > 0 && (!next.initializing || Boolean(next.mods))) {
      saveWarmSnapshot();
    }
    for (const listener of listeners) listener();
  };
  const setDeployment = (gameId: string, deployment: ActiveDeployment | undefined, patch?: Partial<LibraryState>): void => {
    if (!patch && samePollSnapshot(runtime.deployments.get(gameId), deployment)) return;
    const next = new Map(runtime.deployments);
    if (deployment) next.set(gameId, deployment);
    else next.delete(gameId);
    runtime.deployments = next;
    runtime.view?.update({ ...patch, deployments: next });
  };
  const saveWarmSnapshot = (): void => {
    if (!state.games.length) return;
    warmSnapshots.set(context.onlineModJobs, {
      games: state.games,
      installations: state.installations,
      profiles: state.profiles,
      gameId: state.gameId,
      profileId: state.profileId,
      installationId: state.installationId,
      variantId: state.variantId,
      mods: state.query.trim() ? warmSnapshots.get(context.onlineModJobs)?.mods : state.mods,
      groups: state.groups,
      content: state.content,
      receipts: state.receipts,
      conflicts: state.conflicts,
      conflictChecked: state.conflictChecked,
      conflictSkippedIds: state.conflictSkippedIds,
      updateChecks: state.updateChecks,
      tasks: state.tasks,
      cache: [...cache.entries()].slice(-12),
      scrollTops: { ...scrollTops },
    });
  };
  const persistSelection = (): void => context.saveState('library', 1, {
    ...librarySession(context), gameId: state.gameId, profileId: rememberedProfileId, query: state.query,
  });
  const persistJobs = (): void => context.saveState('library', 1, {
    ...librarySession(context),
    jobs: [...tracked].filter(([, task]) => !task.onlineMod)
      .map(([jobId, { profileId, deployTarget }]) => ({ jobId, profileId, ...(deployTarget ? { deployTarget } : {}) })),
  });
  const syncDeploymentSelection = (): void => {
    if (!runtime.selection || !sameDeployTarget(runtime.selection, state)) {
      const { gameId, profileId, installationId, variantId } = state;
      runtime.selection = { gameId, profileId, installationId, variantId };
      runtime.selectionEpoch++;
    }
  };
  const publish = (): void => publishUiSelection({ gameId: state.gameId,
    gameName: state.games.find(game => game.gameId === state.gameId)?.displayName ?? '',
    ...(state.profileId ? { profileId: state.profileId } : {}),
  });
  const invalidate = (profileId: string): void => {
    context.invalidate(`mods/${profileId}/`);
    for (const key of cache.keys()) if (key.startsWith(`${profileId}\u0000`)) cache.delete(key);
  };
  const loadReceipts = async (installationId = state.installationId): Promise<void> => {
    const generation = ++receiptGeneration, session = epoch;
    lastReceiptRead = Date.now();
    if (!installationId || !alive()) {
      if (state.receipts) update({ receipts: undefined });
      return;
    }
    try {
      const result = await context.call('install.receipts', { installationId });
      if (alive() && session === epoch && generation === receiptGeneration && installationId === state.installationId) {
        if (!samePollSnapshot(state.receipts, result)) update({ receipts: result });
      }
    } catch (error) {
      if (alive() && session === epoch && generation === receiptGeneration && installationId === state.installationId) {
        if (state.receipts) update({ receipts: undefined });
        throw error;
      }
    }
  };
  const loadMods = async (profileId: string, force = false, silent = false): Promise<void> => {
    if (!profileId || !alive()) return;
    const generation = ++renderGeneration, session = epoch, query = state.query.trim();
    const key = `${profileId}\u0000${query}`;
    if (!silent) update({ loading: true });
    const savedExpansions = new Map<string, boolean>();
    expansionReaders.add(savedExpansions);
    try {
      let result = force ? undefined : cache.get(key);
      if (!result) {
        if (force) invalidate(profileId);
        result = await context.query(`mods/${profileId}/${query}`, async () => {
          const params = { profileId, pageSize: 100, ...(query ? { query } : {}) };
          const first = await context.call('mods.list', params);
          const items = [...first.items]; let cursor = first.nextCursor;
          while (cursor) {
            const pageResult = await context.call('mods.list', { ...params, cursor });
            if (pageResult.contentRevision !== first.contentRevision) throw new UserFacingError(tr('列表在加载期间发生变更，请刷新配置。', 'The mod list changed while loading. Refresh the profile.'));
            items.push(...pageResult.items); cursor = pageResult.nextCursor;
          }
          const groups = await context.call('groups.list', { profileId });
          if (groups.contentRevision !== first.contentRevision) throw new UserFacingError(tr('分组在加载期间发生变更，请刷新配置。', 'Mod groups changed while loading. Refresh the profile.'));
          return { mods: { ...first, items, nextCursor: undefined }, groups: groups.items };
        });
        if (session !== epoch || !alive()) return;
        if (savedExpansions.size) {
          // A list request started before a disclosure was saved may carry its old value.
          result = { ...result, groups: result.groups.map(group => {
            const expanded = savedExpansions.get(group.groupId);
            return expanded === undefined || expanded === group.expanded ? group : { ...group, expanded };
          }) };
        }
        cache.set(key, result);
      }
      if (generation !== renderGeneration || session !== epoch || profileId !== state.profileId || !alive()) return;
      loadedModsQuery = query;
      update({ mods: result.mods, groups: result.groups, loading: false });
    } finally {
      expansionReaders.delete(savedExpansions);
      if (generation === renderGeneration && session === epoch && profileId === state.profileId && state.loading) update({ loading: false });
    }
  };
  const pollContent = async (): Promise<ProfilesContentStateResult | undefined> => {
    const profileId = state.profileId, session = epoch, generation = ++contentGeneration;
    if (!profileId || !alive()) return;
    let content: ProfilesContentStateResult;
    try {
      content = await context.call('profiles.contentState', { profileId });
    } catch (error) {
      if (alive() && session === epoch && generation === contentGeneration && profileId === state.profileId) {
        if (state.content) update({ content: undefined });
        throw error;
      }
      return;
    }
    if (!alive() || session !== epoch || profileId !== state.profileId) return;
    if (generation === contentGeneration) {
      if (!samePollSnapshot(state.content, content)) update({ content });
      if (!state.pending && shouldRefreshLibrary(state.mods?.contentRevision, content)) {
        await loadMods(profileId, true, Boolean(state.mods));
      }
    }
    return content;
  };
  const selectProfile = async (profileId: string, silent = false): Promise<void> => {
    if (!alive()) return;
    const preserveVisible = silent && profileId === state.profileId && Boolean(state.mods);
    rememberedProfileId = profileId;
    renderGeneration++;
    if (preserveVisible) {
      update({ profileId });
    } else {
      update({
        profileId, mods: undefined, content: undefined, groups: [], versions: {}, message: '', pending: false,
        conflicts: [], conflictChecked: false, conflictSkippedIds: [], updateChecks: {},
      });
    }
    syncDeploymentSelection();
    if (runtime.installNotice && sameDeployTarget(state, runtime.installNotice.target)) {
      update({ message: runtime.installNotice.message });
      runtime.installNotice = undefined;
    }
    publish(); persistSelection();
    if (profileId) await Promise.all([loadMods(profileId, false, preserveVisible), pollContent()]);
  };
  const loadProfiles = async (
    desiredProfileId = rememberedProfileId,
    knownGames?: AvailableGame[],
    silent = false,
  ): Promise<void> => {
    const generation = ++profileGeneration, session = epoch, gameId = state.gameId;
    if (!gameId) { await selectProfile('', silent); return; }
    let installations: GameSummary['installations'];
    let enrolled = false;
    const knownGame = knownGames?.find(item => item.gameId === gameId);
    if (knownGame) {
      installations = knownGame.installations;
      enrolled = knownGame.enrolled === true;
    } else {
      const games = await context.call('games.list', { gameId, pageSize: 100 });
      if (!alive() || session !== epoch || generation !== profileGeneration || gameId !== state.gameId) return;
      const game = games.items.find(item => item.gameId === gameId);
      installations = game?.installations ?? [];
      enrolled = Boolean(game);
    }
    const profiles: ProfileSummary[] = []; let cursor: string | undefined;
    if (enrolled) {
      do {
        const pageResult = await context.call('profiles.list', { gameId, pageSize: 100, ...(cursor ? { cursor } : {}) });
        if (!alive() || session !== epoch || generation !== profileGeneration || gameId !== state.gameId) return;
        profiles.push(...pageResult.items.map(item => (
          item.name === 'Default' && (item.displayName === 'Default' || item.displayName === '默认配置')
            ? { ...item, displayName: tr('默认配置', 'Default') }
            : item
        ))); cursor = pageResult.nextCursor;
      } while (cursor);
    }
    if (enrolled && installations.length > 0 && profiles.length === 0) {
      let creating = defaultProfileCreation.get(gameId);
      if (!creating) {
        creating = (async (): Promise<ProfileSummary | undefined> => {
          try {
            return await context.call('profiles.create', {
              gameId,
              name: 'Default',
              displayName: tr('默认配置', 'Default'),
              active: true,
            }, crypto.randomUUID());
          } catch {
            try {
              const retry = await context.call('profiles.list', { gameId, pageSize: 100 });
              return retry.items.find(item => item.active) ?? retry.items[0];
            } catch {
              return undefined;
            }
          }
        })().finally(() => {
          if (defaultProfileCreation.get(gameId) === creating) defaultProfileCreation.delete(gameId);
        });
        defaultProfileCreation.set(gameId, creating);
      }
      const ensured = await creating;
      if (!alive() || session !== epoch || generation !== profileGeneration || gameId !== state.gameId) return;
      if (ensured) profiles.push(ensured);
    }
    const nextInstallationId = installations.some(item => item.installationId === state.installationId)
      ? state.installationId : installations[0]?.installationId ?? '';
    update({ profiles, installations, installationId: nextInstallationId });
    const selectedProfile = profiles.find(item => item.profileId === desiredProfileId) ?? profiles.find(item => item.active) ?? profiles[0];
    await Promise.all([selectProfile(selectedProfile?.profileId ?? '', silent), loadReceipts(nextInstallationId)]);
    if (!alive() || session !== epoch || generation !== profileGeneration || gameId !== state.gameId) return;
    const support = state.games.find(item => item.gameId === gameId);
    if (!support?.variants.length && alive()) update({ message: tr('此游戏的支持插件不可用；已有配置和模组元数据仍可浏览、编辑。查找安装目录、安装与本地导入需先安装游戏支持插件。', 'The support plugin for this game is unavailable. You can still view and edit existing profiles and mod metadata. Install the game support plugin to find installations, install mods, or import local files.') });
    else if (!selectedProfile && alive()) update({ message: installations.length ? tr('请选择或新建配置。', 'Select or create a profile.') : tr('请先在游戏设置中关联游戏安装目录，再开始管理模组。', 'Link a game installation folder in Game settings to start managing mods.') });
  };
  const loadInventory = async (): Promise<AvailableGame[] | undefined> => {
    const generation = ++inventoryGeneration, session = epoch;
    const available = await loadAvailableGames(context);
    if (!alive() || session !== epoch || generation !== inventoryGeneration) return;
    const game = available.find(item => item.gameId === state.gameId) ?? available[0];
    update({ games: available, gameId: game?.gameId ?? '',
      ...(game ? selectedTarget(context, game) : { variantId: '', installationId: '' }),
      message: available.length ? '' : tr('尚未安装游戏支持插件。安装游戏支持插件后即可关联游戏安装目录并创建配置；备份与恢复和 Agent 助手仍可使用。', 'No game support plugins are installed. Install a game support plugin to link a game folder and create profiles. Backup & restore and Agent assistant are still available.') });
    publish();
    return available;
  };
  const writable = (): { profileId: string; revision: number } => {
    if (!canEditProfileContent(state.content) || !state.mods || state.mods.profileId !== state.profileId) {
      throw new UserFacingError(state.content?.busyOperationId
        ? tr(`配置内容由下载任务 ${state.content.busyOperationId} 锁定，请先查看或取消任务。`, `Download task ${state.content.busyOperationId} has locked this profile. Check or cancel the task first.`)
        : tr('配置尚未加载或需要恢复，暂时无法修改内容。', 'This profile has not loaded or needs to be recovered. Its contents cannot be edited yet.'));
    }
    return { profileId: state.profileId, revision: state.mods.contentRevision };
  };
  const mutate = async (operation: (profileId: string, revision: number) => Promise<unknown>): Promise<void> => {
    const { profileId, revision } = writable(), session = epoch;
    if (state.pending) throw new UserFacingError(tr('请等待当前操作完成。', 'Wait for the current operation to finish.'));
    update({ pending: true });
    try { await operation(profileId, revision); }
    finally {
      if (alive() && session === epoch && profileId === state.profileId) {
        try {
          await Promise.all([loadMods(profileId, true, true), pollContent()]);
        } finally {
          if (alive() && session === epoch && profileId === state.profileId) {
            update({ pending: false, versions: {} });
          }
        }
      } else {
        invalidate(profileId);
      }
    }
  };
  const profile = (): ProfileSummary => {
    const selected = state.profiles.find(item => item.profileId === state.profileId);
    if (!selected) throw new UserFacingError(tr('请选择配置。', 'Select a profile.'));
    return selected;
  };
  const track = (jobId: string, profileId: string, deployTarget?: DeployTarget, showMessage = true): void => {
    tracked.set(jobId, { profileId, afterSeq: 0, deployTarget }); persistJobs();
    if (showMessage) update({ message: tr('任务已启动，可在下载管理查看进度。', 'Task started. Check its progress in Downloads.') });
  };
  const trackOnlineModAdd = (jobId: string, profileId: string): void => {
    context.onlineModJobs.track(jobId, profileId);
    if (!alive()) return;
    syncOnlineModJobs();
    update({ message: tr('已提交模组添加任务，可在下载管理查看进度。', 'Mod add task submitted. Check its progress in Downloads.') });
  };
  const followAddDownload = (parentJobId: string, downloadJobId: string): void => {
    const parent = tracked.get(parentJobId);
    if (!parent || parent.downloadFollowed) return;
    const legacy = !parent.onlineMod;
    if (legacy) context.onlineModJobs.track(parentJobId, parent.profileId);
    context.onlineModJobs.followDownload(parentJobId, downloadJobId);
    syncOnlineModJobs();
    if (legacy) persistJobs();
  };
  const waitForDownloadBeforeNextAdd = async (jobId: string): Promise<boolean> => {
    // A prepare-and-apply download holds the profile content lock until it settles.
    while (alive()) {
      const snapshot = await context.call('jobs.get', { jobId });
      if (TERMINAL_JOB_STATES.has(snapshot.state)) return true;
      if (snapshot.state === 'awaiting-approval') return false;
      await new Promise(resolve => setTimeout(resolve, 750));
    }
    return false;
  };
  const waitForJobActionOrTerminal = async (jobId: string, options: {
    progress?: (value: DeployProgress) => void;
    maxAttempts?: number;
    isSelected?: () => boolean;
  } = {}): Promise<{ snapshot: JobSnapshot; action?: ActionRequired }> =>
    waitForInstallJob(context, jobId, {
      ...options,
      isSelected: () => alive() && (options.isSelected ? options.isSelected() : true),
    });
  const pollTasks = async (): Promise<void> => {
    syncOnlineModJobs();
    const session = epoch, tasks: LibraryTask[] = [];
    for (const [jobId, trackedTask] of tracked) {
      let pageResult = await context.call('jobs.watch', { jobId, afterSeq: trackedTask.afterSeq, limit: 200 });
      for (;;) {
        if (!alive() || session !== epoch) return;
        const watchProgress = ['library.download.apply', 'install.plan', 'mods.pack', 'install.apply'].includes(pageResult.snapshot.command);
        for (const event of pageResult.events) {
          if (typeof event.details?.actionId === 'string') trackedTask.actionId = event.details.actionId;
          if (watchProgress) trackedTask.lastEvent = foldInstallJobProgressEvent(trackedTask.lastEvent, event);
        }
        const previous = trackedTask.afterSeq;
        trackedTask.afterSeq = pageResult.nextAfterSeq;
        if (pageResult.nextAfterSeq >= pageResult.snapshot.lastSeq || pageResult.nextAfterSeq <= previous) break;
        pageResult = await context.call('jobs.watch', { jobId, afterSeq: trackedTask.afterSeq, limit: 200 });
      }
      if (!alive() || session !== epoch) return;
      const action = pageResult.snapshot.state === 'awaiting-approval' && trackedTask.actionId
        ? await context.call('actions.get', { actionId: trackedTask.actionId }) : undefined;
      if (!alive() || session !== epoch) return;
      if (tracked.get(jobId) !== trackedTask) continue;
      const download = onlineAddDownload(pageResult.snapshot);
      if (download.jobId) followAddDownload(jobId, download.jobId);
      const job = pageResult.snapshot;
      const progress = trackedTask.lastEvent ? deployJobProgress(job, trackedTask.lastEvent) : undefined;
      tasks.push({ profileId: trackedTask.profileId, job, action, downloadErrorCode: download.errorCode, progress });
      const { command, state: jobState } = pageResult.snapshot;
      const deployTarget = trackedTask.deployTarget;
      const active = deployTarget && state.deployments.get(deployTarget.gameId);
      const watchingApply = command === 'install.apply' && active?.jobId === jobId ? active : undefined;
      if (watchingApply && !TERMINAL_JOB_STATES.has(jobState)) {
        setDeployment(watchingApply.target.gameId, {
          target: watchingApply.target, apply: watchingApply.apply, kind: 'install',
          ...(progress ?? deployJobProgress(job)),
        });
      }
      if (TERMINAL_JOB_STATES.has(jobState) && !trackedTask.refreshed) {
        if (['install.plan', 'install.apply', 'install.uninstall'].includes(command)) await loadReceipts();
        if (!alive() || session !== epoch) return;
        if (watchingApply) {
          const { target, apply } = watchingApply;
          if (jobState === 'succeeded' && sameDeployTarget(state, target)) await pollContent();
          if (!alive() || session !== epoch) return;
          const current = sameDeployTarget(state, target);
          const result = pageResult.snapshot.result;
          const committed = result !== null && typeof result === 'object' && 'disposition' in result
            && result.disposition === 'committed' && !('cancelRequestedDuringCommit' in result && result.cancelRequestedDuringCommit);
          const sweep = current && jobState === 'succeeded' && committed && apply?.selection === runtime.selectionEpoch
            && apply.contentRevision === state.content?.contentRevision
            && state.receipts?.items[0]?.planHash === apply.planHash && deploymentStatus(state) === 'applied';
          const enabledCount = state.mods?.items.filter(mod => mod.enabled).length;
          const error = pageResult.snapshot.error ? presentUiError(pageResult.snapshot.error) : undefined;
          setDeployment(target.gameId, undefined, current ? {
            deploySweep: sweep ? jobId : undefined,
            deployFeedback: sweep ? {
              kind: 'complete',
              id: jobId,
              target,
              title: tr('模组安装完成，已生效', 'Mods installed and ready'),
              subtitle: enabledCount !== undefined
                ? tr(`已将 ${enabledCount} 个已启用模组写入游戏目录，现在可以启动游戏。`, `${enabledCount} enabled ${enabledCount === 1 ? 'mod has' : 'mods have'} been written to your game folder. Ready to launch.`)
                : tr('已成功写入游戏目录，现在可以启动游戏。', 'Written to your game folder. Ready to launch.'),
              modCount: enabledCount,
            } : undefined,
            message: error?.gameDirectoryHref ? error : jobState === 'succeeded' ? '' : deployJobProgress(pageResult.snapshot).label,
          } : undefined);
          if (sweep) {
            clearTimeout(sweepTimer);
            sweepTimer = window.setTimeout(() => update({ deploySweep: undefined }), 1200);
            clearTimeout(feedbackTimer);
            feedbackTimer = window.setTimeout(() => update({ deployFeedback: undefined }), 3600);
          }
          delete trackedTask.deployTarget;
          persistJobs();
        }
        if (jobState === 'succeeded') {
          invalidate(trackedTask.profileId);
          if (trackedTask.profileId === state.profileId) await loadMods(trackedTask.profileId, true);
          if (!alive() || session !== epoch) return;
        }
        if (importJobs.delete(jobId) && command === 'mods.importLocal' && jobState === 'succeeded') {
          const result = pageResult.snapshot.result;
          if (result && typeof result === 'object' && 'profileModCreated' in result && result.profileModCreated === true
            && 'profileId' in result && result.profileId === state.profileId
            && 'profileModId' in result && typeof result.profileModId === 'string') {
            clearTimeout(importMarkTimer);
            update({ newImportRowId: result.profileModId });
            importMarkTimer = window.setTimeout(() => update({ newImportRowId: undefined }), 1200);
          }
        }
        trackedTask.refreshed = true;
      }
    }
    if (session === epoch) {
      const next = tasks.filter(task => tracked.has(task.job.jobId));
      if (!samePollSnapshot(state.tasks, next)) update({ tasks: next });
    }
  };
  const poll = async (): Promise<void> => {
    if (pollPending || !alive()) return;
    pollPending = true;
    try {
      // A different page or CLI can also deploy or uninstall without changing profile content.
      await Promise.all([pollContent(), pollTasks(),
        state.installationId && Date.now() - lastReceiptRead >= 5000 ? loadReceipts() : undefined]);
    } finally { pollPending = false; }
  };
  const run = context.guard(async (action: () => Promise<void>) => {
    if (!alive()) return;
    try { await action(); }
    catch (error) { update({ message: formatUserError(error, 'host') }); }
  });
  const localImportGameKey = () => {
    const remoteGameKey = state.games.find(game => game.gameId === state.gameId)?.localRemoteGameKey;
    if (!remoteGameKey) throw new UserFacingError(tr('当前游戏暂不支持本地导入。', 'This game does not support local imports.'));
    return remoteGameKey;
  };
  const startLocalImport = async (params: ModsImportLocalParams, path?: string) => {
    const originJobs = importJobs;
    const { jobId } = await context.call('mods.importLocal', params, crypto.randomUUID());
    originJobs.add(jobId);
    track(jobId, params.profileId);
    if (!path) return { jobId };
    const { action, snapshot } = await waitForJobActionOrTerminal(jobId);
    if (!action || action.state !== 'pending' || !['select-file', 'select-directory'].includes(action.kind)) {
      return { jobId, snapshot };
    }
    await context.call('actions.approve', {
      actionId: action.actionId, expectedRevision: action.revision, response: { selectedPath: path },
    }, crypto.randomUUID());
    return { jobId };
  };
  const actions: LibraryActions = {
    run,
    async selectGame(gameId) {
      const game = state.games.find(item => item.gameId === gameId);
      if (!game) return;
      profileGeneration++; renderGeneration++;
      update({
        gameId, ...selectedTarget(context, game), profiles: [], installations: [],
        profileId: '', mods: undefined, groups: [], content: undefined, versions: {}, pending: false,
        receipts: undefined, conflicts: [], conflictChecked: false, conflictSkippedIds: [], updateChecks: {},
        subscribedItems: [], subscribedNextCursor: undefined,
      });
      syncDeploymentSelection();
      publish(); await loadProfiles('');
    },
    selectProfile,
    search(query) {
      update({ query }); clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => run(() => loadMods(state.profileId)), 200);
    },
    async refresh() { await loadInventory(); await loadProfiles(); await poll(); },
    async createProfile(name) {
      const gameId = state.gameId, session = epoch;
      if (!state.installationId) throw new UserFacingError(tr('请先关联游戏安装目录。', 'Link a game installation folder first.'));
      const created = await context.call('profiles.create', { gameId, name, active: true }, crypto.randomUUID());
      if (session === epoch && gameId === state.gameId && alive()) await loadProfiles(created.profileId);
    },
    async editProfile(name, description) {
      const selected = profile(), session = epoch;
      await context.call('profiles.update', { profileId: selected.profileId, expectedRevision: selected.revision,
        name, displayName: name, description }, crypto.randomUUID());
      if (session === epoch && selected.gameId === state.gameId && alive()) await loadProfiles();
    },
    async cloneProfile(name) {
      const selected = profile(), { revision } = writable(), session = epoch;
      const cloned = await context.call('profiles.clone', { sourceProfileId: selected.profileId,
        expectedContentRevision: revision, name, active: true }, crypto.randomUUID());
      if (session === epoch && selected.gameId === state.gameId && alive()) await loadProfiles(cloned.profileId);
    },
    async deleteProfile() {
      const selected = profile(), session = epoch;
      await context.call('profiles.delete', { profileId: selected.profileId, expectedRevision: selected.revision }, crypto.randomUUID());
      invalidate(selected.profileId);
      if (session === epoch && selected.gameId === state.gameId && alive()) await loadProfiles('');
    },
    createGroup: (name, parentGroupId) => mutate((profileId, revision) => context.call('groups.create', {
      profileId, expectedContentRevision: revision, name, parentGroupId, groupType: 'custom',
      position: state.groups.filter(group => group.parentGroupId === parentGroupId).length, expanded: true,
    }, crypto.randomUUID())),
    renameGroup: (group, name) => mutate((profileId, revision) => context.call('groups.update', {
      profileId, groupId: group.groupId, expectedContentRevision: revision, name,
    }, crypto.randomUUID())),
    expandGroup(group, expanded) {
      const session = epoch;
      const write = expansionWrites.then(async () => {
        if (!alive() || session !== epoch || group.profileId !== state.profileId) return;
        const current = state.groups.find(item => item.groupId === group.groupId);
        if (!current || current.expanded === expanded) return;
        const { profileId, revision } = writable();
        const saved = await context.call('groups.update', {
          profileId, groupId: group.groupId, expectedContentRevision: revision, expanded,
        }, crypto.randomUUID());
        if (!alive() || session !== epoch) return;
        invalidate(profileId);
        for (const reader of expansionReaders) reader.set(group.groupId, saved.expanded);
        if (profileId === state.profileId) {
          update({ groups: state.groups.map(item => item.groupId === group.groupId && item.expanded !== saved.expanded
            ? { ...item, expanded: saved.expanded } : item) });
        }
      });
      // Commit rapid toggles in click order, even if an earlier write is rejected.
      expansionWrites = write.catch(() => {});
      return write;
    },
    deleteGroup: group => mutate((profileId, revision) => context.call('groups.delete', {
      profileId, groupId: group.groupId, expectedContentRevision: revision,
    }, crypto.randomUUID())),
    moveGroup: (group, parentGroupId, position) => mutate((profileId, revision) => context.call('groups.move', {
      profileId, groupId: group.groupId, parentGroupId, position, expectedContentRevision: revision,
    }, crypto.randomUUID())),
    setEnabled: (mod, enabled) => mutate((profileId, revision) => context.call('mods.setEnabled', {
      profileId, profileModId: mod.profileModId, expectedContentRevision: revision, enabled,
    }, crypto.randomUUID())),
    setRoomSync: (mod, syncToRoom) => mutate((profileId, revision) => context.call('mods.setRoomSync', {
      profileId, profileModId: mod.profileModId, expectedContentRevision: revision, syncToRoom,
    }, crypto.randomUUID())),
    setBatchEnabled: (profileModIds, enabled) => mutate((profileId, revision) => context.call('mods.setEnabledBatch', {
      profileId, profileModIds, expectedContentRevision: revision, enabled,
    }, crypto.randomUUID())),
    async removeMods(ids) {
      const target = state.profileId, session = epoch;
      for (const profileModId of ids) {
        if (!alive() || session !== epoch || target !== state.profileId) return;
        await mutate((profileId, revision) => context.call('mods.remove', { profileId, profileModId,
          expectedContentRevision: revision }, crypto.randomUUID()));
      }
    },
    async renameMod(mod, displayName) {
      const target = state.profileId, session = epoch;
      await context.call('mods.rename', { modId: mod.modId, displayName, expectedEntityRevision: mod.entityRevision, scope: 'shared' }, crypto.randomUUID());
      invalidate(target);
      if (session === epoch && target === state.profileId && alive()) await loadMods(target, true);
    },
    moveMod: (mod, position, groupId) => mutate((profileId, revision) => {
      if (state.query.trim()) throw new UserFacingError(tr('请先清除搜索筛选再调整顺序。', 'Clear the search filter before reordering mods.'));
      return context.call('mods.move', { profileId, profileModId: mod.profileModId,
        expectedContentRevision: revision, groupId, position }, crypto.randomUUID());
    }),
    moveModsBatch: (profileModIds, groupId) => mutate((profileId, revision) =>
      context.call('mods.moveBatch', { profileId, profileModIds, expectedContentRevision: revision, groupId }, crypto.randomUUID())),
    async sortMods(mode) {
      if (state.query.trim()) throw new UserFacingError(tr('请先清除搜索筛选再排序。', 'Clear the search filter before sorting mods.'));
      const { profileId } = writable(), session = epoch;
      clearTimeout(searchTimer);
      // Clearing the search does not immediately replace the previously filtered rows.
      if (loadedModsQuery) await loadMods(profileId);
      if (!alive() || session !== epoch || state.profileId !== profileId || state.query.trim() || loadedModsQuery) return;
      const items = state.mods?.items;
      if (!items?.length) return;
      const ordered = [...items].sort((a, b) => compareModsForSort(a, b, mode));
      const positions = new Map<string | undefined, number>();
      if (!ordered.some(mod => {
        const position = positions.get(mod.groupId) ?? 0;
        positions.set(mod.groupId, position + 1);
        return mod.sortOrder !== position;
      })) return;
      await mutate((profileId, revision) => context.call('mods.reorder', {
        profileId, expectedContentRevision: revision, profileModIds: ordered.map(mod => mod.profileModId),
      }, crypto.randomUUID()));
    },
    async loadVersions(mod, refreshRemote = true) {
      const target = state.profileId, generation = renderGeneration, session = epoch;
      if (!refreshRemote && state.versions[mod.profileModId]) return;
      let details: ModDetails;
      if (refreshRemote && mod.mod.sourceId !== 'local') {
        try {
          details = await context.call('mods.refreshVersions', { profileId: target, profileModId: mod.profileModId }, crypto.randomUUID());
        } catch {
          details = await context.call('mods.get', { profileId: target, profileModId: mod.profileModId });
        }
      } else {
        details = await context.call('mods.get', { profileId: target, profileModId: mod.profileModId });
      }
      if (session === epoch && target === state.profileId && generation === renderGeneration) {
        update({ versions: { ...state.versions, [mod.profileModId]: details } });
      }
    },
    async setVersion(mod, value) {
      const { profileId, revision } = writable(), session = epoch;
      const job = await context.call('mods.setVersion', { profileId, profileModId: mod.profileModId, incarnationId: mod.incarnationId,
        expectedContentRevision: revision, selection: value === 'auto' ? { kind: 'auto' } : { kind: 'pinned', versionId: value.slice(7) },
        mode: 'prepare-and-apply' }, crypto.randomUUID());
      track(job.jobId, profileId);
      if (session === epoch && profileId === state.profileId && alive()) await poll();
    },
    async importLocal(inputKind, groupId) {
      const { profileId, revision } = writable(), session = epoch;
      const originJobs = importJobs;
      const remoteGameKey = localImportGameKey();
      const runtime = getSharedRuntime();
      if (inputKind === 'file' && runtime.pickLocalFiles) {
        const paths = await pickLocalFiles({
          title: tr('选择本地模组文件（可多选 .zip / .pak）', 'Select local mod files (.zip / .pak)'),
          extensions: ['zip', 'pak'],
        });
        if (paths?.length && alive() && originJobs === importJobs) await actions.importLocalFiles(paths, groupId);
        return;
      }
      const path = await pickLocalPath({
        kind: inputKind,
        title: inputKind === 'file' ? tr('选择本地模组文件（.zip / .pak）', 'Select a local mod file (.zip / .pak)') : tr('选择本地模组目录', 'Select a local mod folder'),
        extensions: inputKind === 'file' ? ['zip', 'pak'] : undefined,
      });
      if (!alive() || originJobs !== importJobs || (!path && runtime.pickLocalPath)) return;
      await startLocalImport({
        profileId, remoteGameKey, inputKind, expectedContentRevision: revision, ...(groupId ? { groupId } : {}),
      }, path ?? undefined);
      if (session === epoch && alive()) await poll();
    },
    async importLocalFiles(paths, groupId) {
      if (!paths.length) return;
      const { profileId, revision } = writable(), session = epoch;
      const originJobs = importJobs;
      const remoteGameKey = localImportGameKey();
      const isCurrent = () => alive() && session === epoch && originJobs === importJobs && state.profileId === profileId;
      const params = { profileId, remoteGameKey, inputKind: 'file' as const, ...(groupId ? { groupId } : {}) };
      if (paths.length === 1) {
        await startLocalImport({ ...params, expectedContentRevision: revision }, paths[0]);
        if (isCurrent()) await poll();
        return;
      }
      let imported = 0;
      const failed: string[] = [];
      for (const filePath of paths) {
        if (!isCurrent()) break;
        try {
          const currentState = await context.call('profiles.contentState', { profileId });
          if (!isCurrent()) break;
          if (!canEditProfileContent(currentState)) throw new UserFacingError(tr('配置正在处理中，请稍后重试。', 'Another task is modifying this profile. Try again later.'));
          const { jobId, snapshot } = await startLocalImport({ ...params, expectedContentRevision: currentState.contentRevision }, filePath);
          const settled = snapshot ?? (await waitForInstallJob(context, jobId, { stopOnAwaitingApproval: false })).snapshot;
          if (settled.state === 'succeeded') imported++;
          else failed.push(filePath.split(/[\\/]/).pop() || filePath);
        } catch {
          failed.push(filePath.split(/[\\/]/).pop() || filePath);
        }
      }
      invalidate(profileId);
      if (isCurrent()) {
        await Promise.all([loadMods(profileId, true), poll()]);
        if (!isCurrent()) return;
        update({
          message: failed.length
            ? tr(`已导入 ${imported} 个本地模组，${failed.length} 个失败（${failed.slice(0, 3).join('、')}）。`,
              `Imported ${imported} local ${imported === 1 ? 'mod' : 'mods'}; ${failed.length} failed (${failed.slice(0, 3).join(', ')}).`)
            : tr(`已一键导入 ${imported} 个本地模组。`, `Imported ${imported} local ${imported === 1 ? 'mod' : 'mods'}.`),
        });
      }
    },
    cleanupMissing: () => mutate((profileId, revision) => context.call('mods.cleanupMissing', {
      gameId: state.gameId, profileId, expectedContentRevision: revision,
    }, crypto.randomUUID())),
    async cancelDownload(operation) {
      if (!operation.jobId) return;
      const job = await context.call('jobs.get', { jobId: operation.jobId });
      await context.call('jobs.cancel', { jobId: job.jobId, expectedRevision: job.lastSeq }, crypto.randomUUID());
      await poll();
    },
    async cancelTask(task) {
      if (task.job.command !== 'library.download.apply' && task.action?.state === 'pending') {
        const action = await context.call('actions.get', { actionId: task.action.actionId });
        if (action.state === 'pending') {
          await context.call('actions.reject', { actionId: action.actionId, expectedRevision: action.revision, reason: '用户取消任务' }, crypto.randomUUID());
        }
      }
      const job = await context.call('jobs.get', { jobId: task.job.jobId });
      const updated = await context.call('jobs.cancel', { jobId: job.jobId, expectedRevision: job.lastSeq }, crypto.randomUUID());
      await poll();
      if (updated.state === 'cancelled') update({ message: tr('后台任务已取消。', 'Background task canceled.') });
    },
    async approveDownloadRisk(task) {
      const action = pendingDownloadRisk(task);
      if (!action) throw new UserFacingError(tr('这项下载已不再等待风险确认。', 'This download is no longer awaiting risk confirmation.'));
      await context.call('actions.approve', {
        actionId: action.actionId, expectedRevision: action.revision, response: { acceptRisk: true },
      }, `download-risk:${action.actionId}`);
      await poll();
    },
    async rejectSelection(task) {
      if (!task.action) return;
      const action = await context.call('actions.get', { actionId: task.action.actionId });
      await context.call('actions.reject', { actionId: action.actionId, expectedRevision: action.revision, reason: '用户取消选择' }, crypto.randomUUID()); await poll();
    },
    async approveSelection(task, path) {
      if (!task.action || task.job.command !== 'mods.importLocal') throw new UserFacingError(tr('任务不是本地导入选择。', 'This task is not asking for a local import path.'));
      const action = await context.call('actions.get', { actionId: task.action.actionId });
      if (!['select-file', 'select-directory'].includes(action.kind) || action.state !== 'pending') throw new UserFacingError(tr('选择请求已失效。', 'The selection request is no longer active.'));
      await context.call('actions.approve', { actionId: action.actionId, expectedRevision: action.revision,
        response: { selectedPath: path.trim() } }, crypto.randomUUID()); await poll();
    },
    dismissTask(jobId) {
      if (tracked.get(jobId)?.deployTarget) return;
      context.onlineModJobs.dismiss(new Set([jobId]));
      tracked.delete(jobId);
      persistJobs();
      update({ tasks: state.tasks.filter(task => task.job.jobId !== jobId) });
    },
    clearCompletedTasks() {
      const terminalJobIds = new Set(
        state.tasks
          .filter(task => TERMINAL_JOB_STATES.has(task.job.state))
          .map(task => task.job.jobId),
      );
      context.onlineModJobs.dismiss(terminalJobIds);
      for (const jobId of terminalJobIds) tracked.delete(jobId);
      persistJobs();
      update({ tasks: state.tasks.filter(task => !terminalJobIds.has(task.job.jobId)) });
    },
    async openModPage(mod) {
      const url = modSourceUrl(mod);
      if (!url) throw new UserFacingError(tr('该模组没有可打开的模组页面链接。', 'This mod has no online mod page to open.'));
      await openExternalUrl(url);
    },
    async revealLocalMod(mod) {
      if (!context.revealLocalMod) {
        throw new UserFacingError(tr('仅桌面客户端支持打开资源管理器。', 'Opening the file manager requires the desktop app.'));
      }
      try {
        await context.revealLocalMod(mod.url, mod.appliedArtifactDigest);
      } catch {
        throw new UserFacingError(tr('无法定位本地模组文件，文件可能已移动或删除。', 'Could not locate the local mod file. It may have been moved or deleted.'));
      }
    },
    async copyModLinks(mods) {
      const urls = [...new Set(mods.map(mod => modSourceUrl(mod)).filter((url): url is string => Boolean(url)))];
      if (!urls.length) throw new UserFacingError(tr('所选模组中没有可复制的在线链接。', 'The selected mods have no online links to copy.'));
      const text = urls.join('\n');
      if (await copyTextToClipboard(text)) window.dispatchEvent(new CustomEvent('mintcat-mod-links-copied', { detail: text }));
      update({ message: tr(`已复制 ${urls.length} 条模组链接到剪贴板。`, `Copied ${urls.length} mod ${urls.length === 1 ? 'link' : 'links'} to the clipboard.`) });
    },
    async checkUpdates(profileModIds) {
      const target = state.profileId, session = epoch;
      if (!target) throw new UserFacingError(tr('请先选择配置。', 'Select a profile first.'));
      update({ checkingUpdates: true });
      try {
        const result = await context.call('mods.checkUpdates', {
          profileId: target,
          ...(profileModIds?.length ? { profileModIds } : {}),
        }, crypto.randomUUID());
        if (!alive() || session !== epoch || target !== state.profileId) return;
        const nextChecks = { ...state.updateChecks };
        for (const item of result.items) nextChecks[item.profileModId] = item;
        invalidate(target);
        update({
          updateChecks: nextChecks,
          message: tr(`已检查 ${result.checkedCount} 个在线模组：${result.updatedCount} 个有新版本，${result.unavailableCount} 个在线不可用。`,
            `Checked ${result.checkedCount} online ${result.checkedCount === 1 ? 'mod' : 'mods'}: ${result.updatedCount} with updates, ${result.unavailableCount} unavailable.`),
        });
        await loadMods(target, true);
      } finally {
        if (alive() && session === epoch) update({ checkingUpdates: false });
      }
    },
    async updateMods(profileModIds) {
      const { profileId, revision } = writable(), session = epoch;
      const job = await context.call('mods.updateBatch', {
        profileId,
        expectedContentRevision: revision,
        ...(profileModIds?.length ? { profileModIds } : {}),
        mode: 'prepare-and-apply',
      }, crypto.randomUUID());
      track(job.jobId, profileId);
      if (session === epoch && profileId === state.profileId && alive()) await poll();
    },
    async checkConflicts() {
      const target = state.profileId, session = epoch;
      if (!target) throw new UserFacingError(tr('请先选择配置。', 'Select a profile first.'));
      update({ checkingConflicts: true });
      try {
        const result = await context.call('mods.checkConflicts', { profileId: target });
        if (!alive() || session !== epoch || target !== state.profileId) return;
        update({
          conflicts: result.conflicts,
          conflictChecked: true,
          conflictSkippedIds: result.skippedProfileModIds,
          message: result.conflicts.length
            ? tr(`冲突检测完成（已检 ${result.checkedCount} 个缓存模组）：发现 ${result.conflicts.length} 处文件覆盖冲突。`,
              `Conflict check complete (${result.checkedCount} cached ${result.checkedCount === 1 ? 'mod' : 'mods'} checked): ${result.conflicts.length} file overwrite ${result.conflicts.length === 1 ? 'conflict' : 'conflicts'} found.`)
            : tr(`冲突检测完成（已检 ${result.checkedCount} 个缓存模组）：未发现文件冲突${result.skippedProfileModIds.length ? `（跳过 ${result.skippedProfileModIds.length} 个未下载缓存的模组）` : ''}。`,
              `Conflict check complete (${result.checkedCount} cached ${result.checkedCount === 1 ? 'mod' : 'mods'} checked): no file conflicts found${result.skippedProfileModIds.length ? `; skipped ${result.skippedProfileModIds.length} ${result.skippedProfileModIds.length === 1 ? 'mod' : 'mods'} without cached files` : ''}.`),
        });
      } finally {
        if (alive() && session === epoch) update({ checkingConflicts: false });
      }
    },
    async exportMod(mod) {
      const target = state.profileId;
      if (!target) throw new UserFacingError(tr('请先选择配置。', 'Select a profile first.'));
      if (!mod.appliedArtifactDigest) throw new UserFacingError(tr('该模组尚未下载缓存文件，请先更新或下载后再导出。', 'This mod has no cached file. Update or download it before exporting.'));
      const safeName = mod.displayName.replace(/[\\/:*?"<>|]/g, '_').trim() || mod.profileModId;
      const destinationPath = await pickSavePath({
        title: tr(`导出模组缓存：${mod.displayName}`, `Export cached mod: ${mod.displayName}`),
        defaultName: `${safeName}.zip`,
        extensions: ['zip', 'pak'],
      });
      if (!destinationPath) return;
      const result = await context.call('mods.exportArtifact', {
        profileId: target,
        profileModId: mod.profileModId,
        destinationPath,
      }, crypto.randomUUID());
      const formatLabel = result.detectedFormat === 'pak'
        ? tr('PAK 文件', 'PAK file')
        : result.detectedFormat === 'zip'
          ? tr('ZIP 压缩包', 'ZIP archive')
          : result.detectedFormat === 'directory-snapshot'
            ? tr('目录快照', 'Directory snapshot')
            : tr('未知格式', 'Unknown format');
      update({ message: tr(`已导出 ${mod.displayName}（${formatLabel}，${result.fileSize} 字节）到 ${result.destinationPath}。`,
        `Exported ${mod.displayName} (${formatLabel}, ${result.fileSize} ${result.fileSize === 1 ? 'byte' : 'bytes'}) to ${result.destinationPath}.`) });
    },
    async addModsFromUrls(urls, groupId) {
      const targetGame = state.gameId;
      const { profileId } = writable();
      if (!targetGame) throw new UserFacingError(tr('请先选择游戏。', 'Select a game first.'));
      let added = 0, previousDownloadId: string | undefined;
      const failed: Array<{ url: string; reason: string }> = [];
      for (const [index, rawUrl] of urls.entries()) {
        if (!alive()) break;
        try {
          if (previousDownloadId && !(await waitForDownloadBeforeNextAdd(previousDownloadId))) {
            failed.push(...urls.slice(index).map(url => ({ url, reason: tr('请先在下载管理处理等待确认的下载，再添加剩余模组。', 'Resolve the pending download in Downloads before adding the remaining mods.') })));
            break;
          }
          previousDownloadId = undefined;
          const resolved = await context.call('sources.resolveUrl', { gameId: targetGame, url: rawUrl });
          const currentState = await context.call('profiles.contentState', { profileId });
          if (!currentState.writable) throw new UserFacingError(tr('配置当前正在被其他任务修改，请稍后重试。', 'Another task is modifying this profile. Try again later.'));
          const job = await context.call('mods.add', {
            profileId,
            reference: resolved.reference,
            expectedContentRevision: currentState.contentRevision,
            ...(groupId ? { groupId } : {}),
          }, crypto.randomUUID());
          trackOnlineModAdd(job.jobId, profileId);
          const outcome = await waitForJobActionOrTerminal(job.jobId);
          if (outcome.snapshot.state === 'succeeded') {
            added++;
            previousDownloadId = onlineAddDownload(outcome.snapshot).jobId;
            if (previousDownloadId) followAddDownload(job.jobId, previousDownloadId);
          } else {
            const presented = outcome.snapshot.error ? presentUiError(outcome.snapshot.error, 'host') : undefined;
            failed.push({ url: rawUrl, reason: presented ? (presented.description || presented.title) : downloadPhaseLabel(outcome.snapshot.state) });
          }
        } catch (error) {
          failed.push({ url: rawUrl, reason: formatUserError(error, 'host') });
        }
      }
      invalidate(profileId);
      if (alive() && profileId === state.profileId) {
        await Promise.all([loadMods(profileId, true), poll()]);
        update({ message: tr(`链接批量添加完成：成功 ${added} 个${failed.length ? `，失败 ${failed.length} 个` : ''}。`,
          `Finished adding from links: ${added} added${failed.length ? `, ${failed.length} failed` : ''}.`) });
      }
      return { added, failed };
    },
    async loadSubscribed(append = false) {
      const targetGame = state.gameId, session = epoch;
      if (!targetGame) throw new UserFacingError(tr('请先选择游戏。', 'Select a game first.'));
      update({ loadingSubscribed: true });
      try {
        const result = await context.call('sources.listSubscribed', {
          sourceId: 'modio',
          gameId: targetGame,
          pageSize: 50,
          ...(append && state.subscribedNextCursor ? { cursor: state.subscribedNextCursor } : {}),
        });
        if (!alive() || session !== epoch || targetGame !== state.gameId) return;
        update({
          subscribedItems: append ? [...state.subscribedItems, ...result.items] : result.items,
          subscribedNextCursor: result.nextCursor,
        });
      } finally {
        if (alive() && session === epoch) update({ loadingSubscribed: false });
      }
    },
    async addSubscribedMods(selectedItems, groupId) {
      const { profileId } = writable();
      let added = 0, previousDownloadId: string | undefined, waitingForApproval = false;
      for (const item of selectedItems) {
        if (!alive()) break;
        if (previousDownloadId && !(await waitForDownloadBeforeNextAdd(previousDownloadId))) {
          waitingForApproval = true;
          break;
        }
        previousDownloadId = undefined;
        const currentState = await context.call('profiles.contentState', { profileId });
        if (!currentState.writable) throw new UserFacingError(tr('配置当前正在被其他任务修改，请稍后重试。', 'Another task is modifying this profile. Try again later.'));
        const job = await context.call('mods.add', {
          profileId,
          reference: item.reference,
          expectedContentRevision: currentState.contentRevision,
          ...(groupId ? { groupId } : {}),
        }, crypto.randomUUID());
        trackOnlineModAdd(job.jobId, profileId);
        const outcome = await waitForJobActionOrTerminal(job.jobId);
        if (outcome.snapshot.state === 'succeeded') {
          added++;
          previousDownloadId = onlineAddDownload(outcome.snapshot).jobId;
          if (previousDownloadId) followAddDownload(job.jobId, previousDownloadId);
        }
      }
      invalidate(profileId);
      if (alive() && profileId === state.profileId) {
        await Promise.all([loadMods(profileId, true), poll()]);
        update({ message: tr(`已添加 ${added} 个 mod.io 订阅模组。`, `Added ${added} subscribed ${added === 1 ? 'mod' : 'mods'} from mod.io.`)
          + (waitingForApproval ? tr('请先在下载管理处理等待确认的下载，再添加剩余模组。', ' Resolve the pending download in Downloads before adding the remaining mods.') : '') });
      }
    },
    async launchGame() {
      if (state.deployments.has(state.gameId)) return;
      const game = state.games.find(item => item.gameId === state.gameId);
      const variant = game?.variants.find(item => item.variantId === state.variantId) ?? game?.variants[0];
      if (!variant?.storeAppId) {
        throw new UserFacingError(tr('当前游戏版本未声明 Steam App ID，请手动启动游戏。', 'This game variant does not specify a Steam App ID. Launch the game manually.'));
      }
      const target: DeployTarget = {
        gameId: state.gameId,
        profileId: state.profileId,
        installationId: state.installationId,
        variantId: state.variantId,
      };
      const launchId = `launch-${Date.now()}`;
      clearTimeout(feedbackTimer);
      update({
        message: '',
        deployFeedback: {
          kind: 'launching',
          id: launchId,
          target,
          title: tr(`正在启动 ${game?.displayName ?? state.gameId}`, `Launching ${game?.displayName ?? state.gameId}`),
          subtitle: tr(`已向 Steam 发送启动指令（Steam App ID ${variant.storeAppId}），请稍候…`,
            `Sent launch request to Steam (Steam App ID ${variant.storeAppId})…`),
        },
      });
      try {
        await launchSteamGame(variant.storeAppId);
      } catch (error) {
        if (alive() && state.deployFeedback?.id === launchId) update({ deployFeedback: undefined });
        throw error;
      }
      if (alive() && state.deployFeedback?.id === launchId) {
        feedbackTimer = window.setTimeout(() => {
          if (state.deployFeedback?.id === launchId) update({ deployFeedback: undefined });
        }, 3000);
      }
    },
    async quickInstall() {
      const status = deploymentStatus(state);
      if (runtime.deployments.has(state.gameId) || state.pending || (status !== 'changed' && status !== 'not-deployed')) return;
      const selected = profile();
      const { profileId, revision } = writable();
      const { gameId, installationId, variantId } = state;
      if (revision !== state.content?.contentRevision) {
        throw new UserFacingError(tr('配置内容已变化，请刷新后重试。', 'The profile contents have changed. Refresh and try again.'));
      }
      if (!installationId || !variantId) {
        throw new UserFacingError(tr('请先在游戏设置中关联游戏安装目录并选择游戏版本。', 'Link a game installation folder and select a game variant in Game settings first.'));
      }
      const target = { gameId, installationId, variantId, profileId };
      const selection = runtime.selectionEpoch;
      const preference = gameTargetPreference(context, gameId);
      const isSelected = (): boolean => {
        if (runtime.application.signal.aborted || selection !== runtime.selectionEpoch) return false;
        const current = gameTargetPreference(context, gameId);
        return (current.installationId === preference.installationId || current.installationId === installationId)
          && (current.variantId === preference.variantId || current.variantId === variantId);
      };
      const report = (message: LibraryState['message']): void => {
        if (!isSelected()) return;
        if (runtime.view) runtime.view.update({ message });
        else runtime.installNotice = { target, message };
      };
      const progress = (value: DeployProgress): void => {
        setDeployment(gameId, { target, kind: 'install', ...value });
      };
      let handedOff = false;
      const mods = state.mods;
      clearTimeout(feedbackTimer);
      setDeployment(gameId, { target, kind: 'install', label: tr('准备模组', 'Preparing mods') },
        { deploySweep: undefined, deployFeedback: undefined, message: '' });
      try {
        const outcome = await runOneClickInstall(runtime.application, {
          gameId,
          installationId,
          variantId,
          profileId,
          profileRevision: selected.revision,
          profileDisplayName: selected.displayName,
          contentRevision: revision,
          isSelected,
          onProgress: progress,
          onTrackDownload: jobId => track(jobId, profileId, undefined, isSelected()),
          onTrackPlan: jobId => track(jobId, profileId, undefined, isSelected()),
          onPlanFinished: jobId => {
            if (tracked.delete(jobId)) persistJobs();
          },
          resolveSourceId: item => mods?.items.find(mod => mod.profileModId === item.profileModId)?.mod.sourceId,
          resolveModName: profileModId => mods?.items.find(mod => mod.profileModId === profileModId)?.displayName,
          onApplySubmitted: (applyJob, details) => {
            handedOff = true;
            setDeployment(gameId, {
              target, jobId: applyJob.jobId, kind: 'install', command: 'install.apply', label: tr('安装中', 'Installing'),
              apply: { planHash: details.planHash, selection, contentRevision: details.contentRevision },
            });
            track(applyJob.jobId, profileId, target, isSelected());
          },
        });
        if (outcome.outcome === 'applied') {
          await runtime.view?.poll();
        } else if (outcome.outcome === 'cancelled') {
          report(tr('已取消安装。', 'Installation was canceled.'));
        } else if (outcome.reason === 'content-changed') {
          report(tr('配置内容或锁定状态已变化，请刷新后重试。', 'The profile contents or lock status have changed. Refresh and try again.'));
        }
      } catch (error) {
        const failure = presentUiError(error);
        report(failure.gameDirectoryHref ? failure : formatUserError(error, 'host'));
      } finally {
        if (!handedOff) setDeployment(gameId, undefined);
      }
    },
    async quickUninstall() {
      if (runtime.deployments.has(state.gameId)) return;
      const latestReceipt = state.receipts?.items[0];
      if (!latestReceipt || latestReceipt.installationId !== state.installationId) {
        throw new UserFacingError(tr('当前游戏安装目录没有已安装的模组。', 'No installed mods were found in this game folder.'));
      }
      const target = { gameId: state.gameId, installationId: state.installationId, variantId: state.variantId, profileId: state.profileId };
      const selection = runtime.selectionEpoch;
      const isSelected = (): boolean => alive() && selection === runtime.selectionEpoch;
      setDeployment(target.gameId, { target, kind: 'uninstall', label: tr('准备卸载', 'Preparing uninstall') },
        { deploySweep: undefined, deployFeedback: undefined, message: '' });
      try {
        const outcome = await runOneClickUninstall(context, {
          installationId: target.installationId,
          receiptId: latestReceipt.receiptId,
          profileRevision: latestReceipt.profileRevision,
          fileCount: latestReceipt.fileCount,
          onProgress: value => {
            setDeployment(target.gameId, { target, kind: 'uninstall', command: 'install.uninstall', ...value });
          },
          onTrackJob: jobId => track(jobId, target.profileId, undefined, isSelected()),
          waitForCompletion: true,
        });
        if (outcome.outcome === 'cancelled') return;
        await Promise.all([isSelected() ? loadReceipts(target.installationId) : undefined, poll()]);
        if (!isSelected()) return;
        if (outcome.finalSnapshot?.state === 'succeeded') {
          const uninstallId = `uninstalled-${Date.now()}`;
          clearTimeout(feedbackTimer);
          update({
            message: '',
            deployFeedback: {
              kind: 'uninstalled',
              id: uninstallId,
              target,
              title: tr('已卸载模组并恢复游戏目录', 'Mods uninstalled'),
              subtitle: tr('已清理游戏目录中的模组文件，恢复至纯净状态。', 'Installed mod files were removed and your game folder was restored.'),
            },
          });
          feedbackTimer = window.setTimeout(() => {
            if (state.deployFeedback?.id === uninstallId) update({ deployFeedback: undefined });
          }, 3000);
        } else if (outcome.finalSnapshot) {
          update({ message: deployJobProgress(outcome.finalSnapshot).label });
        }
      } catch (error) {
        if (isSelected()) throw error;
      } finally {
        setDeployment(target.gameId, undefined);
      }
    },
    getScrollTop(scrollKey) {
      return scrollTops[scrollKey] ?? 0;
    },
    setScrollTop(scrollKey, top) {
      scrollTops[scrollKey] = top;
    },
  };
  const { React } = getSharedRuntime();
  const view = mountReactView(root, React.createElement(LibraryView, {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    getSnapshot: () => state, actions, page, toolbar: context.toolbar,
  }));
  const attached = { update, poll };
  runtime.view = attached;
  const polling = context.interval(() => run(poll), 750);
  const inventorySubscription = context.onInventoryChanged(async () => {
    warmSnapshots.delete(context.onlineModJobs);
    epoch++; renderGeneration++; inventoryGeneration++; profileGeneration++; cache.clear();
    runtime.selectionEpoch++;
    context.invalidate('mods/');
    for (const task of tracked.values()) { task.afterSeq = 0; task.actionId = undefined; task.refreshed = false; }
    update({
      mods: undefined, content: undefined, groups: [], versions: {}, pending: false, generation: epoch,
      receipts: undefined, conflicts: [], conflictChecked: false, conflictSkippedIds: [], updateChecks: {},
    });
    const available = await loadInventory();
    await loadProfiles(undefined, available);
    await poll();
  });
  run(async () => {
    try {
      const available = await loadInventory();
      await loadProfiles(undefined, available, canUseWarm);
      if (alive() && state.initializing) update({ initializing: false });
      await poll();
    } finally {
      if (alive() && state.initializing) update({ initializing: false });
    }
  });
  return { dispose() {
    saveWarmSnapshot();
    persistSelection(); closed = true; epoch++; renderGeneration++; inventoryGeneration++; profileGeneration++;
    if (runtime.view === attached) runtime.view = undefined;
    clearTimeout(sweepTimer);
    clearTimeout(feedbackTimer);
    polling.dispose(); inventorySubscription.dispose(); clearTimeout(importMarkTimer); clearTimeout(searchTimer); listeners.clear(); view.dispose();
    root.classList.remove('library');
  } };
}
