import type {
  ActionRequired, DownloadOverlay, GameSummary, GroupSummary,
  InstallReceiptsResult, JobEvent, JobSnapshot, ModConflictItem, ModDetails, ModSummary,
  ModUpdateCheckItem, ModsImportLocalParams, ModsListResult, ProfileSummary, ProfilesContentStateResult,
  SourceSearchItem,
} from '@mintcat/sdk-ts';
import { MintcatRpcError } from '@mintcat/sdk-ts';
import type { Disposable, InstallFlowProgress, UiContext, UiErrorPresentation, UiOnlineModJobs } from '@mintcat/sdk-ui';
import {
  UserFacingError,
  copyTextToClipboard,
  foldInstallJobProgressEvent,
  getLastUiSelection,
  getSharedRuntime,
  launchSteamGame,
  mountReactView,
  navigateUi,
  openExternalUrl,
  pickLocalPath,
  pickLocalFiles,
  pickSavePath,
  presentUiError,
  publicWebUrl,
  publishUiSelection,
  runOneClickInstall,
  runOneClickUninstall,
  safeDiagnosticText,
  tr,
  waitForInstallJob,
} from '@mintcat/sdk-ui';
import {
  compareModsForSort,
  deploymentStatus,
  deployJobProgress,
  libraryTaskError,
  mustKeepLibraryTask,
  sameDeployTarget,
  modSourceUrl,
  pendingDownloadRisk,
  pendingNexusDownload,
  shouldRefreshLibrary,
} from './library-model';
import type { DeployProgress, DeployTarget, ModSortMode } from './library-model';
import { LibraryView } from './library-view';
import type { LibraryPage } from './library-view';

import { drgMicrosoftStoreManualLaunch, gameTargetPreference, isDrgMicrosoftStoreVariant, librarySession, loadAvailableGames, selectedTarget } from './game-inventory';
import type { AvailableGame } from './game-inventory';

export interface LibraryTask {
  profileId: string;
  job: JobSnapshot;
  action?: ActionRequired;
  downloadErrorCode?: string;
  targetMod?: UiErrorPresentation['failedMod'];
  progress?: InstallFlowProgress;
  deployTarget?: DeployTarget;
}

interface TrackedTask {
  profileId: string;
  afterSeq: number;
  actionId?: string;
  refreshed?: boolean;
  deployTarget?: DeployTarget;
  lastEvent?: JobEvent;
  targetMod?: UiErrorPresentation['failedMod'];
  notifyFailure?: boolean;
  onlineMod?: true;
  downloadFollowed?: true;
}

export interface UrlBatchAddReport {
  added: number;
  failed: Array<{ index: number; error: UiErrorPresentation }>;
  remaining: string[];
}

type ActiveDeployment = DeployProgress & {
  target: DeployTarget;
  jobId?: string;
  apply?: { planHash: string; selection: number; contentRevision: number };
  cancelRequested?: boolean;
};

export interface LibraryState {
  games: AvailableGame[]; installations: GameSummary['installations']; profiles: ProfileSummary[];
  gameId: string; profileId: string; installationId: string; variantId: string; query: string;
  mods?: ModsListResult; groups: GroupSummary[]; content?: ProfilesContentStateResult;
  versions: Record<string, ModDetails>;
  tasks: LibraryTask[]; loading: boolean; initializing?: boolean; pending: boolean;
  message: string | (UiErrorPresentation & { manualCopyText?: string }); generation: number;
  newImportRowId?: string;
  revealTarget?: Pick<ModSummary, 'modId' | 'profileModId' | 'incarnationId'>;
  receipts?: InstallReceiptsResult;
  deployments: ReadonlyMap<string, ActiveDeployment>;
  unconfirmedInstalls?: ReadonlySet<string>;
  deployFeedback?: {
    kind: 'complete' | 'uninstalled' | 'launching';
    id: string;
    target: DeployTarget;
    title: string;
    subtitle: string;
  };
  conflicts: ModConflictItem[];
  conflictChecked: boolean;
  conflictSkippedIds: string[];
  updateChecks: Record<string, ModUpdateCheckItem>;
  checkingUpdates: boolean;
  checkingConflicts: boolean;
  loadingSubscribed: boolean;
  subscriptionError?: UiErrorPresentation;
  subscribedItems: SourceSearchItem[];
  subscribedNextCursor?: string;
}

