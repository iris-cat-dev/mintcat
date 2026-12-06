import type {
  GroupSummary,
  JobEvent,
  JobSnapshot,
  ModSummary,
  DownloadOverlay,
  DownloadOverlayItem,
  ProfilesContentStateResult,
} from '@mintcat/sdk-ts';
import { formatInstallJobProgress, tr } from '@mintcat/sdk-ui';
import type { LibraryState, LibraryTask } from './library';

export interface ModDownloadOverlay {
  operation: DownloadOverlay;
  item: DownloadOverlayItem;
}

export type ModStatusFilter = 'all' | 'enabled' | 'disabled' | 'pending';
export type ModSortMode =
  | 'name-asc'
  | 'name-desc'
  | 'time-desc'
  | 'time-asc'
  | 'approval-asc'
  | 'approval-desc';

export interface ModFacetFilters {
  status: ModStatusFilter;
  sourceId: string;
  approval: string;
  multiplayer: string;
  category: string;
  updatesOnly?: boolean;
}

export const MULTIPLAYER_TAGS = ['RequiredByAll', 'RecommendedForAll', 'Optional'] as const;
type MultiplayerRequirement = typeof MULTIPLAYER_TAGS[number];
const MULTIPLAYER_TAG_SET = new Set<string>(MULTIPLAYER_TAGS);
const APPROVAL_TAGS = new Set(['Verified', 'Auto-Verified', 'Approved', 'Sandbox']);
const VERSION_TAG_PATTERN = /^v?\d+\.\d+(\.\d+)*$/i;
const VERSION_TAG_COLLATOR = new Intl.Collator('en', { numeric: true });
const TERMINAL_STATES = new Set(['succeeded', 'failed', 'cancelled']);

export function pendingDownloadRisk({ job, action }: LibraryTask) {
  return job.command === 'library.download.apply' && job.state === 'awaiting-approval'
    && action?.kind === 'download-risk-confirmation' && action.state === 'pending'
    ? action : undefined;
}

export function indexDownloadOverlays(
  state: ProfilesContentStateResult,
): ReadonlyMap<string, ModDownloadOverlay> {
  const overlays = new Map<string, ModDownloadOverlay>();
  for (const operation of state.operations) {
    for (const item of operation.items) {
      overlays.set(item.profileModId, { operation, item });
    }
  }
  return overlays;
}

export function canEditProfileContent(state: ProfilesContentStateResult | undefined): boolean {
  return state?.writable === true;
}

export type DeploymentStatus = 'unknown' | 'missing-installation' | 'not-deployed' | 'changed' | 'applied';

export function deploymentStatus(state: Pick<LibraryState,
  'installationId' | 'installations' | 'profileId' | 'profiles' | 'variantId' | 'content' | 'receipts'
>): DeploymentStatus {
  const { content, receipts } = state;
  const installation = state.installations.find(item => item.installationId === state.installationId);
  const profile = state.profiles.find(item => item.profileId === state.profileId);
  if (!profile || !state.variantId || content?.profileId !== profile.profileId || content.recoveryRequired) return 'unknown';
  if (installation?.state !== 'configured' || !installation.rootPath?.trim()) return 'missing-installation';
  if (receipts?.installationId !== installation.installationId) return 'unknown';
  if (!receipts.items.length) return 'not-deployed';
  const applied = receipts.deployedProfile;
  if (!applied) return 'unknown'; // Older daemons only identify receipts by plan hash.
  return applied.profileId === profile.profileId
    && applied.profileIncarnationId === profile.incarnationId
    && applied.installationIncarnationId === installation.incarnationId
    && applied.variantId === state.variantId
    && applied.contentRevision === content.contentRevision ? 'applied' : 'changed';
}

export type DeployOperationKind = 'install' | 'uninstall';
export interface DeployProgress { label: string; percent?: number; kind?: DeployOperationKind; command?: string }
export type DeployTarget = Pick<LibraryState, 'gameId' | 'profileId' | 'installationId' | 'variantId'>;

export interface DeployHudStep {
  key: string;
  label: string;
  status: 'done' | 'active' | 'pending';
}

