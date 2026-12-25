import type * as React from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { MenuProps } from 'antd';
import type { DownloadOverlay, GroupSummary, ModConflictItem, ModSummary, SourceSearchItem } from '@mintcat/sdk-ts';
import { createDiagnosticExportControl, formatInstallProgressDetail, formatReinstallReason, getSearchShortcutLabel, getSharedRuntime, getUiLanguage, navigateUi, openExternalUrl, pickLocalPath, presentUiError, publicWebUrl, safeDiagnosticText, tr, UiErrorAction, UiErrorDetails, UiErrorNotice } from '@mintcat/sdk-ui';
import type { DiagnosticIncident, UiErrorPresentation } from '@mintcat/sdk-ui';
import {
  deploymentStatus,
  downloadPhaseLabel,
  sameDeployTarget,
  extractGameVersionTags,
  formatVersionText,
  groupDropTarget,
  indexDownloadOverlays,
  libraryTaskError,
  mustKeepLibraryTask,
  matchesModFacets,
  modApprovalLabel,
  modCategoryLabel,
  modCategoryTags,
  modDisplayVersion,
  modDropTarget,
  modHasUpdate,
  modMultiplayerLabel,
  modListTags,
  modSourceUrl,
  MULTIPLAYER_TAGS,
  overlayProgressPercent,
  parseModUrlLines,
  pendingDownloadRisk,
  pendingNexusDownload,
  pendingVersionLabel,
  toggleModSelection,
} from './library-model';
import type { ModFacetFilters, ModGrouping, ModListDensity, ModSortMode, ModStatusFilter } from './library-model';
import { drgMicrosoftStoreManualLaunch, isDrgMicrosoftStoreVariant } from './game-inventory';
import type { LibraryActions, LibraryState, LibraryTask, UrlBatchAddReport } from './library';
import { ProfileManager } from './profile-manager';
import { useLibraryFileDrop, FileListArea } from './library-file-drop';
import { LibraryTableBody } from './library-table-body';

export type LibraryPage = 'mods' | 'downloads';
type ImportTab = 'local' | 'url' | 'subscribed';
interface LibraryViewProps {
  subscribe(listener: () => void): () => void;
  getSnapshot(): LibraryState;
  actions: LibraryActions;
  page: LibraryPage;
  toolbar?: HTMLElement;
  pageActions?: HTMLElement;
}
type Dialog = { title: string; value: string; submit(value: string): Promise<void>; mod?: ModSummary; error?: UiErrorPresentation };
type ContextMenuState = { x: number; y: number; items: NonNullable<MenuProps['items']>; onClick: (key: string) => void };
type DropSide = 'before' | 'after' | 'inside';
type DragDrop = { targetKey: string; side: DropSide } & (
  | { kind: 'mod'; groupId?: string; position: number }
  | { kind: 'membership'; groupId?: string }
  | { kind: 'group'; parentGroupId?: string; position: number }
);
type PointerDrag = {
  pointerId: number;
  key: string;
  label: string;
  startX: number;
  startY: number;
  x: number;
  y: number;
  active: boolean;
  batchIds?: string[];
  drop?: DragDrop;
};

function TaskDiagnosticExport({ incident }: { incident: DiagnosticIncident }): ReactElement {
  const { React } = getSharedRuntime();
  const latest = React.useRef(incident);
  React.useLayoutEffect(() => { latest.current = incident; }, [incident]);
  const mount = React.useCallback((root: HTMLDivElement | null) => {
    if (!root) return;
    const control = createDiagnosticExportControl(() => latest.current);
    if (control) root.replaceChildren(control);
  }, []);
  return React.createElement('div', { ref: mount });
}

function positionDragGhost(node: HTMLDivElement, drag: PointerDrag): void {
  node.style.translate = `${drag.x + 14}px ${drag.y + 12}px`;
}
interface GroupTreeOption {
  value: string;
  title: ReactNode;
  children?: GroupTreeOption[];
}
type LibraryRow =
  | { key: string; kind: 'mod'; mod: ModSummary; order: number; depth: number }
  | { key: string; kind: 'group'; group: GroupSummary; depth: number }
  | { key: string; kind: 'source'; source: string; mods: ModSummary[]; count: number; collapsed: boolean }
  | { key: string; kind: 'divider'; count: number };
type ExpansionIntent = { expanded: boolean; save: boolean };