export interface LibraryActions {
  run(action: () => Promise<void>, operation?: string, mod?: ModSummary): void;
  locateMod(identity: NonNullable<UiErrorPresentation['failedMod']>, profileId: string): Promise<void>;
  dismissMessage(): void;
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
  requestLogo(profileId: string, mod: ModSummary, apply: (url: string) => void): () => void;
  loadVersions(mod: ModSummary, refreshRemote?: boolean): Promise<void>;
  setVersion(mod: ModSummary, value: string): Promise<void>;
  importLocal(kind: 'file' | 'directory', groupId?: string): Promise<void>;
  importLocalFiles(paths: string[], groupId?: string): Promise<void>;
  cleanupMissing(): Promise<void>;
  cancelDownload(operation: DownloadOverlay): Promise<void>;
  cancelTask(task: LibraryTask): Promise<void>; rejectSelection(task: LibraryTask): Promise<void>;
  cancelInstall(jobId: string): Promise<void>;
  approveDownloadRisk(task: LibraryTask): Promise<void>;
  openNexusDownload?: (actionId: string) => Promise<void>;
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
  addSubscribedMods(items: SourceSearchItem[], groupId?: string): Promise<string[]>;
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

function addedModIdentity(snapshot: JobSnapshot, profileId: string, displayName?: string): UiErrorPresentation['failedMod'] {
  const result = snapshot.result;
  if (snapshot.command !== 'mods.add' || snapshot.state !== 'succeeded' || !result || typeof result !== 'object'
    || !('profileId' in result) || result.profileId !== profileId || !('profileModId' in result)
    || typeof result.profileModId !== 'string' || !('modId' in result) || typeof result.modId !== 'string') return undefined;
  return { profileModId: result.profileModId, modId: result.modId, displayName: displayName ?? '' };
}

interface DownloadWatch {
  track(jobId: string): void;
  observe(job: JobSnapshot, action?: ActionRequired): void;
}

interface LibraryRuntime {
  application: Pick<UiContext, 'call' | 'request' | 'signal' | 'onlineModJobs'> & {
    openNexusDownload?: LibraryActions['openNexusDownload'];
    reportFailure(error: unknown): void;
  };
  downloads?: DownloadWatch;
  tracked: Map<string, TrackedTask>;
  deployments: ReadonlyMap<string, ActiveDeployment>;
  unconfirmedInstalls: Set<string>;
  selection?: DeployTarget;
  selectionEpoch: number;
  installNotice?: { target: DeployTarget; message: LibraryState['message'] };
  pendingReveal?: { gameId: string; profileId: string; mod: NonNullable<LibraryState['revealTarget']> };
  view?: { update(patch: Partial<LibraryState>): void; poll(): Promise<void> };
}

export interface LibraryPages {
  mountLibrary(root: HTMLElement, context: UiContext): Disposable;
  mountDownloads(root: HTMLElement, context: UiContext): Disposable;
}

type JobCursor = Pick<TrackedTask, 'afterSeq' | 'actionId' | 'lastEvent'>;

async function readTrackedJob(context: Pick<UiContext, 'call'>, jobId: string, cursor: JobCursor, current: () => boolean) {
  for (;;) {
    const page = await context.call('jobs.watch', { jobId, afterSeq: cursor.afterSeq, limit: 200 });
    if (!current()) return;
    const job = page.snapshot;
    const watchProgress = ['library.download.apply', 'install.plan', 'mods.pack', 'install.apply'].includes(job.command);
    for (const event of page.events) {
      if (typeof event.details?.actionId === 'string') cursor.actionId = event.details.actionId;
      if (watchProgress) cursor.lastEvent = foldInstallJobProgressEvent(cursor.lastEvent, event);
    }
    const previous = cursor.afterSeq;
    cursor.afterSeq = page.nextAfterSeq;
    if (cursor.afterSeq < job.lastSeq && cursor.afterSeq > previous) continue;
    const action = job.state === 'awaiting-approval' && cursor.actionId
      ? await context.call('actions.get', { actionId: cursor.actionId }) : undefined;
    return { job, action };
  }
}

function missingJob(error: unknown): boolean {
  return error instanceof MintcatRpcError && error.appError.code === 'NOT_FOUND' && error.appError.messageKey === 'jobs.not_found';
}

// The mounted Task Center/library normally supplies snapshots. While it is detached,
// follow only unfinished online jobs, including adds accepted after navigation.
function watchDownloads(application: LibraryRuntime['application'], detached: () => boolean): DownloadWatch | undefined {
  const { onlineModJobs, signal, openNexusDownload, reportFailure } = application;
  if (!openNexusDownload) return;
  const pending = new Map<string, JobCursor>();
  const opened = new Set<string>();
  const track = (jobId: string) => {
    if (!pending.has(jobId)) pending.set(jobId, { afterSeq: 0 });
  };
  onlineModJobs.onTrack(track, signal);
  for (const job of onlineModJobs.list()) if (!job.downloadFollowed) track(job.jobId);
  const observe = (job: JobSnapshot, action?: ActionRequired) => {
    if (TERMINAL_JOB_STATES.has(job.state)) pending.delete(job.jobId);
    else if (job.command === 'library.download.apply') track(job.jobId);
    const nexus = pendingNexusDownload({ job, action });
    if (!nexus || opened.has(nexus.actionId)) return;
    // A failed or manually closed window is retried only by the Task Center button.
    opened.add(nexus.actionId);
    void openNexusDownload(nexus.actionId).catch(reportFailure);
  };
  let reading = false;
  const current = () => !signal.aborted && detached();
  const timer = window.setInterval(async () => {
    if (reading || !pending.size || !current()) return;
    reading = true;
    try {
      for (const [jobId, cursor] of pending) {
        if (!current()) return;
        try {
          const result = await readTrackedJob(application, jobId, cursor, current);
          if (!current() || !result) return;
          observe(result.job, result.action);
          const child = onlineAddDownload(result.job).jobId;
          if (child) onlineModJobs.followDownload(jobId, child);
        } catch (error) {
          if (!current()) return;
          pending.delete(jobId);
          if (!missingJob(error)) reportFailure(error);
        }
      }
    } finally { reading = false; }
  }, 750);
  signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  return { observe, track };
}

export function createLibraryPages(application: LibraryRuntime['application']): LibraryPages {
  // Page navigation detaches the view, not the install or its accepted jobs.
  let runtime: LibraryRuntime | undefined;
  const downloads = watchDownloads(application, () => !runtime?.view);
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
      runtime = { application, downloads, tracked, deployments, selectionEpoch: 0, unconfirmedInstalls: new Set() };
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
  const selection = getLastUiSelection();
  const gameId = selection?.gameId || saved.gameId;
  const warm = warmSnapshots.get(context.onlineModJobs);
  const scrollTops: Record<string, number> = warm ? { ...warm.scrollTops } : {};
  let rememberedProfileId = selection?.profileId || (gameId === saved.gameId ? saved.profileId : '') || '';
  const warmGame = warm?.games.find(item => item.gameId === (gameId || warm.gameId));
  const canUseWarm = Boolean(warmGame && (!rememberedProfileId || rememberedProfileId === warm?.profileId));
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
    unconfirmedInstalls: runtime.unconfirmedInstalls,
    conflicts: sameWarmGame ? warm.conflicts : [],
    conflictChecked: sameWarmGame ? warm.conflictChecked : false,
    conflictSkippedIds: sameWarmGame ? warm.conflictSkippedIds : [],
    updateChecks: sameWarmGame ? warm.updateChecks : {},
    checkingUpdates: false,
    checkingConflicts: false,
    loadingSubscribed: false,
    subscribedItems: [],
  } : {
    games: [], installations: [], profiles: [], gameId, profileId: '', installationId: '', variantId: '',
    query: saved.query, groups: [], versions: {}, tasks: [], loading: false, initializing: page === 'mods', pending: false, message: '', generation: 0,
    deployments,
    unconfirmedInstalls: runtime.unconfirmedInstalls,
    conflicts: [], conflictChecked: false, conflictSkippedIds: [], updateChecks: {},
    checkingUpdates: false, checkingConflicts: false, loadingSubscribed: false, subscribedItems: [],
  };
  let closed = false, epoch = 0, renderGeneration = 0, inventoryGeneration = 0, profileGeneration = 0;
  let expansionWrites = Promise.resolve();
  const expansionReaders = new Set<Map<string, boolean>>();
  let pollPending = false;
  let feedbackTimer: number | undefined;
  let receiptGeneration = 0, contentGeneration = 0, lastReceiptRead = 0, readingReceipts = false;
  let searchTimer: number | undefined;
  let loadedModsQuery = '';
  let importJobs = new Set<string>(), importMarkTimer: number | undefined;
  const listeners = new Set<() => void>();
  const cache = new Map<string, { mods: ModsListResult; groups: GroupSummary[] }>(warm?.cache ?? []);
  const logoRequests = new Map<string, Promise<string | undefined>>();
  const pendingLogos = new Set<() => void>();
  let activeLogos = 0;
  const pumpLogos = () => {
    for (const start of pendingLogos) {
      if (activeLogos >= 2) break;
      pendingLogos.delete(start);
      start();
    }
  };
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
      patch.revealTarget = undefined;
    }
    const next = { ...state, ...patch };
    if (!sameDeployTarget(state, next) || state.generation !== next.generation
      || (next.deployFeedback?.kind === 'complete' && deploymentStatus(next) !== 'applied')) {
      next.deployFeedback = undefined;
    }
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
  const loadReceipts = async (installationId = state.installationId, verify = false): Promise<boolean> => {
    const generation = ++receiptGeneration, session = epoch;
    readingReceipts = true;
    if (!installationId || !alive()) {
      if (state.receipts) update({ receipts: undefined });
      readingReceipts = false;
      return false;
    }
    try {
      const result = await context.call('install.receipts', verify ? { installationId } : { installationId, watch: true });
      if (alive() && session === epoch && generation === receiptGeneration && installationId === state.installationId) {
        if (!samePollSnapshot(state.receipts, result)) update({ receipts: result });
        return true;
      }
    } catch (error) {
      if (alive() && session === epoch && generation === receiptGeneration && installationId === state.installationId) {
        if (state.receipts) update({ receipts: undefined });
        throw error;
      }
    } finally {
      if (generation === receiptGeneration) {
        lastReceiptRead = Date.now();
        readingReceipts = false;
      }
    }
    return false;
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
    let creationError: UiErrorPresentation | undefined;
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
          } catch (cause) {
            const retry = await context.call('profiles.list', { gameId, pageSize: 100 }).catch(() => undefined);
            const existing = retry?.items.find(item => item.active) ?? retry?.items[0];
            if (!existing) throw cause;
            return existing;
          }
        })().finally(() => {
          if (defaultProfileCreation.get(gameId) === creating) defaultProfileCreation.delete(gameId);
        });
        defaultProfileCreation.set(gameId, creating);
      }
      const ensured = await creating.catch((cause: unknown) => {
        creationError = presentUiError(cause, 'host', { operation: tr('创建默认配置', 'Create default profile') });
        return undefined;
      });
      if (!alive() || session !== epoch || generation !== profileGeneration || gameId !== state.gameId) return;
      if (ensured) profiles.push(ensured);
    }
    const nextInstallationId = installations.some(item => item.installationId === state.installationId)
      ? state.installationId : installations[0]?.installationId ?? '';
    update({ profiles, installations, installationId: nextInstallationId });
    const selectedProfile = profiles.find(item => item.profileId === desiredProfileId) ?? profiles.find(item => item.active) ?? profiles[0];
    await Promise.all([selectProfile(selectedProfile?.profileId ?? '', silent), loadReceipts(nextInstallationId)]);
    if (!alive() || session !== epoch || generation !== profileGeneration || gameId !== state.gameId) return;
    if (creationError) { update({ message: creationError }); return; }
    const support = state.games.find(item => item.gameId === gameId);
    if (!support?.variants.length && alive()) update({ message: tr('此游戏的支持插件不可用；已有配置和模组元数据仍可浏览、编辑。查找安装目录、安装与本地导入需先安装游戏支持插件。', 'The support plugin for this game is unavailable. You can still view and edit existing profiles and mod metadata. Install the game support plugin to find installations, install mods, or import local files.') });
    else if (!selectedProfile && alive()) update({ message: installations.length ? tr('请选择或新建配置。', 'Select or create a profile.') : tr('请先在游戏设置中关联游戏安装目录，再开始管理模组。', 'Link a game installation folder in Game settings to start managing mods.') });
  };
  const loadInventory = async (): Promise<AvailableGame[] | undefined> => {
    const generation = ++inventoryGeneration, session = epoch;
    const available = await loadAvailableGames(context);
    if (!alive() || session !== epoch || generation !== inventoryGeneration) return;
    const game = available.find(item => item.gameId === state.gameId) ?? available.find(item => item.gameId === saved.gameId) ?? available[0];
    update({ games: available, gameId: game?.gameId ?? '',
      ...(game ? selectedTarget(context, game) : { variantId: '', installationId: '' }),
      message: available.length ? '' : tr('尚未安装游戏支持插件。安装游戏支持插件后即可关联游戏安装目录并创建配置；备份恢复和 Agent 助手仍可使用。', 'No game support plugins are installed. Install a game support plugin to link a game folder and create profiles. Backup & restore and Agent assistant are still available.') });
    publish();
    return available;
  };
  const lockedProfile = () => new UserFacingError(tr('其他任务正在修改此配置。请到「任务中心」确认或取消任务。', 'Another task is editing this profile. Confirm or cancel it in Task Center.'), undefined, 'downloads');
  const writable = (): { profileId: string; revision: number } => {
    if (state.pending || state.deployments.has(state.gameId) || !state.content?.writable
      || state.content.profileId !== state.profileId || state.content.busyOperationId || state.content.recoveryRequired
      || state.mods?.profileId !== state.profileId) {
      if (state.pending || state.deployments.has(state.gameId)) throw lockedProfile();
      if (state.content?.busyOperationId) throw lockedProfile();
      throw new UserFacingError(tr('配置尚未加载或需要恢复，请检查配置和恢复状态。', 'This profile has not loaded or needs recovery. Check the profile and recovery status.'), undefined, 'diagnostics');
    }
    return { profileId: state.profileId, revision: state.mods.contentRevision };
  };
  const mutate = async (operation: (profileId: string, revision: number) => Promise<unknown>): Promise<void> => {
    const { profileId, revision } = writable(), session = epoch;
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
  const track = (jobId: string, profileId: string, { deployTarget, targetMod, notifyFailure, showMessage = true }:
    Pick<TrackedTask, 'deployTarget' | 'targetMod' | 'notifyFailure'> & { showMessage?: boolean } = {}): void => {
    tracked.set(jobId, { profileId, afterSeq: 0, deployTarget, targetMod, notifyFailure }); persistJobs();
    if (showMessage && profileId === state.profileId) update({ message: tr('任务已启动，可在「任务中心」查看进度。', 'Task started. Check its progress in Task Center.') });
  };
  const trackOnlineModAdd = (jobId: string, profileId: string, displayName?: string): void => {
    context.onlineModJobs.track(jobId, profileId);
    if (!alive()) return;
    syncOnlineModJobs();
    const task = tracked.get(jobId);
    if (task && displayName) task.targetMod = { displayName };
    if (profileId === state.profileId) update({ message: tr('已提交模组添加任务，可在「任务中心」查看进度。', 'Mod add task submitted. Check its progress in Task Center.') });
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
  const waitForDownloadBeforeNextAdd = async (jobId: string, isCurrent: () => boolean): Promise<boolean> => {
    // A prepare-and-apply download holds the profile content lock until it settles.
    while (isCurrent()) {
      const snapshot = await context.call('jobs.get', { jobId });
      if (!isCurrent()) return false;
      if (mustKeepLibraryTask(snapshot)) throw new UserFacingError(tr('上一项下载的结果需要核对，未提交剩余模组。', 'Verify the previous download before submitting the remaining mods.'), snapshot.error, 'diagnostics');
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
  const watchTrackedJob = async (jobId: string, task: TrackedTask, session: number) => {
    try {
      return await readTrackedJob(context, jobId, task, () => alive() && session === epoch);
    } catch (error) {
      if (!missingJob(error)) throw error;
      if (alive() && session === epoch && tracked.get(jobId) === task) {
        // Browser state can outlive the daemon's job database. An old entry must not block later jobs.
        tracked.delete(jobId);
        if (task.onlineMod) context.onlineModJobs.dismiss(new Set([jobId]));
        const gameId = task.deployTarget?.gameId;
        if (gameId && runtime.deployments.get(gameId)?.jobId === jobId) setDeployment(gameId, undefined);
        persistJobs();
      }
      return undefined;
    }
  };
  const pollTasks = async (): Promise<void> => {
    syncOnlineModJobs();
    const session = epoch, tasks: LibraryTask[] = [];
    for (const [jobId, trackedTask] of tracked) {
      const result = await watchTrackedJob(jobId, trackedTask, session);
      if (!alive() || session !== epoch) return;
      if (!result || tracked.get(jobId) !== trackedTask) continue;
      const { job, action } = result;
      runtime.downloads?.observe(job, action);
      const download = onlineAddDownload(job);
      const added = addedModIdentity(job, trackedTask.profileId, trackedTask.targetMod?.displayName);
      if (added) trackedTask.targetMod = added;
      if (download.jobId) {
        followAddDownload(jobId, download.jobId);
        const child = tracked.get(download.jobId);
        if (child && added) child.targetMod = added;
      }
      const progress = trackedTask.lastEvent ? deployJobProgress(job, trackedTask.lastEvent) : undefined;
      tasks.push({ profileId: trackedTask.profileId, job, action, downloadErrorCode: download.errorCode, targetMod: trackedTask.targetMod,
        progress, deployTarget: mustKeepLibraryTask(job) ? trackedTask.deployTarget : undefined });
      const { command, state: jobState } = job;
      const deployTarget = trackedTask.deployTarget;
      const active = deployTarget && state.deployments.get(deployTarget.gameId);
      const watchingApply = command === 'install.apply' && active?.jobId === jobId ? active : undefined;
      if (watchingApply && !TERMINAL_JOB_STATES.has(jobState)) {
        setDeployment(watchingApply.target.gameId, {
          ...watchingApply,
          ...(progress ?? deployJobProgress(job)),
        });
      }
      if (TERMINAL_JOB_STATES.has(jobState) && !trackedTask.refreshed) {
        if (jobState === 'succeeded' && ['install.plan', 'install.apply', 'install.uninstall'].includes(command)) await loadReceipts();
        if (!alive() || session !== epoch) return;
        if (watchingApply) {
          const { target, apply } = watchingApply;
          if (jobState === 'succeeded' && sameDeployTarget(state, target)) await pollContent();
          if (!alive() || session !== epoch) return;
          const current = sameDeployTarget(state, target);
          const result = job.result;
          const committed = result !== null && typeof result === 'object' && 'disposition' in result
            && result.disposition === 'committed' && !('cancelRequestedDuringCommit' in result && result.cancelRequestedDuringCommit);
          const applied = current && jobState === 'succeeded' && committed && apply?.selection === runtime.selectionEpoch
            && apply.contentRevision === state.content?.contentRevision
            && state.receipts?.items[0]?.planHash === apply.planHash && deploymentStatus(state) === 'applied';
          const enabledCount = state.query.trim() ? undefined : state.mods?.items.filter(mod => mod.enabled).length;
          const error = libraryTaskError(job, tr('安装模组', 'Install mods'));
          setDeployment(target.gameId, undefined, current ? {
            deployFeedback: applied ? {
              kind: 'complete',
              id: jobId,
              target,
              title: tr('模组安装完成，已生效', 'Mods installed and ready'),
              subtitle: enabledCount !== undefined
                ? tr(`已将 ${enabledCount} 个已启用模组写入游戏目录，现在可以启动游戏。`, `${enabledCount} enabled ${enabledCount === 1 ? 'mod has' : 'mods have'} been written to your game folder. Ready to launch.`)
                : tr('已成功写入游戏目录，现在可以启动游戏。', 'Written to your game folder. Ready to launch.'),
            } : undefined,
            message: page === 'downloads' && error ? '' : error ?? (jobState === 'succeeded' ? '' : deployJobProgress(job).label),
          } : undefined);
          if (applied) {
            clearTimeout(feedbackTimer);
            feedbackTimer = window.setTimeout(() => update({ deployFeedback: undefined }), 3600);
          }
          if (!mustKeepLibraryTask(job)) delete trackedTask.deployTarget;
          persistJobs();
        }
        if (jobState === 'succeeded') {
          invalidate(trackedTask.profileId);
          if (trackedTask.profileId === state.profileId) await loadMods(trackedTask.profileId, true);
          if (!alive() || session !== epoch) return;
        }
        const localImport = importJobs.delete(jobId) && command === 'mods.importLocal';
        if (page === 'mods' && trackedTask.profileId === state.profileId && (localImport || trackedTask.notifyFailure)) {
          const operation = command === 'mods.setVersion' ? tr('切换模组版本', 'Change mod version')
            : localImport ? tr('导入本地模组', 'Import local mod') : tr('下载模组', 'Download mod');
          const error = libraryTaskError(job, operation, trackedTask.targetMod?.displayName);
          if (error) {
            if (!error.failedMod?.profileModId && !error.failedMod?.modId && trackedTask.targetMod?.profileModId) error.failedMod = trackedTask.targetMod;
            update({ message: error });
          }
        }
        trackedTask.notifyFailure = false;
        if (localImport && jobState === 'succeeded') {
          const result = job.result;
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
      // Watch reads consume debounced events, not a filesystem scan. When nothing
      // is installed only the occasional check for an external deployment is needed.
      const checkReceipts = !readingReceipts && state.installationId
        && Date.now() - lastReceiptRead >= (state.receipts?.deployedProfile ? 500 : 5000);
      await Promise.all([pollContent(), pollTasks(), checkReceipts ? loadReceipts() : undefined]);
    } finally { pollPending = false; }
  };
  const run = context.guard(async (action: () => Promise<void>, operation?: string, mod?: ModSummary) => {
    if (!alive()) return;
    const selection = runtime.selectionEpoch;
    try { await action(); }
    catch (error) {
      if (!alive() || (mod && selection !== runtime.selectionEpoch)) return;
      const message = presentUiError(error, 'host', { operation, modName: mod?.displayName });
      if (mod && !message.failedMod?.profileModId && !message.failedMod?.modId) {
        message.failedMod = { displayName: mod.displayName, profileModId: mod.profileModId, modId: mod.modId };
      }
      update({ message });
    }
  });
  const localImportGameKey = () => {
    const remoteGameKey = state.games.find(game => game.gameId === state.gameId)?.localRemoteGameKey;
    if (!remoteGameKey) throw new UserFacingError(tr('当前游戏暂不支持本地导入。', 'This game does not support local imports.'));
    return remoteGameKey;
  };
  const localFileName = (path: string): string => safeDiagnosticText(path.split(/[\\/]/).pop() ?? '') || tr('本地文件', 'Local file');
  const startLocalImport = async (params: ModsImportLocalParams, path: string | undefined, isCurrent: () => boolean) => {
    const originJobs = importJobs;
    const displayName = path && localFileName(path);
    let operation = tr('导入本地模组', 'Import local mod');
    try {
      const { jobId } = await context.call('mods.importLocal', params, crypto.randomUUID());
      originJobs.add(jobId);
      track(jobId, params.profileId, { targetMod: displayName ? { displayName } : undefined, showMessage: isCurrent() });
      if (!path) return { jobId };
      const { action, snapshot } = await waitForJobActionOrTerminal(jobId, { isSelected: isCurrent });
      if (!isCurrent() || !action || action.state !== 'pending' || !['select-file', 'select-directory'].includes(action.kind)) {
        return { jobId, snapshot };
      }
      operation = tr('确认导入本地模组', 'Confirm local import');
      await context.call('actions.approve', {
        actionId: action.actionId, expectedRevision: action.revision, response: { selectedPath: path },
      }, crypto.randomUUID());
      return { jobId };
    } catch (cause) {
      return { error: presentUiError(cause, 'host', { operation, modName: displayName }) };
    }
  };
  const refreshAfterProfileWrite = async (profileId: string | undefined, impact: string): Promise<void> => {
    const gameId = state.gameId;
    try { await loadProfiles(profileId); }
    catch (cause) {
      if (gameId === state.gameId && alive()) update({ message: presentUiError(cause, 'host', {
        operation: tr('刷新配置列表', 'Refresh profiles'), impact,
      }) });
    }
  };
  const actions: LibraryActions = {
    openNexusDownload: runtime.application.openNexusDownload,
    run,
    async locateMod(identity, profileId) {
      if (!alive() || state.profileId !== profileId) return;
      const selection = runtime.selectionEpoch;
      const isCurrent = () => alive() && runtime.selectionEpoch === selection && state.profileId === profileId;
      const find = () => {
        if (state.mods?.profileId !== profileId) return undefined;
        if (identity.profileModId) return state.mods.items.find(item => item.profileModId === identity.profileModId);
        if (!identity.modId || state.query.trim() || loadedModsQuery) return undefined;
        const matches = state.mods.items.filter(item => item.modId === identity.modId);
        return matches.length === 1 ? matches[0] : undefined;
      };
      const item = find() ?? (identity.profileModId
        ? await context.call('mods.get', { profileId, profileModId: identity.profileModId }).then(result => result.summary, cause => {
          if (isCurrent()) throw cause;
          return undefined;
        }) : undefined);
      if (!isCurrent()) return;
      if (!item || (identity.profileModId && item.profileModId !== identity.profileModId) || (identity.modId && item.modId !== identity.modId)) {
        throw new UserFacingError(tr('当前配置已找不到该任务对应的模组。请核对任务记录。', 'The task’s mod is no longer available in this profile. Check the task record.'), undefined, 'diagnostics');
      }
      const { profileModId, modId, incarnationId } = item;
      const mod = { profileModId, modId, incarnationId };
      if (state.query || loadedModsQuery) {
        clearTimeout(searchTimer);
        update({ query: '' });
        persistSelection();
        if (page === 'mods') await loadMods(profileId);
        if (!isCurrent()) return;
      }
      if (page === 'mods') update({ revealTarget: mod });
      else {
        runtime.pendingReveal = { gameId: state.gameId, profileId, mod };
        navigateUi('home');
      }
    },
    dismissMessage: () => update({ message: '' }),
    async selectGame(gameId) {
      const game = state.games.find(item => item.gameId === gameId);
      if (!game) return;
      profileGeneration++; renderGeneration++;
      update({
        gameId, ...selectedTarget(context, game), profiles: [], installations: [],
        profileId: '', mods: undefined, groups: [], content: undefined, versions: {}, pending: false,
        receipts: undefined, conflicts: [], conflictChecked: false, conflictSkippedIds: [], updateChecks: {},
        subscribedItems: [], subscribedNextCursor: undefined, subscriptionError: undefined, loadingSubscribed: false,
      });
      syncDeploymentSelection();
      publish(); await loadProfiles('');
    },
    selectProfile,
    search(query) {
      update({ query }); clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => run(() => loadMods(state.profileId), tr('搜索模组', 'Search mods')), 200);
    },
    async refresh() { await loadInventory(); await loadProfiles(); await poll(); },
    async createProfile(name) {
      const gameId = state.gameId, selection = runtime.selectionEpoch;
      if (state.pending || state.content?.busyOperationId || runtime.deployments.has(gameId)) throw lockedProfile();
      if (!state.installationId) throw new UserFacingError(tr('请先关联游戏安装目录。', 'Link a game installation folder first.'), undefined, 'settings');
      const created = await context.call('profiles.create', { gameId, name, active: true }, crypto.randomUUID());
      if (alive() && selection === runtime.selectionEpoch) await refreshAfterProfileWrite(created.profileId, tr('后台已确认创建配置。', 'The profile was created.'));
    },
    async editProfile(name, description) {
      const selected = profile(), selection = runtime.selectionEpoch;
      if (state.pending || state.content?.busyOperationId || runtime.deployments.has(state.gameId)) throw lockedProfile();
      await context.call('profiles.update', { profileId: selected.profileId, expectedRevision: selected.revision,
        name, displayName: name, description }, crypto.randomUUID());
      if (alive() && selection === runtime.selectionEpoch) await refreshAfterProfileWrite(undefined, tr('后台已确认保存配置。', 'The profile was saved.'));
    },
    async cloneProfile(name) {
      const selected = profile(), { revision } = writable(), selection = runtime.selectionEpoch;
      const cloned = await context.call('profiles.clone', { sourceProfileId: selected.profileId,
        expectedContentRevision: revision, name, active: true }, crypto.randomUUID());
      if (alive() && selection === runtime.selectionEpoch) await refreshAfterProfileWrite(cloned.profileId, tr('后台已确认复制配置。', 'The profile was duplicated.'));
    },
    async deleteProfile() {
      const selected = profile(), selection = runtime.selectionEpoch;
      if (state.pending || state.content?.busyOperationId || runtime.deployments.has(state.gameId)) throw lockedProfile();
      await context.call('profiles.delete', { profileId: selected.profileId, expectedRevision: selected.revision }, crypto.randomUUID());
      invalidate(selected.profileId);
      if (alive() && selection === runtime.selectionEpoch) await refreshAfterProfileWrite('', tr('后台已确认删除配置。', 'The profile was deleted.'));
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
    requestLogo(profileId, mod, apply) {
      const { profileModId, incarnationId, modId } = mod;
      const session = epoch;
      const key = JSON.stringify([session, profileId, profileModId, incarnationId, modId]);
      let visible = true;
      const start = () => {
        if (!alive() || session !== epoch || state.profileId !== profileId || mod.mod.sourceId === 'local') return;
        let request = logoRequests.get(key);
        if (!request) {
          activeLogos++;
          request = context.call('mods.refreshLogo', { profileId, profileModId }).then(result => {
            if (!alive() || session !== epoch || result.profileModId !== profileModId
              || result.incarnationId !== incarnationId || result.modId !== modId) return;
            const url = publicWebUrl(result.logoUrl);
            if (url) invalidate(profileId);
            return url;
          }, () => undefined).finally(() => {
            activeLogos--;
            pumpLogos();
          });
          // Remember misses too: scrolling and polling must not repeatedly query the source.
          logoRequests.set(key, request);
        }
        void request.then(url => {
          if (url && visible && alive() && session === epoch && state.profileId === profileId) apply(url);
        });
      };
      if (logoRequests.has(key)) start();
      else { pendingLogos.add(start); pumpLogos(); }
      return () => { visible = false; pendingLogos.delete(start); };
    },
    async loadVersions(mod, refreshRemote = true) {
      const target = state.profileId, generation = renderGeneration, session = epoch;
      if (!refreshRemote && state.versions[mod.profileModId]) return;
      let details: ModDetails;
      if (refreshRemote && mod.mod.sourceId !== 'local') {
        try {
          details = await context.call('mods.refreshVersions', { profileId: target, profileModId: mod.profileModId }, crypto.randomUUID());
        } catch (cause) {
          if (session === epoch && target === state.profileId && generation === renderGeneration) {
            update({ message: presentUiError(cause, 'host', { operation: tr('刷新在线版本', 'Refresh online versions'), modName: mod.displayName }) });
          }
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
      track(job.jobId, profileId, { notifyFailure: true, targetMod: { displayName: mod.displayName, profileModId: mod.profileModId, modId: mod.modId } });
      runtime.downloads?.track(job.jobId);
      if (session === epoch && profileId === state.profileId && alive()) await poll();
    },
    async importLocal(inputKind, groupId) {
      const { profileId } = writable(), session = epoch;
      const originJobs = importJobs;
      const remoteGameKey = localImportGameKey();
      const isCurrent = () => alive() && session === epoch && originJobs === importJobs && state.profileId === profileId;
      const runtime = getSharedRuntime();
      if (inputKind === 'file' && runtime.pickLocalFiles) {
        const paths = await pickLocalFiles({
          title: tr('选择本地模组文件（可多选 .zip / .pak）', 'Select local mod files (.zip / .pak)'),
          extensions: ['zip', 'pak'],
        });
        if (paths?.length && isCurrent()) await actions.importLocalFiles(paths, groupId);
        return;
      }
      const path = await pickLocalPath({
        kind: inputKind,
        title: inputKind === 'file' ? tr('选择本地模组文件（.zip / .pak）', 'Select a local mod file (.zip / .pak)') : tr('选择本地模组目录', 'Select a local mod folder'),
        extensions: inputKind === 'file' ? ['zip', 'pak'] : undefined,
      });
      if (!isCurrent() || (!path && runtime.pickLocalPath)) return;
      const result = await startLocalImport({
        profileId, remoteGameKey, inputKind, expectedContentRevision: writable().revision, ...(groupId ? { groupId } : {}),
      }, path ?? undefined, isCurrent);
      if (isCurrent()) {
        if (result.error) update({ message: result.error });
        else await poll();
      }
    },
    async importLocalFiles(paths, groupId) {
      if (!paths.length) return;
      const { profileId, revision } = writable(), session = epoch;
      const originJobs = importJobs;
      const remoteGameKey = localImportGameKey();
      const isCurrent = () => alive() && session === epoch && originJobs === importJobs && state.profileId === profileId;
      const params = { profileId, remoteGameKey, inputKind: 'file' as const, ...(groupId ? { groupId } : {}) };
      if (paths.length === 1) {
        const result = await startLocalImport({ ...params, expectedContentRevision: revision }, paths[0], isCurrent);
        if (isCurrent()) {
          if (result.error) update({ message: result.error });
          else await poll();
        }
        return;
      }
      let imported = 0;
      const failed: string[] = [];
      let failure: UiErrorPresentation | undefined;
      for (const filePath of paths) {
        if (!isCurrent()) break;
        const file = localFileName(filePath);
        const operation = tr('导入本地模组', 'Import local mod');
        try {
          const currentState = await context.call('profiles.contentState', { profileId });
          if (!isCurrent()) break;
          if (!currentState.writable || currentState.profileId !== profileId || currentState.busyOperationId
            || currentState.recoveryRequired || state.pending || runtime.deployments.has(state.gameId)) throw lockedProfile();
          const submitted = await startLocalImport({ ...params, expectedContentRevision: currentState.contentRevision }, filePath, isCurrent);
          if (!isCurrent()) return;
          if (submitted.error) { failure = submitted.error; break; }
          const { jobId, snapshot } = submitted;
          const settled = snapshot && TERMINAL_JOB_STATES.has(snapshot.state) ? snapshot
            : (await waitForInstallJob(context, jobId, { isSelected: isCurrent, stopOnAwaitingApproval: false })).snapshot;
          if (settled.state === 'succeeded') imported++;
          else {
            failure ??= libraryTaskError(settled, operation, file);
            if (settled.state === 'failed') failed.push(file);
            if (mustKeepLibraryTask(settled) || settled.state === 'cancelled') {
              failure = libraryTaskError(settled, operation, file)
                ?? presentUiError(new UserFacingError(tr('本地导入已取消，未继续导入剩余文件。', 'Local import was canceled; remaining files were not submitted.'), undefined, 'downloads'), 'host', { operation, modName: file });
              break;
            }
          }
        } catch (error) {
          failure = presentUiError(error, 'host', { operation, modName: file });
          break;
        }
      }
      invalidate(profileId);
      if (isCurrent()) {
        const summary = failed.length
          ? tr(`已导入 ${imported} 个本地模组，已确认 ${failed.length} 个任务失败（${failed.slice(0, 3).join('、')}）。`,
            `Imported ${imported} local mods; ${failed.length} tasks reported failure (${failed.slice(0, 3).join(', ')}).`)
          : imported || !failure ? tr(`已导入 ${imported} 个本地模组。`, `Imported ${imported} local mods.`) : undefined;
        try { await Promise.all([loadMods(profileId, true), poll()]); }
        catch (cause) { failure ??= presentUiError(cause, 'host', { operation: tr('刷新配置和任务状态', 'Refresh profile and tasks') }); }
        if (isCurrent()) update({ message: failure ? { ...failure, impact: [summary, failure.impact].filter(Boolean).join(' ') || undefined } : summary ?? '' });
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
    async cancelInstall(jobId) {
      const gameId = state.gameId;
      const active = runtime.deployments.get(gameId);
      if (!active || active.jobId !== jobId || active.kind === 'uninstall' || active.cancelRequested) return;
      const markCancel = (cancelRequested: boolean): void => {
        const current = runtime.deployments.get(gameId);
        if (current?.jobId === jobId) setDeployment(gameId, { ...current, cancelRequested });
      };
      markCancel(true);
      try {
        const job = await context.call('jobs.get', { jobId });
        if (!TERMINAL_JOB_STATES.has(job.state) && job.state !== 'cancelling') {
          await context.call('jobs.cancel', { jobId, expectedRevision: job.lastSeq }, crypto.randomUUID());
        }
      } catch (error) {
        markCancel(false);
        throw error;
      }
      await poll();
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
      const task = state.tasks.find(candidate => candidate.job.jobId === jobId);
      if (!task || mustKeepLibraryTask(task.job) || tracked.get(jobId)?.deployTarget) return;
      context.onlineModJobs.dismiss(new Set([jobId]));
      tracked.delete(jobId);
      persistJobs();
      update({ tasks: state.tasks.filter(task => task.job.jobId !== jobId) });
    },
    clearCompletedTasks() {
      const terminalJobIds = new Set(
        state.tasks
          .filter(task => TERMINAL_JOB_STATES.has(task.job.state) && !mustKeepLibraryTask(task.job) && !tracked.get(task.job.jobId)?.deployTarget)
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
        throw new UserFacingError(tr('本地模组文件可能已移动或删除。请将文件放回原处，或重新导入。', 'The file may have moved or been deleted. Restore it or import it again.'), undefined, 'local');
      }
    },
    async copyModLinks(mods) {
      const urls = [...new Set(mods.map(mod => modSourceUrl(mod)).filter((url): url is string => Boolean(url)))];
      if (!urls.length) throw new UserFacingError(tr('所选模组中没有可复制的在线链接。', 'The selected mods have no online links to copy.'));
      const text = urls.join('\n'), selection = runtime.selectionEpoch;
      const copied = await copyTextToClipboard(text);
      if (!alive() || selection !== runtime.selectionEpoch) return;
      if (!copied) {
        const error = presentUiError(new UserFacingError(tr('应用无法写入剪贴板。请手动复制下面的链接，或检查系统和浏览器的剪贴板权限。', 'The app could not write to the clipboard. Copy the links below manually or check system and browser clipboard permissions.')), 'host', {
          operation: tr('复制模组链接', 'Copy mod links'), modName: mods.length === 1 ? mods[0].displayName : undefined,
        });
        update({ message: { ...error, manualCopyText: text } });
        return;
      }
      window.dispatchEvent(new CustomEvent('mintcat-mod-links-copied', { detail: text }));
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
      if (profileModIds && !profileModIds.length) return;
      const target = profileModIds?.length === 1 ? state.mods?.items.find(item => item.profileModId === profileModIds[0]) : undefined;
      const job = await context.call('mods.updateBatch', {
        profileId,
        expectedContentRevision: revision,
        ...(profileModIds?.length ? { profileModIds } : {}),
        mode: 'prepare-and-apply',
      }, crypto.randomUUID());
      track(job.jobId, profileId, { notifyFailure: true, targetMod: target && { displayName: target.displayName, profileModId: target.profileModId, modId: target.modId } });
      runtime.downloads?.track(job.jobId);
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
      const selection = runtime.selectionEpoch;
      const isCurrent = () => alive() && selection === runtime.selectionEpoch;
      let added = 0, previousDownloadId: string | undefined, next = 0;
      const failed: UrlBatchAddReport['failed'] = [];
      for (const [index, rawUrl] of urls.entries()) {
        if (!isCurrent()) break;
        const operation = tr(`添加第 ${index + 1} 个链接的模组`, `Add mod from link ${index + 1}`);
        let modName: string | undefined, submitting = false;
        try {
          if (previousDownloadId && !(await waitForDownloadBeforeNextAdd(previousDownloadId, isCurrent))) {
            failed.push({ index, error: presentUiError(new UserFacingError(tr('请先在「任务中心」确认或取消下载，再添加剩余模组。', 'Resolve the pending download in Task Center before adding the remaining mods.'), undefined, 'downloads'), 'host', { operation }) });
            break;
          }
          previousDownloadId = undefined;
          const resolved = await context.call('sources.resolveUrl', { gameId: targetGame, url: rawUrl });
          modName = resolved.displayName;
          if (!isCurrent()) break;
          const currentState = await context.call('profiles.contentState', { profileId });
          if (!isCurrent()) break;
          if (currentState.profileId !== profileId || !currentState.writable || currentState.busyOperationId
            || currentState.recoveryRequired || state.pending || runtime.deployments.has(targetGame)) throw lockedProfile();
          submitting = true;
          next = index + 1;
          const job = await context.call('mods.add', {
            profileId,
            reference: resolved.reference,
            expectedContentRevision: currentState.contentRevision,
            ...(groupId ? { groupId } : {}),
          }, crypto.randomUUID());
          trackOnlineModAdd(job.jobId, profileId, modName);
          const outcome = await waitForJobActionOrTerminal(job.jobId, { isSelected: isCurrent });
          if (outcome.snapshot.state === 'succeeded') {
            added++;
            const download = onlineAddDownload(outcome.snapshot);
            const error = libraryTaskError(outcome.snapshot, operation, modName, download.errorCode);
            if (error) {
              error.failedMod = addedModIdentity(outcome.snapshot, profileId, modName) ?? error.failedMod;
              failed.push({ index, error });
            }
            previousDownloadId = download.jobId;
            if (previousDownloadId) followAddDownload(job.jobId, previousDownloadId);
          } else {
            const error = libraryTaskError(outcome.snapshot, operation, modName)
              ?? presentUiError(new UserFacingError(tr('尚未确认是否添加成功，请先在「任务中心」核对结果。', 'The add has not been confirmed. Check its status in Task Center first.'), undefined, 'downloads'), 'host', { operation, modName });
            failed.push({ index, error });
            if (mustKeepLibraryTask(outcome.snapshot) || (outcome.snapshot.state !== 'failed' && outcome.snapshot.state !== 'cancelled')) break;
          }
        } catch (error) {
          failed.push({ index, error: presentUiError(error, 'host', { operation, modName }) });
          if (submitting || previousDownloadId) break;
          next = index + 1;
        }
      }
      invalidate(profileId);
      if (isCurrent()) {
        try { await Promise.all([loadMods(profileId, true), poll()]); }
        catch (cause) {
          if (!failed.length) failed.push({ index: next, error: presentUiError(cause, 'host', { operation: tr('刷新配置和任务状态', 'Refresh profile and tasks') }) });
        }
        if (isCurrent()) update({ message: failed[0]?.error ?? tr(`已从链接添加 ${added} 个模组。`, `Added ${added} mods from links.`) });
      }
      return { added, failed, remaining: urls.slice(next) };
    },
    async loadSubscribed(append = false) {
      const targetGame = state.gameId, session = epoch;
      if (!targetGame) throw new UserFacingError(tr('请先选择游戏。', 'Select a game first.'));
      if (state.loadingSubscribed) return;
      update({ loadingSubscribed: true, subscriptionError: undefined, ...(!append && { subscribedItems: [], subscribedNextCursor: undefined }) });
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
      } catch (error) {
        if (alive() && session === epoch && targetGame === state.gameId) update({ subscriptionError: presentUiError(error, 'host', { operation: tr('同步 mod.io 订阅', 'Sync mod.io subscriptions') }) });
      } finally {
        if (alive() && session === epoch && targetGame === state.gameId) update({ loadingSubscribed: false });
      }
    },
    async addSubscribedMods(selectedItems, groupId) {
      const { profileId } = writable();
      const gameId = state.gameId, selection = runtime.selectionEpoch;
      const isCurrent = () => alive() && selection === runtime.selectionEpoch;
      const operation = tr('添加订阅模组', 'Add subscribed mod');
      let added = 0, next = 0, previousDownloadId: string | undefined;
      let failure: UiErrorPresentation | undefined;
      update({ subscriptionError: undefined });
      for (const [index, item] of selectedItems.entries()) {
        if (!isCurrent()) break;
        try {
          if (previousDownloadId && !(await waitForDownloadBeforeNextAdd(previousDownloadId, isCurrent))) {
            failure = presentUiError(new UserFacingError(tr('请先在「任务中心」确认或取消下载，再添加剩余模组。', 'Resolve the pending download in Task Center before adding the remaining mods.'), undefined, 'downloads'), 'host', { operation, modName: item.displayName });
            break;
          }
          previousDownloadId = undefined;
          const currentState = await context.call('profiles.contentState', { profileId });
          if (!isCurrent()) break;
          if (currentState.profileId !== profileId || !currentState.writable || currentState.busyOperationId
            || currentState.recoveryRequired || state.pending || runtime.deployments.has(gameId)) throw lockedProfile();
          next = index + 1;
          const job = await context.call('mods.add', {
            profileId,
            reference: item.reference,
            expectedContentRevision: currentState.contentRevision,
            ...(groupId ? { groupId } : {}),
          }, crypto.randomUUID());
          trackOnlineModAdd(job.jobId, profileId, item.displayName);
          const { snapshot } = await waitForJobActionOrTerminal(job.jobId, { isSelected: isCurrent });
          const download = onlineAddDownload(snapshot);
          if (!failure) {
            failure = libraryTaskError(snapshot, operation, item.displayName, download.errorCode);
            if (failure && download.errorCode) failure.failedMod = addedModIdentity(snapshot, profileId, item.displayName) ?? failure.failedMod;
          }
          if (snapshot.state === 'succeeded') {
            added++;
            previousDownloadId = download.jobId;
            if (previousDownloadId) followAddDownload(job.jobId, previousDownloadId);
          } else if (mustKeepLibraryTask(snapshot) || (snapshot.state !== 'failed' && snapshot.state !== 'cancelled')) {
            failure = libraryTaskError(snapshot, operation, item.displayName)
              ?? presentUiError(new UserFacingError(tr('尚未确认是否添加成功，请先在「任务中心」核对结果。', 'The add has not been confirmed. Check its status in Task Center first.'), undefined, 'downloads'), 'host', { operation, modName: item.displayName });
            break;
          }
        } catch (error) {
          failure = presentUiError(error, 'host', { operation, modName: item.displayName });
          break;
        }
      }
      invalidate(profileId);
      if (isCurrent()) {
        const summary = tr(`已添加 ${added} 个 mod.io 订阅模组。`, `Added ${added} subscribed ${added === 1 ? 'mod' : 'mods'} from mod.io.`);
        const error = failure && { ...failure, impact: [added > 0 ? summary : undefined, failure.impact].filter(Boolean).join(' ') || undefined };
        update({ message: error ?? summary, subscriptionError: error });
        try { await Promise.all([loadMods(profileId, true), poll()]); }
        catch (cause) {
          if (isCurrent() && !error) update({ subscriptionError: presentUiError(cause, 'host', {
            operation: tr('刷新配置和任务状态', 'Refresh profile and tasks'), impact: added ? summary : undefined,
          }) });
        }
      }
      return selectedItems.slice(next).map(item => item.reference.remoteModId);
    },
    async launchGame() {
      if (state.deployments.has(state.gameId)) return;
      // Bypass debounce. Never launch on a stale or superseded verification.
      const selection = runtime.selectionEpoch;
      const verified = await loadReceipts(state.installationId, true);
      if (!verified || !alive() || selection !== runtime.selectionEpoch || state.deployments.has(state.gameId)
        || deploymentStatus(state) !== 'applied') return;
      const game = state.games.find(item => item.gameId === state.gameId);
      const variant = game?.variants.find(item => item.variantId === state.variantId) ?? game?.variants[0];
      const storeVariant = isDrgMicrosoftStoreVariant(game?.gameId, variant);
      const steamAppId = variant?.store === 'microsoft-store' ? undefined : variant?.storeAppId;
      const launch = storeVariant ? getSharedRuntime().launchDrgMicrosoftStore
        : steamAppId ? () => launchSteamGame(steamAppId) : undefined;
      if (!launch) {
        throw new UserFacingError(storeVariant ? drgMicrosoftStoreManualLaunch()
          : tr('当前游戏版本未声明 Steam App ID，请手动启动游戏。', 'This game variant does not specify a Steam App ID. Launch the game manually.'));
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
          subtitle: storeVariant
            ? tr('正在请求 Windows 启动微软商店版，请稍候…', 'Asking Windows to launch the Microsoft Store edition…')
            : tr(`已向 Steam 发送启动指令（Steam App ID ${steamAppId}），请稍候…`,
              `Sent launch request to Steam (Steam App ID ${steamAppId})…`),
        },
      });
      try {
        await launch();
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
      if (runtime.unconfirmedInstalls.has(installationId)
        || state.tasks.some(task => task.deployTarget?.installationId === installationId)) return;
      if (revision !== state.content?.contentRevision) {
        throw new UserFacingError(tr('配置内容已变化，请刷新后重试。', 'The profile contents have changed. Refresh and try again.'));
      }
      if (!installationId || !variantId) {
        throw new UserFacingError(tr('请先在游戏设置中关联游戏安装目录并选择游戏版本。', 'Link a game installation folder and select a game variant in Game settings first.'), undefined, 'settings');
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
        const active = runtime.deployments.get(gameId);
        const cancelRequested = active?.jobId === value.jobId && active?.cancelRequested;
        setDeployment(gameId, { target, kind: 'install', ...value, cancelRequested });
      };
      let handedOff = false, mayHaveWrittenGame = false;
      const mods = state.mods;
      clearTimeout(feedbackTimer);
      setDeployment(gameId, { target, kind: 'install', label: tr('准备模组', 'Preparing mods') },
        { deployFeedback: undefined, message: '' });
      try {
        const application: LibraryRuntime['application'] = {
          ...runtime.application,
          call: (method, params, key) => {
            if (method === 'install.apply') mayHaveWrittenGame = true;
            return runtime.application.call(method, params, key);
          },
        };
        const outcome = await runOneClickInstall(application, {
          gameId,
          installationId,
          variantId,
          profileId,
          profileRevision: selected.revision,
          profileDisplayName: selected.displayName,
          contentRevision: revision,
          isSelected,
          onProgress: progress,
          onTrackDownload: jobId => {
            track(jobId, profileId, { showMessage: isSelected() });
            runtime.downloads?.track(jobId);
          },
          onTrackPlan: jobId => track(jobId, profileId, { showMessage: isSelected() }),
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
            track(applyJob.jobId, profileId, { deployTarget: target, showMessage: isSelected() });
          },
        });
        if (outcome.outcome === 'applied') {
          await runtime.view?.poll();
        } else if (outcome.outcome === 'cancelled') {
          report(tr('已取消安装。', 'Installation was canceled.'));
        } else if (outcome.reason === 'content-changed') {
          report(presentUiError(new UserFacingError(tr('配置内容或锁定状态已变化，请刷新后重试。', 'The profile contents or lock status have changed. Refresh and try again.')), 'host', { operation: tr('安装模组', 'Install mods') }));
        }
      } catch (error) {
        const notice = presentUiError(error, 'host', {
          operation: handedOff ? tr('读取安装任务状态', 'Read installation task status') : tr('安装模组', 'Install mods'),
          impact: mayHaveWrittenGame ? undefined : tr('本次安装没有写入游戏目录。', 'This installation did not write to the game folder.'),
        });
        if (mayHaveWrittenGame && !handedOff && !['INVALID_ARGUMENT', 'STALE_PLAN', 'STALE_TARGET'].includes(notice.code ?? '')) {
          runtime.unconfirmedInstalls.add(installationId);
        }
        report(notice);
      } finally {
        if (!handedOff) setDeployment(gameId, undefined);
      }
    },
    async quickUninstall() {
      if (runtime.deployments.has(state.gameId)) return;
      if (runtime.unconfirmedInstalls.has(state.installationId)
        || state.tasks.some(task => task.deployTarget?.installationId === state.installationId)) return;
      const latestReceipt = state.receipts?.items[0];
      if (!latestReceipt || latestReceipt.installationId !== state.installationId) {
        throw new UserFacingError(tr('当前游戏安装目录没有已安装的模组。', 'No installed mods were found in this game folder.'));
      }
      const target = { gameId: state.gameId, installationId: state.installationId, variantId: state.variantId, profileId: state.profileId };
      const selection = runtime.selectionEpoch;
      const isSelected = (): boolean => alive() && selection === runtime.selectionEpoch;
      setDeployment(target.gameId, { target, kind: 'uninstall', label: tr('准备卸载', 'Preparing uninstall') },
        { deployFeedback: undefined, message: '' });
      try {
        const outcome = await runOneClickUninstall(context, {
          installationId: target.installationId,
          receiptId: latestReceipt.receiptId,
          profileRevision: latestReceipt.profileRevision,
          fileCount: latestReceipt.fileCount,
          onProgress: value => {
            setDeployment(target.gameId, { target, kind: 'uninstall', command: 'install.uninstall', ...value });
          },
          onTrackJob: jobId => track(jobId, target.profileId, { showMessage: isSelected() }),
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
          update({ message: libraryTaskError(outcome.finalSnapshot, tr('卸载模组', 'Uninstall mods')) ?? deployJobProgress(outcome.finalSnapshot).label });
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
    getSnapshot: () => state, actions, page, toolbar: context.toolbar, pageActions: context.pageActions,
  }));
  const attached = { update, poll };
  runtime.view = attached;
  const polling = context.interval(() => run(poll, tr('刷新任务和配置状态', 'Refresh tasks and profile status')), 750);
  const inventorySubscription = context.onInventoryChanged(async () => {
    warmSnapshots.delete(context.onlineModJobs);
    epoch++; renderGeneration++; inventoryGeneration++; profileGeneration++; cache.clear();
    runtime.selectionEpoch++;
    context.invalidate('mods/');
    for (const task of tracked.values()) { task.afterSeq = 0; task.actionId = undefined; task.refreshed = false; }
    update({
      mods: undefined, content: undefined, groups: [], versions: {}, pending: false, generation: epoch,
      subscribedItems: [], subscribedNextCursor: undefined, subscriptionError: undefined, loadingSubscribed: false,
      receipts: undefined, conflicts: [], conflictChecked: false, conflictSkippedIds: [], updateChecks: {},
    });
    try {
      const available = await loadInventory();
      await loadProfiles(undefined, available);
      await poll();
    } catch (cause) {
      update({ message: presentUiError(cause, 'host', { operation: tr('刷新模组库', 'Refresh mod library') }) });
    }
  });
  const reveal = runtime.pendingReveal;
  runtime.pendingReveal = undefined;
  run(async () => {
    try {
      const available = await loadInventory();
      await loadProfiles(undefined, available, canUseWarm);
      if (page === 'mods' && reveal && state.gameId === reveal.gameId && state.profileId === reveal.profileId) {
        update({ revealTarget: reveal.mod });
      }
      if (alive() && state.initializing) update({ initializing: false });
      await poll();
    } finally {
      if (alive() && state.initializing) update({ initializing: false });
    }
  }, page === 'mods' ? tr('加载模组库', 'Load mod library') : tr('加载任务中心', 'Load Task Center'));
  return { dispose() {
    saveWarmSnapshot();
    persistSelection(); closed = true; epoch++; renderGeneration++; inventoryGeneration++; profileGeneration++;
    if (runtime.view === attached) runtime.view = undefined;
    clearTimeout(feedbackTimer);
    polling.dispose(); inventorySubscription.dispose(); clearTimeout(importMarkTimer); clearTimeout(searchTimer); listeners.clear(); view.dispose();
    root.classList.remove('library');
  } };
}