export interface DeployHudModel {
  kind: DeployOperationKind;
  label: string;
  stepIndex: number;
  totalSteps: number;
  visualPercent: number;
  exactPercent?: number;
  indeterminate: boolean;
  steps: readonly DeployHudStep[];
}

export function sameDeployTarget(a: DeployTarget, b: DeployTarget): boolean {
  return a.gameId === b.gameId && a.profileId === b.profileId
    && a.installationId === b.installationId && a.variantId === b.variantId;
}

export function deployJobProgress(job: JobSnapshot, event?: JobEvent): DeployProgress {
  return formatInstallJobProgress(job, event);
}

function lerpPercent(start: number, end: number, exact?: number): number {
  if (exact === undefined || !Number.isFinite(exact)) return start;
  const clamped = Math.max(0, Math.min(100, exact));
  return Math.round(start + ((end - start) * clamped) / 100);
}

export function describeDeployProgress(progress: DeployProgress): DeployHudModel {
  const label = progress.label;
  const isUninstall = progress.kind === 'uninstall'
    || progress.command === 'install.uninstall'
    || label.includes('卸载') || label.includes('恢复游戏目录')
    || /uninstall|restoring game folder/i.test(label);

  if (isUninstall) {
    const isRestoring = label.includes('恢复游戏目录') || /restoring game folder/i.test(label);
    const isDone = label.includes('完成') || /complete/i.test(label);
    const stepIndex = isDone ? 2 : isRestoring ? 2 : 1;
    const visualPercent = isDone
      ? 100
      : isRestoring
        ? lerpPercent(68, 96, progress.percent)
        : label.includes('准备') || /preparing/i.test(label)
          ? 22
          : lerpPercent(38, 66, progress.percent);
    const defs = [
      { key: 'remove', label: tr('移除模组文件', 'Remove mod files') },
      { key: 'restore', label: tr('恢复游戏目录', 'Restore game folder') },
    ];
    return {
      kind: 'uninstall',
      label,
      stepIndex,
      totalSteps: 2,
      visualPercent,
      exactPercent: progress.percent,
      indeterminate: progress.percent === undefined && !isDone,
      steps: defs.map((step, i) => ({
        ...step,
        status: isDone || i + 1 < stepIndex ? 'done' : i + 1 === stepIndex ? 'active' : 'pending',
      })),
    };
  }

  let stepIndex = 1;
  let visualPercent = 16;
  if (label.includes('安装完成') || /installation complete/i.test(label)) {
    stepIndex = 4;
    visualPercent = 100;
  } else if (progress.command === 'install.apply' || label.includes('写入游戏目录') || label.includes('安装中') || /writing to the game folder|^installing$/i.test(label)) {
    stepIndex = 3;
    visualPercent = label.includes('写入游戏目录') || /writing to the game folder/i.test(label)
      ? lerpPercent(80, 97, progress.percent)
      : lerpPercent(70, 94, progress.percent);
  } else if (progress.command === 'install.plan' || label.includes('打包') || label.includes('生成安装包') || label.includes('准备写入') || /packag|finalizing|preparing installation/i.test(label)) {
    stepIndex = 2;
    visualPercent = label.includes('准备写入') || label.includes('生成安装包') || /finalizing|preparing installation/i.test(label)
      ? 68
      : lerpPercent(46, 66, progress.percent);
  } else if (progress.command === 'library.download.apply' || label.includes('下载') || /download/i.test(label)) {
    stepIndex = 1;
    visualPercent = lerpPercent(22, 44, progress.percent);
  } else if (label.includes('恢复旧版') || label.includes('校验') || /restoring legacy|verifying/i.test(label)) {
    stepIndex = 1;
    visualPercent = 28;
  } else if (label.includes('读取') || /checking/i.test(label)) {
    stepIndex = 3;
    visualPercent = 76;
  }

  const defs = [
    { key: 'prepare', label: tr('校验模组', 'Verify mods') },
    { key: 'pack', label: tr('打包整合', 'Package') },
    { key: 'write', label: tr('写入目录', 'Write files') },
    { key: 'done', label: tr('安装完成', 'Ready') },
  ];
  return {
    kind: 'install',
    label,
    stepIndex,
    totalSteps: 4,
    visualPercent,
    exactPercent: progress.percent,
    indeterminate: progress.percent === undefined && stepIndex < 4,
    steps: defs.map((step, i) => ({
      ...step,
      status: stepIndex === 4 || i + 1 < stepIndex ? 'done' : i + 1 === stepIndex ? 'active' : 'pending',
    })),
  };
}

