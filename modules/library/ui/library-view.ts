import type * as React from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { MenuProps } from 'antd';
import type { DownloadOverlay, GroupSummary, ModConflictItem, ModSummary, SourceSearchItem } from '@mintcat/sdk-ts';
import { createDiagnosticExportControl, formatInstallProgressDetail, getSearchShortcutLabel, getSharedRuntime, getUiLanguage, navigateUi, openExternalUrl, pickLocalPath, presentUiError, tr } from '@mintcat/sdk-ui';
import type { DiagnosticIncident } from '@mintcat/sdk-ui';
import {
  canEditProfileContent,
  deploymentStatus,
  describeDeployProgress,
  downloadPhaseLabel,
  sameDeployTarget,
  extractGameVersionTags,
  formatVersionText,
  groupDropTarget,
  indexDownloadOverlays,
  matchesModFacets,
  modApprovalLabel,
  modCategoryLabel,
  modCategoryTags,
  modDisplayVersion,
  modDropTarget,
  modHasUpdate,
  modMultiplayerLabel,
  modMultiplayerRequirement,
  modSourceUrl,
  MULTIPLAYER_TAGS,
  overlayProgressPercent,
  parseModUrlLines,
  pendingDownloadRisk,
  pendingVersionLabel,
} from './library-model';
import type { ModFacetFilters, ModSortMode, ModStatusFilter } from './library-model';
import type { LibraryActions, LibraryState, LibraryTask, UrlBatchAddReport } from './library';
import { ProfileManager } from './profile-manager';
import { useLibraryFileDrop, FileListArea } from './library-file-drop';
import { GameBanner, type BannerActivity, type GameChange } from './game-banner';
import { LibraryTableBody } from './library-table-body';

export type LibraryPage = 'mods' | 'downloads';
type ImportTab = 'local' | 'url' | 'subscribed';
interface LibraryViewProps {
  subscribe(listener: () => void): () => void;
  getSnapshot(): LibraryState;
  actions: LibraryActions;
  page: LibraryPage;
  toolbar?: HTMLElement;
}
type Dialog = { title: string; value: string; submit(value: string): Promise<void> };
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
const MOD_COLUMNS = ['order', 'name', 'compat', 'version', 'category', 'multiplayer', 'approval', 'enabled', 'actions'];
const ROOM_SYNC_COLUMNS = [...MOD_COLUMNS.slice(0, -1), 'room-sync', 'actions'];
const sourceOrder = ['modio', 'nexusmods', 'modcat', 'local'];
const terminalStates = ['succeeded', 'failed', 'cancelled', 'recovery-required'];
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

function parseTaskTime(value: string): number {
  const timestamp = value.startsWith('unix-ms:') ? Number(value.slice('unix-ms:'.length)) : Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
}

function SourceMarker({ source, label, enabled }: { source: string; label: string; enabled: boolean }): ReactElement {
  const { React, Antd } = getSharedRuntime();
  const marker = React.useRef<HTMLSpanElement>(null);
  const previous = React.useRef(enabled);
  React.useLayoutEffect(() => {
    if (previous.current === enabled) return;
    previous.current = enabled;
    if (marker.current) marker.current.dataset.signal = enabled ? 'on' : 'off';
  }, [enabled]);
  return React.createElement(Antd.Tooltip, { title: tr(`来源：${label}`, `Source: ${label}`) }, React.createElement('span', {
    ref: marker, className: `library-mod-source-dot library-source-${source}`, 'aria-label': tr(`来源：${label}`, `Source: ${label}`), role: 'img',
    onAnimationEnd: (event: React.AnimationEvent<HTMLSpanElement>) => { delete event.currentTarget.dataset.signal; },
  }));
}

