import type {DataNode} from 'antd/es/tree';
import type {CompleteModData} from '@/storage/dao/ModDAO';
import type {ProfileData, ProfileFolderData, ProfileModData, ProfileTreeData, ProfileTreeRow} from '@/storage/dao/ProfileDAO';
import {t} from 'i18next';
import {StorageAPI} from '@/storage';
import {enqueueListWrite, runVersionWrite, waitForListWrites, waitForTreeWrites} from '@/services/ListWrites';
import {IoC} from '@/core/IoC';
import {ProfileService} from '@/services/ProfileService';
import {locked, selectModVersion, type VersionOption} from '@/services/ModVersions';
import {reportError} from '@/services/OperationReport';
import {operationStatus} from '@/services/OperationStatus';
import {ConflictService, type ConflictInfo} from '@/services/ConflictService';
import {ModUpdateService} from '@/services/ModUpdateService';

export interface ModRow {
    online: boolean;
    key: string;
    modId: number;
    profileModId: number;
    title: string;
    url: string;
    tags: string[];
    required: boolean;
    enabled: boolean;
    syncToRoom: boolean;
    savingSync: boolean;
    conflict: ConflictInfo | null;
    sourceType: string;
    approval: string;
    versions: string[];
    switching: boolean;
    displayVersion: string;
    locked: boolean;
    downloadProgress: number;
    lastUpdateDate: number;
    onlineUpdateDate: number;
    onlineAvailable: boolean;
    localNoFound: boolean;
}

function modRow({mod, item, enabled, version, savingSync}: Entry): ModRow {
    const key = `mod-${item.modId}`;
    return {
        online: ModUpdateService.isOnlineMod(mod),
        key,
        modId: item.modId,
        profileModId: item.id,
        title: mod.displayName || mod.originalName || mod.url || mod.nameId || 'Unknown',
        url: mod.url || '',
        tags: (mod.tags ?? []).filter(tag => tag !== 'RequiredByAll'),
        required: mod.tags?.includes('RequiredByAll') ?? false,
        enabled,
        syncToRoom: savingSync ?? item.syncToRoom,
        savingSync: savingSync !== undefined,
        conflict: ConflictService.getConflict(item.modId),
        sourceType: mod.sourceType,
        approval: mod.approvalStatus,
        versions: mod.version?.availableVersions ?? [],
        switching: !!version,
        displayVersion: version?.label || (locked(item) ? item.usedVersion : mod.version?.currentVersion) || '-',
        locked: version ? !version.latest : locked(item),
        downloadProgress: mod.download?.downloadProgress ?? 100,
        lastUpdateDate: mod.status?.lastUpdateDate ?? 0,
        onlineUpdateDate: mod.status?.onlineUpdateDate ?? 0,
        onlineAvailable: mod.status?.isOnlineAvailable ?? true,
        localNoFound: mod.status?.isLocalNotFound ?? false,
    };
}

export type ListChange = 'enabled' | 'metadata' | 'manifest' | 'reconcile';
type ListListener = (store: ModListStore, kind: ListChange) => void;

interface Entry {
    item: ProfileModData;
    mod: CompleteModData;
    searchName: string;
    enabled: boolean;
    enabledRevision?: number;
    savingSync?: boolean;
    version?: {label: string; latest: boolean};
    row?: ModRow;
    node?: DataNode & {key: string; 'data-node-key': string; profileModId: number};
}

/** 一次完整配置读取对应一个索引。筛选只产生视图，不能成为保存、排序或安装的输入。 */
export class ModListStore {
    // modId 只用于库元数据、原生拖动键；行读写和订阅使用 profile_mods.id。
    private readonly rows = new Map<number, Entry>();
    private readonly listeners = new Map<number, Set<() => void>>();
    public revision = 0;
    public readonly entries = new Map<number, Entry>();
    public readonly folders = new Map<string, ProfileFolderData>();
    public enableCount = 0;