export function shouldRefreshLibrary(
  cachedContentRevision: number | undefined,
  state: ProfilesContentStateResult,
): boolean {
  return cachedContentRevision !== undefined
    && cachedContentRevision !== state.contentRevision;
}

export function overlayProgressPercent(overlay: ModDownloadOverlay | undefined): number | undefined {
  if (!overlay) return undefined;
  const state = overlay.item.transferState ?? overlay.operation.state;
  if (TERMINAL_STATES.has(state)) return undefined;
  const completed = overlay.item.downloadedBytes ?? overlay.operation.completedUnits;
  const total = overlay.item.totalBytes ?? overlay.operation.totalUnits;
  if (total <= 0) return 0;
  return Math.min(100, Math.floor((completed / total) * 100));
}

export function downloadPhaseLabel(phase?: string, fallbackState?: JobSnapshot['state']): string {
  switch (phase) {
    case 'download-queued':
    case 'queued': return tr('等待调度', 'Queued');
    case 'download-preparing':
    case 'preparing': return tr('正在解析模组元数据', 'Reading mod metadata');
    case 'awaiting-approval': return tr('等待确认', 'Awaiting confirmation');
    case 'running':
    case 'download-running':
    case 'downloading': return tr('正在下载模组文件', 'Downloading mod files');
    case 'verifying': return tr('正在校验文件完整性', 'Verifying files');
    case 'publishing': return tr('正在写入模组缓存', 'Writing to the mod cache');
    case 'commit-started':
    case 'committing': return tr('正在写入配置', 'Saving profile');
    case 'completed': return tr('下载完成', 'Download complete');
    case 'commit-finished':
    case 'recovered-commit-finished':
    case 'download-succeeded':
    case 'succeeded': return tr('已完成', 'Completed');
    case 'download-failed':
    case 'failed': return tr('下载失败', 'Download failed');
    case 'cancel-requested':
    case 'cancelling': return tr('正在取消', 'Canceling');
    case 'download-cancelled':
    case 'cancelled-at-safe-point':
    case 'cancelled-from-recovery':
    case 'cancelled': return tr('已取消', 'Canceled');
    case 'download-recovery-required':
    case 'commit-state-unknown':
    case 'recovery-required': return tr('任务已中断，无法自动继续', 'Task interrupted and cannot resume automatically');
    default: return fallbackState ? downloadPhaseLabel(fallbackState) : tr('处理中', 'Processing');
  }
}

export function pendingVersionLabel(overlay: ModDownloadOverlay | undefined): string | undefined {
  if (!overlay?.item.pendingSelection) return undefined;
  const selection = overlay.item.pendingSelection;
  const version = selection.kind === 'auto'
    ? tr(`自动 → ${overlay.item.resolvedVersion}`, `Auto → ${overlay.item.resolvedVersion}`)
    : selection.versionId ?? overlay.item.resolvedVersion;
  const completed = overlay.item.downloadedBytes ?? overlay.operation.completedUnits;
  const total = overlay.item.totalBytes ?? overlay.operation.totalUnits;
  const progress = total === 0
    ? 0
    : Math.min(100, Math.floor((completed / total) * 100));
  const state = downloadPhaseLabel(overlay.item.transferState ?? overlay.operation.state);
  return tr(`待处理 ${version} · ${state} · ${progress}%`, `Pending ${version} · ${state} · ${progress}%`);
}

export function extractGameVersionTags(tags: readonly string[]): string[] {
  return tags
    .map(tag => tag.trim())
    .filter(tag => VERSION_TAG_PATTERN.test(tag))
    .sort((a, b) => VERSION_TAG_COLLATOR.compare(b.replace(/^v/i, ''), a.replace(/^v/i, '')));
}