export function LibraryView({ subscribe, getSnapshot, actions, page, toolbar }: LibraryViewProps): ReactElement {
  const { React, Antd, Icons, createPortal } = getSharedRuntime();
  const h = React.createElement;
  const state = React.useSyncExternalStore(subscribe, getSnapshot);
  const [multiSelect, setMultiSelect] = React.useState(false);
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
  const [urlReport, setUrlReport] = React.useState<UrlBatchAddReport | undefined>();
  const [subscribedSelected, setSubscribedSelected] = React.useState<string[]>([]);
  const [conflictsOpen, setConflictsOpen] = React.useState(false);
  const [dialog, setDialog] = React.useState<Dialog | undefined>();
  const [dialogValue, setDialogValue] = React.useState('');
  const [selectionPaths, setSelectionPaths] = React.useState<Record<string, string>>({});
  const [facets, setFacets] = React.useState<ModFacetFilters>(DEFAULT_FACETS);
  const [facetsOpen, setFacetsOpen] = React.useState(false);
  const [groupByPreference, setGroupByPreference] = React.useState<'source' | 'profile' | undefined>(() => {
    try {
      const saved = localStorage.getItem('mintcat.library.groupBy');
      return saved === 'source' || saved === 'profile' ? saved : undefined;
    } catch { return undefined; }
  });
  const groupBy = groupByPreference ?? (state.groups.length ? 'profile' : 'source');
  const setGroupByPersisted = (next: 'source' | 'profile'): void => {
    setGroupByPreference(next);
    try { localStorage.setItem('mintcat.library.groupBy', next); } catch { /* ignore storage errors */ }
  };
  const [collapsedSources, setCollapsedSources] = React.useState<string[]>([]);
  const [activeSort, setActiveSort] = React.useState<ModSortMode | undefined>(undefined);
  const [contextMenu, setContextMenu] = React.useState<ContextMenuState | undefined>(undefined);
  const [tasksOpen, setTasksOpen] = React.useState(false);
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
    page, state.gameId, state.profileId, state.generation, state.query, facets, groupBy, collapsedSources, expanded,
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
  const writable = canEditProfileContent(state.content) && !state.pending && !!state.mods;
  const searching = !!state.query.trim();
  const canDragMods = writable && (!searching || groupBy === 'profile');
  const items = state.mods?.items ?? [];
  const itemsById = React.useMemo(() => new Map(items.map(mod => [mod.profileModId, mod])), [items]);
  const selectedIds = React.useMemo(() => selected.filter(id => itemsById.has(id)), [selected, itemsById]);
  const selectedIdSet = React.useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedMods = React.useMemo(() => items.filter(mod => selectedIdSet.has(mod.profileModId)), [items, selectedIdSet]);
  const profile = state.profiles.find(item => item.profileId === state.profileId);
  const currentGame = state.games.find(game => game.gameId === state.gameId);
  const [gameChange, setGameChange] = React.useState<GameChange>();
  React.useEffect(() => {
    if (!gameChange?.revealing) return;
    const timer = window.setTimeout(() => setGameChange(undefined), 350);
    return () => window.clearTimeout(timer);
  }, [gameChange]);
  const currentVariant = currentGame?.variants.find(item => item.variantId === state.variantId) ?? currentGame?.variants[0];
  const roomSync = currentGame?.gameId === 'game:drg' && currentGame.roomPakSync && currentVariant?.variantId === 'steam';
  const modColumns = roomSync ? ROOM_SYNC_COLUMNS : MOD_COLUMNS;
  const roomSyncHint = tr('一键安装后，房主只向加入房间且启用了 PakSync 的玩家同步勾选并启用的模组 Pak。', 'After installing, the host shares PAKs from checked and enabled mods with joining players who have PakSync enabled.');
  const importSupported = !!currentGame?.localRemoteGameKey;
  const fileDrop = useLibraryFileDrop(page === 'mods' && writable && importSupported, importModalOpen, (paths, target) => {
    const groupId = target === 'modal' ? importTargetGroupId : undefined;
    actions.run(async () => {
      if (!paths.length) return;
      setImportModalOpen(false);
      await actions.importLocalFiles(paths, groupId);
      if (groupId) setGroupByPersisted('profile');
    });
  });
  const browseLocalImport = (kind: 'file' | 'directory') => {
    if (!writable || !importSupported) return;
    const groupId = importTargetGroupId;
    setImportModalOpen(false);
    actions.run(async () => {
      await actions.importLocal(kind, groupId);
      if (groupId) setGroupByPersisted('profile');
    });
  };
  const modioSupported = !!currentGame?.sourceIds.includes('modio');
  const canLaunchSteam = Boolean(currentVariant?.storeAppId);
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
  const deployment = deploymentStatus(state);
  const activeDeployment = state.deployments.get(state.gameId);
  const progress = activeDeployment && sameDeployTarget(state, activeDeployment.target) ? activeDeployment : undefined;
  const deployHud = progress ? describeDeployProgress(progress) : undefined;
  const deployFeedback = !progress && state.deployFeedback && sameDeployTarget(state, state.deployFeedback.target)
    ? state.deployFeedback : undefined;
  const isLaunching = deployFeedback?.kind === 'launching';
  const isApplied = !progress && deployment === 'applied';
  const needsApply = deployment === 'changed' || deployment === 'not-deployed';
  const missingInstallation = page === 'mods' && deployment === 'missing-installation';
  const bannerActivity: BannerActivity | undefined = deployHud
    ? (deployHud.kind === 'uninstall' ? 'uninstalling' : 'installing')
    : deployFeedback?.kind === 'complete'
      ? 'complete'
      : deployFeedback?.kind === 'launching'
        ? 'launching'
        : undefined;
  const bannerProgress = deployHud ? deployHud.percent : deployFeedback ? 100 : undefined;
  const enabledModCount = items.reduce((count, mod) => count + (mod.enabled ? 1 : 0), 0);
  const toggleSelected = (id: string): void => setSelected(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id]);
  const openContextMenu = (event: React.MouseEvent, menu: { items: NonNullable<MenuProps['items']>; onClick: (info: { key: string }) => void }): void => {
    event.preventDefault();
    event.stopPropagation();
    const menuWidth = 236;
    const estimatedHeight = menu.items.reduce((sum, item) => sum + (item && 'type' in item && item.type === 'divider' ? 9 : 34), 12);
    const menuHeight = Math.min(window.innerHeight - 24, Math.max(160, estimatedHeight));
    const x = Math.max(8, Math.min(event.clientX, window.innerWidth - menuWidth - 8));
    const y = Math.max(8, Math.min(event.clientY, window.innerHeight - menuHeight - 8));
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
    setSubscribedSelected([]);
    setImportModalOpen(true);
    if (tab === 'subscribed') actions.run(() => actions.loadSubscribed(false));
  }, [actions]);
  React.useEffect(() => {
    setSelected([]); setMultiSelect(false); setDialog(undefined); setProfilesOpen(false);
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
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault(); searchInput.current?.focus();
        return;
      }
      const target = event.target as HTMLElement | null;
      const inEditable = Boolean(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable));
      if (!inEditable && page === 'mods' && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a' && visibleItems.length > 0) {
        event.preventDefault();
        setMultiSelect(true);
        setSelected(visibleItems.map(item => item.profileModId));
      } else if (event.key === 'Escape' && !inEditable) {
        setContextMenu(undefined);
        if (selected.length > 0) setSelected([]);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [page, visibleItems, selected.length]);
  const icon = (name: keyof typeof Icons): ReactElement => h(Icons[name] as typeof Icons.HomeOutlined);
  const ask = (title: string, value: string, submit: (value: string) => Promise<void>): void => {
    setDialog({ title, value, submit }); setDialogValue(value);
  };
  const confirm = (title: string, content: string, action: () => Promise<void>, okText?: string): void => {
    modal.confirm({ title, content, okText: okText ?? tr('确认', 'Confirm'), cancelText: tr('取消', 'Cancel'), onOk: () => new Promise<void>((resolve, reject) => {
      actions.run(async () => { try { await action(); resolve(); } catch (error) { reject(error); throw error; } });
    }) });
  };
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
    });
  };
  const groupChoices = [{ key: 'move:', label: tr('未分组', 'Ungrouped'), icon: icon('FolderOutlined') },
    ...state.groups.map(group => ({ key: `move:${group.groupId}`, label: group.name, icon: icon('FolderOutlined') }))];
  const moveWithin = (mod: ModSummary, offset: number): void => {
    const siblings = items.filter(item => item.groupId === mod.groupId).sort((a, b) => a.sortOrder - b.sortOrder);
    const position = siblings.findIndex(item => item.profileModId === mod.profileModId) + offset;
    if (position >= 0 && position < siblings.length) actions.run(() => actions.moveMod(mod, position, mod.groupId));
  };
  const moveSelectedToGroup = (ids: string[], groupId?: string): void => {
    actions.run(async () => {
      await actions.moveModsBatch(ids, groupId);
      setGroupByPersisted('profile');
    });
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
        if (key === 'batch-enable') actions.run(() => actions.setBatchEnabled(selectedIds, true));
        else if (key === 'batch-disable') actions.run(() => actions.setBatchEnabled(selectedIds, false));
        else if (key === 'batch-update') actions.run(() => actions.updateMods(selectedMods.filter(m => m.mod.sourceId !== 'local').map(m => m.profileModId)));
        else if (key.startsWith('batch-move:')) moveSelectedToGroup(selectedIds, key.slice(11) || undefined);
        else if (key === 'batch-copy') actions.run(() => actions.copyModLinks(selectedMods));
        else if (key === 'batch-remove') confirm(tr('批量移除模组', 'Remove selected mods'), tr(`从当前配置中移除选中的 ${selectedIds.length} 个模组？`, `Remove ${selectedIds.length} selected ${selectedIds.length === 1 ? 'mod' : 'mods'} from this profile?`), () => actions.removeMods(selectedIds), tr('移除', 'Remove'));
        else if (key === 'new-group') { setGroupByPersisted('profile'); ask(tr('新建分组', 'New group'), '', value => actions.createGroup(value)); }
        else if (key === 'open-url') actions.run(() => actions.openModPage(mod));
        else if (key === 'copy-url') actions.run(() => actions.copyModLinks([mod]));
        else if (key === 'reveal-local') actions.run(() => actions.revealLocalMod(mod));
        else if (key === 'check-update') actions.run(() => actions.checkUpdates([mod.profileModId]));
        else if (key === 'update-latest') actions.run(() => actions.updateMods([mod.profileModId]));
        else if (key === 'export') actions.run(() => actions.exportMod(mod));
        else if (key === 'rename') ask(tr('重命名模组（所有配置共用）', 'Rename mod (shared across profiles)'), mod.displayName, value => actions.renameMod(mod, value));
        else if (key === 'remove') confirm(tr('移除模组', 'Remove mod'), tr(`从当前配置中移除“${mod.displayName}”？`, `Remove “${mod.displayName}” from this profile?`), () => actions.removeMods([mod.profileModId]), tr('移除', 'Remove'));
        else if (key === 'top') actions.run(() => actions.moveMod(mod, 0, mod.groupId));
        else if (key === 'up') moveWithin(mod, -1);
        else if (key === 'down') moveWithin(mod, 1);
        else if (key.startsWith('move:')) moveSelectedToGroup([mod.profileModId], key.slice(5) || undefined);
      },
    };
  };
  const sourceGroupMenu = (source: string, sourceMods: ModSummary[]) => {
    const ids = sourceMods.map(item => item.profileModId);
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
        { key: 'select-group', label: tr(`选中本组全部 (${ids.length})`, `Select all in group (${ids.length})`), icon: icon('CheckSquareOutlined'), disabled: !ids.length },
        { key: 'switch-profile', label: tr('切换到自定义配置分组视图', 'Switch to profile groups'), icon: icon('FolderOutlined') },
        { key: 'sort', label: tr('排序', 'Sort'), icon: icon('SortAscendingOutlined'), disabled: !writable || !!state.query.trim(), children: sortMenuItems.map(item => item && 'key' in item && item.key ? { ...item, key: `sort:${String(item.key)}` } : item) },
      ],
      onClick: ({ key }: { key: string }) => {
        if (key === 'import-file') actions.run(() => actions.importLocal('file'));
        else if (key === 'import-dir') actions.run(() => actions.importLocal('directory'));
        else if (key === 'add-url') openUrlBatchModal(undefined);
        else if (key === 'new-group') { setGroupByPersisted('profile'); ask(tr('新建分组', 'New group'), '', value => actions.createGroup(value)); }
        else if (key === 'enable-all') actions.run(() => actions.setBatchEnabled(ids, true));
        else if (key === 'disable-all') actions.run(() => actions.setBatchEnabled(ids, false));
        else if (key === 'check-all') actions.run(() => actions.checkUpdates(ids));
        else if (key === 'update-all') actions.run(() => actions.updateMods(ids));
        else if (key === 'copy-all') actions.run(() => actions.copyModLinks(sourceMods));
        else if (key === 'select-group') { setMultiSelect(true); setSelected(current => [...new Set([...current, ...ids])]); }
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
      { key: 'toggle-multi', label: multiSelect ? tr('退出批量多选', 'Exit multi-select') : tr('开启批量多选', 'Enter multi-select'), icon: icon('CheckSquareOutlined') },
      { key: 'sort', label: tr('排序', 'Sort'), icon: icon('SortAscendingOutlined'), disabled: !writable || !!state.query.trim(), children: sortMenuItems.map(item => item && 'key' in item && item.key ? { ...item, key: `sort:${String(item.key)}` } : item) },
      { type: 'divider' as const },
      { key: 'refresh', label: tr('刷新列表', 'Refresh list'), icon: icon('SyncOutlined') },
    ],
    onClick: ({ key }: { key: string }) => {
      if (key === 'add-url') openUrlBatchModal(undefined);
      else if (key === 'import-file') actions.run(() => actions.importLocal('file'));
      else if (key === 'import-dir') actions.run(() => actions.importLocal('directory'));
      else if (key === 'new-group') { setGroupByPersisted('profile'); ask(tr('新建分组', 'New group'), '', value => actions.createGroup(value)); }
      else if (key === 'toggle-multi') { setMultiSelect(value => !value); setSelected([]); }
      else if (key.startsWith('sort:')) triggerSort(key.slice(5) as ModSortMode);
      else if (key === 'refresh') actions.run(actions.refresh);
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
    if (batchIds && groupBy === 'source') return;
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
        actions.run(() => actions.moveModsBatch(ids, drop.groupId));
      } else if (drop.kind === 'mod') {
        const draggedMod = itemsById.get(dragKey.slice(4));
        if (draggedMod) actions.run(() => actions.moveMod(draggedMod, drop.position, drop.groupId));
      } else if (drop.kind === 'group') {
        const draggedGroup = state.groups.find(item => `group:${item.groupId}` === dragKey);
        if (draggedGroup) actions.run(() => actions.moveGroup(draggedGroup, drop.parentGroupId, drop.position));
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
  const renderMod = (mod: ModSummary, order: number, depth: number, rowIndex: number): ReactElement => {
    const overlay = overlays?.get(mod.profileModId);
    const pending = pendingVersionLabel(overlay);
    const progressPct = overlayProgressPercent(overlay);
    const details = state.versions[mod.profileModId];
    const version = mod.versionSelection.kind === 'pinned' ? `pinned:${mod.versionSelection.versionId}` : 'auto';
    const gameVersions = extractGameVersionTags(mod.tags);
    const categories = modCategoryTags(mod.tags);
    const multiplayer = modMultiplayerRequirement(mod.tags);
    const multiplayerLabel = modMultiplayerLabel(multiplayer);
    const approvalLabel = modApprovalLabel(mod.approvalStatus);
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
      className: `library-mod-row${order % 2 === 0 ? ' library-row-alt' : ''}${!mod.enabled ? ' library-row-disabled' : ''}${selectedIdSet.has(mod.profileModId) ? ' library-row-selected' : ''}${pendingIds.has(mod.profileModId) ? ' library-row-busy' : ''}${progressPct !== undefined ? ' library-row-progress' : ''}${draggingKey === `mod:${mod.profileModId}` ? ' library-row-dragging' : ''}${depth > 0 ? ' library-row-nested' : ''}`,
      style: rowStyle,
      tabIndex: 0, 'data-mod-id': mod.profileModId, 'aria-selected': selectedIdSet.has(mod.profileModId),
      'data-import-new': state.newImportRowId === mod.profileModId || undefined,
      'data-drop-side': dropTarget?.key === `mod:${mod.profileModId}` ? dropTarget.side : undefined,
      onContextMenu: (event: React.MouseEvent) => {
        if (!selectedIdSet.has(mod.profileModId)) {
          setSelected([mod.profileModId]);
          lastClickedId.current = mod.profileModId;
        }
        openContextMenu(event, modMenu(mod));
      },
      onClick: (event: React.MouseEvent) => {
        if (Date.now() < suppressClickUntil.current) return;
        if (event.shiftKey && lastClickedId.current) {
          const from = visibleOrderIds.indexOf(lastClickedId.current);
          const to = visibleOrderIds.indexOf(mod.profileModId);
          if (from >= 0 && to >= 0) {
            const [start, end] = from < to ? [from, to] : [to, from];
            const range = visibleOrderIds.slice(start, end + 1);
            setSelected(current => [...new Set([...current, ...range])]);
            return;
          }
        }
        lastClickedId.current = mod.profileModId;
        if (multiSelect || event.ctrlKey || event.metaKey) toggleSelected(mod.profileModId);
        else setSelected([mod.profileModId]);
      },
      onPointerDown: (event: React.PointerEvent) => beginPointerDrag(event, `mod:${mod.profileModId}`, mod.displayName, false),
      onKeyDown: (event: React.KeyboardEvent<HTMLTableRowElement>) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === ' ') {
          event.preventDefault();
          if (multiSelect) toggleSelected(mod.profileModId);
          else if (writable) actions.run(() => actions.setEnabled(mod, !mod.enabled));
        } else if (event.key === 'Enter') { event.preventDefault(); toggleSelected(mod.profileModId); }
        else if (event.key === 'Delete' && writable) {
          event.preventDefault(); confirm(tr('移除模组', 'Remove mod'), tr(`从当前配置中移除“${mod.displayName}”？`, `Remove “${mod.displayName}” from this profile?`), () => actions.removeMods([mod.profileModId]), tr('移除', 'Remove'));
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
      multiSelect
        ? h(Antd.Checkbox, { checked: selectedIdSet.has(mod.profileModId),
          onClick: (event: React.MouseEvent) => event.stopPropagation(), onChange: () => toggleSelected(mod.profileModId) },
          h('span', { className: 'library-sr-only' }, tr(`选择 ${mod.displayName}`, `Select ${mod.displayName}`)))
        : h('span', { className: 'mod-order' }, order))),
    h('td', { className: 'library-name-cell' },
      h('div', {
        className: 'library-mod-name',
        style: depth > 0 ? { paddingLeft: Math.min(depth, 4) * 18 } : undefined,
      },
        h(SourceMarker, { key: mod.incarnationId, source: sourceKey, label: sourceDisplayNames[mod.mod.sourceId] ?? mod.mod.sourceId, enabled: mod.enabled }),
        url
          ? h(Antd.Tooltip, { title: tr(`${mod.displayName} · 点击打开 ${sourceDisplayNames[mod.mod.sourceId] ?? mod.mod.sourceId} 主页`, `${mod.displayName} · Open on ${sourceDisplayNames[mod.mod.sourceId] ?? mod.mod.sourceId}`) },
            h('button', {
              type: 'button',
              className: 'mod-name mod-name-link',
              onClick: (event: React.MouseEvent) => {
                event.stopPropagation();
                actions.run(() => actions.openModPage(mod));
              },
            }, h('span', { className: 'mod-name-text' }, mod.displayName), h('span', { className: 'mod-name-ext', 'aria-hidden': true }, icon('ExportOutlined'))))
          : h(Antd.Tooltip, { title: pending ?? `${mod.displayName} · ${sourceDisplayNames[mod.mod.sourceId] ?? mod.mod.sourceId}` },
            h('span', { className: 'mod-name' }, mod.displayName)),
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
                onClick: () => actions.run(() => actions.updateMods([mod.profileModId])),
              }, icon('CloudDownloadOutlined'))) : null,
          isOffline
            ? h(Antd.Tooltip, { title: tr('在线源不可用或已下架', 'The online source is unavailable or the mod was removed') },
              h('span', { className: 'library-warn-icon library-warn-offline', 'aria-label': tr('在线源不可用', 'Online source unavailable') }, icon('DisconnectOutlined'))) : null,
          isLocalMissing
            ? h(Antd.Tooltip, { title: tr('本地文件缺失', 'Local file missing') },
              h('span', { className: 'library-warn-icon library-warn-missing', 'aria-label': tr('本地文件缺失', 'Local file missing') }, icon('ExclamationCircleOutlined'))) : null,
          progressPct !== undefined
            ? h(Antd.Tooltip, { title: pending ?? tr(`下载中 ${progressPct}%`, `Downloading ${progressPct}%`) },
              h('span', { className: 'library-progress-badge', 'aria-label': tr(`进度 ${progressPct}%`, `Progress: ${progressPct}%`) }, `${progressPct}%`))
            : pending
              ? h(Antd.Tooltip, { title: pending }, h('span', { className: 'library-pending-dot', 'aria-label': pending })) : null))),
    h('td', null, gameVersions.length
      ? h(Antd.Tooltip, { title: tr(`标注适配游戏版本：${gameVersions.join('、')}`, `Compatible game versions: ${gameVersions.join(', ')}`) },
        h('span', { className: 'library-game-versions' },
          h('span', { className: 'library-game-version' }, gameVersions[0]),
          gameVersions.length > 1 ? h('small', null, `+${gameVersions.length - 1}`) : null))
      : h('span', { className: 'library-empty-dash' }, '—')),
    h('td', { className: 'library-version-cell', onClick: (event: React.MouseEvent) => event.stopPropagation() },
      h(Antd.Select<string>, { size: 'small', variant: 'borderless', className: `library-version-select${mod.versionSelection.kind === 'pinned' ? ' is-pinned' : ''}`, value: version, options,
        popupMatchSelectWidth: false, disabled: !writable, loading: pendingIds.has(mod.profileModId),
        suffixIcon: !isLocalSource && mod.versionSelection.kind === 'pinned' ? icon('LockOutlined') : undefined,
        'aria-label': tr(`${mod.displayName} 版本`, `Version for ${mod.displayName}`),
        onOpenChange: (open: boolean) => { if (open) actions.run(() => actions.loadVersions(mod, true)); },
        title: mod.appliedVersionId
          ? tr(`已应用 ${formatVersionText(mod.appliedVersionId, mod.appliedDisplayVersion)}`, `Applied: ${formatVersionText(mod.appliedVersionId, mod.appliedDisplayVersion)}`)
          : mod.currentVersionId
            ? tr(`库中最新 ${formatVersionText(mod.currentVersionId, mod.currentDisplayVersion)}；尚未下载或应用`, `Latest in library: ${formatVersionText(mod.currentVersionId, mod.currentDisplayVersion)} (not downloaded or applied)`)
            : tr('没有已知版本', 'No known version'),
        popupRender: (menu: ReactNode) => h('div', null, h('div', { className: 'library-version-hint' }, tr('自动最新 / 固定版本（展开时刷新远端）', 'Auto (latest) or pinned version. Opening this menu checks for updates.')), menu),
        onChange: (value: string) => actions.run(() => actions.setVersion(mod, value)) })),
    h('td', { className: 'library-category-cell' }, isLocalSource
      ? h('span', { className: 'library-category library-category-local', 'data-category': 'local' }, tr('本地', 'Local'))
      : !categories.length ? h('span', { className: 'library-empty-dash' }, '—')
      : h(Antd.Tooltip, { title: categories.map(modCategoryLabel).join(' · ') },
        h('div', { className: 'library-category-list' },
          h('span', { className: 'library-category', 'data-category': categories[0] }, modCategoryLabel(categories[0])),
          categories.length > 1 ? h('span', { className: 'library-category library-category-more' }, `+${categories.length - 1}`) : null))),
    h('td', { className: 'library-metadata', title: multiplayerLabel }, !multiplayer ? h('span', { className: 'library-empty-dash' }, '—')
      : h('span', { className: 'library-metadata-badge', 'data-requirement': multiplayer }, multiplayerLabel)),
    h('td', { className: 'library-metadata', title: approvalLabel === '—' ? undefined : approvalLabel }, approvalLabel === '—' ? h('span', { className: 'library-empty-dash' }, '—')
      : h('span', { className: 'library-metadata-badge', 'data-approval': mod.approvalStatus }, approvalLabel)),
    h('td', { className: 'library-switch-cell', onClick: (event: React.MouseEvent) => event.stopPropagation() },
      h(Antd.Switch, { size: 'small', checked: mod.enabled, disabled: !writable, ...{ 'aria-label': tr(`启用 ${mod.displayName}`, `Enable ${mod.displayName}`) },
        onChange: (enabled: boolean) => actions.run(() => actions.setEnabled(mod, enabled)) })),
    roomSync ? h('td', {
      className: 'library-switch-cell',
      title: mod.enabled ? undefined : tr('此模组未启用，不会加入同步。', 'This mod is disabled and will not be shared.'),
      onClick: (event: React.MouseEvent) => event.stopPropagation(),
    }, h(Antd.Checkbox, {
      checked: mod.syncToRoom ?? false, disabled: !writable,
      onChange: event => actions.run(() => actions.setRoomSync(mod, event.target.checked)),
    }, h('span', { className: 'library-sr-only' }, tr(`同步 ${mod.displayName} 到房间`, `Sync ${mod.displayName} to room`)))) : null,
    h('td', { className: 'library-actions-cell', onClick: (event: React.MouseEvent) => event.stopPropagation() },
      h('span', { className: 'mod-row-menu' },
        h(Antd.Dropdown, { menu: modMenu(mod), trigger: ['click'] }, h(Antd.Button, { size: 'small', type: 'text', icon: icon('MoreOutlined'), 'aria-label': tr(`${mod.displayName} 操作`, `Actions for ${mod.displayName}`) })))));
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
    const menu = {
      items: [
        { key: 'add-url', label: tr('导入 / 添加模组到此分组', 'Import or add mods to this group'), icon: icon('PlusOutlined'), disabled: !writable },
        { key: 'add-root', label: tr('新建顶层分组', 'New top-level group'), icon: icon('FolderAddOutlined'), disabled: !writable },
        { key: 'add', label: tr('添加子分组', 'Add subgroup'), icon: icon('FolderAddOutlined'), disabled: !writable },
        { type: 'divider' as const },
        { key: 'enable-group', label: tr(`全部启用本组（${groupModIds.length}）`, `Enable all in group (${groupModIds.length})`), icon: icon('PlayCircleOutlined'), disabled: !writable || !groupModIds.length },
        { key: 'disable-group', label: tr(`全部禁用本组（${groupModIds.length}）`, `Disable all in group (${groupModIds.length})`), icon: icon('PauseCircleOutlined'), disabled: !writable || !groupModIds.length },
        { key: 'select-group', label: tr(`选中本组全部（${groupModIds.length}）`, `Select all in group (${groupModIds.length})`), icon: icon('CheckSquareOutlined'), disabled: !groupModIds.length },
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
        else if (key === 'enable-group') actions.run(() => actions.setBatchEnabled(groupModIds, true));
        else if (key === 'disable-group') actions.run(() => actions.setBatchEnabled(groupModIds, false));
        else if (key === 'select-group') { setMultiSelect(true); setSelected(current => [...new Set([...current, ...groupModIds])]); }
        else if (key === 'rename') ask(tr('重命名分组', 'Rename group'), group.name, value => actions.renameGroup(group, value));
        else if (key === 'remove') confirm(tr('删除分组', 'Delete group'), tr(`删除分组“${group.name}”？其中的模组将保留并变为未分组。包含子分组的分组无法删除。`, `Delete “${group.name}”? Its mods will be kept and become ungrouped. Groups containing subgroups cannot be deleted.`), () => actions.deleteGroup(group), tr('删除分组', 'Delete group'));
        else if (key.startsWith('parent:')) actions.run(() => actions.moveGroup(group, key.slice(7) || undefined, 0));
        else if (key === 'up' || key === 'down') {
          const siblings = state.groups.filter(item => item.parentGroupId === group.parentGroupId).sort((a, b) => a.sortOrder - b.sortOrder);
          const position = siblings.findIndex(item => item.groupId === group.groupId) + (key === 'up' ? -1 : 1);
          if (position >= 0 && position < siblings.length) actions.run(() => actions.moveGroup(group, group.parentGroupId, position));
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
          });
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
      const key = groupBy === 'profile' ? mod.groupId : mod.mod.sourceId;
      const bucket = modsByBucket.get(key);
      if (bucket) bucket.push(mod);
      else modsByBucket.set(key, [mod]);
    }
    if (groupBy === 'profile') {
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
            tableRows.push({ key: `group:${group.groupId}`, kind: 'group', group, depth });
            if (opened.has(group.groupId)) walk(group.groupId, depth + 1);
          }
        }
        const mods = modsByBucket.get(parentId);
        if (mods) {
          if (parentId === undefined && children?.length) {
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
  const allSelected = visibleItems.length > 0 && visibleItems.every(mod => selectedIdSet.has(mod.profileModId));
  const batchButton = (label: string, name: keyof typeof Icons, action: () => void, danger = false, disabledExtra = false): ReactElement => h(Antd.Button,
    { type: 'text', size: 'small', danger, icon: icon(name), disabled: !writable || !selectedIds.length || disabledExtra, onClick: action }, label);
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
    return h('time', { className: 'library-task-time', dateTime: date.toISOString() }, tr(`创建于 ${text}`, `Created ${text}`));
  };
  const describeCommand = (command: string): { label: string; iconName: keyof typeof Icons } => {
    const map: Record<string, { label: string; iconName: keyof typeof Icons }> = {
      'mods.importLocal': { label: tr('导入本地模组', 'Import local mods'), iconName: 'ImportOutlined' },
      'mods.add': { label: tr('添加在线模组', 'Add online mods'), iconName: 'CloudDownloadOutlined' },
      'library.download.apply': { label: tr('下载模组到本地缓存', 'Download mods to cache'), iconName: 'CloudDownloadOutlined' },
      'mods.updateBatch': { label: tr('批量更新模组', 'Update mods'), iconName: 'CloudSyncOutlined' },
      'mods.setVersion': { label: tr('切换模组版本', 'Change mod version'), iconName: 'SwapOutlined' },
      'mods.refreshVersions': { label: tr('刷新远端版本', 'Refresh online versions'), iconName: 'ReloadOutlined' },
      'install.plan': { label: tr('准备安装包', 'Prepare mod package'), iconName: 'InboxOutlined' },
      'mods.pack': { label: tr('打包模组', 'Package mods'), iconName: 'InboxOutlined' },
      'install.apply': { label: tr('安装模组到游戏', 'Install mods to game'), iconName: 'DeploymentUnitOutlined' },
      'install.uninstall': { label: tr('卸载已安装模组', 'Uninstall deployed mods'), iconName: 'DeleteOutlined' },
    };
    return map[command] ?? { label: tr('后台任务', 'Background task'), iconName: 'ThunderboltOutlined' };
  };
  const describeJobState = (jobState: string): { label: string; color: string; tone: 'active' | 'success' | 'warning' | 'error' | 'muted' } => {
    switch (jobState) {
      case 'queued': return { label: tr('排队中', 'Queued'), color: 'default', tone: 'active' };
      case 'preparing': return { label: tr('准备中', 'Preparing'), color: 'processing', tone: 'active' };
      case 'awaiting-approval': return { label: tr('等待确认', 'Awaiting confirmation'), color: 'warning', tone: 'warning' };
      case 'running': return { label: tr('执行中', 'Running'), color: 'processing', tone: 'active' };
      case 'committing': return { label: tr('正在写入配置', 'Saving profile'), color: 'processing', tone: 'active' };
      case 'succeeded': return { label: tr('已完成', 'Completed'), color: 'success', tone: 'success' };
      case 'cancelling': return { label: tr('正在取消', 'Canceling'), color: 'warning', tone: 'warning' };
      case 'cancelled': return { label: tr('已取消', 'Canceled'), color: 'default', tone: 'muted' };
      case 'failed': return { label: tr('执行失败', 'Failed'), color: 'error', tone: 'error' };
      case 'recovery-required': return { label: tr('需要恢复', 'Recovery required'), color: 'warning', tone: 'warning' };
      default: return { label: tr('处理中', 'Processing'), color: 'default', tone: 'muted' };
    }
  };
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
            h('span', { className: 'library-operation-item-name' }, items.find(mod => mod.profileModId === item.profileModId)?.displayName ?? item.profileModId),
            h('span', { className: 'library-operation-item-meta' },
              downloadPhaseLabel(item.transferState ?? operation.state),
              sizeHint ? ` · ${sizeHint}` : '',
              item.resolvedVersion ? ` · ${item.resolvedVersion}` : ''));
        })) : null);
  };
  const renderTask = (task: LibraryTask, createdAtMs: number, operation?: DownloadOverlay): ReactElement => {
    const cmd = describeCommand(task.job.command);
    const st = describeJobState(task.job.state);
    const isTerminal = terminalStates.includes(task.job.state);
    const enrichedJobError = (() => {
      const err = task.job.error;
      if (!err) return undefined;
      const details = err.details && typeof err.details === 'object' ? err.details as Record<string, unknown> : undefined;
      if (details?.failedMod) return err;
      const reasonText = typeof details?.reason === 'string' ? details.reason : '';
      if (!reasonText) return err;
      const matched = items.find(mod => reasonText.includes(mod.profileModId) || reasonText.includes(mod.modId));
      if (!matched) return err;
      return {
        ...err,
        details: {
          ...(details ?? {}),
          failedMod: { profileModId: matched.profileModId, modId: matched.modId, displayName: matched.displayName },
        },
      };
    })();
    const errorInfo = enrichedJobError ? presentUiError(enrichedJobError, 'host') : undefined;
    const isDownload = task.job.command === 'library.download.apply';
    const authorizationUrl = isDownload && task.action?.kind === 'browser-download' && task.action.state === 'pending'
      && typeof task.action.target.authorizationUrl === 'string' ? task.action.target.authorizationUrl : undefined;
    const riskApproval = pendingDownloadRisk(task);
    const riskMod = riskApproval && items.find(mod => mod.profileModId === riskApproval.target.profileModId);
    const riskFile = riskApproval && [riskMod?.displayName, riskApproval.target.displayVersion, riskApproval.target.filename]
      .filter(value => typeof value === 'string' && value.trim()).join(' · ');
    const profileDisplay = profileLabelOf(task.profileId);
    const progress = !isTerminal ? task.progress : undefined;
    const progressDetail = progress ? formatInstallProgressDetail(progress) : '';
    const techLines = [
      tr(`任务命令：${task.job.command}`, `Command: ${task.job.command}`),
      tr(`任务编号：${task.job.jobId}`, `Task ID: ${task.job.jobId}`),
      tr(`目标配置：${profileDisplay !== task.profileId ? `${profileDisplay} (${task.profileId})` : task.profileId}`, `Target profile: ${profileDisplay !== task.profileId ? `${profileDisplay} (${task.profileId})` : task.profileId}`),
      tr(`状态：${task.job.state}`, `State: ${task.job.state}`),
      ...(task.downloadErrorCode ? [tr(`下载错误代码：${task.downloadErrorCode}`, `Download error code: ${task.downloadErrorCode}`)] : []),
      ...(errorInfo?.diagnostics ?? []),
    ];
    return h('article', { className: `library-task-card library-task-card--${st.tone}`, key: task.job.jobId },
      h('div', { className: 'library-task-head' },
        h('div', { className: 'library-task-title-wrap' },
          h('span', { className: `library-task-icon library-task-icon--${st.tone}`, 'aria-hidden': true }, icon(cmd.iconName)),
          h('div', { className: 'library-task-meta' },
            h('div', { className: 'library-task-title-row' },
              h('span', { className: 'library-task-title' }, cmd.label),
              h(Antd.Tag, { color: st.color, className: 'library-task-tag' }, st.label)),
            h('div', { className: 'library-task-sub' },
              h('span', null, tr(`目标配置：${profileDisplay}`, `Target profile: ${profileDisplay}`)),
              renderTaskTime(createdAtMs)))),
        h('div', { className: 'library-task-actions' },
          !isTerminal
            ? h(React.Fragment, null,
              h(Antd.Button, { size: 'small', onClick: () => actions.run(() => actions.cancelTask(task)) },
                task.job.state === 'cancelling' ? tr('强制结束', 'Force stop') : isDownload ? tr('取消下载', 'Cancel download') : tr('取消任务', 'Cancel task')),
              task.job.state === 'cancelling'
                ? h(Antd.Button, { size: 'small', type: 'text', icon: icon('CloseOutlined'),
                  onClick: () => actions.dismissTask(task.job.jobId) }, tr('移除记录', 'Dismiss'))
                : null)
            : h(React.Fragment, null,
              task.job.command === 'mods.importLocal' && (task.job.state === 'failed' || task.job.state === 'recovery-required') && writable && importSupported
                ? h(Antd.Button, { size: 'small', type: 'primary', ghost: true, icon: icon('FileAddOutlined'),
                  onClick: () => { actions.dismissTask(task.job.jobId); actions.run(() => actions.importLocal('file')); } }, tr('重新导入', 'Retry import'))
                : null,
              h(Antd.Button, { size: 'small', type: 'text', icon: icon('CloseOutlined'),
                onClick: () => actions.dismissTask(task.job.jobId) }, tr('移除记录', 'Dismiss'))))),
      progress ? h('div', { className: 'library-task-sub', role: 'status' },
        progress.label, progressDetail ? ` · ${progressDetail}` : '') : null,
      errorInfo ? h('div', { className: `library-task-alert library-task-alert--${st.tone === 'error' ? 'error' : 'warning'}` },
        h('div', { className: 'library-task-alert-title' }, icon('InfoCircleOutlined'), ' ', errorInfo.title),
        h('p', { className: 'library-task-alert-desc' }, errorInfo.description),
        errorInfo.gameDirectoryHref ? h(Antd.Button, {
          size: 'small', href: errorInfo.gameDirectoryHref,
        }, tr('重新选择目录', 'Choose another folder')) : null) : null,
      task.downloadErrorCode ? h('div', { className: 'library-task-alert' },
        h('div', { className: 'library-task-alert-title' }, icon('InfoCircleOutlined'), tr(' 模组已添加，但未能启动缓存下载', ' Mods were added, but the cache download could not start')),
        h('p', { className: 'library-task-alert-desc' }, tr('请重试下载，或展开下方技术详情查看原因。', 'Retry the download or expand Technical details below for more information.'))) : null,
      operation ? renderDownloadProgress(operation) : null,
      riskApproval ? h('div', { className: 'library-task-alert library-task-alert--warning' },
        h('div', { className: 'library-task-alert-title' }, icon('WarningOutlined'), ' ', tr('此文件可能有风险，下载已暂停', 'Potentially harmful file — download paused')),
        riskFile ? h('p', { className: 'library-task-alert-desc' }, riskFile) : null,
        h('p', { className: 'library-task-alert-desc' },
          tr('mod.io 扫描发现此文件可能包含有风险的内容。仅在信任发布者并了解风险时继续。', 'mod.io flagged this file as potentially harmful. Continue only if you trust the publisher and understand the risk.')),
        h(Antd.Button, { size: 'small', style: { marginTop: 6 }, onClick: () => actions.run(() => actions.approveDownloadRisk(task)) },
          tr('了解风险，继续下载', 'I understand the risk — continue download'))) : null,
      authorizationUrl ? h('div', { className: 'library-input-selection' },
        h('div', { className: 'library-selection-title' }, tr('此文件需要先在来源网站完成下载授权。', 'Authorize the download on the source website first.')),
        h(Antd.Button, { size: 'small', icon: icon('ExportOutlined'), onClick: () => actions.run(() => openExternalUrl(authorizationUrl)) }, tr('打开来源下载页面', 'Open source download page'))) : null,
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
            }) }, tr('浏览…', 'Browse…'))),
          h(Antd.Space, null,
            h(Antd.Button, { size: 'small', type: 'primary', className: 'glass-primary-action', disabled: !selectionPaths[task.job.jobId]?.trim(),
              onClick: () => actions.run(() => actions.approveSelection(task, selectionPaths[task.job.jobId])) }, tr('确认导入', 'Confirm import')),
            h(Antd.Button, { size: 'small', onClick: () => actions.run(() => actions.rejectSelection(task)) }, tr('取消选择', 'Cancel selection')))) : null,
      (errorInfo || task.downloadErrorCode || task.job.state === 'failed' || task.job.state === 'recovery-required')
        ? h(TaskDiagnosticExport, { incident: {
          command: task.job.command,
          jobId: task.job.jobId,
          profileId: task.profileId,
          state: task.job.state,
          createdAtMs: createdAtMs > 0 ? createdAtMs : undefined,
          reason: typeof enrichedJobError?.details?.reason === 'string' ? enrichedJobError.details.reason : undefined,
          diagnostics: [
            ...(task.downloadErrorCode ? [task.downloadErrorCode] : []),
            ...(errorInfo?.diagnostics ?? []),
          ],
        } }) : null,
      h('details', { className: 'library-task-details' },
        h('summary', null, tr('查看技术详情（排障用）', 'Technical details (for troubleshooting)')),
        h('pre', null, techLines.join('\n'))));
  };
  const renderUntrackedOperation = (operation: DownloadOverlay): ReactElement => {
    const st = describeJobState(operation.state);
    return h('article', { key: `operation:${operation.operationId}`, className: `library-task-card library-task-card--${st.tone}` },
      h('div', { className: 'library-task-head' },
        h('div', { className: 'library-task-title-wrap' },
          h('span', { className: `library-task-icon library-task-icon--${st.tone}`, 'aria-hidden': true }, icon('CloudDownloadOutlined')),
          h('div', { className: 'library-task-meta' },
            h('div', { className: 'library-task-title-row' },
              h('span', { className: 'library-task-title' }, downloadPhaseLabel(operation.phase, operation.state)),
              h(Antd.Tag, { color: st.color, className: 'library-task-tag' }, st.label)),
            h('div', { className: 'library-task-sub' },
              h('span', null, tr(`进度：${operation.completedUnits} / ${operation.totalUnits} 个模组`, `Progress: ${operation.completedUnits} / ${operation.totalUnits} ${operation.totalUnits === 1 ? 'mod' : 'mods'}`)),
              renderTaskTime(operation.createdAtMs)))),
        operation.jobId && !terminalStates.includes(operation.state)
          ? h(Antd.Button, { size: 'small', onClick: () => actions.run(() => actions.cancelDownload(operation)) }, tr('取消下载', 'Cancel download')) : null),
      renderDownloadProgress(operation));
  };
  const operations = state.content?.operations ?? [];
  const operationByJobId = new Map<string, DownloadOverlay>();
  for (const operation of operations) if (operation.jobId) operationByJobId.set(operation.jobId, operation);
  const taskIds = new Set(state.tasks.map(task => task.job.jobId));
  const untrackedOperations = operations.filter(operation => !operation.jobId || !taskIds.has(operation.jobId));
  const hasTerminalTasks = state.tasks.some(task => terminalStates.includes(task.job.state));
  const taskRows = [
    ...state.tasks.map(task => ({ createdAtMs: parseTaskTime(task.job.createdAt), task })),
    ...untrackedOperations.map(operation => ({ createdAtMs: operation.createdAtMs, operation })),
  ].sort((a, b) => b.createdAtMs - a.createdAtMs);
  const taskContent = h('div', { className: 'library-task-list' }, taskRows.map(row =>
    'task' in row ? renderTask(row.task, row.createdAtMs, operationByJobId.get(row.task.job.jobId)) : renderUntrackedOperation(row.operation)));
  const hasTasks = state.tasks.length > 0 || operations.length > 0;
  React.useEffect(() => {
    if (!hasTasks) setTasksOpen(false);
  }, [hasTasks]);
  const hasPendingDownloadRisk = state.tasks.some(task => pendingDownloadRisk(task) !== undefined);
  const activeTaskCount = state.tasks.filter(task => !terminalStates.includes(task.job.state) && task.job.state !== 'awaiting-approval').length
    + untrackedOperations.filter(op => !terminalStates.includes(op.state) && op.state !== 'awaiting-approval').length;
  const awaitingTaskCount = state.tasks.filter(task => task.job.state === 'awaiting-approval').length
    + untrackedOperations.filter(operation => operation.state === 'awaiting-approval').length;
  const succeededTaskCount = state.tasks.filter(task => task.job.state === 'succeeded' && !task.downloadErrorCode).length;
  const problemTaskCount = state.tasks.filter(task => task.downloadErrorCode || task.job.state === 'failed' || task.job.state === 'recovery-required').length;
  const activeJobs = new Set([
    ...state.tasks.filter(task => !terminalStates.includes(task.job.state)).map(task => task.job.jobId),
    ...operations.filter(operation => !terminalStates.includes(operation.state)).map(operation => operation.jobId ?? operation.operationId),
  ]);
  const toolbarSelect = {
    variant: 'borderless' as const,
    placement: 'bottomLeft' as const,
    popupMatchSelectWidth: false,
    classNames: { popup: { root: 'library-picker-menu' } },
    menuItemSelectedIcon: icon('CheckOutlined'),
  };
  const toolbarNode = h('div', { className: 'library-toolbar', role: 'group', 'aria-label': tr('游戏与配置操作', 'Game and profile controls') },
    h(Antd.Select<string>, { ...toolbarSelect, className: 'library-picker library-game-select', 'aria-label': tr('游戏', 'Game'), value: state.gameId || undefined,
      labelRender: item => item.value === 'game:drg' ? h('span', { className: 'library-sr-only' }, item.label) : item.label,
      prefix: h('span', { className: `library-game-emblem${currentGame?.gameId === 'game:drg' ? ' library-game-emblem--drg' : ''}`, 'aria-hidden': true }),
      options: state.games.map(game => ({ value: game.gameId, label: game.displayName })), onChange: (id: string) => actions.run(async () => {
        if (id === currentGame?.gameId) return;
        const change = currentGame && page === 'mods' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
          ? { from: currentGame, to: id, revealing: false } : undefined;
        setGameChange(change);
        let selected = false;
        try { await actions.selectGame(id); selected = getSnapshot().gameId === id; }
        finally { if (change) setGameChange(active => active !== change ? active : selected ? { ...change, revealing: true } : undefined); }
      }), placeholder: tr('选择游戏', 'Select game') }),
    h('span', { className: 'library-context-slash', 'aria-hidden': true }, '/'),
    h('div', { className: 'library-profile-switcher' },
      h(Antd.Select<string>, { ...toolbarSelect, className: 'library-picker library-profile-select', 'aria-label': tr('配置', 'Profile'), value: state.profileId || undefined,
        prefix: h('span', { className: 'library-profile-label', 'aria-hidden': true }, tr('配置', 'Profile')),
        options: state.profiles.map(item => ({ value: item.profileId, label: item.displayName })), onChange: (id: string) => actions.run(() => actions.selectProfile(id)), placeholder: tr('选择配置', 'Select profile') }),
      h(Antd.Button, { type: 'text', className: 'library-profile-edit', icon: icon('EditOutlined'),
        title: tr('管理配置', 'Manage profiles'), 'aria-label': tr('管理配置', 'Manage profiles'), disabled: !state.gameId, onClick: () => setProfilesOpen(true) })),
    h('div', { className: 'library-toolbar-actions' },
      h(Antd.Button, { icon: icon('PlusOutlined'), className: 'library-add-button', 'aria-label': tr('导入 / 添加模组', 'Import or add mods'),
        disabled: !state.profileId || !writable, onClick: () => openImportModal(importSupported ? 'local' : 'url') }, tr('添加模组', 'Add mods')),
      h(Antd.Button, {
        type: 'primary',
        className: `library-install-button glass-primary-action${progress ? ' is-busy' : ''}${isLaunching ? ' is-launching' : ''}${isApplied && state.deploySweep ? ' library-deploy-sweep' : ''}`,
        'aria-live': 'polite', 'aria-atomic': true,
        title: activeDeployment && !progress ? tr('此游戏的另一配置正在处理模组', 'Another profile for this game is deploying mods') : undefined,
        icon: progress
          ? h(Icons.LoadingOutlined, { spin: true })
          : isLaunching
            ? icon('RocketOutlined')
            : icon(isApplied ? 'CaretRightOutlined' : 'DeploymentUnitOutlined'),
        disabled: !!activeDeployment || (isApplied ? !canLaunchSteam || state.pending : !needsApply || !writable || !state.variantId),
        onClick: () => actions.run(isApplied ? actions.launchGame : actions.quickInstall),
      }, progress
        ? `${progress.label}${progress.percent === undefined ? '' : ` ${progress.percent}%`}`
        : isLaunching
          ? tr('正在启动…', 'Launching…')
          : isApplied
            ? tr('启动游戏', 'Launch game')
            : tr('一键安装', 'Install mods'),
      deployHud?.percent !== undefined ? h('i', { className: 'library-deploy-meter', 'aria-hidden': true, style: { width: `${deployHud.percent}%` } }) : null)));
  const showBannerMessage = Boolean(state.message && state.games.length && (page !== 'mods' || state.profileId));
  const statusPills: Array<{ value: ModStatusFilter; label: string; count: number }> = [
    { value: 'all', label: tr('全部', 'All'), count: items.length },
    { value: 'enabled', label: tr('已启用', 'Enabled'), count: items.filter(mod => mod.enabled).length },
    { value: 'disabled', label: tr('已禁用', 'Disabled'), count: items.filter(mod => !mod.enabled).length },
    { value: 'pending', label: tr('待处理', 'Pending'), count: pendingIds.size },
  ];
  const statusHost = document.getElementById('mc-profile-status');
  const taskStatusNode = page === 'mods' && hasTasks ? h(Antd.Popover, {
    trigger: 'click', placement: 'topLeft', open: tasksOpen, onOpenChange: setTasksOpen, destroyOnHidden: true,
    content: h('section', { id: tasksId, className: 'library-task-popup', 'data-module': 'mintcat.library',
      'aria-label': tr('后台任务与下载', 'Background tasks and downloads'), onKeyDown: closeTasksOnEscape },
      h('div', { className: 'library-task-popup-header' },
        h(Antd.Button, { size: 'small', type: 'link', onClick: () => navigateUi('downloads') }, tr('打开下载管理', 'Open downloads')),
        hasTerminalTasks ? h(Antd.Button, { size: 'small', type: 'link', onClick: actions.clearCompletedTasks }, tr('清除已完成', 'Clear completed')) : null),
      taskContent),
  }, h('button', { type: 'button', ref: tasksButton, className: 'library-task-status-button',
    'aria-expanded': tasksOpen, 'aria-controls': tasksOpen ? tasksId : undefined, onKeyDown: closeTasksOnEscape },
    icon('CloudDownloadOutlined'), tr(`后台任务 ${state.tasks.length} · 下载操作 ${operations.length}`, `Background tasks ${state.tasks.length} · Downloads ${operations.length}`))) : null;
  const activeTransfer = progress?.messageKey === 'download.transferring' && progress.profileModId
    ? operationByJobId.get(progress.jobId ?? '')?.items.find(item => item.profileModId === progress.profileModId && item.transferState === 'downloading')
    : undefined;
  const transferred = formatByteSize(activeTransfer?.downloadedBytes);
  const transferTotal = formatByteSize(activeTransfer?.totalBytes);
  const deployDetail = progress && [formatInstallProgressDetail(progress),
    transferred && transferTotal ? `${transferred} / ${transferTotal}` : transferred].filter(Boolean).join(' · ');
  const deployHudNode = page === 'mods' && (deployHud || deployFeedback) ? h('section', {
    className: 'library-deploy-hud',
    'data-state': deployHud ? (deployHud.kind === 'uninstall' ? 'uninstalling' : 'installing') : deployFeedback?.kind,
    role: 'status',
    'aria-live': 'polite',
  },
    h('div', { className: 'library-deploy-hud-head' },
      h('div', { className: 'library-deploy-hud-main' },
        h('span', { className: 'library-deploy-hud-emblem', 'aria-hidden': true },
          deployHud
            ? h(Icons.LoadingOutlined, { spin: true })
            : deployFeedback?.kind === 'launching'
              ? icon('RocketOutlined')
              : icon('CheckCircleFilled')),
        h('div', { className: 'library-deploy-hud-copy' },
          h('div', { className: 'library-deploy-hud-title-row' },
            h('strong', { className: 'library-deploy-hud-title' }, deployHud ? deployHud.label : deployFeedback?.title),
            deployHud ? h('span', { className: 'library-deploy-hud-step-pill' }, tr(`步骤 ${deployHud.stepIndex} / ${deployHud.totalSteps}`, `Step ${deployHud.stepIndex} / ${deployHud.totalSteps}`)) : null),
          h('span', { className: 'library-deploy-hud-sub', title: deployDetail || undefined }, deployHud
            ? (deployDetail || (deployHud.kind === 'uninstall'
              ? tr(`${profile?.displayName ?? ''} · 正在清理已安装的模组文件并还原目录`, `${profile?.displayName ?? ''} · Cleaning installed mod files and restoring folder`)
              : tr(`${profile?.displayName ?? ''} · ${enabledModCount} 个已启用模组`, `${profile?.displayName ?? ''} · ${enabledModCount} enabled ${enabledModCount === 1 ? 'mod' : 'mods'}`)))
            : deployFeedback?.subtitle))),
      h('div', { className: 'library-deploy-hud-aside' },
        deployHud?.percent !== undefined ? h('span', { className: 'library-deploy-hud-percent' }, `${deployHud.percent}%`) : null,
        deployFeedback?.kind === 'complete' && canLaunchSteam && isApplied
          ? h(Antd.Button, {
            size: 'small',
            type: 'primary',
            className: 'glass-primary-action library-deploy-hud-launch',
            icon: icon('CaretRightOutlined'),
            onClick: () => actions.run(actions.launchGame),
          }, tr('立即启动', 'Launch now'))
          : deployFeedback?.kind === 'complete'
            ? h('span', { className: 'library-deploy-hud-percent library-deploy-hud-percent--done' }, '100%')
            : null)),
    bannerProgress !== undefined ? h('div', { className: 'library-deploy-hud-track', 'aria-hidden': true },
      h('span', { className: 'library-deploy-hud-fill', style: { width: `${bannerProgress}%` } })) : null,
    deployHud ? h('ol', { className: 'library-deploy-hud-steps' },
      ...deployHud.steps.map(step => h('li', { key: step.key, className: `library-deploy-hud-step is-${step.status}` },
        h('span', { className: 'library-deploy-hud-dot', 'aria-hidden': true }, step.status === 'done' ? icon('CheckOutlined') : null),
        h('span', null, step.label)))) : null) : null;
  const listTools = state.games.length ? h(React.Fragment, null,
    deployHudNode,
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
          h('div', { className: 'library-groupby-segmented', role: 'group', 'aria-label': tr('分组方式', 'Group by') },
            h('button', {
              type: 'button',
              className: `library-groupby-opt${groupBy === 'source' ? ' is-active' : ''}`,
              'aria-pressed': groupBy === 'source',
              title: tr('按模组来源自动归类，支持同组拖动排序', 'Group by mod source. Drag within a group to reorder.'),
              onClick: () => { finishDrag(); setGroupByPersisted('source'); },
            }, tr('按来源', 'By source')),
            h('button', {
              type: 'button',
              className: `library-groupby-opt${groupBy === 'profile' ? ' is-active' : ''}`,
              'aria-pressed': groupBy === 'profile',
              title: tr('自定义文件夹分组，支持拖动排序与 Shift 嵌套', 'Use custom groups. Drag to reorder; Shift-drag to nest groups.'),
              onClick: () => { finishDrag(); setGroupByPersisted('profile'); },
            }, tr('自定义分组', 'Custom groups'))),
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
                { key: 'uninstall', label: tr('卸载已安装模组', 'Uninstall deployed mods'), icon: icon('DeleteOutlined'), danger: true, disabled: !!activeDeployment || !state.installationId },
              ] : []),
            ],
            onClick: ({ key }: { key: string }) => {
              if (key === 'update') actions.run(() => actions.checkUpdates());
              else if (key === 'update-all') actions.run(() => actions.updateMods([...updatableIds]));
              else if (key === 'view-conflicts') setConflictsOpen(true);
              else if (key === 'conflicts') actions.run(() => actions.checkConflicts());
              else if (key === 'refresh') actions.run(actions.refresh);
              else if (key === 'new-group') { setGroupByPersisted('profile'); ask(tr('新建分组', 'New group'), '', value => actions.createGroup(value)); }
              else if (key === 'copy-list') actions.run(() => actions.copyModLinks(visibleItems));
              else if (key === 'cleanup') confirm(tr('移除缺失的本地模组', 'Remove missing local mods'), tr('检查并移除当前配置中已丢失的本地模组，不影响在线模组。', 'Remove missing local mods from this profile. Online mods are not affected.'), actions.cleanupMissing, tr('移除', 'Remove'));
              else if (key === 'uninstall') actions.run(actions.quickUninstall);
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
  return h('div', { className: `mod-list-page-card library-page-${page}` },
    toolbar ? createPortal(toolbarNode, toolbar, `library-toolbar:${state.generation}`) : toolbarNode,
    needsApply && statusHost ? createPortal(h('span', { className: 'library-unsaved-badge', role: 'status' }, tr('有尚未安装的更改', 'Changes not installed')), statusHost) : null,
    taskStatusNode && statusHost ? createPortal(taskStatusNode, statusHost) : null,
    showBannerMessage ? typeof state.message === 'string'
      ? h(Antd.Alert, { type: 'info', title: state.message, showIcon: true, closable: true, className: 'library-status' })
      : h(Antd.Alert, { type: 'error', title: state.message.title, description: state.message.description, showIcon: true, className: 'library-status',
        action: h(Antd.Button, { size: 'small', href: state.message.gameDirectoryHref }, tr('重新选择目录', 'Choose another folder')) }) : null,
    page !== 'downloads' && hasPendingDownloadRisk ? h(Antd.Alert, {
      type: 'warning', showIcon: true, className: 'library-status',
      title: tr('有模组下载正在等待风险确认', 'A mod download is awaiting risk confirmation'),
      action: h(Antd.Button, { size: 'small', onClick: () => navigateUi('downloads') }, tr('前往下载管理', 'Open downloads')),
    }) : null,
    missingInstallation ? h(Antd.Alert, {
      type: 'warning', showIcon: true, className: 'library-status',
      title: tr('尚未设置游戏安装目录', 'No game installation folder linked'),
      description: tr('在游戏设置中选择游戏所在的文件夹，点击「验证并关联」，再回来安装模组。', 'Choose the folder where the game is installed in Game settings, click “Verify and link,” then return to install mods.'),
      action: h(Antd.Button, { href: '#/mintcat.library/game-directories', size: 'small' }, tr('前往游戏设置', 'Open game settings')),
    }) : null,
    state.content?.recoveryRequired ? h(Antd.Alert, { type: 'warning', showIcon: true, className: 'library-status',
      title: tr('配置需要恢复，内容修改已锁定', 'This profile needs recovery. Editing is locked.'),
      description: tr('搜索、切换配置和修改所有配置共用的模组名称仍然可用。', 'You can still search, switch profiles, and rename mods across profiles.') }) : null,
    page === 'mods' ? h(FileListArea, {
      targetRef: fileDrop.listRef, scanning: fileDrop.hover === 'list',
      scrollKey: `${state.gameId}/${state.profileId}`,
      restoreReady: state.mods?.profileId === state.profileId,
      initialScrollTop: actions.getScrollTop(`${state.gameId}/${state.profileId}`),
      onScrollTop: actions.setScrollTop,
      className: `library-table-area${items.length > 0 && (multiSelect || selectedIds.length >= 2) ? ' library-table-area--dock-open' : ''}`,
      'data-deploy-activity': bannerActivity || undefined,
      onContextMenu: (event: React.MouseEvent) => {
        if (state.profileId) openContextMenu(event, tableAreaMenu());
      },
      banner: h(GameBanner, { game: currentGame, change: gameChange, activity: bannerActivity, progressPercent: bannerProgress }),
      tools: listTools,
    },
        (state.initializing || state.loading) && !tableRows.length ? h('div', { className: 'library-loading', role: 'status' }, h(Antd.Spin, { size: 'small' }), tr(' 加载中…', ' Loading…')) : null,
        tableRows.length ? h('table', { className: 'library-mod-table', 'aria-label': tr('模组列表', 'Mod list'), 'aria-rowcount': tableRows.length + 1 },
          h('colgroup', null, ...modColumns.map(name => h('col', { key: name, className: `library-col-${name}` }))),
          h('thead', null, h('tr', null,
            h('th', { scope: 'col' }, multiSelect
              ? h(Antd.Checkbox, {
                checked: allSelected,
                indeterminate: selectedIds.length > 0 && !allSelected,
                onChange: () => setSelected(allSelected ? [] : visibleItems.map(mod => mod.profileModId)),
              }, h('span', { className: 'library-sr-only' }, tr('全选可见模组', 'Select all visible mods')))
              : '#'),
            h('th', { scope: 'col' }, h('button', {
              type: 'button',
              className: 'library-sortable-th',
              disabled: !writable || !!state.query.trim(),
              title: tr('点击按名称排序', 'Sort by name'),
              onClick: () => triggerSort(activeSort === 'name-asc' ? 'name-desc' : 'name-asc'),
            }, tr('名称', 'Name'), icon(activeSort === 'name-desc' ? 'SortDescendingOutlined' : 'SortAscendingOutlined'))),
            h('th', { scope: 'col' }, tr('适配游戏', 'Game version')),
            h('th', { scope: 'col' }, tr('模组版本', 'Mod version')),
            h('th', { scope: 'col' }, tr('类别', 'Category')),
            h('th', { scope: 'col' }, tr('多人联机', 'Multiplayer')),
            h('th', { scope: 'col' }, h('button', {
              type: 'button',
              className: 'library-sortable-th',
              disabled: !writable || !!state.query.trim(),
              title: tr('点击按认证状态排序', 'Sort by approval status'),
              onClick: () => triggerSort(activeSort === 'approval-asc' ? 'approval-desc' : 'approval-asc'),
            }, tr('认证', 'Approval'), icon(activeSort === 'approval-desc' ? 'SortDescendingOutlined' : 'SortAscendingOutlined'))),
            h('th', { scope: 'col', className: 'library-th-center' }, tr('启用', 'Enable')),
            roomSync ? h('th', { scope: 'col', className: 'library-th-center', title: roomSyncHint }, tr('房间同步', 'Room sync')) : null,
            h('th', { scope: 'col', 'aria-label': tr('操作', 'Actions') }))),
          h(LibraryTableBody<LibraryRow>, { rows: tableRows, renderRow, bodyRef: tableBody, revealModRef: revealMod,
            columnCount: modColumns.length, newModId: state.newImportRowId })) : null,
        !tableRows.length && !state.loading && !state.initializing ? h('div', { className: 'mc-empty-hero' },
          h('div', { className: 'mc-empty-hero-card' },
            h('div', { className: 'mc-empty-hero-orb', 'aria-hidden': true }, icon(!state.games.length ? 'AppstoreAddOutlined' : state.profileId ? 'InboxOutlined' : 'FolderOpenOutlined')),
            h('h3', { className: 'mc-empty-hero-title' }, !state.games.length ? tr('尚未安装游戏支持插件', 'No game support plugin installed') : state.profileId ? (facets.status === 'all' && !hasFacetFilter ? tr('当前配置暂无模组', 'This profile has no mods') : tr('没有符合筛选的模组', 'No mods match these filters')) : tr('开始配置您的游戏目录', 'Set up your game folder')),
            h('p', { className: 'mc-empty-hero-desc' }, !state.games.length
              ? tr('尚未安装游戏支持插件。安装游戏支持插件后即可关联游戏安装目录并管理模组配置；备份与恢复和 Agent 助手仍可使用。', 'Install a game support plugin to link a game folder and manage mod profiles. Backup & restore and Agent assistant are still available.')
              : state.profileId
                ? (facets.status === 'all' && !hasFacetFilter ? tr('您可以从在线模组来源一键添加、粘贴链接批量添加，或直接拖入、导入本地模组文件。', 'Add mods from an online source, paste multiple mod links, or drag or import local mod files.') : tr('当前筛选条件下没有匹配的模组，请切换或重置筛选条件查看。', 'No mods match these filters. Change or reset the filters to see other mods.'))
                : (state.installations.length ? tr('点击配置选择器旁的编辑按钮，新建或选择配置。', 'Click the edit button next to the profile selector to create or select a profile.') : tr('请先在游戏设置中关联游戏安装目录，再创建配置。', 'Link your game installation folder in Game settings, then create a profile.'))),
            h('div', { className: 'mc-empty-hero-actions' },
              !state.games.length ? h(Antd.Button, { icon: icon('CloudOutlined'), onClick: () => navigateUi('cloud') }, tr('备份与恢复', 'Backup & restore')) : null,
              state.games.length && state.profileId ? h(Antd.Button, { icon: icon('CompassOutlined'), onClick: () => navigateUi('search') }, tr('浏览在线模组', 'Browse online mods')) : null,
              state.games.length && !state.profileId && !state.installations.length ? h(React.Fragment, null,
                h(Antd.Button, { type: 'primary', className: 'glass-primary-action', icon: icon('ThunderboltOutlined'), onClick: () => {
                  window.dispatchEvent(new CustomEvent('mintcat-open-setup', { detail: { step: 'games' } }));
                } }, tr('打开快速设置向导', 'Open quick setup')),
                h(Antd.Button, { icon: icon('ImportOutlined'), onClick: () => {
                  window.dispatchEvent(new CustomEvent('mintcat-open-setup', { detail: { step: 'import', importMode: 'legacy' } }));
                } }, tr('导入旧版数据', 'Import legacy data')),
                h(Antd.Button, { href: '#/mintcat.library/game-directories' }, tr('前往游戏设置', 'Open game settings'))) : null),
            !state.games.length ? h('div', { className: 'mc-empty-bento' },
              h('div', { className: 'mc-empty-bento-item' },
                h('div', { className: 'mc-empty-bento-head' }, icon('AppstoreOutlined'), tr('多配置隔离管理', 'Separate mod profiles')),
                h('span', { className: 'mc-empty-bento-text' }, tr('安装游戏支持插件后支持多套配置切换、拖拽排序与版本固定。', 'Install a game support plugin to switch profiles, drag to reorder mods, and pin versions.'))),
              h('button', { type: 'button', className: 'mc-empty-bento-item', onClick: () => navigateUi('cloud') },
                h('div', { className: 'mc-empty-bento-head' }, icon('CloudUploadOutlined'), tr('备份与旧版导入', 'Backup and legacy import')),
                h('span', { className: 'mc-empty-bento-text' }, tr('可从旧版数据库或便携备份恢复已有模组清单。', 'Restore an existing mod list from a legacy database or a portable backup.')))) : null)) : null) :
      h('div', { className: 'library-management-page' },
        h('div', { className: 'library-management-heading' },
          h('div', null, h('h2', null, tr('下载管理', 'Downloads')),
            h('p', null, tr('查看模组下载、更新与本地导入的实时进度，支持取消进行中的任务或清理历史记录。', 'Track mod downloads, updates, and local imports. Cancel active tasks or clear their history.')))),
        h('div', { className: 'library-task-stats' },
          h('div', { className: 'library-task-stat' },
            h('span', { className: 'library-task-stat-label' }, tr('正在进行', 'In progress')),
            h('strong', { className: 'library-task-stat-value library-task-stat-value--active' }, activeTaskCount)),
          h('div', { className: 'library-task-stat' },
            h('span', { className: 'library-task-stat-label' }, tr('等待确认', 'Awaiting confirmation')),
            h('strong', { className: 'library-task-stat-value library-task-stat-value--warning' }, awaitingTaskCount)),
          h('div', { className: 'library-task-stat' },
            h('span', { className: 'library-task-stat-label' }, tr('已完成', 'Completed')),
            h('strong', { className: 'library-task-stat-value library-task-stat-value--success' }, succeededTaskCount)),
          h('div', { className: 'library-task-stat' },
            h('span', { className: 'library-task-stat-label' }, tr('异常 / 已中断', 'Failed / interrupted')),
            h('strong', { className: 'library-task-stat-value library-task-stat-value--error' }, problemTaskCount))),
        h('section', { className: 'library-jobs-panel' },
          h('div', { className: 'library-panel-header' },
            h('h3', null, tr(`后台任务（${state.tasks.length}）· 活跃下载（${operations.length}）`, `Background tasks (${state.tasks.length}) · Active downloads (${operations.length})`)),
            hasTerminalTasks ? h(Antd.Button, { size: 'small', icon: icon('ClearOutlined'), onClick: () => actions.clearCompletedTasks() }, tr('清除已结束记录', 'Clear finished tasks')) : null),
          hasTasks ? taskContent : h('div', { className: 'library-tasks-empty' },
            h('div', { className: 'library-tasks-empty-orb', 'aria-hidden': true }, icon('CloudDownloadOutlined')),
            h('div', { className: 'library-tasks-empty-title' }, tr('当前没有进行中的下载或后台任务', 'No active downloads or background tasks')),
            h('div', { className: 'library-tasks-empty-desc' }, tr('在线添加、批量更新或本地导入的进度会在这里实时显示。', 'Progress appears here when you add online mods, update mods, or import local files.')),
            h(Antd.Space, { size: 8 },
              h(Antd.Button, { size: 'small', type: 'primary', className: 'glass-primary-action', icon: icon('CompassOutlined'), onClick: () => navigateUi('search') }, tr('浏览在线模组', 'Browse online mods')),
              h(Antd.Button, { size: 'small', icon: icon('ImportOutlined'), onClick: () => navigateUi('local') }, tr('导入本地模组', 'Import local mods')))))),
    page === 'mods' && items.length > 0 && (multiSelect || selectedIds.length >= 2) ? h('div', { className: 'library-floating-dock-wrap' },
      h('div', { className: 'library-floating-dock', role: 'toolbar', 'aria-label': tr('批量操作栏', 'Bulk actions') },
        h('span', { className: 'library-dock-count' }, tr(`已选 ${selectedIds.length} / ${visibleItems.length}`, `Selected ${selectedIds.length} / ${visibleItems.length}`)),
        h(Antd.Button, { size: 'small', type: 'text', icon: icon(allSelected ? 'MinusSquareOutlined' : 'CheckSquareOutlined'),
          onClick: () => setSelected(allSelected ? [] : visibleItems.map(mod => mod.profileModId)) }, allSelected ? tr('取消全选', 'Deselect all') : tr('全选', 'Select all')),
        h(Antd.Button, { size: 'small', type: 'text',
          onClick: () => setSelected(visibleItems.filter(mod => !selectedIdSet.has(mod.profileModId)).map(mod => mod.profileModId)) }, tr('反选', 'Invert selection')),
        h('span', { className: 'library-controls-divider', 'aria-hidden': true }),
        batchButton(tr('启用', 'Enable'), 'PlayCircleOutlined', () => actions.run(() => actions.setBatchEnabled(selectedIds, true))),
        batchButton(tr('禁用', 'Disable'), 'PauseCircleOutlined', () => actions.run(() => actions.setBatchEnabled(selectedIds, false))),
        batchButton(tr('更新', 'Update'), 'CloudDownloadOutlined', () => actions.run(() => actions.updateMods(selectedMods.filter(m => m.mod.sourceId !== 'local').map(m => m.profileModId))), false, !selectedMods.some(m => m.mod.sourceId !== 'local')),
        h(Antd.Dropdown, {
          trigger: ['click'],
          disabled: !writable || !selectedIds.length,
          menu: {
            items: groupChoices,
            onClick: ({ key }: { key: string }) => {
              if (key.startsWith('move:')) moveSelectedToGroup(selectedIds, key.slice(5) || undefined);
            },
          },
        }, h(Antd.Button, { type: 'text', size: 'small', icon: icon('DragOutlined'), disabled: !writable || !selectedIds.length }, tr('移动到分组', 'Move to group'))),
        batchButton(tr('复制链接', 'Copy link'), 'CopyOutlined', () => actions.run(() => actions.copyModLinks(selectedMods)), false, !selectedMods.some(mod => Boolean(modSourceUrl(mod)))),
        batchButton(tr('移除', 'Remove'), 'DeleteOutlined', () => confirm(tr('批量移除模组', 'Remove selected mods'), tr(`从当前配置中移除选中的 ${selectedIds.length} 个模组？`, `Remove ${selectedIds.length} selected ${selectedIds.length === 1 ? 'mod' : 'mods'} from this profile?`), () => actions.removeMods(selectedIds), tr('移除', 'Remove')), true),
        h('span', { className: 'library-controls-divider', 'aria-hidden': true }),
        h(Antd.Button, { size: 'small', type: 'text', icon: icon('CloseOutlined'), onClick: () => { setMultiSelect(false); setSelected([]); } }, tr('退出', 'Exit')))) : null,
    page === 'mods' && (state.games.length || (!statusHost && taskStatusNode)) ? h('div', { className: 'home-footer-bar' },
      items.length ? h(Antd.Checkbox, { checked: multiSelect, onChange: (event: { target: { checked: boolean } }) => { setMultiSelect(event.target.checked); setSelected([]); } }, tr('批量选择', 'Multi-select')) : null,
      !statusHost ? taskStatusNode : null,
      h('span', { className: 'library-footer-spacer' }),
      h('span', { className: 'library-footer-status', role: 'status' },
        state.loading ? tr('正在加载', 'Loading') : state.pending ? tr('正在保存', 'Saving') : state.checkingUpdates ? tr('正在检查更新', 'Checking for updates') : state.checkingConflicts ? tr('正在检测冲突', 'Checking for conflicts') : activeJobs.size ? tr(`${activeJobs.size} 个后台任务进行中`, `Background tasks in progress: ${activeJobs.size}`) : state.content?.recoveryRequired ? tr('配置需要恢复', 'Profile needs recovery') : state.mods ? tr('配置已加载', 'Profile loaded') : tr('等待选择配置', 'Waiting for profile selection')),
      items.length > 0 ? h('span', { className: 'library-enabled-meter', title: tr(`已启用 ${items.filter(mod => mod.enabled).length} / ${items.length}`, `Enabled: ${items.filter(mod => mod.enabled).length} / ${items.length}`) },
        h('span', { className: 'library-enabled-meter-fill', style: { width: `${Math.round(items.filter(mod => mod.enabled).length / items.length * 100)}%` } })) : null,
      h('span', { className: 'count-label' }, tr(`${items.filter(mod => mod.enabled).length} 已启用 · ${state.mods?.total ?? 0} 个模组`, `${items.filter(mod => mod.enabled).length} enabled · ${state.mods?.total ?? 0} ${(state.mods?.total ?? 0) === 1 ? 'mod' : 'mods'}`),
        state.query || facets.status !== 'all' || hasFacetFilter ? tr(` · 显示 ${visibleItems.length}`, ` · Showing ${visibleItems.length}`) : '')) : null,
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
      onCancel: () => setImportModalOpen(false),
      onOk: () => {
        if (onlineSubmitting) return;
        if (importTab === 'url') {
          const urls = parseModUrlLines(urlInput);
          if (!urls.length) return;
          setOnlineSubmitting(true);
          actions.run(async () => {
            try {
              const report = await actions.addModsFromUrls(urls, importTargetGroupId);
              setUrlReport(report);
              if (importTargetGroupId && report.added > 0) setGroupByPersisted('profile');
              if (report.failed.length === 0) setImportModalOpen(false);
            } finally {
              setOnlineSubmitting(false);
            }
          });
          return;
        }
        if (importTab === 'subscribed') {
          const chosen = state.subscribedItems.filter(item => subscribedSelected.includes(item.reference.remoteModId));
          if (!chosen.length) return;
          setOnlineSubmitting(true);
          actions.run(async () => {
            try {
              await actions.addSubscribedMods(chosen, importTargetGroupId);
              if (importTargetGroupId) setGroupByPersisted('profile');
              setImportModalOpen(false);
            } finally {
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
            type: 'button', role: 'tab', 'aria-selected': importTab === 'local',
            className: `library-import-tab${importTab === 'local' ? ' is-active' : ''}`,
            onClick: () => setImportTab('local'),
          }, icon('FileAddOutlined'), tr('本地文件', 'Local files')),
          h('button', {
            type: 'button', role: 'tab', 'aria-selected': importTab === 'url',
            className: `library-import-tab${importTab === 'url' ? ' is-active' : ''}`,
            onClick: () => setImportTab('url'),
          }, icon('LinkOutlined'), tr('链接添加', 'From links')),
          modioSupported ? h('button', {
            type: 'button', role: 'tab', 'aria-selected': importTab === 'subscribed',
            className: `library-import-tab${importTab === 'subscribed' ? ' is-active' : ''}`,
            onClick: () => {
              setImportTab('subscribed');
              if (!state.subscribedItems.length && !state.loadingSubscribed) actions.run(() => actions.loadSubscribed(false));
            },
          }, icon('StarOutlined'), tr('mod.io 订阅', 'mod.io subscriptions')) : null),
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
            placeholder: tr('每行粘贴一个 mod.io / ModCat / Nexus Mods 链接…', 'Paste one mod.io, ModCat, or Nexus Mods link per line…'),
            'aria-label': tr('模组链接列表', 'List of mod links'),
            onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => setUrlInput(event.target.value),
          }),
          h('div', { className: 'library-import-hint' }, tr('添加后将自动下载到本地缓存，稍后点「一键安装」即可写入游戏。', 'Mods download to the local cache automatically. Click Install mods when ready.')),
          urlReport ? h(Antd.Alert, {
            type: urlReport.failed.length ? 'warning' : 'success',
            showIcon: true,
            title: tr(`已添加 ${urlReport.added} 个模组${urlReport.failed.length ? `，${urlReport.failed.length} 个失败` : ''}`, `Added: ${urlReport.added}${urlReport.failed.length ? `, Failed: ${urlReport.failed.length}` : ''}`),
            description: urlReport.failed.length
              ? h('ul', { style: { margin: 0, paddingLeft: 18 } },
                ...urlReport.failed.map(item => h('li', { key: item.url }, tr(`${item.url}：${item.reason}`, `${item.url}: ${item.reason}`))))
              : undefined,
          }) : null,
          urlReport?.added ? h(Antd.Button, { size: 'small', type: 'link', className: 'library-import-downloads-link', onClick: () => navigateUi('downloads') }, tr('查看下载管理', 'View downloads')) : null) : null,
        importTab === 'subscribed' ? h('div', { className: 'library-import-tab-body' },
          h('div', { className: 'library-subscribed-toolbar' },
            h('span', { className: 'library-subscribed-summary' }, state.subscribedItems.length
              ? tr(`共 ${state.subscribedItems.length} 项 · 已选 ${subscribedSelected.length} 项`, `${state.subscribedItems.length} total · ${subscribedSelected.length} selected`)
              : tr('从已关联的 mod.io 账号同步订阅模组', 'Sync subscribed mods from your mod.io account')),
            h(Antd.Space, { size: 6 },
              h(Antd.Button, {
                size: 'small',
                disabled: !state.subscribedItems.length,
                onClick: () => {
                  const availableIds = state.subscribedItems
                    .filter(item => !items.some(mod => mod.mod.sourceId === item.reference.sourceId && mod.mod.remoteModId === item.reference.remoteModId))
                    .map(item => item.reference.remoteModId);
                  setSubscribedSelected(subscribedSelected.length === availableIds.length ? [] : availableIds);
                },
              }, subscribedSelected.length > 0 && subscribedSelected.length === state.subscribedItems.filter(item => !items.some(mod => mod.mod.sourceId === item.reference.sourceId && mod.mod.remoteModId === item.reference.remoteModId)).length ? tr('取消全选', 'Deselect all') : tr('全选', 'Select all')),
              h(Antd.Button, { size: 'small', icon: icon('ReloadOutlined'), loading: state.loadingSubscribed, onClick: () => actions.run(() => actions.loadSubscribed(false)) }, tr('刷新', 'Refresh')))),
          h('div', { className: 'library-subscribed-box' },
            state.loadingSubscribed && !state.subscribedItems.length
              ? h('div', { className: 'library-subscribed-loading' }, h(Antd.Spin, { size: 'small' }), tr('正在读取订阅…', 'Loading subscriptions…'))
              : h(Antd.List<SourceSearchItem>, {
                size: 'small',
                className: 'library-subscribed-list',
                dataSource: state.subscribedItems,
                locale: { emptyText: tr('暂无订阅模组（请先在在线模组或设置中配置 mod.io 凭据）', 'No subscribed mods. Configure your mod.io credential first.') },
                renderItem: (item: SourceSearchItem) => {
                  const id = item.reference.remoteModId;
                  const alreadyInProfile = items.some(mod => mod.mod.sourceId === item.reference.sourceId && mod.mod.remoteModId === id);
                  const checked = subscribedSelected.includes(id);
                  return h(Antd.List.Item, {
                    actions: alreadyInProfile ? [h(Antd.Tag, { key: 'exists' }, tr('已在配置中', 'Already in profile'))] : undefined,
                  },
                    h(Antd.Checkbox, {
                      checked,
                      disabled: alreadyInProfile,
                      onChange: () => setSubscribedSelected(current => checked ? current.filter(v => v !== id) : [...current, id]),
                    }, h('span', null, item.displayName)));
                },
              })),
          state.subscribedNextCursor ? h(Antd.Button, {
            block: true,
            size: 'small',
            loading: state.loadingSubscribed,
            onClick: () => actions.run(() => actions.loadSubscribed(true)),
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
        actions.run(async () => { await current.submit(dialogValue.trim()); setDialog(undefined); });
      } }, h(Antd.Input, { value: dialogValue, autoFocus: true, 'aria-label': dialog?.title, onChange: (event: React.ChangeEvent<HTMLInputElement>) => setDialogValue(event.target.value) })),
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