    /** 移动、排序和失败回滚只需重读成员关系；遇到新成员或切换配置才重建库索引。 */
    public static async load(previous: ModListStore | undefined, reorderOnly: boolean,
                             stale: () => boolean, changed: ListListener) {
        await waitForTreeWrites();
        if (stale()) return;
        const service = await IoC.get(ProfileService);
        const profile = await service.ensureActiveProfile();
        const profiles = await StorageAPI.getProfiles();
        while (!stale()) {
            const revision = previous?.revision;
            await waitForListWrites(profile.id);
            if (stale()) return;
            const tree = await profiles.getProfileTree(profile.id!);
            if (stale()) return;
            const reuse = reorderOnly && previous?.profile.id === profile.id &&
                tree.orderedMods.every(item => previous.entries.get(item.modId)?.item.id === item.id);
            const source = reuse ? previous : await (await StorageAPI.getMods())
                .getBatchCompleteModDataOptimized(tree.orderedMods.map(item => item.modId));
            if (stale()) return;
            // 读取期间有新的行写入，不能让旧快照覆盖刚提交的开关或版本。
            if (previous?.revision !== revision) continue;
            const list = new ModListStore(profile, tree, source, changed);
            if (Array.isArray(source) && previous?.profile.id !== profile.id) {
                ModUpdateService.batchCheckLocalModCache(source).catch(error =>
                    console.warn('[ModListStore] Local mod check failed', error));
            }
            return list;
        }
    }

    public constructor(public readonly profile: ProfileData, private readonly tree: ProfileTreeData,
                       source: CompleteModData[] | ModListStore, private readonly changed: ListListener) {
        const byId = Array.isArray(source) ? new Map(source.map(mod => [mod.modId, mod])) : undefined;
        for (const item of tree.orderedMods) {
            const previous = source instanceof ModListStore ? source.rows.get(item.id!) : undefined;
            const mod = previous?.mod ?? byId?.get(item.modId);
            if (!mod) throw new Error(`Missing metadata for mod ${item.modId}`);
            const row = previous?.row;
            const reuse = row && previous.item.isEnabled === item.isEnabled &&
                previous.item.usedVersion === item.usedVersion && previous.item.syncToRoom === item.syncToRoom;
            const entry: Entry = {
                item, mod, enabled: !!item.isEnabled, row: reuse ? row : undefined, node: previous?.node,
                searchName: previous?.searchName ?? mod.displayName.toLocaleLowerCase(),
            };
            this.entries.set(item.modId, entry);
            this.rows.set(item.id!, entry);
            if (item.isEnabled) this.enableCount++;
        }
    }

    public selection<T>(keys: string[], select: (item: ProfileModData, mod: CompleteModData) => T): T[] {
        const selected: T[] = [];
        for (const key of keys) {
            if (!key.startsWith('mod-')) continue;
            const entry = this.entries.get(Number(key.slice(4)));
            if (entry) selected.push(select(entry.item, entry.mod));
        }
        return selected;
    }

    public subscribe(id: number, notify: () => void) {
        let listeners = this.listeners.get(id);
        if (!listeners) this.listeners.set(id, listeners = new Set());
        listeners.add(notify);
        return () => {
            listeners.delete(notify);
            if (!listeners.size) this.listeners.delete(id);
        };
    }

    public snapshot(id: number): ModRow {
        const entry = this.rows.get(id)!;
        return entry.row ??= modRow(entry);
    }

    private invalidate(entry: Entry) {
        entry.row = undefined;
        this.listeners.get(entry.item.id!)?.forEach(notify => notify());
    }

    public updateConflict(modId: number) {
        const entry = this.entries.get(modId);
        if (entry) this.invalidate(entry);
    }

    public updateMod(mod: CompleteModData): void {
        const entry = this.entries.get(mod.modId!);
        if (!entry || entry.mod.gameId !== mod.gameId) return;
        const old = entry.mod;
        entry.mod = mod;
        entry.searchName = mod.displayName.toLocaleLowerCase();
        this.invalidate(entry);
        this.changed(this, 'metadata');
        if (entry.item.isEnabled && (entry.version || old.download?.cachePath !== mod.download?.cachePath ||
            old.status?.lastUpdateDate !== mod.status?.lastUpdateDate || old.nameId !== mod.nameId ||
            (entry.item.syncToRoom && old.displayName !== mod.displayName))) {
            this.changed(this, 'manifest');
        }
    }

    private displayEnabled(entry: Entry, enabled: boolean) {
        if (entry.enabled === enabled) return;
        entry.enabled = enabled;
        this.enableCount += enabled ? 1 : -1;
        this.invalidate(entry);
    }

    /** item 是数据库确认的值。连续点击和批量操作相交时，只回滚最后一次意图。 */
    public async setEnabled(ids: number[], enabled: boolean) {
        if (!ids.length) return;
        const revision = ++this.revision;
        for (const id of ids) {
            const entry = this.rows.get(id)!;
            entry.enabledRevision = revision;
            this.displayEnabled(entry, enabled);
        }
        this.changed(this, 'enabled');
        try {
            await enqueueListWrite(async () => {
                const profiles = await StorageAPI.getProfiles();
                if (!await profiles.setModsEnabled(this.profile.id!, ids, enabled)) {
                    throw new Error(`Cannot change ${ids.length} mods in profile ${this.profile.id}`);
                }
                for (const id of ids) this.rows.get(id)!.item.isEnabled = enabled;
            });
            this.changed(this, 'manifest');
        } catch (error) {
            for (const id of ids) {
                const entry = this.rows.get(id)!;
                if (entry.enabledRevision === revision) this.displayEnabled(entry, !!entry.item.isEnabled);
            }
            this.changed(this, 'enabled');
            this.changed(this, 'reconcile');
            reportError(t('profile.treeChangeFailed'), error);
        }
    }