export function modCategoryTags(tags: readonly string[]): string[] {
  return tags.map(tag => tag.trim()).filter(tag =>
    tag.length > 0
    && !MULTIPLAYER_TAG_SET.has(tag)
    && !APPROVAL_TAGS.has(tag)
    && !VERSION_TAG_PATTERN.test(tag),
  );
}

export function modCategoryLabel(category: string): string {
  return category === 'QoL' ? tr('易用性改进', 'Quality of life') : category;
}

export function modMultiplayerRequirement(tags: readonly string[]): MultiplayerRequirement | undefined {
  return MULTIPLAYER_TAGS.find(tag => tags.includes(tag));
}

export function modMultiplayerLabel(requirement?: MultiplayerRequirement): string {
  switch (requirement) {
    case 'RequiredByAll': return tr('所有玩家必装', 'Required for all players');
    case 'RecommendedForAll': return tr('推荐所有玩家安装', 'Recommended for all players');
    case 'Optional': return tr('仅客户端，可选', 'Client-side, optional');
    default: return '—';
  }
}

function isUngradedApproval(approval: string): boolean {
  const status = approval.trim();
  return !status || status === 'unavailable' || status === '—';
}

export function modApprovalLabel(approval: string): string {
  switch (approval.trim()) {
    case 'Verified': return tr('已验证', 'Verified');
    case 'Approved': return tr('已批准', 'Approved');
    case 'Sandbox': return tr('沙盒', 'Sandbox');
    default: return isUngradedApproval(approval) ? '—' : approval.trim();
  }
}

export function formatVersionText(versionId?: string, displayVersion?: string): string {
  const display = displayVersion?.trim();
  if (display) return display;
  if (!versionId) return '—';
  if (versionId === 'legacy-unversioned') return tr('未标明版本', 'Unversioned');
  if (versionId.startsWith('sha256:')) return `${versionId.slice(7, 15)}`;
  return versionId;
}

export function modDisplayVersion(
  mod: Pick<ModSummary, 'appliedDisplayVersion' | 'appliedVersionId' | 'currentDisplayVersion' | 'currentVersionId' | 'versionSelection'>,
): string {
  if (mod.appliedDisplayVersion || mod.appliedVersionId) {
    return formatVersionText(mod.appliedVersionId, mod.appliedDisplayVersion);
  }
  if (mod.currentDisplayVersion || mod.currentVersionId) {
    return formatVersionText(mod.currentVersionId, mod.currentDisplayVersion);
  }
  if (mod.versionSelection.versionId) {
    return formatVersionText(mod.versionSelection.versionId);
  }
  return '—';
}

export function modHasUpdate(mod: Pick<ModSummary, 'mod' | 'currentVersionId' | 'appliedVersionId'>): boolean {
  if (mod.mod.sourceId === 'local') return false;
  return Boolean(mod.currentVersionId && mod.appliedVersionId && mod.appliedVersionId !== mod.currentVersionId);
}

export function modSourceUrl(mod: Pick<ModSummary, 'url' | 'mod'>): string | undefined {
  const direct = mod.url?.trim();
  if (direct && /^https:\/\//i.test(direct)) return direct;
  const { sourceId, remoteGameKey, remoteModId } = mod.mod;
  if (!remoteModId) return undefined;
  if (sourceId === 'modcat') {
    return `https://modcat.top/#/modDetail?ModId=${encodeURIComponent(remoteModId)}`;
  }
  if (sourceId === 'nexusmods' && remoteGameKey) {
    return `https://www.nexusmods.com/${encodeURIComponent(remoteGameKey)}/mods/${encodeURIComponent(remoteModId)}`;
  }
  if (sourceId === 'modio' && remoteGameKey && !/^\d+$/.test(remoteModId)) {
    return `https://mod.io/g/${encodeURIComponent(remoteGameKey)}/m/${encodeURIComponent(remoteModId)}`;
  }
  return undefined;
}

export function parseModUrlLines(raw: string): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    urls.push(trimmed);
  }
  return urls;
}

export function approvalRank(status: string): number {
  switch (status.trim()) {
    case 'Verified': return 0;
    case 'Approved': return 1;
    case 'Sandbox': return 2;
    default: return 3;
  }
}