const ROOT_GROUP_VALUE = '__root__';
const MOD_COLUMNS = ['order', 'name', 'version', 'compat', 'tags', 'enabled', 'actions'];
const ROOM_SYNC_COLUMNS = [...MOD_COLUMNS.slice(0, -1), 'room-sync', 'actions'];
const sourceOrder = ['modio', 'nexusmods', 'modcat', 'local'];
const terminalStates = ['succeeded', 'failed', 'cancelled', 'recovery-required'];
type TaskFilter = 'all' | 'active' | 'attention' | 'done' | 'cancelled';
function taskGroup(state: string): Exclude<TaskFilter, 'all'> {
  if (state === 'failed' || state === 'awaiting-approval' || state === 'recovery-required') return 'attention';
  if (state === 'cancelled') return 'cancelled';
  return state === 'succeeded' ? 'done' : 'active';
}
const DEFAULT_FACETS: ModFacetFilters = {
  status: 'all',
  sourceId: '',
  approval: '',
  multiplayer: '',
  category: '',
};
const BYTE_FORMATS = [0, 1, 2].map(digits => new Intl.NumberFormat(getUiLanguage(), {
  useGrouping: false, minimumFractionDigits: digits, maximumFractionDigits: digits,
}));
const TASK_TIME_FORMAT = new Intl.DateTimeFormat(getUiLanguage(), {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const TASK_DATE = new Intl.DateTimeFormat(getUiLanguage(), {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const MOD_DATE = new Intl.DateTimeFormat(getUiLanguage(), {
  year: 'numeric', month: '2-digit', day: '2-digit',
});

function parseTaskTime(value: string): number {
  const timestamp = value.startsWith('unix-ms:') ? Number(value.slice('unix-ms:'.length)) : Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
}

function SourceMarker({ source, label, mod, profileId, requestLogo }: {
  source: string; label: string; mod: ModSummary; profileId: string; requestLogo?: LibraryActions['requestLogo'];
}): ReactElement {
  const { React, Antd, Icons } = getSharedRuntime();
  const marker = React.useRef<HTMLSpanElement>(null);
  const [refreshedLogo, setRefreshedLogo] = React.useState<string>();
  const logo = requestLogo ? publicWebUrl(mod.logoUrl) ?? refreshedLogo : undefined;
  React.useLayoutEffect(() => {
    const node = marker.current;
    if (!node || !requestLogo || logo || typeof IntersectionObserver === 'undefined') return;
    let cancel: (() => void) | undefined;
    let disposed = false;
    const observer = new IntersectionObserver(entries => {
      if (disposed) return;
      if (entries[entries.length - 1].isIntersecting) {
        cancel ??= requestLogo(profileId, mod, setRefreshedLogo);
      } else {
        cancel?.();
        cancel = undefined;
      }
    });
    observer.observe(node);
    return () => { disposed = true; observer.disconnect(); cancel?.(); };
  }, [requestLogo, profileId, mod, logo]);
  const { enabled } = mod;
  const previous = React.useRef(enabled);
  React.useLayoutEffect(() => {
    if (previous.current === enabled) return;
    previous.current = enabled;
    if (marker.current) marker.current.dataset.signal = enabled ? 'on' : 'off';
  }, [enabled]);
  return React.createElement(Antd.Tooltip, { title: tr(`来源：${label}`, `Source: ${label}`) }, React.createElement('span', {
    ref: marker, className: `library-mod-source-dot library-source-${source}`, 'aria-label': tr(`来源：${label}`, `Source: ${label}`), role: 'img',
    onAnimationEnd: (event: React.AnimationEvent<HTMLSpanElement>) => { delete event.currentTarget.dataset.signal; },
  }, React.createElement(source === 'local' ? Icons.FileOutlined : Icons.InboxOutlined),
  logo ? React.createElement('img', {
    key: logo, src: logo, alt: '', loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer', draggable: false,
    onLoad: (event: React.SyntheticEvent<HTMLImageElement>) => { event.currentTarget.style.opacity = '1'; },
    onError: (event: React.SyntheticEvent<HTMLImageElement>) => { event.currentTarget.hidden = true; },
  }) : null));
}

export function LibraryView({ subscribe, getSnapshot, actions, page, toolbar, pageActions }: LibraryViewProps): ReactElement {
  const { React, Antd, Icons, createPortal, launchDrgMicrosoftStore } = getSharedRuntime();
  const h = React.createElement;
  const state = React.useSyncExternalStore(subscribe, getSnapshot);
  const [detailId, setDetailId] = React.useState<string>();
  const [selected, setSelected] = React.useState<string[]>([]);
  const [expansion, setExpansion] = React.useState(() => ({
    groups: state.groups, intents: new Map<string, ExpansionIntent>(),
  }));
  if (expansion.groups !== state.groups) {
    const intents = new Map<string, ExpansionIntent>();
    for (const group of state.groups) {
      const intent = expansion.intents.get(group.groupId);
      if (intent?.save) intents.set(group.groupId, intent);
    }
    setExpansion({ groups: state.groups, intents });
  }
  const expanded = React.useMemo(() => state.groups
    .filter(group => expansion.intents.get(group.groupId)?.expanded ?? group.expanded)
    .map(group => group.groupId), [state.groups, expansion.intents]);
  const [profilesOpen, setProfilesOpen] = React.useState(false);
  const [importModalOpen, setImportModalOpen] = React.useState(false);
  const [importTab, setImportTab] = React.useState<ImportTab>('local');
  const [importTargetGroupId, setImportTargetGroupId] = React.useState<string | undefined>(undefined);
  const [urlInput, setUrlInput] = React.useState('');
  const [clipboardImport, setClipboardImport] = React.useState('');
  const [onlineSubmitting, setOnlineSubmitting] = React.useState(false);
  const submittingOnline = React.useRef(false);
  const [urlReport, setUrlReport] = React.useState<UrlBatchAddReport | undefined>();
  const [subscribedSelected, setSubscribedSelected] = React.useState<string[]>([]);
  const [submitError, setSubmitError] = React.useState<UiErrorPresentation>();
  const [conflictsOpen, setConflictsOpen] = React.useState(false);
  const [dialog, setDialog] = React.useState<Dialog | undefined>();
  const [dialogValue, setDialogValue] = React.useState('');
  const [selectionPaths, setSelectionPaths] = React.useState<Record<string, string>>({});
  const [facets, setFacets] = React.useState<ModFacetFilters>(DEFAULT_FACETS);
  const [facetsOpen, setFacetsOpen] = React.useState(false);
  const [groupByPreference, setGroupByPreference] = React.useState<ModGrouping | undefined>(() => {
    try {
      const saved = localStorage.getItem('mintcat.library.groupBy');
      return saved === 'source' || saved === 'profile' || saved === 'none' ? saved : undefined;
    } catch { return undefined; }
  });
  const groupBy = groupByPreference ?? (state.groups.length ? 'profile' : 'source');
  const setGroupByPersisted = (next: ModGrouping): void => {
    setGroupByPreference(next);
    try { localStorage.setItem('mintcat.library.groupBy', next); } catch { /* ignore storage errors */ }
  };
  const [density, setDensityState] = React.useState<ModListDensity>(() => {
    try {
      const saved = localStorage.getItem('mintcat.library.density');
      return saved === 'compact' || saved === 'detailed' ? saved : 'compact';
    } catch { return 'compact'; }
  });
  const setDensity = (next: ModListDensity): void => {
    setDensityState(next);
    try { localStorage.setItem('mintcat.library.density', next); } catch { /* ignore storage errors */ }
  };
  const [collapsedSources, setCollapsedSources] = React.useState<string[]>([]);
  const [activeSort, setActiveSort] = React.useState<ModSortMode | undefined>(undefined);
  const [contextMenu, setContextMenu] = React.useState<ContextMenuState | undefined>(undefined);
  const [tasksOpen, setTasksOpen] = React.useState(false);
  const [taskFilter, setTaskFilter] = React.useState<TaskFilter>('all');
  const tasksButton = React.useRef<HTMLButtonElement>(null);
  const tasksId = React.useId();
  const closeTasksOnEscape = (event: React.KeyboardEvent): void => {
    if (event.key !== 'Escape' || !tasksOpen) return;
    event.stopPropagation();
    setTasksOpen(false);
    tasksButton.current?.focus();
  };
  const lastClickedId = React.useRef<string | undefined>(undefined);
  const pointerDrag = React.useRef<PointerDrag | undefined>(undefined);
  const suppressClickUntil = React.useRef(0);
  const tableBody = React.useRef<HTMLTableSectionElement>(null);
  const revealMod = React.useRef<((id: string) => void) | null>(null);
  const beforeDrop = React.useRef<Map<HTMLTableRowElement, number> | undefined>(undefined);
  React.useLayoutEffect(() => { beforeDrop.current = undefined; }, [
    page, state.gameId, state.profileId, state.generation, state.query, facets, groupBy, density, collapsedSources, expanded,
  ]);
  React.useLayoutEffect(() => {
    const positions = beforeDrop.current;
    if (!positions) return;
    beforeDrop.current = undefined;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    for (const [row, top] of positions) {
      if (row.parentElement !== tableBody.current) continue;
      const distance = top - row.offsetTop;
      if (distance) row.animate([{ transform: `translateY(${distance}px)` }, { transform: 'translateY(0)' }],
        { duration: 220, easing: 'cubic-bezier(.2,.78,.25,1)' });
    }
  }, [state.mods]);
  const [draggingKey, setDraggingKey] = React.useState<string | undefined>(undefined);
  const [dragGhost, setDragGhost] = React.useState<string>();
  const dragGhostNode = React.useRef<HTMLDivElement>(null);
  const attachDragGhost = React.useCallback((node: HTMLDivElement | null) => {
    dragGhostNode.current = node;
    if (node && pointerDrag.current) positionDragGhost(node, pointerDrag.current);
  }, []);
  const [dropTarget, setDropTarget] = React.useState<{ key: string; side: DropSide }>();
  const searchInput = React.useRef<HTMLInputElement>(null);
  const { modal } = Antd.App.useApp();
  const writable = state.content?.writable === true && state.content.profileId === state.profileId
    && !state.content.busyOperationId && !state.content.recoveryRequired && !state.pending
    && state.mods?.profileId === state.profileId && !state.deployments.has(state.gameId);
  const searching = !!state.query.trim();
  const canDragMods = writable && (!searching || groupBy === 'profile');
  const items = state.mods?.items ?? [];
  const itemsById = React.useMemo(() => new Map(items.map(mod => [mod.profileModId, mod])), [items]);
  const detail = detailId ? itemsById.get(detailId) : undefined;
  const profile = state.profiles.find(item => item.profileId === state.profileId);
  const currentGame = state.games.find(game => game.gameId === state.gameId);
  const currentVariant = currentGame?.variants.find(item => item.variantId === state.variantId) ?? currentGame?.variants[0];
  const roomSync = currentGame?.gameId === 'game:drg' && currentVariant?.variantId === 'steam';
  const canSetRoomSync = roomSync && currentGame.roomPakSync && writable;
  const modColumns = roomSync ? ROOM_SYNC_COLUMNS : MOD_COLUMNS;
  const roomSyncHint = currentGame?.roomPakSync
    ? tr('双方需使用兼容的 Windows Steam 版，并在游戏设置中开启 UE4SS 加载器。房主勾选并启用要分享的模组及依赖，双方再点「一键安装」。只同步 Pak 文件；仅接收时可使用空配置。', 'Both players need compatible Windows Steam builds and UE4SS enabled in Game settings. The host must check and enable the mods and dependencies to share. Both players then install mods. Only PAK files are shared; guests can use an empty profile.')
    : tr('当前游戏支持包不含 PakSync。请从 MintCat 的发布渠道获取包含签名 PakSync 的 DRG 支持包，更新后重启 MintCat。双方都需开启 UE4SS 加载器并重新安装模组。', 'This game package does not include PakSync. Update to a DRG package with signed PakSync from the MintCat release channel and restart MintCat. Both players must enable UE4SS and reinstall mods.');
  const importSupported = !!currentGame?.localRemoteGameKey;
  const fileDrop = useLibraryFileDrop(page === 'mods' && writable && importSupported, importModalOpen, (paths, target) => {
    const groupId = target === 'modal' ? importTargetGroupId : undefined;
    actions.run(async () => {
      if (!paths.length) return;
      setImportModalOpen(false);
      await actions.importLocalFiles(paths, groupId);
      if (groupId) setGroupByPersisted('profile');
    }, tr('导入本地模组', 'Import local mods'));
  });
  const browseLocalImport = (kind: 'file' | 'directory') => {
    if (!writable || !importSupported) return;
    const groupId = importTargetGroupId;
    setImportModalOpen(false);
    actions.run(async () => {
      await actions.importLocal(kind, groupId);
      if (groupId) setGroupByPersisted('profile');
    }, tr('导入本地模组', 'Import local mods'));
  };
  const modioSupported = !!currentGame?.sourceIds.includes('modio');
  const storeVariant = isDrgMicrosoftStoreVariant(currentGame?.gameId, currentVariant);
  const canLaunch = currentVariant?.store === 'microsoft-store'
    ? storeVariant && Boolean(launchDrgMicrosoftStore)
    : Boolean(currentVariant?.storeAppId);
  const overlays = React.useMemo(() => state.content ? indexDownloadOverlays(state.content) : undefined, [state.content]);
  const pendingIds = React.useMemo(() => {
    const pending = new Set<string>();
    for (const mod of items) {
      const overlay = overlays?.get(mod.profileModId);
      if (overlay && !terminalStates.includes(overlay.item.transferState ?? overlay.operation.state)) pending.add(mod.profileModId);
    }
    return pending;
  }, [items, overlays]);
  const updatableIds = React.useMemo(() => {
    const updatable = new Set<string>();
    for (const mod of items) {
      if (state.updateChecks[mod.profileModId]?.hasUpdate ?? modHasUpdate(mod)) updatable.add(mod.profileModId);
    }
    return updatable;
  }, [items, state.updateChecks]);
  const conflictMap = new Map<string, ModConflictItem[]>();
  for (const conflict of state.conflicts) {
    for (const id of [conflict.winnerProfileModId, ...conflict.shadowedProfileModIds]) {
      const list = conflictMap.get(id) ?? [];
      list.push(conflict);
      conflictMap.set(id, list);
    }
  }
  const availableCategories = [...new Set(items.flatMap(mod => modCategoryTags(mod.tags)))].sort((a, b) => a.localeCompare(b));
  const availableSources = [...new Set(items.map(mod => mod.mod.sourceId))];
  const activeFacetCount = [facets.sourceId, facets.approval, facets.multiplayer, facets.category, facets.updatesOnly].filter(Boolean).length;
  const hasFacetFilter = activeFacetCount > 0;
  const filterLabel = hasFacetFilter ? tr(`筛选（已启用 ${activeFacetCount} 项条件）`, `Filters (${activeFacetCount} active)`) : tr('筛选', 'Filters');
  const visibleItems = React.useMemo(() => items.filter(mod => matchesModFacets(mod, facets, pendingIds, updatableIds)),
    [items, facets, pendingIds, updatableIds]);
  const { tableRows, visibleOrderIds } = React.useMemo(() => {
    const tableRows: LibraryRow[] = [];
    const visibleOrderIds: string[] = [];
    if (page !== 'mods') return { tableRows, visibleOrderIds };
    const ordered = [...visibleItems].sort((a, b) => a.sortOrder - b.sortOrder);
    const addMods = (mods: readonly ModSummary[], depth: number) => {
      for (const mod of mods) {
        visibleOrderIds.push(mod.profileModId);
        tableRows.push({ key: `mod:${mod.profileModId}`, kind: 'mod', mod, order: visibleOrderIds.length, depth });
      }
    };
    const modsByBucket = new Map<string | undefined, ModSummary[]>();
    for (const mod of ordered) {
      const key = groupBy === 'source' ? mod.mod.sourceId : mod.groupId;
      const bucket = modsByBucket.get(key);
      if (bucket) bucket.push(mod);
      else modsByBucket.set(key, [mod]);
    }
    if (groupBy !== 'source') {
      const groupsByParent = new Map<string | undefined, GroupSummary[]>();
      for (const group of state.groups) {
        const bucket = groupsByParent.get(group.parentGroupId);
        if (bucket) bucket.push(group);
        else groupsByParent.set(group.parentGroupId, [group]);
      }
      const opened = new Set(expanded), visited = new Set<string>();
      const walk = (parentId: string | undefined, depth: number) => {
        const children = groupsByParent.get(parentId);
        if (children) {
          children.sort((a, b) => a.sortOrder - b.sortOrder);
          for (const group of children) {
            if (visited.has(group.groupId)) continue;
            visited.add(group.groupId);
            if (groupBy === 'profile') tableRows.push({ key: `group:${group.groupId}`, kind: 'group', group, depth });
            if (groupBy === 'none' || opened.has(group.groupId)) walk(group.groupId, depth + 1);
          }
        }
        const mods = modsByBucket.get(parentId);
        if (mods) {
          if (groupBy === 'profile' && parentId === undefined && children?.length) {
            tableRows.push({ key: 'ungrouped-divider', kind: 'divider', count: mods.length });
          }
          addMods(mods, depth);
        }
      };
      walk(undefined, 0);
    } else {
      const counts = new Map<string, number>();
      for (const mod of items) counts.set(mod.mod.sourceId, (counts.get(mod.mod.sourceId) ?? 0) + 1);
      const sources = Array.from(modsByBucket.keys()).filter((source): source is string => source !== undefined).sort((a, b) => {
        const rankA = sourceOrder.indexOf(a), rankB = sourceOrder.indexOf(b);
        return (rankA < 0 ? sourceOrder.length : rankA) - (rankB < 0 ? sourceOrder.length : rankB) || a.localeCompare(b);
      });
      for (const source of sources) {
        const mods = modsByBucket.get(source)!;
        const collapsed = collapsedSources.includes(source);
        tableRows.push({ key: `source:${source}`, kind: 'source', source, mods, count: counts.get(source) ?? mods.length, collapsed });
        if (!collapsed) addMods(mods, 1);
      }
    }
    return { tableRows, visibleOrderIds };
  }, [page, items, visibleItems, state.groups, groupBy, expanded, collapsedSources]);
  const visibleIdSet = React.useMemo(() => new Set(visibleOrderIds), [visibleOrderIds]);
  const revealed = React.useRef<LibraryState['revealTarget']>(undefined);
  React.useLayoutEffect(() => {
    const target = state.revealTarget;
    if (!target || revealed.current === target || page !== 'mods' || state.mods?.profileId !== state.profileId) return;
    const mod = itemsById.get(target.profileModId);
    if (!mod || mod.modId !== target.modId || mod.incarnationId !== target.incarnationId) return;
    if (visibleIdSet.has(mod.profileModId)) {
      revealed.current = target;
      revealMod.current?.(mod.profileModId);
      return;
    }
    // Revealing a failed row must never persist group changes or start a batch selection.
    if (!visibleItems.includes(mod)) setFacets(DEFAULT_FACETS);
    if (groupBy === 'source' && collapsedSources.includes(mod.mod.sourceId)) {
      setCollapsedSources(current => current.filter(source => source !== mod.mod.sourceId));
    } else if (groupBy === 'profile') {
      const intents = new Map(expansion.intents);
      let changed = false;
      const seen = new Set<string>();
      for (let id = mod.groupId; id && !seen.has(id);) {
        seen.add(id);
        if (!expanded.includes(id)) {
          intents.set(id, { expanded: true, save: false });
          changed = true;
        }
        const parent = state.groups.find(group => group.groupId === id);
        id = parent?.parentGroupId;
      }
      if (changed) setExpansion({ groups: state.groups, intents });
    }
  }, [state.revealTarget, state.mods, state.profileId, page, itemsById, visibleIdSet, visibleItems, groupBy, collapsedSources, expansion, expanded, state.groups]);
  const selectedIds = React.useMemo(() => selected.filter(id => visibleIdSet.has(id)), [selected, visibleIdSet]);
  const selectedIdSet = React.useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedMods = React.useMemo(() => selectedIds.map(id => itemsById.get(id)!), [itemsById, selectedIds]);
  const allSelected = visibleOrderIds.length > 0 && selectedIds.length === visibleOrderIds.length;
  React.useLayoutEffect(() => {
    if (selectedIds.length !== selected.length) setSelected(selectedIds);
    if (!selectedIds.length || !visibleIdSet.has(lastClickedId.current ?? '')) lastClickedId.current = undefined;
  }, [selectedIds, selected.length, visibleIdSet]);
  const selectMod = (id: string, shift: boolean): void => {
    const anchor = shift ? lastClickedId.current : undefined;
    if (!anchor) lastClickedId.current = id;
    setSelected(current => toggleModSelection(current, visibleOrderIds, id, anchor));
  };
  const deployment = deploymentStatus(state);
  const activeDeployment = state.deployments.get(state.gameId);
  const pendingInstallRecovery = state.tasks.some(task => task.deployTarget?.installationId === state.installationId);
  const unconfirmedInstall = state.unconfirmedInstalls?.has(state.installationId);
  const progress = activeDeployment && sameDeployTarget(state, activeDeployment.target) ? activeDeployment : undefined;
  const installJobId = progress?.jobId;
  const deployFeedback = !progress && state.deployFeedback && sameDeployTarget(state, state.deployFeedback.target)
    ? state.deployFeedback : undefined;
  const isLaunching = deployFeedback?.kind === 'launching';
  const isApplied = !progress && deployment === 'applied';
  const manualStoreLaunch = isApplied && storeVariant && !canLaunch;
  const needsApply = deployment === 'changed' || deployment === 'not-deployed';
  const missingInstallation = page === 'mods' && deployment === 'missing-installation';
  const enabledModCount = items.reduce((count, mod) => count + (mod.enabled ? 1 : 0), 0);
  const openContextMenu = (event: React.MouseEvent, menu: { items: NonNullable<MenuProps['items']>; onClick: (info: { key: string }) => void }): void => {
    event.preventDefault();
    event.stopPropagation();
    const menuWidth = 268;
    const top = Math.max(8, (toolbar?.getBoundingClientRect().bottom ?? 0) + 8);
    const bottom = document.getElementById('mc-profile-status')?.getBoundingClientRect().top || window.innerHeight;
    const estimatedHeight = menu.items.reduce((sum, item) => sum + (item && 'type' in item && item.type === 'divider' ? 9 : 40), 12);
    const x = Math.max(8, Math.min(event.clientX, window.innerWidth - menuWidth - 8));
    const y = Math.max(top, Math.min(event.clientY, bottom - estimatedHeight - 8));
    setContextMenu({ x, y, items: menu.items, onClick: key => { setContextMenu(undefined); menu.onClick({ key }); } });
  };
  React.useEffect(() => {
    if (!contextMenu) return;
    const onMouseDown = (event: MouseEvent): void => {
      const target = event.target;
      if (target instanceof Element && (target.closest('.library-context-menu') || target.closest('.ant-menu-submenu-popup'))) {
        return;
      }
      setContextMenu(undefined);
    };
    const onScroll = (event: Event): void => {
      const target = event.target;
      if (target instanceof Element && (target.closest('.library-context-menu') || target.closest('.ant-menu-submenu-popup'))) {
        return;
      }
      setContextMenu(undefined);
    };
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') setContextMenu(undefined); };
    const dismiss = (): void => setContextMenu(undefined);
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', dismiss);
    return () => {
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', dismiss);
    };
  }, [contextMenu]);
  const openImportModal = React.useCallback((tab: ImportTab = 'local', targetGroupId?: string, text = ''): void => {
    setImportTab(tab);
    setImportTargetGroupId(targetGroupId);
    setUrlInput(text);
    setUrlReport(undefined);
    setSubmitError(undefined);
    setSubscribedSelected([]);
    setImportModalOpen(true);
    if (tab === 'subscribed') actions.run(() => actions.loadSubscribed(false), tr('同步 mod.io 订阅', 'Sync mod.io subscriptions'));
  }, [actions]);
  React.useEffect(() => {
    setSelected([]); setDetailId(undefined); setDialog(undefined); setProfilesOpen(false);
    setImportModalOpen(false); setConflictsOpen(false); setContextMenu(undefined);
    setSelectionPaths({}); setFacets(DEFAULT_FACETS); setFacetsOpen(false);
    lastClickedId.current = undefined;
    pointerDrag.current = undefined; setDraggingKey(undefined); setDragGhost(undefined); setDropTarget(undefined);
  }, [state.profileId, state.gameId, state.generation]);
  React.useEffect(() => {
    if (page !== 'mods') return;
    const onOpenImport = (event: Event): void => {
      const detail = (event as CustomEvent<{ tab?: ImportTab; groupId?: string; clipboardText?: string }>).detail;
      if (detail?.clipboardText) {
        const text = detail.clipboardText;
        setClipboardImport(current => parseModUrlLines(`${current}\n${text}`).join('\n'));
      } else openImportModal(detail?.tab, detail?.groupId);
    };
    window.addEventListener('mintcat-open-import-modal', onOpenImport);
    return () => window.removeEventListener('mintcat-open-import-modal', onOpenImport);
  }, [page, openImportModal]);
  React.useEffect(() => {
    // Wait for the initial profile selection, which otherwise closes the dialog.
    if (!clipboardImport || state.initializing || onlineSubmitting) return;
    if (importModalOpen) {
      setImportTab('url');
      setUrlInput(current => parseModUrlLines(`${current}\n${clipboardImport}`).join('\n'));
    } else openImportModal('url', undefined, clipboardImport);
    setClipboardImport('');
  }, [clipboardImport, state.initializing, onlineSubmitting, importModalOpen, openImportModal]);
  React.useEffect(() => { setCollapsedSources([]); }, [state.gameId]);
  const icon = (name: keyof typeof Icons): ReactElement => h(Icons[name] as typeof Icons.HomeOutlined);
  const ask = (title: string, value: string, submit: (value: string) => Promise<void>, mod?: ModSummary): void => {
    setDialog({ title, value, submit, mod }); setDialogValue(value);
  };
  const confirm = (title: string, content: string, action: () => Promise<void>, okText?: string, mod?: ModSummary): void => {
    modal.confirm({ title, content, okText: okText ?? tr('确认', 'Confirm'), cancelText: tr('取消', 'Cancel'), onOk: () => new Promise<void>((resolve, reject) => {
      actions.run(async () => {
        const current = getSnapshot();
        if (current.profileId !== state.profileId || current.gameId !== state.gameId || current.generation !== state.generation) { resolve(); return; }
        try { await action(); resolve(); } catch (error) { reject(error); throw error; }
      }, title, mod);
    }) });
  };
  const removeSelected = () => confirm(tr('批量移除模组', 'Remove selected mods'),
    tr(`从当前配置中移除选中的 ${selectedIds.length} 个模组？`, `Remove ${selectedIds.length} selected ${selectedIds.length === 1 ? 'mod' : 'mods'} from this profile?`),
    () => actions.removeMods(selectedIds), tr('移除', 'Remove'), selectedMods.length === 1 ? selectedMods[0] : undefined);
  React.useEffect(() => {
    if (page !== 'mods') return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || contextMenu || document.querySelector('.ant-modal-wrap:not([style*="display: none"]), dialog[open]')) return;
      const target = event.target instanceof HTMLElement ? event.target : undefined;
      const command = event.ctrlKey || event.metaKey;
      if (command && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        searchInput.current?.focus();
        searchInput.current?.select();
        return;
      }
      if (target?.matches('input:not([type="checkbox"]), textarea, select') || target?.isContentEditable) return;
      if (command && event.key.toLowerCase() === 'a' && visibleOrderIds.length) {
        event.preventDefault();
        setSelected(visibleOrderIds);
      } else if (event.key === 'Escape' && selectedIds.length) {
        setSelected([]);
      } else if (selectedIds.length && writable && event.key === 'Delete') {
        event.preventDefault();
        removeSelected();
      } else if (selectedIds.length && writable && event.key === 'Enter' && !target?.closest('button, a, input, [role="menu"]')) {
        event.preventDefault();
        actions.run(() => actions.setBatchEnabled(selectedIds, !selectedMods.every(mod => mod.enabled)), tr('更改模组启用状态', 'Change enabled mods'), selectedMods.length === 1 ? selectedMods[0] : undefined);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [page, contextMenu, visibleOrderIds, selectedIds, selectedMods, writable, actions]);
  const openUrlBatchModal = (targetGroupId?: string): void => openImportModal('url', targetGroupId);
  const groupTreeData = React.useMemo<GroupTreeOption[]>(() => {
    const visited = new Set<string>();
    const buildNodes = (parentId?: string): GroupTreeOption[] => state.groups
      .filter(group => group.parentGroupId === parentId)
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .flatMap(group => {
        if (visited.has(group.groupId)) return [];
        visited.add(group.groupId);
        const children = buildNodes(group.groupId);
        return [{
          value: group.groupId,
          title: h('span', { className: 'library-tree-option' }, icon('FolderOutlined'), ' ', group.name),
          ...(children.length ? { children } : {}),
        }];
      });
    return [{
      value: ROOT_GROUP_VALUE,
      title: h('span', { className: 'library-tree-option' }, icon('HomeOutlined'), tr(' 未分组', ' Ungrouped')),
      children: buildNodes(undefined),
    }];
  }, [state.groups]);
  const sortMenuItems: NonNullable<MenuProps['items']> = [
    { key: 'name-asc', label: tr('名称 A → Z', 'Name A → Z'), icon: icon('SortAscendingOutlined') },
    { key: 'name-desc', label: tr('名称 Z → A', 'Name Z → A'), icon: icon('SortDescendingOutlined') },
    { type: 'divider' as const },
    { key: 'time-desc', label: tr('添加时间 新 → 旧', 'Date added: newest first'), icon: icon('ClockCircleOutlined') },
    { key: 'time-asc', label: tr('添加时间 旧 → 新', 'Date added: oldest first'), icon: icon('ClockCircleOutlined') },
    { type: 'divider' as const },
    { key: 'approval-asc', label: tr('认证状态 已验证 → 沙盒', 'Approval: Verified → Sandbox'), icon: icon('SafetyCertificateOutlined') },
    { key: 'approval-desc', label: tr('认证状态 沙盒 → 已验证', 'Approval: Sandbox → Verified'), icon: icon('SafetyCertificateOutlined') },
  ];
  const triggerSort = (mode: ModSortMode): void => {
    actions.run(async () => {
      await actions.sortMods(mode);
      setActiveSort(mode);
    }, tr('排序模组', 'Sort mods'));
  };
  const groupChoices = [{ key: 'move:', label: tr('未分组', 'Ungrouped'), icon: icon('FolderOutlined') },
    ...state.groups.map(group => ({ key: `move:${group.groupId}`, label: group.name, icon: icon('FolderOutlined') }))];
  const moveWithin = (mod: ModSummary, offset: number): void => {
    const siblings = items.filter(item => item.groupId === mod.groupId).sort((a, b) => a.sortOrder - b.sortOrder);
    const position = siblings.findIndex(item => item.profileModId === mod.profileModId) + offset;
    if (position >= 0 && position < siblings.length) actions.run(() => actions.moveMod(mod, position, mod.groupId), tr('移动模组', 'Move mod'), mod);
  };
  const moveSelectedToGroup = (ids: string[], groupId?: string): void => {
    actions.run(async () => {
      await actions.moveModsBatch(ids, groupId);
      setGroupByPersisted('profile');
    }, tr('移动模组到分组', 'Move mods to group'), ids.length === 1 ? itemsById.get(ids[0]) : undefined);
  };
  const modMenu = (mod: ModSummary) => {
    const url = modSourceUrl(mod);
    const isRemote = mod.mod.sourceId !== 'local';
    const isBatchContext = selectedIds.length >= 2 && selectedIdSet.has(mod.profileModId);
    const batchItems: NonNullable<MenuProps['items']> = isBatchContext ? [
      { key: 'batch-enable', label: tr(`批量启用（${selectedIds.length}）`, `Enable selected (${selectedIds.length})`), icon: icon('PlayCircleOutlined'), disabled: !writable },
      { key: 'batch-disable', label: tr(`批量禁用（${selectedIds.length}）`, `Disable selected (${selectedIds.length})`), icon: icon('PauseCircleOutlined'), disabled: !writable },
      { key: 'batch-update', label: tr(`批量更新（${selectedMods.filter(m => m.mod.sourceId !== 'local').length}）`, `Update selected (${selectedMods.filter(m => m.mod.sourceId !== 'local').length})`), icon: icon('CloudDownloadOutlined'), disabled: !writable || !selectedMods.some(m => m.mod.sourceId !== 'local') },
      { key: 'batch-move', label: tr(`批量移动到分组（${selectedIds.length}）`, `Move selected to group (${selectedIds.length})`), icon: icon('DragOutlined'), disabled: !writable, children: groupChoices.map(choice => ({ ...choice, key: `batch-${choice.key}` })) },
      { key: 'batch-copy', label: tr(`批量复制链接（${selectedIds.length}）`, `Copy links for selected mods (${selectedIds.length})`), icon: icon('CopyOutlined'), disabled: !selectedMods.some(m => Boolean(modSourceUrl(m))) },
      { key: 'batch-remove', label: tr(`批量移除（${selectedIds.length}）`, `Remove selected (${selectedIds.length})`), icon: icon('DeleteOutlined'), danger: true, disabled: !writable },
      { type: 'divider' as const },
    ] : [];
    return {
      items: [
        ...batchItems,
        { key: 'details', label: tr('模组详情', 'Mod details'), icon: icon('InfoCircleOutlined') },
        ...(roomSync ? [{ key: 'room-sync', label: mod.syncToRoom ? tr('关闭房间同步', 'Turn off room sync') : tr('开启房间同步', 'Turn on room sync'), icon: icon('SyncOutlined'), disabled: !canSetRoomSync }] : []),
        { key: 'new-group', label: tr('新建分组', 'New group'), icon: icon('FolderAddOutlined'), disabled: !writable },
        ...(url ? [
          { key: 'open-url', label: tr('打开模组页面', 'Open mod page'), icon: icon('LinkOutlined') },
          { key: 'copy-url', label: tr('复制链接', 'Copy link'), icon: icon('CopyOutlined') },
        ] : []),
        ...(!isRemote ? [{
          key: 'reveal-local', label: tr('打开到资源管理器', 'Show in File Manager'), icon: icon('FolderOpenOutlined'),
          disabled: !mod.url && !mod.appliedArtifactDigest,
        }] : []),
        { type: 'divider' as const },
        ...(isRemote ? [
          { key: 'check-update', label: tr('检查更新', 'Check for updates'), icon: icon('SyncOutlined') },
          { key: 'update-latest', label: mod.appliedVersionId ? tr('更新到最新版', 'Update to latest') : tr('下载缓存最新版', 'Download latest to cache'), icon: icon('CloudDownloadOutlined'), disabled: !writable },
        ] : []),
        { key: 'export', label: mod.appliedArtifactDigest ? tr('导出缓存文件', 'Export cached file') : tr('导出缓存文件（未下载）', 'Export cached file (not downloaded)'), icon: icon('ExportOutlined'), disabled: !mod.appliedArtifactDigest },
        { type: 'divider' as const },
        { key: 'rename', label: tr('重命名', 'Rename'), icon: icon('EditOutlined') },
        { key: 'top', label: tr('置顶', 'Move to top'), icon: icon('VerticalAlignTopOutlined'), disabled: !writable || !!state.query.trim() },
        { key: 'up', label: tr('上移', 'Move up'), icon: icon('ArrowUpOutlined'), disabled: !writable || !!state.query.trim() },
        { key: 'down', label: tr('下移', 'Move down'), icon: icon('ArrowDownOutlined'), disabled: !writable || !!state.query.trim() },
        ...(isBatchContext ? [] : [{ key: 'move', label: tr('移动到', 'Move to'), icon: icon('DragOutlined'), children: groupChoices, disabled: !writable }]),
        { key: 'remove', label: tr('删除', 'Delete'), icon: icon('DeleteOutlined'), danger: true, disabled: !writable },
      ],
      onClick: ({ key }: { key: string }) => {
        if (key === 'batch-enable') actions.run(() => actions.setBatchEnabled(selectedIds, true), tr('批量启用模组', 'Enable selected mods'));
        else if (key === 'batch-disable') actions.run(() => actions.setBatchEnabled(selectedIds, false), tr('批量禁用模组', 'Disable selected mods'));
        else if (key === 'batch-update') actions.run(() => actions.updateMods(selectedMods.filter(m => m.mod.sourceId !== 'local').map(m => m.profileModId)), tr('更新所选模组', 'Update selected mods'));
        else if (key.startsWith('batch-move:')) moveSelectedToGroup(selectedIds, key.slice(11) || undefined);
        else if (key === 'batch-copy') actions.run(() => actions.copyModLinks(selectedMods), tr('复制模组链接', 'Copy mod links'));
        else if (key === 'batch-remove') removeSelected();
        else if (key === 'details') setDetailId(mod.profileModId);
        else if (key === 'room-sync') actions.run(() => actions.setRoomSync(mod, !mod.syncToRoom), tr('设置房间同步', 'Set room sync'), mod);
        else if (key === 'new-group') { setGroupByPersisted('profile'); ask(tr('新建分组', 'New group'), '', value => actions.createGroup(value)); }
        else if (key === 'open-url') actions.run(() => actions.openModPage(mod), tr('打开模组页面', 'Open mod page'), mod);
        else if (key === 'copy-url') actions.run(() => actions.copyModLinks([mod]), tr('复制模组链接', 'Copy mod link'), mod);
        else if (key === 'reveal-local') actions.run(() => actions.revealLocalMod(mod), tr('打开本地模组位置', 'Show local mod file'), mod);
        else if (key === 'check-update') actions.run(() => actions.checkUpdates([mod.profileModId]), tr('检查模组更新', 'Check for updates'), mod);
        else if (key === 'update-latest') actions.run(() => actions.updateMods([mod.profileModId]), tr('下载最新版本', 'Download latest version'), mod);
        else if (key === 'export') actions.run(() => actions.exportMod(mod), tr('导出模组', 'Export mod'), mod);
        else if (key === 'rename') ask(tr('重命名模组（所有配置共用）', 'Rename mod (shared across profiles)'), mod.displayName, value => actions.renameMod(mod, value), mod);
        else if (key === 'remove') confirm(tr('移除模组', 'Remove mod'), tr(`从当前配置中移除“${mod.displayName}”？`, `Remove “${mod.displayName}” from this profile?`), () => actions.removeMods([mod.profileModId]), tr('移除', 'Remove'), mod);
        else if (key === 'top') actions.run(() => actions.moveMod(mod, 0, mod.groupId), tr('移动模组', 'Move mod'), mod);
        else if (key === 'up') moveWithin(mod, -1);
        else if (key === 'down') moveWithin(mod, 1);
        else if (key.startsWith('move:')) moveSelectedToGroup([mod.profileModId], key.slice(5) || undefined);
      },
    };
  };
  const sourceGroupMenu = (source: string, sourceMods: ModSummary[]) => {
    const ids = sourceMods.map(item => item.profileModId);
    const visibleIds = ids.filter(id => visibleIdSet.has(id));
    const isLocal = source === 'local';
    const hasUrls = sourceMods.some(item => Boolean(modSourceUrl(item)));
    return {
      items: [
        ...(isLocal
          ? [
            { key: 'import-file', label: tr('导入本地文件', 'Import local files'), icon: icon('FileAddOutlined'), disabled: !writable || !importSupported },
            { key: 'import-dir', label: tr('导入本地目录', 'Import local folder'), icon: icon('FolderOpenOutlined'), disabled: !writable || !importSupported },
          ]
          : [{ key: 'add-url', label: tr('通过链接批量添加模组', 'Add mods from links'), icon: icon('LinkOutlined'), disabled: !writable }]),
        { key: 'new-group', label: tr('新建分组', 'New group'), icon: icon('FolderAddOutlined'), disabled: !writable },
        { type: 'divider' as const },
        { key: 'enable-all', label: tr(`全部启用（${ids.length}）`, `Enable all (${ids.length})`), icon: icon('PlayCircleOutlined'), disabled: !writable || !ids.length },
        { key: 'disable-all', label: tr(`全部禁用 (${ids.length})`, `Disable all (${ids.length})`), icon: icon('PauseCircleOutlined'), disabled: !writable || !ids.length },
        ...(!isLocal ? [
          { key: 'check-all', label: tr(`检查本组更新 (${ids.length})`, `Check for updates in group (${ids.length})`), icon: icon('SyncOutlined'), disabled: !ids.length },
          { key: 'update-all', label: tr(`更新本组全部 (${ids.length})`, `Update all in group (${ids.length})`), icon: icon('CloudDownloadOutlined'), disabled: !writable || !ids.length },
        ] : []),
        ...(hasUrls ? [{ key: 'copy-all', label: tr('复制本组全部链接', 'Copy all links in group'), icon: icon('CopyOutlined') }] : []),
        { type: 'divider' as const },
        { key: 'select-group', label: tr(`选中本组可见模组 (${visibleIds.length})`, `Select visible mods in group (${visibleIds.length})`), icon: icon('CheckSquareOutlined'), disabled: !visibleIds.length },
        { key: 'switch-profile', label: tr('切换到自定义配置分组视图', 'Switch to profile groups'), icon: icon('FolderOutlined') },
        { key: 'sort', label: tr('排序', 'Sort'), icon: icon('SortAscendingOutlined'), disabled: !writable || !!state.query.trim(), children: sortMenuItems.map(item => item && 'key' in item && item.key ? { ...item, key: `sort:${String(item.key)}` } : item) },
      ],
      onClick: ({ key }: { key: string }) => {
        if (key === 'import-file') actions.run(() => actions.importLocal('file'), tr('导入本地模组', 'Import local mod'));
        else if (key === 'import-dir') actions.run(() => actions.importLocal('directory'), tr('导入模组目录', 'Import mod folder'));
        else if (key === 'add-url') openUrlBatchModal(undefined);
        else if (key === 'new-group') { setGroupByPersisted('profile'); ask(tr('新建分组', 'New group'), '', value => actions.createGroup(value)); }
        else if (key === 'enable-all') actions.run(() => actions.setBatchEnabled(ids, true), tr('启用分组模组', 'Enable mods in group'));
        else if (key === 'disable-all') actions.run(() => actions.setBatchEnabled(ids, false), tr('禁用分组模组', 'Disable mods in group'));
        else if (key === 'check-all') actions.run(() => actions.checkUpdates(ids), tr('检查模组更新', 'Check for updates'));
        else if (key === 'update-all') actions.run(() => actions.updateMods(ids), tr('更新分组模组', 'Update mods in group'));
        else if (key === 'copy-all') actions.run(() => actions.copyModLinks(sourceMods), tr('复制模组链接', 'Copy mod links'));
        else if (key === 'select-group') setSelected(current => [...new Set([...current, ...visibleIds])]);
        else if (key === 'switch-profile') setGroupByPersisted('profile');
        else if (key.startsWith('sort:')) triggerSort(key.slice(5) as ModSortMode);
      },
    };
  };
  const tableAreaMenu = () => ({
    items: [
      { key: 'add-url', label: tr('通过链接批量添加模组', 'Add mods from links'), icon: icon('LinkOutlined'), disabled: !writable },
      { key: 'import-file', label: tr('导入本地文件', 'Import local files'), icon: icon('FileAddOutlined'), disabled: !writable || !importSupported },
      { key: 'import-dir', label: tr('导入本地目录', 'Import local folder'), icon: icon('FolderOpenOutlined'), disabled: !writable || !importSupported },
      { type: 'divider' as const },
      { key: 'new-group', label: tr('新建配置分组', 'New profile group'), icon: icon('FolderAddOutlined'), disabled: !writable },
      { key: 'select-all', label: allSelected ? tr('取消全选', 'Deselect all') : tr('全选可见模组', 'Select all visible mods'), icon: icon('CheckSquareOutlined'), disabled: !visibleOrderIds.length },
      { key: 'sort', label: tr('排序', 'Sort'), icon: icon('SortAscendingOutlined'), disabled: !writable || !!state.query.trim(), children: sortMenuItems.map(item => item && 'key' in item && item.key ? { ...item, key: `sort:${String(item.key)}` } : item) },
      { type: 'divider' as const },
      { key: 'refresh', label: tr('刷新列表', 'Refresh list'), icon: icon('SyncOutlined') },
    ],
    onClick: ({ key }: { key: string }) => {
      if (key === 'add-url') openUrlBatchModal(undefined);
      else if (key === 'import-file') actions.run(() => actions.importLocal('file'), tr('导入本地模组', 'Import local mod'));
      else if (key === 'import-dir') actions.run(() => actions.importLocal('directory'), tr('导入模组目录', 'Import mod folder'));
      else if (key === 'new-group') { setGroupByPersisted('profile'); ask(tr('新建分组', 'New group'), '', value => actions.createGroup(value)); }
      else if (key === 'select-all') setSelected(allSelected ? [] : visibleOrderIds);
      else if (key.startsWith('sort:')) triggerSort(key.slice(5) as ModSortMode);
      else if (key === 'refresh') actions.run(actions.refresh, tr('刷新模组库', 'Refresh mod library'));
    },
  });
  const finishDrag = (): void => {
    pointerDrag.current = undefined;
    setDraggingKey(undefined);
    setDragGhost(undefined);
    setDropTarget(undefined);
  };
  const beginPointerDrag = (event: React.PointerEvent, key: string, label: string, fromHandle = false): void => {
    if (event.button !== 0 || (key.startsWith('mod:') ? !canDragMods : !writable || searching)) return;
    if (key.startsWith('mod:') && (event.shiftKey || event.ctrlKey || event.metaKey)) return;
    if (!fromHandle) {
      const target = event.target as HTMLElement | null;
      if (target?.closest('button, a, input, select, textarea, .ant-select, .ant-switch, .ant-checkbox-wrapper, .mod-row-menu')) {
        return;
      }
    }
    if (fromHandle) {
      event.preventDefault();
      event.stopPropagation();
    }
    const batchIds = key.startsWith('mod:') && selectedIds.length >= 2 && selectedIdSet.has(key.slice(4)) ? selectedIds : undefined;
    if (batchIds && groupBy !== 'profile') return;
    pointerDrag.current = { pointerId: event.pointerId, key,
      label: batchIds ? tr(`${batchIds.length} 个模组`, `${batchIds.length} selected mods`) : label,
      startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, active: false, batchIds };
  };
  React.useEffect(() => {
    const resolveDrop = (event: PointerEvent, drag: PointerDrag): DragDrop | undefined => {
      const element = document.elementFromPoint(event.clientX, event.clientY);
      const modRow = element?.closest<HTMLTableRowElement>('tr[data-mod-id]');
      const groupRow = element?.closest<HTMLTableRowElement>('tr[data-group-id]');
      const targetMod = modRow?.dataset.modId ? itemsById.get(modRow.dataset.modId) : undefined;
      const targetGroup = groupRow && state.groups.find(group => group.groupId === groupRow.dataset.groupId);
      const draggedMod = drag.key.startsWith('mod:') ? itemsById.get(drag.key.slice(4)) : undefined;
      let drop: DragDrop | undefined;
      if (drag.batchIds || searching) {
        // A filtered list cannot provide a full-list insertion position.
        if (!draggedMod || groupBy !== 'profile') return;
        const groupId = targetGroup ? targetGroup.groupId : targetMod?.groupId;
        const targetKey = targetGroup ? `group:${targetGroup.groupId}` : targetMod && `mod:${targetMod.profileModId}`;
        const changesGroup = drag.batchIds
          ? drag.batchIds.some(id => itemsById.get(id)?.groupId !== groupId)
          : draggedMod.groupId !== groupId;
        if (targetKey && changesGroup) drop = { kind: 'membership', targetKey, side: 'inside', groupId };
      } else if (targetMod && modRow && draggedMod) {
        const bounds = modRow.getBoundingClientRect();
        const side = event.clientY > bounds.top + bounds.height / 2 ? 'after' : 'before';
        const resolved = modDropTarget(items, draggedMod, targetMod, side, groupBy);
        if (resolved) drop = { kind: 'mod', targetKey: `mod:${targetMod.profileModId}`, side, ...resolved };
      } else if (targetGroup && groupRow) {
        const targetKey = `group:${targetGroup.groupId}`;
        if (draggedMod) {
          drop = { kind: 'mod', targetKey, side: 'inside', groupId: targetGroup.groupId, position: 0 };
        } else {
          const draggedGroup = state.groups.find(group => `group:${group.groupId}` === drag.key);
          if (draggedGroup) {
            const bounds = groupRow.getBoundingClientRect();
            const side = event.clientY > bounds.top + bounds.height / 2 ? 'after' : 'before';
            const resolved = groupDropTarget(state.groups, draggedGroup, targetGroup, side, event.shiftKey);
            if (resolved) drop = { kind: 'group', targetKey, side: event.shiftKey ? 'inside' : side, ...resolved };
          }
        }
      }
      return drop;
    };
    const onPointerMove = (event: PointerEvent): void => {
      const drag = pointerDrag.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      drag.x = event.clientX;
      drag.y = event.clientY;
      if (!drag.active) {
        if (Math.hypot(drag.x - drag.startX, drag.y - drag.startY) < 6) return;
        drag.active = true;
        setDraggingKey(drag.key);
        setDragGhost(drag.label);
        setContextMenu(undefined);
      }
      if (dragGhostNode.current) positionDragGhost(dragGhostNode.current, drag);
      const drop = resolveDrop(event, drag);
      const previous = drag.drop;
      drag.drop = drop;
      if (previous?.targetKey !== drop?.targetKey || previous?.side !== drop?.side) {
        setDropTarget(drop ? { key: drop.targetKey, side: drop.side } : undefined);
      }
    };
    const onPointerUp = (event: PointerEvent): void => {
      const drag = pointerDrag.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const wasActive = drag.active;
      const drop = wasActive ? resolveDrop(event, drag) : undefined;
      const dragKey = drag.key;
      finishDrag();
      if (!wasActive) return;
      suppressClickUntil.current = Date.now() + 250;
      if (!drop || !writable) return;
      if (tableBody.current && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        const rows = tableBody.current.querySelectorAll<HTMLTableRowElement>('tr[data-mod-id], tr[data-group-id]');
        beforeDrop.current = new Map(Array.from(rows, row => [row, row.offsetTop] as const));
      }
      if (drop.kind === 'membership') {
        const ids = drag.batchIds ?? [dragKey.slice(4)];
        actions.run(() => actions.moveModsBatch(ids, drop.groupId), tr('移动模组到分组', 'Move mods to group'), ids.length === 1 ? itemsById.get(ids[0]) : undefined);
      } else if (drop.kind === 'mod') {
        const draggedMod = itemsById.get(dragKey.slice(4));
        if (draggedMod) actions.run(() => actions.moveMod(draggedMod, drop.position, drop.groupId), tr('移动模组', 'Move mod'), draggedMod);
      } else if (drop.kind === 'group') {
        const draggedGroup = state.groups.find(item => `group:${item.groupId}` === dragKey);
        if (draggedGroup) actions.run(() => actions.moveGroup(draggedGroup, drop.parentGroupId, drop.position), tr('移动分组', 'Move group'));
      }
    };
    const onCancel = (event: PointerEvent): void => {
      if (pointerDrag.current?.pointerId === event.pointerId) finishDrag();
    };
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && pointerDrag.current) finishDrag();
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onEscape);
    window.addEventListener('blur', finishDrag);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onEscape);
      window.removeEventListener('blur', finishDrag);
    };
  }, [items, itemsById, state.groups, groupBy, writable, searching]);
  const sourceDisplayNames: Record<string, string> = {
    modio: 'mod.io',
    nexusmods: 'Nexus Mods',
    modcat: 'ModCat',
    local: tr('本地导入', 'Local import'),
  };
  const metadataCell = (mod: ModSummary, labels: string[], versions: boolean) => {
    const title = versions ? tr('适配游戏版本', 'Supported game versions') : tr('全部标签', 'All tags');
    const limit = versions ? 1 : density === 'detailed' ? 3 : 2;
    const more = labels.length - limit;
    const hint = versions ? tr('仅列出作者标注的游戏版本。', 'Only versions marked by the author are listed.') : undefined;
    const chip = (label: string) => h('span', { key: label, className: 'library-tag' }, label);
    return h('td', { className: 'library-metadata-cell' }, !labels.length
      ? h('span', { className: 'library-empty-dash', title: versions ? tr('作者未标注适配版本', 'No game version specified by the author') : undefined }, '—')
      : h(Antd.Popover, {
        trigger: 'click', placement: 'bottomLeft', destroyOnHidden: true,
        title, content: h('div', { className: 'library-metadata-panel' },
          h('span', null, mod.displayName), h('div', { className: 'library-tags' }, labels.map(chip)), hint),
      }, h('button', { type: 'button', className: versions ? 'library-game-versions' : 'library-tags',
        'aria-label': `${title}: ${labels.join(', ')}`, onClick: (event: React.MouseEvent) => event.stopPropagation() },
        versions ? h('span', { className: more > 0 ? 'library-version-multiple' : undefined }, labels[0]) : labels.slice(0, limit).map(chip),
        more > 0 ? h('small', { className: 'library-hidden-count', 'aria-hidden': true }, `+${more}`) : null)));
  };
  const renderMod = (mod: ModSummary, order: number, depth: number, rowIndex: number): ReactElement => {
    const overlay = overlays?.get(mod.profileModId);
    const pending = pendingVersionLabel(overlay);
    const progressPct = overlayProgressPercent(overlay);
    const details = state.versions[mod.profileModId];
    const version = mod.versionSelection.kind === 'pinned' ? `pinned:${mod.versionSelection.versionId}` : 'auto';
    const gameVersions = extractGameVersionTags(mod.tags);
    const tags = modListTags(mod);
    const isLocalSource = mod.mod.sourceId === 'local';
    const rawDisplayVer = modDisplayVersion(mod);
    const friendlyVersionLabel = (versionId?: string, displayVersion?: string): string => {
      if (isLocalSource && !displayVersion?.trim() && (!versionId || versionId.startsWith('sha256:') || /^[a-f0-9]{8,}$/i.test(versionId))) {
        return tr('本地包', 'Local package');
      }
      return formatVersionText(versionId, displayVersion);
    };
    const displayVer = isLocalSource && !mod.appliedDisplayVersion?.trim() && !mod.currentDisplayVersion?.trim()
      && (!rawDisplayVer || /^[a-f0-9]{8,}$/i.test(rawDisplayVer))
      ? tr('本地包', 'Local package')
      : rawDisplayVer;
    const options = [{ value: 'auto', label: displayVer }, ...(details?.versions ?? []).map(item => ({
      value: `pinned:${item.versionId}`,
      label: `${friendlyVersionLabel(item.versionId, item.displayVersion)}${item.versionId === mod.appliedVersionId ? tr(' · 已应用', ' · Applied') : item.current ? tr(' · 最新', ' · Latest') : ''}`,
    }))];
    if (version !== 'auto' && !options.some(option => option.value === version)) {
      options.push({ value: version, label: friendlyVersionLabel(mod.versionSelection.versionId) });
    }
    const url = modSourceUrl(mod);
    const modConflicts = conflictMap.get(mod.profileModId) ?? [];
    const hasUpdate = updatableIds.has(mod.profileModId);
    const isOffline = !isLocalSource && mod.onlineAvailable === false;
    const isLocalMissing = isLocalSource && mod.localMissing === true;
    const rowStyle = progressPct !== undefined
      ? ({ '--library-progress': `${progressPct}%` } as React.CSSProperties)
      : undefined;
    const sourceKey = ['modio', 'nexusmods', 'modcat', 'local'].includes(mod.mod.sourceId) ? mod.mod.sourceId : 'other';
    return h('tr', {
      key: mod.profileModId,
      'aria-rowindex': rowIndex,
      className: `library-mod-row${!mod.enabled ? ' library-row-disabled' : ''}${selectedIdSet.has(mod.profileModId) ? ' library-row-selected' : ''}${progressPct !== undefined ? ' library-row-progress' : ''}${draggingKey === `mod:${mod.profileModId}` ? ' library-row-dragging' : ''}`,
      style: rowStyle,
      tabIndex: 0, 'data-mod-id': mod.profileModId, 'aria-selected': selectedIdSet.has(mod.profileModId),
      'data-import-new': state.newImportRowId === mod.profileModId || undefined,
      'data-drop-side': dropTarget?.key === `mod:${mod.profileModId}` ? dropTarget.side : undefined,
      onContextMenu: (event: React.MouseEvent) => openContextMenu(event, modMenu(mod)),
      onClick: (event: React.MouseEvent) => {
        if (Date.now() < suppressClickUntil.current) return;
        if (selectedIds.length || event.ctrlKey || event.metaKey || event.shiftKey) selectMod(mod.profileModId, event.shiftKey);
        else setDetailId(mod.profileModId);
      },
      onPointerDown: (event: React.PointerEvent) => beginPointerDrag(event, `mod:${mod.profileModId}`, mod.displayName, false),
      onKeyDown: (event: React.KeyboardEvent<HTMLTableRowElement>) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === ' ' || (event.key === 'Enter' && !selectedIds.length)) {
          event.preventDefault();
          if (selectedIds.length || event.ctrlKey || event.metaKey || event.shiftKey) selectMod(mod.profileModId, event.shiftKey);
          else if (writable) actions.run(() => actions.setEnabled(mod, !mod.enabled), mod.enabled ? tr('禁用模组', 'Disable mod') : tr('启用模组', 'Enable mod'), mod);
        } else if (event.key === 'Delete' && writable && !selectedIds.length) {
          event.preventDefault(); confirm(tr('移除模组', 'Remove mod'), tr(`从当前配置中移除“${mod.displayName}”？`, `Remove “${mod.displayName}” from this profile?`), () => actions.removeMods([mod.profileModId]), tr('移除', 'Remove'), mod);
        } else if (event.altKey && writable && !state.query.trim() && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          event.preventDefault(); moveWithin(mod, event.key === 'ArrowUp' ? -1 : 1);
        } else if (!event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          event.preventDefault();
          const id = visibleOrderIds[order - 1 + (event.key === 'ArrowUp' ? -1 : 1)];
          if (id !== undefined) revealMod.current?.(id);
        }
      },
    },
    h('td', { className: 'library-order-cell' }, h('div', { className: 'library-order-wrap' },
      canDragMods
        ? h('span', {
          className: 'library-drag-handle',
          title: searching ? tr('按住拖动到其他分组', 'Drag to another group') : tr('按住拖动排序', 'Drag to reorder'),
          'aria-label': searching ? tr(`移动 ${mod.displayName} 到其他分组`, `Move ${mod.displayName} to another group`)
            : tr(`拖动排序 ${mod.displayName}`, `Drag to reorder ${mod.displayName}`),
          onPointerDown: (event: React.PointerEvent) => beginPointerDrag(event, `mod:${mod.profileModId}`, mod.displayName, true),
        }, icon('HolderOutlined'))
        : null,
      h('span', { className: 'mod-order', 'aria-hidden': true }, order),
      h('input', { type: 'checkbox', className: 'library-row-check', checked: selectedIdSet.has(mod.profileModId),
        'aria-label': tr(`选择 ${mod.displayName}`, `Select ${mod.displayName}`),
        onClick: (event: React.MouseEvent) => event.stopPropagation(),
        onChange: (event: React.ChangeEvent<HTMLInputElement>) => selectMod(mod.profileModId, (event.nativeEvent as MouseEvent).shiftKey) }))),
    h('td', { className: 'library-name-cell' }, (() => {
      const primaryRow = h('div', { className: 'library-mod-name-primary' },
        h('button', { type: 'button', className: 'mod-name', title: mod.displayName }, mod.displayName),
        url ? h('button', { type: 'button', className: 'mod-name-ext',
          title: tr('打开模组页面', 'Open mod page'), 'aria-label': tr(`打开 ${mod.displayName} 的来源页面`, `Open source page for ${mod.displayName}`),
          onClick: (event: React.MouseEvent) => { event.stopPropagation(); actions.run(() => actions.openModPage(mod), tr('打开模组页面', 'Open mod page'), mod); },
        }, icon('ExportOutlined')) : null,
        h('span', { className: 'library-row-indicators', onClick: (event: React.MouseEvent) => event.stopPropagation() },
          modConflicts.length > 0
            ? h(Antd.Tooltip, { title: tr(`存在 ${modConflicts.length} 处文件冲突（点击查看详情）：${modConflicts.slice(0, 3).map(c => c.relativePath).join('、')}`, `File conflicts (${modConflicts.length}). Click for details: ${modConflicts.slice(0, 3).map(c => c.relativePath).join(', ')}`) },
              h('button', {
                type: 'button',
                className: 'library-warn-icon library-warn-conflict',
                'aria-label': tr(`${mod.displayName} 存在文件冲突`, `${mod.displayName} has file conflicts`),
                onClick: () => setConflictsOpen(true),
              }, icon('WarningOutlined'))) : null,
          hasUpdate
            ? h(Antd.Tooltip, { title: tr(`有新版本可用（${formatVersionText(mod.currentVersionId, mod.currentDisplayVersion)}），点击更新`, `New version available (${formatVersionText(mod.currentVersionId, mod.currentDisplayVersion)}). Click to update.`) },
              h('button', {
                type: 'button',
                className: 'library-warn-icon library-warn-update',
                'aria-label': tr(`更新 ${mod.displayName}`, `Update ${mod.displayName}`),
                disabled: !writable,
                onClick: () => actions.run(() => actions.updateMods([mod.profileModId]), tr('下载最新版本', 'Download latest version'), mod),
              }, icon('CloudDownloadOutlined'))) : null,
          isOffline
            ? h(Antd.Tooltip, { title: tr('在线源不可用或已下架', 'The online source is unavailable or the mod was removed') },
              h('span', { className: 'library-warn-icon library-warn-offline', 'aria-label': tr('在线源不可用', 'Online source unavailable') }, icon('DisconnectOutlined'))) : null,
          isLocalMissing
            ? h(Antd.Tooltip, { title: tr('找不到本地文件。恢复原文件或重新导入；不再使用可禁用或移除。', 'Restore the original file or import it again. Disable or remove it if not needed.') },
              h('button', { type: 'button', className: 'library-warn-icon library-warn-missing', 'aria-label': tr('本地文件缺失', 'Local file missing'), onClick: () => setDetailId(mod.profileModId) }, icon('ExclamationCircleOutlined'))) : null,
          progressPct !== undefined
            ? h(Antd.Tooltip, { title: pending ?? tr(`下载中 ${progressPct}%`, `Downloading ${progressPct}%`) },
              h('span', { className: 'library-progress-badge', 'aria-label': tr(`进度 ${progressPct}%`, `Progress: ${progressPct}%`) }, `${progressPct}%`))
            : pending
              ? h(Antd.Tooltip, { title: pending }, h('span', { className: 'library-pending-dot', 'aria-label': pending })) : null));
      let subline: ReactNode = null;
      if (density === 'detailed') {
        // Legacy rows use 0 when the online timestamp is unknown.
        const updatedMs = (mod.onlineUpdateAtMs || mod.lastUpdateAtMs) ?? mod.updatedAtMs ?? mod.createdAtMs;
        const updatedText = typeof updatedMs === 'number' && Number.isFinite(updatedMs) && updatedMs > 0
          ? tr(`更新 ${MOD_DATE.format(updatedMs)}`, `Updated ${MOD_DATE.format(updatedMs)}`)
          : undefined;
        const parts = [
          sourceDisplayNames[mod.mod.sourceId] ?? mod.mod.sourceId,
          !isLocalSource && mod.versionSelection.kind === 'pinned' ? tr('固定版本', 'Pinned version') : undefined,
          hasUpdate ? tr('有新版本', 'Update available') : undefined,
          isLocalMissing ? tr('本地文件缺失', 'File missing') : undefined,
          isOffline ? tr('在线源不可用', 'Source unavailable') : undefined,
          modConflicts.length > 0 ? tr(`${modConflicts.length} 处冲突`, `${modConflicts.length} conflicts`) : undefined,
          updatedText,
        ].filter((item): item is string => Boolean(item));
        subline = h('div', { className: 'library-mod-subline', title: parts.join(' · ') }, parts.join(' · '));
      }
      return h('div', {
        className: 'library-mod-name',
        style: depth > 0 && groupBy === 'profile' ? { paddingLeft: Math.min(depth, 4) * 12 } : undefined,
      },
        h(SourceMarker, {
          key: JSON.stringify([state.generation, state.profileId, mod.incarnationId, mod.modId]),
          source: sourceKey, label: sourceDisplayNames[mod.mod.sourceId] ?? mod.mod.sourceId, mod, profileId: state.profileId,
          requestLogo: density === 'detailed' && !isLocalSource ? actions.requestLogo : undefined,
        }),
        density === 'detailed'
          ? h('div', { className: 'library-mod-name-stack' }, primaryRow, subline)
          : primaryRow);
    })()),
    h('td', { className: 'library-version-cell', onClick: (event: React.MouseEvent) => event.stopPropagation() },
      h(Antd.Select<string>, { size: 'small', variant: 'borderless', className: `library-version-select${mod.versionSelection.kind === 'pinned' ? ' is-pinned' : ''}`, value: version, options,
        popupMatchSelectWidth: false, disabled: !writable, loading: pendingIds.has(mod.profileModId),
        suffixIcon: !isLocalSource && mod.versionSelection.kind === 'pinned' ? icon('LockOutlined') : undefined,
        'aria-label': tr(`${mod.displayName} 版本`, `Version for ${mod.displayName}`),
        onOpenChange: (open: boolean) => { if (open) actions.run(() => actions.loadVersions(mod, true), tr('读取模组版本', 'Load mod versions'), mod); },
        title: mod.appliedVersionId
          ? tr(`已应用 ${formatVersionText(mod.appliedVersionId, mod.appliedDisplayVersion)}`, `Applied: ${formatVersionText(mod.appliedVersionId, mod.appliedDisplayVersion)}`)
          : mod.currentVersionId
            ? tr(`库中最新 ${formatVersionText(mod.currentVersionId, mod.currentDisplayVersion)}；尚未下载或应用`, `Latest in library: ${formatVersionText(mod.currentVersionId, mod.currentDisplayVersion)} (not downloaded or applied)`)
            : tr('没有已知版本', 'No known version'),
        popupRender: (menu: ReactNode) => h('div', null, h('div', { className: 'library-version-hint' }, tr('自动最新 / 固定版本（展开时刷新远端）', 'Auto (latest) or pinned version. Opening this menu checks for updates.')), menu),
        onChange: (value: string) => actions.run(() => actions.setVersion(mod, value), tr('切换模组版本', 'Change mod version'), mod) })),
    metadataCell(mod, gameVersions, true),
    metadataCell(mod, tags, false),
    h('td', { className: 'library-switch-cell', onClick: (event: React.MouseEvent) => event.stopPropagation() },
      h(Antd.Switch, { size: 'small', checked: mod.enabled, disabled: !writable, ...{ 'aria-label': tr(`启用 ${mod.displayName}`, `Enable ${mod.displayName}`) },
        onChange: (enabled: boolean) => actions.run(() => actions.setEnabled(mod, enabled), enabled ? tr('启用模组', 'Enable mod') : tr('禁用模组', 'Disable mod'), mod) })),
    roomSync ? h('td', {
      className: 'library-switch-cell',
      title: mod.enabled || !currentGame.roomPakSync ? roomSyncHint : tr('此模组未启用，不会加入同步。', 'This mod is disabled and will not be shared.'),
      onClick: (event: React.MouseEvent) => event.stopPropagation(),
    }, h(Antd.Checkbox, {
      checked: mod.syncToRoom ?? false, disabled: !canSetRoomSync,
      onChange: event => actions.run(() => actions.setRoomSync(mod, event.target.checked), tr('设置房间同步', 'Set room sync'), mod),
    }, h('span', { className: 'library-sr-only' }, tr(`同步 ${mod.displayName} 到房间`, `Sync ${mod.displayName} to room`)))) : null,
    h('td', { className: 'library-actions-cell', onClick: (event: React.MouseEvent) => event.stopPropagation() },
      h('span', { className: 'mod-row-menu' },
        h(Antd.Dropdown, { menu: modMenu(mod), trigger: ['click'], classNames: { root: 'library-row-dropdown' } }, h(Antd.Button, { size: 'small', type: 'text', icon: icon('MoreOutlined'), 'aria-label': tr(`${mod.displayName} 操作`, `Actions for ${mod.displayName}`) })))));
  };
  const renderGroup = (group: GroupSummary, depth: number, rowIndex: number): ReactElement => {
    const descendants = new Set<string>([group.groupId]);
    for (let changed = true; changed;) {
      changed = false;
      for (const item of state.groups) if (item.parentGroupId && descendants.has(item.parentGroupId) && !descendants.has(item.groupId)) { descendants.add(item.groupId); changed = true; }
    }
    const destinations = [{ key: 'parent:', label: tr('顶层', 'Top level') }, ...state.groups.filter(item => !descendants.has(item.groupId))
      .map(item => ({ key: `parent:${item.groupId}`, label: item.name }))];
    const groupModIds = visibleItems.filter(mod => mod.groupId && descendants.has(mod.groupId)).map(mod => mod.profileModId);
    const visibleIds = groupModIds.filter(id => visibleIdSet.has(id));
    const menu = {
      items: [
        { key: 'add-url', label: tr('导入 / 添加模组到此分组', 'Import or add mods to this group'), icon: icon('PlusOutlined'), disabled: !writable },
        { key: 'add-root', label: tr('新建顶层分组', 'New top-level group'), icon: icon('FolderAddOutlined'), disabled: !writable },
        { key: 'add', label: tr('添加子分组', 'Add subgroup'), icon: icon('FolderAddOutlined'), disabled: !writable },
        { type: 'divider' as const },
        { key: 'enable-group', label: tr(`全部启用本组（${groupModIds.length}）`, `Enable all in group (${groupModIds.length})`), icon: icon('PlayCircleOutlined'), disabled: !writable || !groupModIds.length },
        { key: 'disable-group', label: tr(`全部禁用本组（${groupModIds.length}）`, `Disable all in group (${groupModIds.length})`), icon: icon('PauseCircleOutlined'), disabled: !writable || !groupModIds.length },
        { key: 'select-group', label: tr(`选中本组可见模组（${visibleIds.length}）`, `Select visible mods in group (${visibleIds.length})`), icon: icon('CheckSquareOutlined'), disabled: !visibleIds.length },
        { type: 'divider' as const },
        { key: 'rename', label: tr('重命名分组', 'Rename group'), icon: icon('EditOutlined'), disabled: !writable },
        { key: 'move', label: tr('移动到', 'Move to'), icon: icon('DragOutlined'), children: destinations, disabled: !writable },
        { key: 'up', label: tr('上移', 'Move up'), icon: icon('ArrowUpOutlined'), disabled: !writable },
        { key: 'down', label: tr('下移', 'Move down'), icon: icon('ArrowDownOutlined'), disabled: !writable },
        { key: 'remove', label: tr('删除分组', 'Delete group'), icon: icon('DeleteOutlined'), danger: true, disabled: !writable },
      ],
      onClick: ({ key }: { key: string }) => {
        if (key === 'add-url') openImportModal('local', group.groupId);
        else if (key === 'add-root') ask(tr('新建分组', 'New group'), '', value => actions.createGroup(value));
        else if (key === 'add') ask(tr('添加子分组', 'Add subgroup'), '', value => actions.createGroup(value, group.groupId));
        else if (key === 'enable-group') actions.run(() => actions.setBatchEnabled(groupModIds, true), tr('启用分组模组', 'Enable mods in group'));
        else if (key === 'disable-group') actions.run(() => actions.setBatchEnabled(groupModIds, false), tr('禁用分组模组', 'Disable mods in group'));
        else if (key === 'select-group') setSelected(current => [...new Set([...current, ...visibleIds])]);
        else if (key === 'rename') ask(tr('重命名分组', 'Rename group'), group.name, value => actions.renameGroup(group, value));
        else if (key === 'remove') confirm(tr('删除分组', 'Delete group'), tr(`删除分组“${group.name}”？其中的模组将保留并变为未分组。包含子分组的分组无法删除。`, `Delete “${group.name}”? Its mods will be kept and become ungrouped. Groups containing subgroups cannot be deleted.`), () => actions.deleteGroup(group), tr('删除分组', 'Delete group'));
        else if (key.startsWith('parent:')) actions.run(() => actions.moveGroup(group, key.slice(7) || undefined, 0), tr('移动分组', 'Move group'));
        else if (key === 'up' || key === 'down') {
          const siblings = state.groups.filter(item => item.parentGroupId === group.parentGroupId).sort((a, b) => a.sortOrder - b.sortOrder);
          const position = siblings.findIndex(item => item.groupId === group.groupId) + (key === 'up' ? -1 : 1);
          if (position >= 0 && position < siblings.length) actions.run(() => actions.moveGroup(group, group.parentGroupId, position), tr('移动分组', 'Move group'));
        }
      },
    };
    const open = expanded.includes(group.groupId);
    const groupMods = visibleItems.filter(mod => mod.groupId && descendants.has(mod.groupId));
    const groupEnabledCount = groupMods.filter(mod => mod.enabled).length;
    return h('tr', {
      key: `group:${group.groupId}`,
      'aria-rowindex': rowIndex,
      className: `library-group-row${open ? ' is-open' : ''}${draggingKey === `group:${group.groupId}` ? ' library-row-dragging' : ''}`,
      'data-group-id': group.groupId,
      'data-drop-side': dropTarget?.key === `group:${group.groupId}` ? dropTarget.side : undefined,
      title: tr('右键打开分组菜单；按住拖动调整顺序；Shift 拖动分组移入目标分组', 'Right-click for group actions. Drag to reorder, or Shift-drag to nest a group.'),
      onContextMenu: (event: React.MouseEvent) => openContextMenu(event, menu),
      onPointerDown: (event: React.PointerEvent) => beginPointerDrag(event, `group:${group.groupId}`, group.name, false),
    }, h('td', { colSpan: modColumns.length },
      h('div', { className: 'library-group-heading', style: { paddingLeft: depth * 20 } },
        writable && !state.query.trim()
          ? h('span', {
            className: 'library-drag-handle',
            title: tr('按住拖动排序分组（Shift 拖入可嵌套）', 'Drag to reorder this group. Shift-drag to nest it.'),
            onPointerDown: (event: React.PointerEvent) => beginPointerDrag(event, `group:${group.groupId}`, group.name, true),
          }, icon('HolderOutlined'))
          : null,
        h('button', { type: 'button', className: 'library-group-toggle', 'aria-expanded': open, onClick: () => {
          if (Date.now() < suppressClickUntil.current) return;
          const intent = { expanded: !open, save: writable };
          setExpansion(current => ({ ...current, intents: new Map(current.intents).set(group.groupId, intent) }));
          if (intent.save) actions.run(async () => {
            try { await actions.expandGroup(group, intent.expanded); }
            finally {
              setExpansion(current => {
                if (current.intents.get(group.groupId) !== intent) return current;
                const intents = new Map(current.intents);
                intents.delete(group.groupId);
                return { ...current, intents };
              });
            }
          }, tr('保存分组展开状态', 'Save group expansion'));
        } },
        h('span', { className: `library-chevron${open ? ' is-open' : ''}`, 'aria-hidden': true }, icon('RightOutlined')),
        h('span', { className: 'library-group-icon-badge', 'aria-hidden': true }, icon(open ? 'FolderOpenOutlined' : 'FolderOutlined')),
        h('span', { className: 'library-group-name' }, group.name)),
        h('span', { className: 'mod-group-count' }, groupModIds.length),
        h('span', { className: 'library-group-spacer' }),
        h('span', { className: `library-group-summary${groupModIds.length === 0 ? ' is-empty' : ''}` },
          groupModIds.length === 0 ? tr('空分组', 'Empty group') : tr(`${groupEnabledCount} / ${groupModIds.length} 已启用`, `${groupEnabledCount} / ${groupModIds.length} enabled`)),
        h('span', { className: 'mod-row-menu', onClick: (event: React.MouseEvent) => event.stopPropagation() }, h(Antd.Dropdown, { menu, trigger: ['click'] },
          h(Antd.Button, { type: 'text', size: 'small', icon: icon('MoreOutlined'), 'aria-label': tr(`${group.name} 分组操作`, `Group actions for ${group.name}`) }))))));
  };
  const renderRow = (row: LibraryRow, rowIndex: number): ReactElement => {
    if (row.kind === 'mod') return renderMod(row.mod, row.order, row.depth, rowIndex);
    if (row.kind === 'group') return renderGroup(row.group, row.depth, rowIndex);
    if (row.kind === 'divider') {
      return h('tr', { key: row.key, className: 'library-ungrouped-divider', 'aria-rowindex': rowIndex },
        h('td', { colSpan: modColumns.length },
          h('div', { className: 'library-ungrouped-inner' },
            h('span', { className: 'library-ungrouped-pill' }, icon('AppstoreOutlined'), tr(`未分组模组 · ${row.count}`, `Ungrouped mods · ${row.count}`)),
            h('span', { className: 'library-ungrouped-line', 'aria-hidden': true }))));
    }
    const { source, mods, count, collapsed } = row;
    const enabledInSource = mods.filter(mod => mod.enabled).length;
    const menu = sourceGroupMenu(source, mods);
    return h('tr', {
      key: row.key,
      'aria-rowindex': rowIndex,
      className: `library-group-row${!collapsed ? ' is-open' : ''}`,
      title: tr('右键打开来源分组操作菜单', 'Right-click for source group actions'),
      onContextMenu: (event: React.MouseEvent) => openContextMenu(event, menu),
    }, h('td', { colSpan: modColumns.length },
      h('div', { className: 'library-group-heading' },
        h('button', { type: 'button', className: 'library-group-toggle', 'aria-expanded': !collapsed,
          onClick: () => setCollapsedSources(current => collapsed ? current.filter(id => id !== source) : [...current, source]) },
        h('span', { className: `library-chevron${!collapsed ? ' is-open' : ''}`, 'aria-hidden': true }, icon('RightOutlined')),
        h('span', { className: `library-source-dot library-source-${sourceOrder.includes(source) ? source : 'other'}` }),
        h('span', { className: 'library-group-name' }, sourceDisplayNames[source] ?? source)),
        h('span', { className: 'mod-group-count' }, mods.length === count ? count : `${mods.length} / ${count}`),
        h('span', { className: 'library-group-spacer' }),
        h('span', { className: 'library-group-summary' }, tr(`${enabledInSource} / ${mods.length} 已启用`, `${enabledInSource} / ${mods.length} enabled`)),
        h('span', { className: 'mod-row-menu', onClick: (event: React.MouseEvent) => event.stopPropagation() },
          h(Antd.Dropdown, { menu, trigger: ['click'] },
            h(Antd.Button, { type: 'text', size: 'small', icon: icon('MoreOutlined'), 'aria-label': tr(`${sourceDisplayNames[source] ?? source} 分组操作`, `Group actions for ${sourceDisplayNames[source] ?? source}`) }))))));
  };
  const batchBar = selectedIds.length ? h('th', { colSpan: modColumns.length - 1 },
    h('div', { className: 'library-batch-bar', role: 'toolbar', 'aria-label': tr('批量操作栏', 'Bulk actions') },
      h('strong', { role: 'status' }, tr(`已选 ${selectedIds.length}`, `${selectedIds.length} selected`)),
      h(Antd.Button, { type: 'text', size: 'small', disabled: !writable, onClick: () => actions.run(() => actions.setBatchEnabled(selectedIds, true), tr('启用所选模组', 'Enable selected mods'), selectedMods.length === 1 ? selectedMods[0] : undefined) }, tr('启用', 'Enable')),
      h(Antd.Button, { type: 'text', size: 'small', disabled: !writable, onClick: () => actions.run(() => actions.setBatchEnabled(selectedIds, false), tr('禁用所选模组', 'Disable selected mods'), selectedMods.length === 1 ? selectedMods[0] : undefined) }, tr('禁用', 'Disable')),
      h(Antd.Dropdown, { trigger: ['click'], disabled: !writable, menu: {
        items: groupChoices, onClick: ({ key }) => moveSelectedToGroup(selectedIds, key.slice(5) || undefined),
      } }, h(Antd.Button, { type: 'text', size: 'small', disabled: !writable }, tr('移到分组', 'Move to group'), icon('DownOutlined'))),
      h(Antd.Dropdown, { trigger: ['click'], menu: {
        items: [
          { key: 'update', label: tr('更新所选', 'Update selected'), disabled: !writable || !selectedMods.some(m => m.mod.sourceId !== 'local') },
          { key: 'copy', label: tr('复制链接', 'Copy links'), disabled: !selectedMods.some(mod => Boolean(modSourceUrl(mod))) },
          { key: 'invert', label: tr('反选', 'Invert selection') },
        ],
        onClick: ({ key }) => {
          if (key === 'update') actions.run(() => actions.updateMods(selectedMods.filter(m => m.mod.sourceId !== 'local').map(m => m.profileModId)), tr('更新所选模组', 'Update selected mods'), selectedMods.length === 1 ? selectedMods[0] : undefined);
          else if (key === 'copy') actions.run(() => actions.copyModLinks(selectedMods), tr('复制模组链接', 'Copy mod links'), selectedMods.length === 1 ? selectedMods[0] : undefined);
          else if (key === 'invert') setSelected(visibleOrderIds.filter(id => !selectedIdSet.has(id)));
        },
      } }, h(Antd.Button, { type: 'text', size: 'small' }, tr('更多', 'More'), icon('DownOutlined'))),
      h(Antd.Button, { size: 'small', type: 'text', danger: true, disabled: !writable, onClick: removeSelected }, tr('移除', 'Remove')),
      h(Antd.Button, { size: 'small', type: 'text', icon: icon('CloseOutlined'), onClick: () => setSelected([]) }, tr('取消选择', 'Clear selection')))) : null;
  const formatByteSize = (bytes?: number): string => {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${BYTE_FORMATS[0].format(bytes)} B`;
    if (bytes < 1024 * 1024) return `${BYTE_FORMATS[1].format(bytes / 1024)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${BYTE_FORMATS[1].format(bytes / (1024 * 1024))} MB`;
    return `${BYTE_FORMATS[2].format(bytes / (1024 * 1024 * 1024))} GB`;
  };
  const renderTaskTime = (timestamp: number): ReactElement | null => {
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return null;
    const text = TASK_TIME_FORMAT.format(date);
    return h('time', { className: 'library-task-time', dateTime: date.toISOString(), title: tr(`创建于 ${text}`, `Created ${text}`) }, TASK_DATE.format(date));
  };
  const commandLabels: Record<string, string> = {
    'mods.importLocal': tr('导入本地模组', 'Import local mods'),
    'mods.add': tr('添加在线模组', 'Add online mods'),
    'library.download.apply': tr('下载模组', 'Download mods'),
    'mods.updateBatch': tr('批量更新模组', 'Update mods'),
    'mods.setVersion': tr('切换模组版本', 'Change mod version'),
    'mods.refreshVersions': tr('刷新远端版本', 'Refresh online versions'),
    'install.plan': tr('准备安装包', 'Prepare mod package'),
    'mods.pack': tr('打包模组', 'Package mods'),
    'install.apply': tr('安装模组', 'Install mods'),
    'install.uninstall': tr('卸载模组', 'Uninstall mods'),
  };
  const describeJobState = (jobState: string): { label: string; iconName: keyof typeof Icons; tone: string } => {
    switch (jobState) {
      case 'queued': return { label: tr('排队中', 'Queued'), iconName: 'ClockCircleOutlined', tone: 'muted' };
      case 'preparing': return { label: tr('准备中', 'Preparing'), iconName: 'LoadingOutlined', tone: 'active' };
      case 'awaiting-approval': return { label: tr('等待确认', 'Awaiting confirmation'), iconName: 'PauseCircleOutlined', tone: 'warning' };
      case 'running': return { label: tr('进行中', 'Running'), iconName: 'LoadingOutlined', tone: 'active' };
      case 'committing': return { label: tr('正在写入', 'Saving'), iconName: 'LoadingOutlined', tone: 'active' };
      case 'succeeded': return { label: tr('已完成', 'Completed'), iconName: 'CheckCircleOutlined', tone: 'success' };
      case 'cancelling': return { label: tr('正在取消', 'Canceling'), iconName: 'LoadingOutlined', tone: 'muted' };
      case 'cancelled': return { label: tr('已取消', 'Canceled'), iconName: 'MinusCircleOutlined', tone: 'muted' };
      case 'failed': return { label: tr('失败', 'Failed'), iconName: 'CloseCircleOutlined', tone: 'error' };
      case 'recovery-required': return { label: tr('需要恢复', 'Recovery required'), iconName: 'ExclamationCircleOutlined', tone: 'warning' };
      default: return { label: tr('处理中', 'Processing'), iconName: 'ClockCircleOutlined', tone: 'muted' };
    }
  };
  const taskHead = (st: ReturnType<typeof describeJobState>, title: string, error: UiErrorPresentation | undefined, profile: string, createdAt: number, controls: ReactNode) =>
    h('div', { className: 'library-task-head' },
      h('span', { className: 'library-task-icon', role: 'img', 'aria-label': st.label, title: st.label }, icon(st.iconName)),
      h('div', { className: 'library-task-title' }, error?.title ?? title,
        !error ? h('span', { className: 'library-task-state' }, st.label) : null),
      h('div', { className: 'library-task-sub' },
        h('span', { className: 'library-task-profile', title: tr(`目标配置：${profile}`, `Target profile: ${profile}`) }, profile),
        renderTaskTime(createdAt)),
      controls);
  const profileLabelOf = (profileId: string): string => {
    const matched = state.profiles.find(item => item.profileId === profileId);
    return matched ? matched.displayName : tr('其他配置', 'Other profile');
  };
  const renderDownloadProgress = (operation: DownloadOverlay): ReactElement => {
    const percent = operation.totalUnits ? Math.min(100, Math.floor(operation.completedUnits / operation.totalUnits * 100)) : 0;
    return h(React.Fragment, null,
      h(Antd.Progress, { size: 'small', percent, status: operation.state === 'failed' ? 'exception' : undefined }),
      operation.items.length ? h('div', { className: 'library-operation-items' },
        ...operation.items.map(item => {
          const downloaded = formatByteSize(item.downloadedBytes);
          const total = formatByteSize(item.totalBytes);
          const sizeHint = downloaded && total ? `${downloaded} / ${total}` : downloaded;
          return h('div', { key: item.profileModId, className: 'library-operation-item' },
            h('span', { className: 'library-operation-item-name' }, itemsById.get(item.profileModId)?.displayName ?? tr('模组文件', 'Mod file')),
            h('span', { className: 'library-operation-item-meta' },
              downloadPhaseLabel(item.transferState ?? operation.state),
              sizeHint ? ` · ${sizeHint}` : '',
              item.resolvedVersion ? ` · ${item.resolvedVersion}` : ''));
        })) : null);
  };
  const locateButton = (identity: UiErrorPresentation['failedMod'], profileId: string): ReactElement | null => {
    if (!identity || !profileId || profileId !== state.profileId || state.mods?.profileId !== profileId) return null;
    const matches = !identity.profileModId && identity.modId && !state.query.trim() ? items.filter(mod => mod.modId === identity.modId) : [];
    const mod = identity.profileModId ? itemsById.get(identity.profileModId) : matches.length === 1 ? matches[0] : undefined;
    if ((!mod && !identity.profileModId) || (mod && identity.modId && identity.modId !== mod.modId)) return null;
    return h(Antd.Button, { size: 'small', onClick: () => {
      const current = getSnapshot();
      if (current.profileId !== profileId || current.gameId !== state.gameId || current.generation !== state.generation) return;
      setTasksOpen(false);
      setImportModalOpen(false);
      setSelected([]);
      actions.run(() => actions.locateMod(identity, profileId), tr('定位模组', 'Locate mod'), mod);
    } }, tr('定位模组', 'Locate mod'));
  };
  const taskAlert = (error: UiErrorPresentation, profileId: string, target: UiErrorPresentation['failedMod'], details: ReactNode) => {
    const identity = error.failedMod?.profileModId || error.failedMod?.modId ? error.failedMod : target;
    const locate = locateButton(identity, profileId);
    const hideAction = (error.action === 'downloads' && page === 'downloads')
      || (error.action === 'home' && (page === 'mods' || !!locate))
      || (error.action === 'local' && (profileId !== state.profileId || !writable || !importSupported));
    return h('div', { className: 'library-task-failure' },
      h('p', { role: 'alert' }, error.description,
        error.impact ? h('span', { className: 'library-task-impact' }, error.impact) : null),
      h('div', { className: 'library-task-solutions' },
        hideAction ? null : h(UiErrorAction, { error }),
        locate ?? (hideAction || (!error.action && !error.gameDirectoryHref)
          ? h(Antd.Button, { size: 'small', onClick: () => navigateUi('diagnostics') }, tr('诊断与恢复', 'Diagnostics & recovery')) : null),
        details));
  };
  const renderTask = (task: LibraryTask, createdAtMs: number, operation?: DownloadOverlay): ReactElement => {
    const command = commandLabels[task.job.command] ?? tr('后台任务', 'Background task');
    const isTerminal = terminalStates.includes(task.job.state);
    const keepRecord = mustKeepLibraryTask(task.job);
    const overlayItem = operation?.items.length === 1 ? operation.items[0] : undefined;
    const loaded = task.profileId === state.profileId && state.mods?.profileId === task.profileId
      ? itemsById.get(task.targetMod?.profileModId ?? overlayItem?.profileModId ?? '') : undefined;
    const target = loaded && (task.targetMod?.modId ? task.targetMod.modId === loaded.modId
      : overlayItem?.incarnationId === loaded.incarnationId) ? loaded : task.targetMod;
    const errorInfo = libraryTaskError(task.job, command, target?.displayName, task.downloadErrorCode);
    const st = describeJobState(errorInfo?.kind === 'recovery-required' ? 'recovery-required' : task.downloadErrorCode ? 'failed' : task.job.state);
    const title = target?.displayName ? `${command} · ${target.displayName}` : command;
    const isDownload = task.job.command === 'library.download.apply';
    const authorizationUrl = isDownload && task.action?.kind === 'browser-download' && task.action.state === 'pending'
      && typeof task.action.target.authorizationUrl === 'string' ? task.action.target.authorizationUrl : undefined;
    const nexus = pendingNexusDownload(task);
    const openNexusDownload = actions.openNexusDownload;
    const riskApproval = pendingDownloadRisk(task);
    const riskMod = riskApproval && task.profileId === state.profileId ? items.find(mod => mod.profileModId === riskApproval.target.profileModId) : undefined;
    const riskFile = riskApproval && [riskMod?.displayName ?? target?.displayName, riskApproval.target.displayVersion, riskApproval.target.filename]
      .filter(value => typeof value === 'string' && value.trim()).join(' · ');
    const profileDisplay = profileLabelOf(task.profileId);
    const progress = !isTerminal && !riskApproval && !authorizationUrl ? task.progress : undefined;
    const progressDetail = progress ? formatInstallProgressDetail(progress) : '';
    const techLines = [
      tr('任务命令：', 'Command: ') + (safeDiagnosticText(task.job.command) ?? '—'),
      tr('任务编号：', 'Task ID: ') + (safeDiagnosticText(task.job.jobId) ?? '—'),
      tr('目标配置：', 'Target profile: ') + (safeDiagnosticText(task.profileId) ?? '—'),
      tr('状态：', 'State: ') + (safeDiagnosticText(task.job.state) ?? '—'),
      ...(errorInfo?.diagnostics ?? []),
    ];
    const dismiss = !keepRecord && (isTerminal || task.job.state === 'cancelling')
      ? h(Antd.Button, { size: 'small', type: 'text', icon: icon('CloseOutlined'), className: 'library-task-dismiss',
        'aria-label': tr('移除记录', 'Dismiss'), title: tr('移除这条记录，不删除文件', 'Dismiss this record without deleting files'),
        onClick: () => actions.dismissTask(task.job.jobId) }) : null;
    return h('article', { className: `library-task-card library-task-card--${st.tone}`, key: task.job.jobId },
      taskHead(st, title, errorInfo, profileDisplay, createdAtMs,
        h('div', { className: 'library-task-actions' },
          !isTerminal
            ? h(Antd.Button, { size: 'small', onClick: () => actions.run(() => actions.cancelTask(task), isDownload ? tr('取消下载', 'Cancel download') : tr('取消任务', 'Cancel task')) },
                task.job.state === 'cancelling' ? tr('强制结束', 'Force stop') : isDownload ? tr('取消下载', 'Cancel download') : tr('取消任务', 'Cancel task'))
            : task.job.command === 'mods.importLocal' && task.job.state === 'failed' && task.profileId === state.profileId
                && !keepRecord && writable && importSupported
                ? h(Antd.Button, { size: 'small', type: 'primary', ghost: true, icon: icon('FileAddOutlined'),
                  onClick: () => {
                    const current = getSnapshot();
                    if (current.profileId !== task.profileId || current.generation !== state.generation || current.pending
                      || !current.content?.writable || current.content.busyOperationId || current.content.recoveryRequired
                      || current.deployments.has(current.gameId)) return;
                    setTasksOpen(false);
                    openImportModal('local');
                  } }, tr('重新导入', 'Import again'))
                : null,
          dismiss)),
      progress ? h('div', { className: 'library-task-sub', role: 'status' },
        progress.label, progressDetail ? ` · ${progressDetail}` : '') : null,
      operation ? renderDownloadProgress(operation) : null,
      riskApproval ? h('div', { className: 'library-task-alert' },
        h('div', { className: 'library-task-alert-title' }, icon('WarningOutlined'), tr('mod.io 检测到文件可能有风险', 'mod.io flagged this file as potentially harmful')),
        riskFile ? h('p', { className: 'library-task-alert-desc' }, riskFile) : null,
        h('p', { className: 'library-task-alert-desc' },
          tr('下载已暂停。仅在信任发布者并了解风险时继续。', 'Download paused. Continue only if you trust the publisher and understand the risk.')),
        h(Antd.Button, { size: 'small', style: { marginTop: 6 }, onClick: () => actions.run(() => actions.approveDownloadRisk(task), tr('确认下载风险', 'Confirm download risk'), riskMod) },
          tr('了解风险，继续下载', 'I understand the risk — continue download'))) : null,
      nexus ? h('div', { className: 'library-input-selection' },
        h('div', { className: 'library-selection-title' }, openNexusDownload
          ? tr('在内置窗口登录 Nexus Mods，点击 Slow Download 后将自动继续下载。', 'Sign in to Nexus Mods in the built-in window and click Slow Download to resume automatically.')
          : tr('请在 MintCat 桌面版中完成 Nexus Mods 下载授权。', 'Use the MintCat desktop app to authorize this Nexus Mods download.')),
        openNexusDownload ? h(Antd.Button, { size: 'small', icon: icon('DownloadOutlined'),
          onClick: () => actions.run(() => openNexusDownload(nexus.actionId), tr('打开 Nexus Mods 下载窗口', 'Open Nexus Mods download window')) },
        tr('重新打开下载窗口', 'Reopen download window')) : null)
      : authorizationUrl ? h('div', { className: 'library-input-selection' },
        h('div', { className: 'library-selection-title' }, tr('此文件需要先在来源网站完成下载授权。', 'Authorize the download on the source website first.')),
        h(Antd.Button, { size: 'small', icon: icon('ExportOutlined'), onClick: () => actions.run(() => openExternalUrl(authorizationUrl), tr('打开下载授权页面', 'Open download authorization page')) }, tr('打开来源下载页面', 'Open source download page'))) : null,
      task.job.command === 'mods.importLocal' && task.action?.state === 'pending' && ['select-file', 'select-directory'].includes(task.action.kind)
        ? h('div', { className: 'library-input-selection' },
          h('div', { className: 'library-selection-title' },
            tr(`等待您选择要导入的本地${task.action.kind === 'select-file' ? '模组文件（.zip / .pak）' : '模组目录'}：`, `Choose a local ${task.action.kind === 'select-file' ? 'mod file (.zip / .pak)' : 'mod folder'} to import:`)),
          h(Antd.Space.Compact, { style: { width: '100%' } },
            h(Antd.Input, { placeholder: tr('点击右侧浏览，或粘贴本地绝对路径', 'Click Browse or paste an absolute path'), 'aria-label': tr('导入选择路径', 'Import path'), value: selectionPaths[task.job.jobId] ?? '',
              onChange: (event: React.ChangeEvent<HTMLInputElement>) => setSelectionPaths({ ...selectionPaths, [task.job.jobId]: event.target.value }) }),
            h(Antd.Button, { icon: icon('FolderOpenOutlined'), onClick: () => actions.run(async () => {
              const kind = task.action?.kind === 'select-directory' ? 'directory' : 'file';
              const picked = await pickLocalPath({ kind, title: kind === 'directory' ? tr('选择本地模组目录', 'Choose a local mod folder') : tr('选择本地模组文件', 'Choose a local mod file') });
              if (picked) setSelectionPaths(prev => ({ ...prev, [task.job.jobId]: picked }));
            }, tr('选择本地模组', 'Choose local mod')) }, tr('浏览…', 'Browse…'))),
          h(Antd.Space, null,
            h(Antd.Button, { size: 'small', type: 'primary', className: 'glass-primary-action', disabled: !selectionPaths[task.job.jobId]?.trim(),
              onClick: () => actions.run(() => actions.approveSelection(task, selectionPaths[task.job.jobId]), tr('确认导入本地模组', 'Confirm local import')) }, tr('确认导入', 'Confirm import')),
            h(Antd.Button, { size: 'small', onClick: () => actions.run(() => actions.rejectSelection(task), tr('取消导入', 'Cancel import')) }, tr('取消选择', 'Cancel selection')))) : null,
      errorInfo ? taskAlert(errorInfo, task.profileId, target,
        h(UiErrorDetails, { error: { ...errorInfo, diagnostics: techLines } },
          h(TaskDiagnosticExport, { incident: {
            command: task.job.command, jobId: task.job.jobId, profileId: task.profileId,
            state: task.job.state, createdAtMs: createdAtMs > 0 ? createdAtMs : undefined,
            reason: typeof task.job.error?.details?.reason === 'string' ? task.job.error.details.reason : undefined,
            diagnostics: errorInfo.diagnostics,
          } }))) : h('details', { className: 'library-task-details mc-error-details' },
        h('summary', { className: 'mc-error-summary' }, tr('技术详情', 'Technical details')),
        h('pre', null, techLines.join('\n'))));
  };
  const renderUntrackedOperation = (operation: DownloadOverlay): ReactElement => {
    const st = describeJobState(operation.state);
    const item = operation.items.length === 1 ? operation.items[0] : undefined;
    const mod = item && itemsById.get(item.profileModId);
    const target = mod && item?.incarnationId === mod.incarnationId ? mod : undefined;
    const error = libraryTaskError(operation, tr('下载模组', 'Download mod'), target?.displayName);
    return h('article', { key: `operation:${operation.operationId}`, className: `library-task-card library-task-card--${st.tone}` },
      taskHead(st, downloadPhaseLabel(operation.phase, operation.state), error, profileLabelOf(state.profileId), operation.createdAtMs,
        operation.jobId && !terminalStates.includes(operation.state)
          ? h(Antd.Button, { size: 'small', onClick: () => actions.run(() => actions.cancelDownload(operation), tr('取消下载', 'Cancel download'), target) }, tr('取消下载', 'Cancel download')) : null),
      h('div', { className: 'library-task-sub' },
        tr(`进度：${operation.completedUnits} / ${operation.totalUnits} 个模组`, `Progress: ${operation.completedUnits} / ${operation.totalUnits} ${operation.totalUnits === 1 ? 'mod' : 'mods'}`)),
      error ? taskAlert(error, state.profileId, target, h(UiErrorDetails, { error })) : null,
      renderDownloadProgress(operation));
  };
  const operations = state.content?.operations ?? [];
  const operationByJobId = new Map<string, DownloadOverlay>();
  for (const operation of operations) if (operation.jobId) operationByJobId.set(operation.jobId, operation);
  const taskIds = new Set(state.tasks.map(task => task.job.jobId));
  const untrackedOperations = operations.filter(operation => !operation.jobId || !taskIds.has(operation.jobId));
  const hasTerminalTasks = state.tasks.some(task => terminalStates.includes(task.job.state) && !mustKeepLibraryTask(task.job));
  const taskRows = [
    ...state.tasks.map(task => ({ createdAtMs: parseTaskTime(task.job.createdAt), task,
      group: task.downloadErrorCode || mustKeepLibraryTask(task.job) ? 'attention' as const : taskGroup(task.job.state) })),
    ...untrackedOperations.map(operation => ({ createdAtMs: operation.createdAtMs, operation, group: taskGroup(operation.state) })),
  ].sort((a, b) => b.createdAtMs - a.createdAtMs);
  const hasTasks = taskRows.length > 0;
  const counts = { all: taskRows.length, active: 0, attention: 0, done: 0, cancelled: 0 };
  for (const row of taskRows) counts[row.group]++;
  const filters: { value: TaskFilter; label: string }[] = [
    { value: 'all', label: tr('全部', 'All') },
    { value: 'active', label: tr('进行中', 'In progress') },
    { value: 'attention', label: tr('待处理', 'Needs attention') },
    { value: 'done', label: tr('已完成', 'Completed') },
    { value: 'cancelled', label: tr('已取消', 'Canceled') },
  ];
  const activeFilter = page === 'downloads' ? taskFilter : 'all';
  const taskContent = page === 'downloads' || tasksOpen ? h('div', { className: 'library-task-list', key: activeFilter },
    counts[activeFilter] === 0
      ? h('div', { className: 'library-tasks-empty' }, tr('没有符合条件的任务', 'No matching tasks'),
        h(Antd.Button, { type: 'link', onClick: () => setTaskFilter('all') }, tr('查看全部任务', 'View all tasks')))
      : taskRows.map(row => activeFilter !== 'all' && activeFilter !== row.group ? null :
        'task' in row ? renderTask(row.task, row.createdAtMs, operationByJobId.get(row.task.job.jobId)) : renderUntrackedOperation(row.operation))) : null;
  React.useEffect(() => {
    if (!hasTasks) { setTasksOpen(false); setTaskFilter('all'); }
  }, [hasTasks]);
  const hasPendingDownloadRisk = state.tasks.some(task => pendingDownloadRisk(task) !== undefined);
  const taskSummary = [
    counts.attention ? tr(`${counts.attention} 待处理`, `${counts.attention} need attention`) : '',
    counts.active ? tr(`${counts.active} 进行中`, `${counts.active} active`) : '',
  ].filter(Boolean).join(' · ') || tr(`任务 ${taskRows.length}`, `Tasks ${taskRows.length}`);
  const clearTasks = hasTerminalTasks ? h(Antd.Button, {
    size: 'small', type: 'text', icon: icon('ClearOutlined'), onClick: actions.clearCompletedTasks,
    title: tr('清除已完成、已取消和失败的记录，不删除文件。待恢复的任务会保留。', 'Clear completed, canceled and failed records without deleting files. Keep tasks that need recovery.'),
  }, tr('清除已结束记录', 'Clear finished tasks')) : null;
  const toolbarSelect = {
    variant: 'borderless' as const,
    placement: 'bottomLeft' as const,
    popupMatchSelectWidth: false,
    classNames: { popup: { root: 'library-picker-menu' } },
    menuItemSelectedIcon: icon('CheckOutlined'),
  };
  const gameHost = document.getElementById('mc-game-switcher');
  const gameName = currentGame?.displayName || tr('选择游戏', 'Select game');
  const drg = currentGame?.gameId === 'game:drg';
  const gamePicker = h('div', { className: 'library-game-picker', title: gameName, role: 'group', 'aria-label': gameName },
    h(Antd.Select<string>, { ...toolbarSelect, className: 'library-picker library-game-select', 'aria-label': tr('游戏', 'Game'), value: state.gameId || undefined,
      prefix: h('span', { className: `library-game-emblem${drg ? ' library-game-emblem--drg' : ''}`, 'aria-hidden': true }, drg ? null : icon('AppstoreOutlined')),
      options: state.games.map(game => ({ value: game.gameId, label: game.displayName })),
      onChange: (id: string) => actions.run(() => actions.selectGame(id), tr('切换游戏', 'Switch game')), placeholder: tr('选择游戏', 'Select game') }));
  const toolbarNode = h('div', { className: 'library-toolbar', role: 'group', 'aria-label': tr('配置操作', 'Profile controls') },
    h('div', { className: 'library-profile-switcher' },
      h(Antd.Select<string>, { ...toolbarSelect, className: 'library-picker library-profile-select', 'aria-label': tr('配置', 'Profile'), value: state.profileId || undefined,
        prefix: h('span', { className: 'library-profile-label', 'aria-hidden': true }, tr('配置', 'Profile')),
        options: state.profiles.map(item => ({ value: item.profileId, label: item.displayName })), onChange: (id: string) => actions.run(() => actions.selectProfile(id), tr('切换配置', 'Switch profile')), placeholder: tr('选择配置', 'Select profile') }),
      h(Antd.Button, { type: 'text', className: 'library-profile-edit', icon: icon('EditOutlined'),
        title: tr('管理配置', 'Manage profiles'), 'aria-label': tr('管理配置', 'Manage profiles'), disabled: !state.gameId, onClick: () => setProfilesOpen(true) })));
  const pageActionsNode = h('div', { className: 'library-toolbar-actions' },
    modioSupported ? h(Antd.Button, { type: 'text', icon: icon('SyncOutlined'), disabled: !state.profileId,
      title: tr('从 mod.io 读取订阅列表，勾选后才会添加。', 'Load mod.io subscriptions. Only selected mods will be added.'),
      onClick: () => openImportModal('subscribed') }, tr('同步订阅', 'Sync subscriptions')) : null,
    h(Antd.Button, { icon: icon('PlusOutlined'), className: 'library-add-button', 'aria-label': tr('导入 / 添加模组', 'Import or add mods'),
      disabled: !state.profileId || !writable, onClick: () => openImportModal(importSupported ? 'local' : 'url') }, tr('添加模组', 'Add mods')),
    installJobId && progress && progress.kind !== 'uninstall' ? h(Antd.Button, {
      disabled: progress.cancelRequested,
      title: tr('若已经开始替换文件，会先安全完成写入。', 'If file replacement has begun, the current write finishes safely.'),
      onClick: () => actions.run(() => actions.cancelInstall(installJobId), tr('取消安装', 'Cancel installation')),
    }, progress.cancelRequested ? tr('已请求取消', 'Cancellation requested') : tr('取消安装', 'Cancel installation')) : null,
    h(Antd.Button, {
      type: 'primary',
      className: 'library-install-button',
      'aria-live': 'polite', 'aria-atomic': true,
      title: activeDeployment && !progress ? tr('此游戏的另一配置正在处理模组', 'Another profile for this game is deploying mods')
        : manualStoreLaunch ? drgMicrosoftStoreManualLaunch() : undefined,
      'aria-label': manualStoreLaunch ? drgMicrosoftStoreManualLaunch() : undefined,
      icon: progress
        ? h(Icons.LoadingOutlined, { spin: true })
        : isLaunching
          ? icon('RocketOutlined')
          : icon(isApplied ? 'CaretRightOutlined' : 'DeploymentUnitOutlined'),
      disabled: !!activeDeployment || isLaunching || (isApplied ? !canLaunch || state.pending
        : !needsApply || !writable || !state.variantId || pendingInstallRecovery || unconfirmedInstall),
      onClick: () => actions.run(isApplied ? actions.launchGame : actions.quickInstall, isApplied ? tr('启动游戏', 'Launch game') : tr('安装模组', 'Install mods')),
    }, progress
      ? `${progress.label}${progress.percent === undefined ? '' : ` ${progress.percent}%`}`
      : isLaunching
        ? tr('正在启动…', 'Launching…')
        : isApplied
          ? manualStoreLaunch ? tr('请从 Xbox 应用启动', 'Launch from Xbox app') : tr('启动游戏', 'Launch game')
          : tr('一键安装', 'Install mods')));
  const showMessage = Boolean(state.message && (typeof state.message !== 'string' || (state.games.length && (page !== 'mods' || state.profileId))));
  const statusPills: Array<{ value: ModStatusFilter; label: string; count: number }> = [
    { value: 'all', label: tr('全部', 'All'), count: items.length },
    { value: 'enabled', label: tr('已启用', 'Enabled'), count: enabledModCount },
    { value: 'disabled', label: tr('已禁用', 'Disabled'), count: items.length - enabledModCount },
    { value: 'pending', label: tr('待处理', 'Pending'), count: pendingIds.size },
  ];
  const statusHost = document.getElementById('mc-profile-status');
  const taskStatusNode = page === 'mods' && hasTasks ? h(Antd.Popover, {
    trigger: 'click', placement: 'topLeft', open: tasksOpen, onOpenChange: setTasksOpen, destroyOnHidden: true,
    content: h('section', { id: tasksId, className: 'library-task-popup', 'data-module': 'mintcat.library',
      'aria-label': tr('模组任务', 'Mod tasks'), onKeyDown: closeTasksOnEscape },
      h('div', { className: 'library-task-popup-header' },
        h(Antd.Button, { size: 'small', type: 'link', onClick: () => navigateUi('downloads') }, tr('打开任务中心', 'Open Task Center')),
        clearTasks),
      taskContent),
  }, h('button', { type: 'button', ref: tasksButton, className: 'library-task-status-button',
    'aria-expanded': tasksOpen, 'aria-controls': tasksOpen ? tasksId : undefined, onKeyDown: closeTasksOnEscape },
    icon('ProfileOutlined'), taskSummary)) : null;
  const activeTransfer = progress?.messageKey === 'download.transferring' && progress.profileModId
    ? operationByJobId.get(progress.jobId ?? '')?.items.find(item => item.profileModId === progress.profileModId && item.transferState === 'downloading')
    : undefined;
  const transferred = formatByteSize(activeTransfer?.downloadedBytes);
  const transferTotal = formatByteSize(activeTransfer?.totalBytes);
  const deployDetail = progress && [formatInstallProgressDetail(progress),
    transferred && transferTotal ? `${transferred} / ${transferTotal}` : transferred].filter(Boolean).join(' · ');
  const missingMod = items.find(mod => mod.enabled && mod.mod.sourceId === 'local' && mod.localMissing);
  const deployed = state.receipts?.deployedProfile;
  const reason = needsApply && deployed?.profileId === state.profileId && deployed?.variantId === state.variantId
    ? deployed?.reinstallReason : undefined;
  const profileStatus = state.loading ? tr('正在加载', 'Loading') : state.pending ? tr('正在保存', 'Saving')
    : state.checkingUpdates ? tr('正在检查更新', 'Checking for updates') : state.checkingConflicts ? tr('正在检测冲突', 'Checking for conflicts')
    : state.content?.recoveryRequired ? tr('配置需要恢复', 'Profile needs recovery')
    : missingInstallation ? tr('未关联游戏目录', 'No game folder linked')
    : activeDeployment ? tr('另一配置正在安装或卸载', 'Deploying another profile')
    : state.content?.busyOperationId ? tr('下载任务正在修改配置', 'Download in progress')
    : reason ? formatReinstallReason(reason)
    : needsApply ? tr('有尚未安装的更改', 'Changes not installed') : isApplied ? tr('已安装', 'Installed')
    : !state.profileId ? tr('等待选择配置', 'Select a profile') : tr('安装状态未知', 'Unknown installation status');
  const statusNode = h('span', { className: 'library-profile-status' },
    progress || deployFeedback ? h('span', { className: 'library-deploy-hud', role: 'status',
      'data-state': progress ? (progress.kind === 'uninstall' ? 'uninstalling' : 'installing') : deployFeedback?.kind,
      title: deployDetail || deployFeedback?.subtitle || progress?.label,
    }, deployDetail || deployFeedback?.title || progress?.label)
    : missingMod ? h('button', { type: 'button', className: 'library-file-missing', onClick: () => setDetailId(missingMod.profileModId) },
      tr(`文件缺失：${missingMod.displayName}`, `Missing file: ${missingMod.displayName}`))
    : h('span', { role: 'status', className: needsApply ? 'library-unsaved-badge' : undefined, title: profileStatus }, profileStatus),
    taskStatusNode,
    state.mods ? h('span', { className: 'count-label' }, searching ? tr('搜索结果 · ', 'Results · ') : '',
      tr(`${enabledModCount} / ${items.length} 已启用`, `${enabledModCount} / ${items.length} enabled`)) : null);
  const listTools = state.games.length ? h(React.Fragment, null,
    h('div', { className: 'library-view-bar' },
        h('div', { className: 'library-filter-pills', role: 'group', 'aria-label': tr('模组筛选', 'Mod filters') },
          ...statusPills.map(item =>
            h('button', { key: item.value, type: 'button', className: `library-filter-pill${facets.status === item.value ? ' library-filter-active' : ''}`,
              'data-empty': item.count === 0 || undefined,
              'aria-pressed': facets.status === item.value, onClick: () => setFacets(current => ({ ...current, status: item.value })) }, item.label, h('span', null, item.count)))),
        h('div', { className: 'library-search-tools' },
          h('label', { className: 'library-search' }, icon('SearchOutlined'),
            h('input', { ref: searchInput, type: 'search', 'aria-label': tr('搜索模组', 'Search mods'), placeholder: tr('搜索当前列表…', 'Search this list…'), value: state.query,
              onChange: (event: React.ChangeEvent<HTMLInputElement>) => actions.search(event.target.value) }),
            h('kbd', { 'aria-hidden': true }, getSearchShortcutLabel())),
          h(Antd.Button, {
            type: 'text', size: 'small', className: 'library-tool-icon', icon: icon('FilterOutlined'),
            title: filterLabel, 'aria-label': filterLabel, 'aria-expanded': facetsOpen,
            'data-active': String(facetsOpen || hasFacetFilter),
            disabled: !items.length && !hasFacetFilter, onClick: () => setFacetsOpen(open => !open),
          })),
        h('div', { className: 'library-view-controls' },
          h('div', { className: 'library-density-toggle', role: 'group', 'aria-label': tr('列表显示模式', 'List display mode') },
            h('button', {
              type: 'button',
              className: `library-density-btn${density === 'compact' ? ' is-active' : ''}`,
              'aria-pressed': density === 'compact',
              title: tr('紧凑模式：单行显示更多模组', 'Compact mode: single-line view showing more mods'),
              onClick: () => setDensity('compact'),
            }, icon('MenuOutlined'), h('span', null, tr('紧凑', 'Compact'))),
            h('button', {
              type: 'button',
              className: `library-density-btn${density === 'detailed' ? ' is-active' : ''}`,
              'aria-pressed': density === 'detailed',
              title: tr('详细模式：显示模组封面、来源、状态、更新时间与更多标签', 'Detailed mode: show mod covers, source, status, update time, and more tags'),
              onClick: () => setDensity('detailed'),
            }, icon('ProfileOutlined'), h('span', null, tr('详细', 'Detailed')))),
          h(Antd.Select<ModGrouping>, {
            className: 'library-groupby-select', 'aria-label': tr('分组方式', 'Group by'),
            variant: 'borderless', value: groupBy, popupMatchSelectWidth: false,
            options: [
              { value: 'source', label: tr('按来源', 'By source') },
              { value: 'profile', label: tr('自定义分组', 'Custom groups') },
              { value: 'none', label: tr('不分组', 'No grouping') },
            ],
            onChange: next => { finishDrag(); setGroupByPersisted(next); },
          }),
          h(Antd.Dropdown, {
            trigger: ['click'],
            disabled: !items.length || !writable || !!state.query.trim(),
            menu: {
              items: sortMenuItems,
              onClick: ({ key }: { key: string }) => triggerSort(key as ModSortMode),
            },
          }, h(Antd.Button, {
            type: 'text', size: 'small', className: 'library-tool-icon', icon: icon('SortAscendingOutlined'),
            title: tr('排序', 'Sort'), 'aria-label': tr('排序', 'Sort'), 'aria-haspopup': 'menu',
            disabled: !items.length || !writable || !!state.query.trim(),
          })),
          h(Antd.Dropdown, { trigger: ['click'], placement: 'bottomRight', menu: {
            items: [
              { key: 'update', label: tr('检查更新', 'Check for updates'), icon: icon('CloudSyncOutlined'), disabled: !state.profileId || state.checkingUpdates },
              ...(updatableIds.size > 0 ? [{ key: 'update-all', label: tr(`一键更新（${updatableIds.size}）`, `Update all (${updatableIds.size})`), icon: icon('CloudDownloadOutlined'), disabled: !writable }] : []),
              { key: 'conflicts', label: tr('冲突检测', 'Check for conflicts'), icon: icon('SafetyOutlined'), disabled: !state.profileId || state.checkingConflicts },
              ...(state.conflicts.length > 0 ? [{ key: 'view-conflicts', label: tr(`查看冲突（${state.conflicts.length}）`, `View conflicts (${state.conflicts.length})`), icon: icon('WarningOutlined') }] : []),
              { key: 'refresh', label: tr('刷新列表', 'Refresh list'), icon: icon('SyncOutlined') },
              { key: 'new-group', label: tr('新建分组', 'New group'), icon: icon('FolderAddOutlined'), disabled: !writable },
              { key: 'copy-list', label: tr('复制当前列表链接', 'Copy links in this list'), icon: icon('CopyOutlined'), disabled: !visibleItems.length },
              { key: 'cleanup', label: tr('清理缺失的本地模组', 'Remove missing local mods'), icon: icon('ClearOutlined'), disabled: !writable },
              ...((state.receipts?.items.length ?? 0) > 0 ? [
                { type: 'divider' as const },
                { key: 'uninstall', label: tr('卸载已安装模组', 'Uninstall deployed mods'), icon: icon('DeleteOutlined'), danger: true,
                  disabled: !!activeDeployment || !state.installationId || pendingInstallRecovery || unconfirmedInstall },
              ] : []),
            ],
            onClick: ({ key }: { key: string }) => {
              if (key === 'update') actions.run(() => actions.checkUpdates(), tr('检查模组更新', 'Check for updates'));
              else if (key === 'update-all') actions.run(() => actions.updateMods([...updatableIds]), tr('批量更新模组', 'Update mods'));
              else if (key === 'view-conflicts') setConflictsOpen(true);
              else if (key === 'conflicts') actions.run(() => actions.checkConflicts(), tr('检查模组冲突', 'Check mod conflicts'));
              else if (key === 'refresh') actions.run(actions.refresh, tr('刷新模组库', 'Refresh mod library'));
              else if (key === 'new-group') { setGroupByPersisted('profile'); ask(tr('新建分组', 'New group'), '', value => actions.createGroup(value)); }
              else if (key === 'copy-list') actions.run(() => actions.copyModLinks(visibleItems), tr('复制模组链接', 'Copy mod links'));
              else if (key === 'cleanup') confirm(tr('移除缺失的本地模组', 'Remove missing local mods'), tr('检查并移除当前配置中已丢失的本地模组，不影响在线模组。', 'Remove missing local mods from this profile. Online mods are not affected.'), actions.cleanupMissing, tr('移除', 'Remove'));
              else if (key === 'uninstall') actions.run(actions.quickUninstall, tr('卸载模组', 'Uninstall mods'));
            },
          } }, h(Antd.Button, { type: 'text', size: 'small', className: 'library-tool-icon', icon: icon('ToolOutlined'),
            title: tr('模组维护', 'Mod maintenance'), 'aria-label': tr('模组维护', 'Mod maintenance'), 'aria-haspopup': 'menu' })))),
    (items.length > 0 || hasFacetFilter) && facetsOpen ? h('div', { className: 'library-facet-drawer', role: 'region', 'aria-label': tr('高级筛选条件', 'Advanced filters') },
        h('span', { className: 'library-facet-drawer-label' }, icon('FilterOutlined'), tr('条件筛选', 'Filters')),
        h('div', { className: 'library-facet-filters' },
          updatableIds.size > 0 || facets.updatesOnly ? h(Antd.Checkbox, {
            checked: !!facets.updatesOnly, onChange: event => { const checked = event.target.checked; setFacets(current => ({ ...current, updatesOnly: checked })); },
          }, tr(`有更新 (${updatableIds.size})`, `Updates available (${updatableIds.size})`)) : null,
          h(Antd.Select<string>, {
            size: 'small', variant: 'borderless', allowClear: true, placeholder: tr('来源', 'Source'), className: 'library-facet-select',
            'aria-label': tr('按来源筛选', 'Filter by source'), popupMatchSelectWidth: false,
            value: facets.sourceId || undefined,
            options: availableSources.map(src => ({ value: src, label: sourceDisplayNames[src] ?? src })),
            onChange: value => setFacets(current => ({ ...current, sourceId: value ?? '' })),
          }),
          h(Antd.Select<string>, {
            size: 'small', variant: 'borderless', allowClear: true, placeholder: tr('认证', 'Approval'), className: 'library-facet-select',
            'aria-label': tr('按认证筛选', 'Filter by approval'), popupMatchSelectWidth: false,
            value: facets.approval || undefined,
            options: [
              ...['Verified', 'Approved', 'Sandbox'].map(value => ({ value, label: modApprovalLabel(value) })),
              { value: 'none', label: tr('未分级', 'Not rated') },
            ],
            onChange: value => setFacets(current => ({ ...current, approval: value ?? '' })),
          }),
          h(Antd.Select<string>, {
            size: 'small', variant: 'borderless', allowClear: true, placeholder: tr('联机', 'Multiplayer'), className: 'library-facet-select',
            'aria-label': tr('按联机要求筛选', 'Filter by multiplayer requirements'), popupMatchSelectWidth: false,
            value: facets.multiplayer || undefined,
            options: MULTIPLAYER_TAGS.map(value => ({ value, label: modMultiplayerLabel(value) })),
            onChange: value => setFacets(current => ({ ...current, multiplayer: value ?? '' })),
          }),
          availableCategories.length > 0 ? h(Antd.Select<string>, {
            size: 'small', variant: 'borderless', allowClear: true, showSearch: true, placeholder: tr('类别', 'Category'), className: 'library-facet-select',
            'aria-label': tr('按类别筛选', 'Filter by category'), popupMatchSelectWidth: false,
            value: facets.category || undefined,
            filterOption: (query, option) => {
              const text = query.toLowerCase();
              return String(option?.value ?? '').toLowerCase().includes(text) || String(option?.label ?? '').toLowerCase().includes(text);
            },
            options: availableCategories.map(value => ({ value, label: modCategoryLabel(value) })),
            onChange: value => setFacets(current => ({ ...current, category: value ?? '' })),
          }) : null),
        hasFacetFilter ? h(Antd.Button, {
          size: 'small', type: 'link', className: 'library-facet-reset',
          onClick: () => setFacets(current => ({ ...DEFAULT_FACETS, status: current.status })),
        }, tr('清空条件', 'Clear filters')) : null,
        h('span', { className: 'library-footer-spacer' }),
        h(Antd.Button, {
          size: 'small', type: 'text', className: 'library-facet-close',
          onClick: () => setFacetsOpen(false),
        }, tr('收起', 'Collapse'))) : null) : null;
  const filtered = searching || facets.status !== 'all' || hasFacetFilter;
  const detailVersions = detail ? extractGameVersionTags(detail.tags) : [];
  const detailTags = detail ? modListTags(detail) : [];
  return h('div', { className: `mod-list-page-card library-page-${page}` },
    gameHost ? createPortal(gamePicker, gameHost) : gamePicker,
    toolbar ? createPortal(toolbarNode, toolbar, `library-toolbar:${state.generation}`) : toolbarNode,
    pageActions ? createPortal(pageActionsNode, pageActions, `library-actions:${state.generation}`) : h('div', { className: 'library-page-actions-inline' }, pageActionsNode),
    statusHost ? createPortal(statusNode, statusHost) : statusNode,
    showMessage ? typeof state.message === 'string'
      ? h(Antd.Alert, { type: 'info', title: state.message, showIcon: true, closable: true, onClose: actions.dismissMessage, className: 'library-status' })
      : h(UiErrorNotice, { error: state.message, className: 'library-status', onClose: actions.dismissMessage,
        hideAction: (page === 'downloads' && state.message.action === 'downloads') || (page === 'mods' && state.message.action === 'home')
          || (state.message.action === 'local' && (!writable || !importSupported)),
        actions: state.message.manualCopyText ? h(Antd.Input.TextArea, {
          'aria-label': tr('手动复制模组链接', 'Copy mod links manually'), value: state.message.manualCopyText, readOnly: true,
          autoSize: { minRows: 1, maxRows: 5 }, onFocus: (event: React.FocusEvent<HTMLTextAreaElement>) => event.target.select(),
        }) : locateButton(state.message.failedMod, state.profileId) ?? (
          state.message.action === (page === 'downloads' ? 'downloads' : 'home')
          || (state.message.action === 'local' && (!writable || !importSupported))
          || (!state.message.action && !state.message.gameDirectoryHref)
            ? h(Antd.Button, { size: 'small', onClick: () => navigateUi('diagnostics') }, tr('诊断与恢复', 'Diagnostics & recovery')) : null) }) : null,
    page === 'mods' && (pendingInstallRecovery || unconfirmedInstall) && !showMessage ? h(Antd.Alert, {
      type: 'warning', showIcon: true, className: 'library-status',
      title: tr('上次安装结果需要核对', 'The previous installation needs verification'),
      description: tr('处理上次安装前，请不要再次安装或卸载此目录。', 'Do not install or uninstall in this folder until the previous installation has been checked.'),
      action: h(Antd.Button, { size: 'small', onClick: () => navigateUi(pendingInstallRecovery ? 'downloads' : 'diagnostics') },
        pendingInstallRecovery ? tr('打开任务中心', 'Open Task Center') : tr('诊断与恢复', 'Diagnostics & recovery')),
    }) : null,
    page !== 'downloads' && hasPendingDownloadRisk ? h(Antd.Alert, {
      type: 'warning', showIcon: true, className: 'library-status',
      title: tr('有模组下载正在等待风险确认', 'A mod download is awaiting risk confirmation'),
      action: h(Antd.Button, { size: 'small', onClick: () => navigateUi('downloads') }, tr('打开任务中心', 'Open Task Center')),
    }) : null,
    missingInstallation ? h(Antd.Alert, {
      type: 'warning', showIcon: true, className: 'library-status',
      title: tr('尚未设置游戏安装目录', 'No game installation folder linked'),
      description: tr('在游戏设置中选择游戏所在的文件夹，点击「验证并关联」，再回来安装模组。', 'Choose the folder where the game is installed in Game settings, click “Verify and link,” then return to install mods.'),
      action: h(Antd.Button, { href: '#/mintcat.library/game-directories', size: 'small' }, tr('前往游戏设置', 'Open game settings')),
    }) : null,
    state.content?.recoveryRequired ? h(Antd.Alert, { type: 'warning', showIcon: true, className: 'library-status',
      title: tr('配置需要恢复，内容修改已锁定', 'This profile needs recovery. Editing is locked.'),
      description: tr('打开诊断与恢复，处理未完成的任务后再修改配置。', 'Open Diagnostics and recovery and resolve unfinished operations before editing.'),
      action: h(Antd.Button, { size: 'small', onClick: () => navigateUi('diagnostics') }, tr('诊断与恢复', 'Diagnostics and recovery')) }) : null,
    page === 'mods' ? h(FileListArea, {
      targetRef: fileDrop.listRef, scanning: fileDrop.hover === 'list',
      density,
      scrollKey: `${state.gameId}/${state.profileId}`,
      restoreReady: state.mods?.profileId === state.profileId,
      initialScrollTop: actions.getScrollTop(`${state.gameId}/${state.profileId}`),
      onScrollTop: actions.setScrollTop,
      className: `library-table-area${selectedIds.length ? ' is-selecting' : ''}`,
      onContextMenu: (event: React.MouseEvent) => {
        if (state.profileId) openContextMenu(event, tableAreaMenu());
      },
      tools: listTools,
    },
        (state.initializing || state.loading) && !tableRows.length ? h('div', { className: 'library-loading', role: 'status' }, h(Antd.Spin, { size: 'small' }), tr(' 加载中…', ' Loading…')) : null,
        tableRows.length ? h('table', { className: 'library-mod-table', 'aria-label': tr('模组列表', 'Mod list'), 'aria-rowcount': tableRows.length + 1 },
          h('colgroup', null, ...modColumns.map(name => h('col', { key: name, className: `library-col-${name}` }))),
          h('thead', null, h('tr', null,
            h('th', { scope: 'col', className: 'library-th-center' }, h(Antd.Checkbox, {
              checked: allSelected, disabled: !visibleOrderIds.length, indeterminate: selectedIds.length > 0 && !allSelected,
              onChange: () => setSelected(allSelected ? [] : visibleOrderIds),
            }, h('span', { className: 'library-sr-only' }, tr('全选可见模组', 'Select all visible mods')))),
            batchBar ?? h(React.Fragment, null,
            h('th', { scope: 'col' }, h('button', {
              type: 'button',
              className: 'library-sortable-th',
              disabled: !writable || !!state.query.trim(),
              title: tr('点击按名称排序', 'Sort by name'),
              onClick: () => triggerSort(activeSort === 'name-asc' ? 'name-desc' : 'name-asc'),
            }, tr('名称', 'Name'), icon(activeSort === 'name-desc' ? 'SortDescendingOutlined' : 'SortAscendingOutlined'))),
            h('th', { scope: 'col' }, tr('模组版本', 'Mod version')),
            h('th', { scope: 'col' }, tr('适配游戏', 'Game version')),
            h('th', { scope: 'col' }, tr('标签', 'Tags')),
            h('th', { scope: 'col', className: 'library-th-center' }, tr('启用', 'Enable')),
            roomSync ? h('th', { scope: 'col', className: 'library-th-center' },
              h(Antd.Popover, { trigger: 'click', content: h('div', { className: 'library-metadata-panel' },
                roomSyncHint, h('a', { href: '#/mintcat.library/game-directories' }, tr('前往游戏设置', 'Open game settings'))) },
                h('button', { type: 'button', className: 'library-sync-help', 'aria-label': tr('房间同步说明', 'Room sync requirements') },
                  tr('房间同步', 'Room sync'), icon('QuestionCircleOutlined')))) : null,
            h('th', { scope: 'col', 'aria-label': tr('操作', 'Actions') })))),
          h(LibraryTableBody<LibraryRow>, { rows: tableRows, renderRow, bodyRef: tableBody, revealModRef: revealMod,
            density, columnCount: modColumns.length, newModId: state.newImportRowId })) : null,
        !tableRows.length && !state.loading && !state.initializing && typeof state.message === 'string' ? h('div', { className: 'library-empty' },
          h('h2', null, !state.games.length ? tr('尚未安装游戏支持插件', 'No game support plugin installed')
            : state.profileId ? (filtered ? tr('没有符合筛选的模组', 'No mods match these filters') : tr('当前配置暂无模组', 'This profile has no mods'))
            : state.installations.length ? tr('请选择或新建配置', 'Select or create a profile') : tr('开始配置您的游戏目录', 'Set up your game folder')),
          h('p', null, !state.games.length ? tr('安装游戏支持插件后即可关联游戏目录、管理模组。', 'Install a game support plugin to link a game folder and manage mods.')
            : !state.profileId ? state.message : filtered ? tr('清除搜索或筛选条件以查看全部模组。', 'Clear search and filters to see all mods.')
              : tr('从在线来源添加模组、粘贴链接，或拖入本地文件。', 'Browse online mods, paste links, or drop local files here.')),
          h(Antd.Space, { wrap: true },
            !state.games.length ? h(Antd.Button, { onClick: () => navigateUi('cloud') }, tr('备份恢复', 'Backup & restore')) : null,
            state.profileId && filtered ? h(Antd.Button, { onClick: () => { actions.search(''); setFacets(DEFAULT_FACETS); } }, tr('显示全部', 'Show all')) : null,
            state.profileId ? h(Antd.Button, { onClick: () => navigateUi('search') }, tr('浏览在线模组', 'Browse online mods')) : null,
            state.gameId && !state.profileId && state.installations.length ? h(Antd.Button, { onClick: () => setProfilesOpen(true) }, tr('管理配置', 'Manage profiles')) : null,
            state.gameId && !state.profileId && !state.installations.length ? h(React.Fragment, null,
              h(Antd.Button, { type: 'primary', onClick: () => window.dispatchEvent(new CustomEvent('mintcat-open-setup', { detail: { step: 'games' } })) }, tr('打开快速设置向导', 'Open quick setup')),
              h(Antd.Button, { href: '#/mintcat.library/game-directories' }, tr('前往游戏设置', 'Open game settings'))) : null,
            !filtered ? h(Antd.Button, { onClick: () => window.dispatchEvent(new CustomEvent('mintcat-open-setup', { detail: { step: 'import', importMode: 'legacy' } })) }, tr('导入旧版数据', 'Import legacy data')) : null)) : null) :
      h('div', { className: 'library-management-page' },
        h('section', { className: 'library-jobs-panel' },
          hasTasks ? h('div', { className: 'library-panel-header' },
            h('div', { className: 'library-filter-pills', role: 'group', 'aria-label': tr('筛选任务', 'Filter tasks') },
              ...filters.map(({ value, label }) => h('button', {
                key: value, type: 'button', className: `library-filter-pill${value === taskFilter ? ' library-filter-active' : ''}`,
                'aria-pressed': value === taskFilter, onClick: () => setTaskFilter(value),
              }, label, h('span', null, counts[value])))),
            taskFilter === 'all' ? clearTasks : null) : null,
          hasTasks ? taskContent : h('div', { className: 'library-tasks-empty' },
            icon('ProfileOutlined'),
            h('div', { className: 'library-tasks-empty-title' }, tr('暂无模组任务', 'No mod tasks yet')),
            h('div', { className: 'library-tasks-empty-desc' }, tr('下载、导入、更新和安装的进度与结果会显示在这里。', 'Track downloads, imports, updates and installations here.')),
            h(Antd.Space, { size: 8 },
              h(Antd.Button, { size: 'small', type: 'primary', className: 'glass-primary-action', icon: icon('CompassOutlined'), onClick: () => navigateUi('search') }, tr('浏览在线模组', 'Browse online mods')),
              h(Antd.Button, { size: 'small', icon: icon('ImportOutlined'), onClick: () => navigateUi('local') }, tr('导入本地模组', 'Import local mods')))))),
    detail ? h(Antd.Modal, { open: true, title: detail.displayName, onCancel: () => setDetailId(undefined), footer: null },
      h('div', { className: 'library-mod-detail' },
        h('div', null, tr('来源：', 'Source: '), sourceDisplayNames[detail.mod.sourceId] ?? detail.mod.sourceId),
        h('div', null, tr('模组版本：', 'Mod version: '), modDisplayVersion(detail)),
        h('div', null, tr('适配游戏版本：', 'Game versions: '), detailVersions.join(', ') || '—'),
        h('div', null, tr('标签：', 'Tags: '), detailTags.join(' · ') || '—'),
        roomSync ? h('div', null, h(Antd.Checkbox, { checked: !!detail.syncToRoom, disabled: !canSetRoomSync,
          onChange: event => actions.run(() => actions.setRoomSync(detail, event.target.checked), tr('设置房间同步', 'Set room sync'), detail) }, tr('房间同步', 'Room sync')),
          h('p', null, roomSyncHint)) : null,
        detail.localMissing ? h(Antd.Alert, { type: 'warning', showIcon: true, title: tr('本地文件缺失', 'Local file missing'),
          description: tr('将文件放回原处，或重新导入。若不再使用，请禁用或移除本项。', 'Restore the file to its original location or import it again. Disable or remove the entry if it is no longer needed.') }) : null,
        h(Antd.Space, { wrap: true },
          modSourceUrl(detail) ? h(Antd.Button, { onClick: () => actions.run(() => actions.openModPage(detail), tr('打开模组页面', 'Open mod page'), detail) }, tr('打开模组页面', 'Open mod page')) : null,
          detail.localMissing && importSupported ? h(Antd.Button, { disabled: !writable, onClick: () => { setDetailId(undefined); openImportModal('local', detail.groupId); } }, tr('重新导入', 'Import again')) : null,
          h(Antd.Button, { disabled: !writable, onClick: () => actions.run(() => actions.setEnabled(detail, !detail.enabled), detail.enabled ? tr('禁用模组', 'Disable mod') : tr('启用模组', 'Enable mod'), detail) }, detail.enabled ? tr('禁用', 'Disable') : tr('启用', 'Enable'))))) : null,
    profilesOpen ? h(ProfileManager, { key: state.gameId, state, actions, writable, onClose: () => setProfilesOpen(false),
      onDelete: () => confirm(tr('删除配置', 'Delete profile'), tr(`删除配置“${profile!.displayName}”？`, `Delete “${profile!.displayName}”?`), actions.deleteProfile, tr('删除配置', 'Delete profile')) }) : null,
    h(Antd.Modal, {
      title: tr('添加模组', 'Add mods'),
      open: importModalOpen,
      className: 'library-import-dialog',
      footer: importTab === 'local' ? null : undefined,
      okText: importTab === 'url'
        ? (() => {
          const count = parseModUrlLines(urlInput).length;
          return count > 0 ? tr(`添加并下载（${count}）`, `Add & download (${count})`) : tr('添加并下载', 'Add & download');
        })()
        : subscribedSelected.length > 0
          ? tr(`添加所选（${subscribedSelected.length}）`, `Add selected (${subscribedSelected.length})`)
          : tr('添加所选', 'Add selected'),
      cancelText: tr('取消', 'Cancel'),
      confirmLoading: importTab !== 'local' && onlineSubmitting,
      okButtonProps: {
        className: 'glass-primary-action',
        disabled: onlineSubmitting || !writable || (importTab === 'url'
          ? parseModUrlLines(urlInput).length === 0
          : subscribedSelected.length === 0),
      },
      onCancel: onlineSubmitting ? undefined : () => setImportModalOpen(false),
      closable: !onlineSubmitting,
      keyboard: !onlineSubmitting,
      onOk: () => {
        const isCurrent = () => {
          const current = getSnapshot();
          return current.profileId === state.profileId && current.gameId === state.gameId && current.generation === state.generation;
        };
        if (submittingOnline.current || !writable || !isCurrent()) return;
        setSubmitError(undefined);
        if (importTab === 'url') {
          const urls = parseModUrlLines(urlInput);
          if (!urls.length) return;
          submittingOnline.current = true;
          setOnlineSubmitting(true);
          actions.run(async () => {
            try {
              const report = await actions.addModsFromUrls(urls, importTargetGroupId);
              if (!isCurrent()) return;
              setUrlInput(report.remaining.join('\n'));
              setUrlReport(report);
              if (importTargetGroupId && report.added > 0) setGroupByPersisted('profile');
              if (report.failed.length === 0) setImportModalOpen(false);
            } catch (cause) {
              if (isCurrent()) setSubmitError(presentUiError(cause, 'host', { operation: tr('从链接添加模组', 'Add mods from links') }));
            } finally {
              submittingOnline.current = false;
              setOnlineSubmitting(false);
            }
          });
          return;
        }
        if (importTab === 'subscribed') {
          const chosen = state.subscribedItems.filter(item => subscribedSelected.includes(item.reference.remoteModId));
          if (!chosen.length) return;
          submittingOnline.current = true;
          setOnlineSubmitting(true);
          actions.run(async () => {
            try {
              const remaining = await actions.addSubscribedMods(chosen, importTargetGroupId);
              if (!isCurrent()) return;
              if (getSnapshot().subscriptionError) {
                setSubscribedSelected(remaining);
                return;
              }
              if (importTargetGroupId) setGroupByPersisted('profile');
              setImportModalOpen(false);
            } catch (cause) {
              if (!isCurrent()) return;
              setSubscribedSelected([]);
              setSubmitError(presentUiError(cause, 'host', { operation: tr('添加订阅模组', 'Add subscribed mods'), modName: chosen.length === 1 ? chosen[0].displayName : undefined }));
            } finally {
              submittingOnline.current = false;
              setOnlineSubmitting(false);
            }
          });
        }
      },
      width: 520,
    },
      h('div', { className: 'library-import-modal' },
        h('div', { className: 'library-import-tabs', role: 'tablist', 'aria-label': tr('导入方式', 'Import method') },
          h('button', {
            type: 'button', role: 'tab', disabled: onlineSubmitting, 'aria-selected': importTab === 'local',
            className: `library-import-tab${importTab === 'local' ? ' is-active' : ''}`,
            onClick: () => setImportTab('local'),
          }, icon('FileAddOutlined'), tr('本地文件', 'Local files')),
          h('button', {
            type: 'button', role: 'tab', disabled: onlineSubmitting, 'aria-selected': importTab === 'url',
            className: `library-import-tab${importTab === 'url' ? ' is-active' : ''}`,
            onClick: () => setImportTab('url'),
          }, icon('LinkOutlined'), tr('链接添加', 'From links')),
          modioSupported ? h('button', {
            type: 'button', role: 'tab', disabled: onlineSubmitting, 'aria-selected': importTab === 'subscribed',
            className: `library-import-tab${importTab === 'subscribed' ? ' is-active' : ''}`,
            onClick: () => {
              setImportTab('subscribed');
              if (!state.subscribedItems.length && !state.loadingSubscribed) actions.run(() => actions.loadSubscribed(false), tr('同步 mod.io 订阅', 'Sync mod.io subscriptions'));
            },
          }, icon('StarOutlined'), tr('mod.io 订阅', 'mod.io subscriptions')) : null),
        submitError ? h(UiErrorNotice, { error: submitError, onClose: () => setSubmitError(undefined) }) : null,
        (state.groups.length > 0 || Boolean(importTargetGroupId)) ? h('div', { className: 'library-import-target-row' },
          h('span', { className: 'library-import-target-label' }, icon('FolderOutlined'), tr('目标分组', 'Target group')),
          h(Antd.TreeSelect<string>, {
            size: 'small',
            className: 'library-group-treeselect',
            'aria-label': tr('目标分组', 'Target group'),
            value: importTargetGroupId ?? ROOT_GROUP_VALUE,
            treeData: groupTreeData,
            treeDefaultExpandAll: true,
            showSearch: true,
            treeNodeFilterProp: 'title',
            placeholder: tr('选择目标分组', 'Select a target group'),
            onChange: (value: string) => setImportTargetGroupId(!value || value === ROOT_GROUP_VALUE ? undefined : value),
          })) : null,
        importTab === 'local' ? h('div', { className: 'library-import-tab-body' },
          h('div', {
            className: `library-dropzone library-dropzone--modal${!writable || !importSupported ? ' library-dropzone--disabled' : ''}`,
            ref: fileDrop.modalRef, 'data-file-scan': fileDrop.hover === 'modal' || undefined,
            role: 'button',
            tabIndex: writable && importSupported ? 0 : -1,
            onClick: () => browseLocalImport('file'),
            onKeyDown: (event: React.KeyboardEvent) => {
              if ((event.key === 'Enter' || event.key === ' ') && writable && importSupported) {
                event.preventDefault();
                browseLocalImport('file');
              }
            },
          },
          h('div', { className: 'library-dropzone-orb', 'aria-hidden': true }, icon('InboxOutlined')),
          h('div', { className: 'library-dropzone-title' }, tr('拖入 .zip 或 .pak 文件到这里', 'Drop .zip or .pak files here')),
          h('div', { className: 'library-dropzone-desc' }, tr('可一次拖入或选择多个文件', 'Drop or select multiple files at once')),
          h('div', { className: 'library-dropzone-actions', onClick: (event: React.MouseEvent) => event.stopPropagation() },
            h(Antd.Button, {
              type: 'primary', className: 'glass-primary-action', icon: icon('FileAddOutlined'),
              disabled: !writable || !importSupported,
              onClick: () => browseLocalImport('file'),
            }, tr('选择文件', 'Choose files')),
            h(Antd.Button, {
              icon: icon('FolderOpenOutlined'),
              disabled: !writable || !importSupported,
              onClick: () => browseLocalImport('directory'),
            }, tr('选择目录', 'Choose folder')))),
          !importSupported && state.gameId ? h(Antd.Typography.Text, { type: 'secondary', className: 'library-import-hint' }, tr('当前游戏暂不支持本地导入。', 'This game does not support local imports.')) : null) : null,
        importTab === 'url' ? h('div', { className: 'library-import-tab-body' },
          h(Antd.Input.TextArea, {
            rows: 5,
            value: urlInput,
            disabled: onlineSubmitting,
            placeholder: tr('每行粘贴一个 mod.io / ModCat / Nexus Mods 链接…', 'Paste one mod.io, ModCat, or Nexus Mods link per line…'),
            'aria-label': tr('模组链接列表', 'List of mod links'),
            onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => { setUrlInput(event.target.value); setUrlReport(undefined); },
          }),
          h('div', { className: 'library-import-hint' }, tr('添加后将自动下载到本地缓存，稍后点「一键安装」即可写入游戏。', 'Mods download to the local cache automatically. Click Install mods when ready.')),
          urlReport ? h('div', null,
            h('p', { role: 'status' }, tr(`已添加 ${urlReport.added} 个模组。`, `Added ${urlReport.added} mods.`)),
            ...urlReport.failed.map(item => h(UiErrorNotice, { key: item.index, error: item.error, actions: locateButton(item.error.failedMod, state.profileId) }))) : null,
          urlReport?.added ? h(Antd.Button, { size: 'small', type: 'link', className: 'library-import-downloads-link', onClick: () => navigateUi('downloads') }, tr('打开任务中心', 'Open Task Center')) : null) : null,
        importTab === 'subscribed' ? h('div', { className: 'library-import-tab-body' },
          state.subscriptionError ? h(UiErrorNotice, {
            error: state.subscriptionError.kind === 'source-unauthorized'
              ? { ...state.subscriptionError, description: tr('在「网络来源」中关联或重新授权 mod.io，再回到这里同步订阅。', 'Connect or reauthorize mod.io in Network & Sources, then return here to sync.') }
              : state.subscriptionError,
            hideAction: state.subscriptionError.kind === 'source-unauthorized' || state.subscriptionError.kind === 'source-credential-invalid',
            actions: state.subscriptionError.kind === 'source-unauthorized' || state.subscriptionError.kind === 'source-credential-invalid'
              ? h(Antd.Button, { size: 'small', onClick: () => navigateUi('proxy') }, tr('关联 mod.io 账号', 'Connect mod.io account'))
              : !state.subscribedItems.length ? h(Antd.Button, { size: 'small', loading: state.loadingSubscribed,
                onClick: () => actions.run(() => actions.loadSubscribed(false), tr('同步 mod.io 订阅', 'Sync mod.io subscriptions')) }, tr('重新同步', 'Sync again')) : locateButton(state.subscriptionError.failedMod, state.profileId),
          }) : null,
          state.subscriptionError && !state.subscribedItems.length ? null : h('div', { className: 'library-subscribed-toolbar' },
            h('span', { className: 'library-subscribed-summary' }, state.subscribedItems.length
              ? tr(`共 ${state.subscribedItems.length} 项 · 已选 ${subscribedSelected.length} 项`, `${state.subscribedItems.length} total · ${subscribedSelected.length} selected`)
              : tr('从已关联的 mod.io 账号同步订阅模组', 'Sync subscribed mods from your mod.io account')),
            h(Antd.Space, { size: 6 },
              h(Antd.Button, {
                size: 'small',
                disabled: onlineSubmitting || !state.subscribedItems.length,
                onClick: () => {
                  const availableIds = state.subscribedItems
                    .filter(item => !items.some(mod => mod.mod.sourceId === item.reference.sourceId && mod.mod.remoteModId === item.reference.remoteModId))
                    .map(item => item.reference.remoteModId);
                  setSubscribedSelected(subscribedSelected.length === availableIds.length ? [] : availableIds);
                },
              }, subscribedSelected.length > 0 && subscribedSelected.length === state.subscribedItems.filter(item => !items.some(mod => mod.mod.sourceId === item.reference.sourceId && mod.mod.remoteModId === item.reference.remoteModId)).length ? tr('取消全选', 'Deselect all') : tr('全选', 'Select all')),
              h(Antd.Button, { size: 'small', icon: icon('ReloadOutlined'), loading: state.loadingSubscribed, disabled: onlineSubmitting,
                onClick: () => { setSubscribedSelected([]); actions.run(() => actions.loadSubscribed(false), tr('同步 mod.io 订阅', 'Sync mod.io subscriptions')); } }, tr('刷新', 'Refresh')))),
          state.subscriptionError && !state.subscribedItems.length ? null : h('div', { className: 'library-subscribed-box' },
            state.loadingSubscribed && !state.subscribedItems.length
              ? h('div', { className: 'library-subscribed-loading' }, h(Antd.Spin, { size: 'small' }), tr('正在读取订阅…', 'Loading subscriptions…'))
              : h(Antd.List<SourceSearchItem>, {
                size: 'small',
                className: 'library-subscribed-list',
                dataSource: state.subscribedItems,
                locale: { emptyText: tr('此游戏暂无订阅模组。', 'No subscriptions for this game.') },
                renderItem: (item: SourceSearchItem) => {
                  const id = item.reference.remoteModId;
                  const alreadyInProfile = items.some(mod => mod.mod.sourceId === item.reference.sourceId && mod.mod.remoteModId === id);
                  const checked = subscribedSelected.includes(id);
                  return h(Antd.List.Item, {
                    actions: alreadyInProfile ? [h(Antd.Tag, { key: 'exists' }, tr('已在配置中', 'Already in profile'))] : undefined,
                  },
                    h(Antd.Checkbox, {
                      checked,
                      disabled: onlineSubmitting || alreadyInProfile,
                      onChange: () => setSubscribedSelected(current => checked ? current.filter(v => v !== id) : [...current, id]),
                    }, h('span', null, item.displayName)));
                },
              })),
          state.subscribedNextCursor ? h(Antd.Button, {
            block: true,
            size: 'small',
            loading: state.loadingSubscribed,
            onClick: () => actions.run(() => actions.loadSubscribed(true), tr('加载更多订阅', 'Load more subscriptions')),
          }, tr('加载更多', 'Load more')) : null) : null)),
    h(Antd.Modal, {
      title: tr(`文件覆盖冲突详情（${state.conflicts.length} 处）`, `File overwrite conflicts (${state.conflicts.length})`),
      open: conflictsOpen,
      footer: null,
      onCancel: () => setConflictsOpen(false),
      width: 680,
    },
      h(Antd.Space, { orientation: 'vertical', className: 'library-modal-fields' },
        state.conflictSkippedIds.length > 0
          ? h(Antd.Alert, { type: 'info', showIcon: true, message: tr(`已跳过 ${state.conflictSkippedIds.length} 个尚未下载本地缓存的模组。`, `Skipped mods that have not been downloaded (${state.conflictSkippedIds.length}).`) }) : null,
        h(Antd.List<ModConflictItem>, {
          size: 'small',
          className: 'library-conflict-list',
          dataSource: state.conflicts,
          locale: { emptyText: tr('未检测到文件冲突', 'No file conflicts detected') },
          renderItem: (conflict: ModConflictItem) => {
            const nameOf = (id: string) => items.find(mod => mod.profileModId === id)?.displayName ?? id;
            return h(Antd.List.Item, null,
              h(Antd.List.Item.Meta, {
                title: conflict.relativePath,
                description: tr(`此文件采用：${nameOf(conflict.winnerProfileModId)}；同名文件被覆盖的模组：${conflict.shadowedProfileModIds.map(nameOf).join('、')}`, `Active file from: ${nameOf(conflict.winnerProfileModId)}; overwritten by this file: ${conflict.shadowedProfileModIds.map(nameOf).join(', ')}`),
              }));
          },
        }))),
    h(Antd.Modal, { title: dialog?.title, open: !!dialog, okText: tr('保存', 'Save'), cancelText: tr('取消', 'Cancel'), onCancel: () => setDialog(undefined),
      okButtonProps: { disabled: !dialogValue.trim() }, onOk: () => {
        const current = dialog; if (!current) return;
        actions.run(async () => {
          try { await current.submit(dialogValue.trim()); setDialog(undefined); }
          catch (cause) {
            const error = presentUiError(cause, 'host', { operation: current.title, modName: current.mod?.displayName });
            setDialog(active => active === current ? { ...current, error } : active);
          }
        });
      } }, h(Antd.Input, { value: dialogValue, autoFocus: true, 'aria-label': dialog?.title, onChange: (event: React.ChangeEvent<HTMLInputElement>) => setDialogValue(event.target.value) }),
      dialog?.error ? h(UiErrorNotice, { error: dialog.error }) : null),
    contextMenu ? createPortal(
      h('div', {
        className: 'library-context-menu',
        style: { left: contextMenu.x, top: contextMenu.y },
        role: 'menu',
        onClick: (event: React.MouseEvent) => event.stopPropagation(),
        onContextMenu: (event: React.MouseEvent) => event.preventDefault(),
      }, h(Antd.Menu, {
        mode: 'vertical',
        selectable: false,
        items: contextMenu.items,
        onClick: ({ key }: { key: string }) => contextMenu.onClick(key),
      })),
      document.body,
      'library-context-menu',
    ) : null,
    dragGhost ? createPortal(
      h('div', {
        className: 'library-drag-ghost',
        ref: attachDragGhost,
      },
      h('span', { className: 'library-drag-ghost-icon', 'aria-hidden': true }, icon('HolderOutlined')),
      h('span', { className: 'library-drag-ghost-label' }, dragGhost),
      dropTarget?.side === 'inside' ? h('span', { className: 'library-drag-ghost-hint' }, tr('移入分组', 'Move into group')) : null),
      document.body,
      'library-drag-ghost',
    ) : null);
}