    public async setRoomSync(id: number, syncToRoom: boolean) {
        const entry = this.rows.get(id)!;
        if (entry.savingSync !== undefined) return;
        ++this.revision;
        entry.savingSync = syncToRoom;
        this.invalidate(entry);
        try {
            await enqueueListWrite(async () => {
                const profiles = await StorageAPI.getProfiles();
                if (!await profiles.updateProfileMod(id, {syncToRoom})) {
                    throw new Error(`Cannot change room sync for profile mod ${id}`);
                }
                entry.item.syncToRoom = syncToRoom;
            });
            this.changed(this, 'manifest');
        } catch (error) {
            this.changed(this, 'reconcile');
            reportError(t('roomSync.saveFailed'), error);
        } finally {
            entry.savingSync = undefined;
            this.invalidate(entry);
        }
    }

    public async selectVersion(id: number, option: VersionOption, latest: boolean) {
        const entry = this.rows.get(id)!;
        if (entry.version) return;
        ++this.revision;
        entry.version = {label: option.label, latest};
        this.invalidate(entry);
        try {
            await runVersionWrite(this.profile.id!, async () => {
                await operationStatus(`${t('Switch Version')}: ${entry.mod.displayName} ${option.label}`);
                const mod = await selectModVersion(id, entry.item.modId, option, latest);
                entry.item.usedVersion = latest ? '' : option.label;
                this.updateMod(mod);
            });
        } catch (error) {
            this.changed(this, 'reconcile');
            reportError(`${t('Version switch failed')}: ${entry.mod.displayName}`, error);
        } finally {
            entry.version = undefined;
            this.invalidate(entry);
        }
    }

    /** 文件落在分组或其成员上时用该分组，空白处用完整树中的第一个分组。 */
    public importFolder(key?: string): ProfileFolderData | undefined {
        if (key?.startsWith('folder-')) return this.folders.get(key);
        const parent = key && this.entries.get(Number(key.slice(4)))?.item.parentFolderId;
        return parent ? this.folders.get(`folder-${parent}`) : this.folders.values().next().value;
    }

    public project(filterList: string[]) {
        const filters = filterList.map(value => ({value, lower: value.toLocaleLowerCase()}));
        const filtering = filters.length > 0 && !filters.some(f => f.value === 'All');
        const matches = ({enabled, mod, searchName}: Entry) => filters.some(({value, lower}) => {
            if (value.startsWith('source:')) return mod.sourceType === value.slice(7);
            if (value.startsWith('enabled:')) return enabled === (value === 'enabled:true');
            return searchName.includes(lower) || mod.approvalStatus === value || mod.tags?.includes(value);
        });
        const visibleKeys = new Set<string>();
        const expandedKeys: string[] = [];
        const leafKeys: string[] = [];
        const visit = (siblings: ProfileTreeRow[]): DataNode[] => {
            const nodes: DataNode[] = [];
            for (const item of siblings) {
                if ('modId' in item) {
                    const entry = this.entries.get(item.modId)!;
                    if (filtering && !matches(entry)) continue;
                    const key = `mod-${item.modId}`;
                    const row = entry.node ??= {key, 'data-node-key': key, profileModId: item.id!, isLeaf: true,
                        title: entry.mod.displayName};
                    visibleKeys.add(row.key);
                    leafKeys.push(row.key);
                    nodes.push(row);
                } else {
                    const key = `folder-${item.id}`;
                    this.folders.set(key, item);
                    expandedKeys.push(key);
                    const children = visit(item.children);
                    if (filtering && !children.length) continue;
                    visibleKeys.add(key);
                    const folder = {key, 'data-node-key': key, title: item.name, isLeaf: false, children};
                    nodes.push(folder);
                }
            }
            return nodes;
        };
        const treeData = visit(this.tree.children);
        const searchExpandedKeys = filtering ? expandedKeys.filter(key => visibleKeys.has(key)) : undefined;
        return {treeData, visibleKeys, leafKeys, expandedKeys, searchExpandedKeys};
    }
}