export function compareModsForSort(a: ModSummary, b: ModSummary, mode: ModSortMode): number {
  switch (mode) {
    case 'name-asc':
      return a.displayName.localeCompare(b.displayName);
    case 'name-desc':
      return b.displayName.localeCompare(a.displayName);
    case 'time-desc':
      return (b.createdAtMs ?? b.updatedAtMs ?? 0) - (a.createdAtMs ?? a.updatedAtMs ?? 0)
        || a.displayName.localeCompare(b.displayName);
    case 'time-asc':
      return (a.createdAtMs ?? a.updatedAtMs ?? 0) - (b.createdAtMs ?? b.updatedAtMs ?? 0)
        || a.displayName.localeCompare(b.displayName);
    case 'approval-asc':
      return approvalRank(a.approvalStatus) - approvalRank(b.approvalStatus)
        || a.displayName.localeCompare(b.displayName);
    case 'approval-desc':
      return approvalRank(b.approvalStatus) - approvalRank(a.approvalStatus)
        || a.displayName.localeCompare(b.displayName);
  }
}

export function matchesModFacets(
  mod: ModSummary,
  facets: ModFacetFilters,
  pendingIds: ReadonlySet<string>,
  updatableIds: ReadonlySet<string>,
): boolean {
  if (facets.status === 'enabled' && !mod.enabled) return false;
  if (facets.status === 'disabled' && mod.enabled) return false;
  if (facets.status === 'pending' && !pendingIds.has(mod.profileModId)) return false;
  if (facets.updatesOnly && !updatableIds.has(mod.profileModId)) return false;
  if (facets.sourceId && mod.mod.sourceId !== facets.sourceId) return false;
  if (facets.approval) {
    if (facets.approval === 'none') {
      if (!isUngradedApproval(mod.approvalStatus)) return false;
    } else if (mod.approvalStatus !== facets.approval) {
      return false;
    }
  }
  if (facets.multiplayer && modMultiplayerRequirement(mod.tags) !== facets.multiplayer) return false;
  if (facets.category && !modCategoryTags(mod.tags).includes(facets.category)) return false;
  return true;
}

type SortMod = Pick<ModSummary, 'profileModId' | 'groupId' | 'sortOrder'> & {
  mod: Pick<ModSummary['mod'], 'sourceId'>;
};
type SortGroup = Pick<GroupSummary, 'groupId' | 'parentGroupId' | 'sortOrder'>;

export function modDropTarget(
  items: readonly SortMod[], dragged: SortMod, target: SortMod,
  side: 'before' | 'after', groupBy: 'source' | 'profile',
): { groupId?: string; position: number } | undefined {
  if (dragged.profileModId === target.profileModId) return undefined;
  if (groupBy === 'source' && (dragged.groupId !== target.groupId || dragged.mod.sourceId !== target.mod.sourceId)) return undefined;
  let position = side === 'after' ? 1 : 0;
  for (const item of items) {
    if (item.groupId === target.groupId && item.profileModId !== dragged.profileModId
      && (item.sortOrder < target.sortOrder || (item.sortOrder === target.sortOrder && item.profileModId < target.profileModId))) position++;
  }
  return { groupId: target.groupId, position };
}

export function groupDropTarget(
  groups: readonly SortGroup[], dragged: SortGroup, target: SortGroup,
  side: 'before' | 'after', nest: boolean,
): { parentGroupId?: string; position: number } | undefined {
  if (dragged.groupId === target.groupId) return undefined;
  const parentGroupId = nest ? target.groupId : target.parentGroupId;
  const ancestors = new Set<string>();
  for (let ancestor = parentGroupId; ancestor && !ancestors.has(ancestor);) {
    ancestors.add(ancestor); ancestor = groups.find(item => item.groupId === ancestor)?.parentGroupId;
  }
  if (ancestors.has(dragged.groupId)) return undefined;
  let position = nest ? 0 : side === 'after' ? 1 : 0;
  if (!nest) for (const group of groups) {
    if (group.parentGroupId === parentGroupId && group.groupId !== dragged.groupId
      && (group.sortOrder < target.sortOrder || (group.sortOrder === target.sortOrder && group.groupId < target.groupId))) position++;
  }
  return { parentGroupId, position };
}
