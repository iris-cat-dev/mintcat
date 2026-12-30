import {t} from 'i18next';
import {exists} from '@tauri-apps/plugin-fs';
import type {Pin} from '@/storage/dao/InstallDAO';
import {StorageAPI} from '@/storage';
import type {CompleteModData} from '@/storage/dao/ModDAO';
import type {ProfileModData} from '@/storage/dao/ProfileDAO';
import {asyncPoolAll} from '@/utils/AsyncPool';
import {ModUpdateService} from './ModUpdateService';
import {MetadataWriteError, refreshOnlineMetadata} from './ModCatalog';
import {ensurePinnedFile, locked, pinsFor} from './ModVersions';
import {reportError, reportIssues, type OperationIssue} from './OperationReport';
import {operationStatus} from './OperationStatus';
import {waitForListWrites} from './ListWrites';

export interface ModEntry {item: ProfileModData; mod: CompleteModData}

export async function loadOrderedMods(items: ProfileModData[]): Promise<ModEntry[]> {
    const dao = await StorageAPI.getMods();
    const data = await dao.getBatchCompleteModDataOptimized(items.map(item => item.modId));
    const byId = new Map(data.map(mod => [mod.modId, mod]));
    return items.map(item => {
        const mod = byId.get(item.modId);
        if (!mod) throw new Error(`${t('Mod Not Found')}: ${item.modId}`);
        return {item, mod};
    });
}

// Resolve only the failed member, never the currently visible selection. Resolve
// fresh URLs but reject a deleted, repurposed or subsequently re-pinned member.
async function retryOne({mod, item}: ModEntry, pin?: Pin): Promise<void> {
    await waitForListWrites(item.profileId);
    const current = await (await StorageAPI.getProfiles()).getProfileMod(item.profileId, item.modId);
    if (!current || current.id !== item.id || current.usedVersion !== item.usedVersion ||
        (locked(current) && (await pinsFor([current])).get(current.id!)?.fileId !== pin?.fileId)) {
        throw new Error(t('download.targetChanged'));
    }
    const [entry] = await loadOrderedMods([current]);
    if (entry.mod.gameId !== mod.gameId || entry.mod.sourceType !== mod.sourceType || entry.mod.nameId !== mod.nameId) {
        throw new Error(t('download.targetChanged'));
    }
    const {issues} = await prepareFiles([entry]);
    if (issues.length) throw new Error(issues[0].reason);
}

/** The worker pool returns results in input order, even if the downloads finish out of order. */
export async function prepareFiles(entries: ModEntry[], installPins?: Map<number, Pin>, cancelled = () => false) {
    const installing = installPins !== undefined;
    const latest = entries.filter(({item, mod}) => !locked(item) && ModUpdateService.isOnlineMod(mod));
    const [pins, catalog] = await Promise.all([
        installPins ?? pinsFor(entries.map(entry => entry.item)),
        refreshOnlineMetadata(latest.map(entry => entry.mod), 3, {fetchTags: !installing, showStatus: false}),
    ]);
    const failures = new Map(catalog.errors.map(({mod, error}) => [mod.modId, error]));
    const {results, errors} = await asyncPoolAll(entries, async ({item, mod}) => {
        if (cancelled()) throw new Error('Task cancelled');
        if (!ModUpdateService.isOnlineMod(mod)) {
            if (!mod.download?.cachePath || !await exists(mod.download.cachePath)) {
                throw new Error(`${t('mod.localPathMissingReadd')}: ${mod.download?.cachePath || mod.url || mod.displayName}`);
            }
            return mod;
        }
        if (locked(item)) return ensurePinnedFile(mod, item, pins, cancelled);
        const target = catalog.updated.get(item.modId) ?? mod;
        const failure = failures.get(item.modId);
        if (failure instanceof MetadataWriteError) throw failure;
        // Offline installation remains possible with an already complete cached file.
        if (installing && !await ModUpdateService.needsOnlineModDownload(target)) return target;
        if (failure) throw failure;
        return ModUpdateService.updateModFile(target, target, undefined, cancelled);
    }, 3);
    const issues: OperationIssue[] = errors.map(({item: entry, error}) => ({
        name: entry.mod.displayName, reason: error.message, detail: error.stack,
        retry: ModUpdateService.isOnlineMod(entry.mod) ? () => retryOne(entry, pins.get(entry.item.id!)) : undefined,
    }));
    return {results, issues};
}

export async function downloadSelection(mods: CompleteModData[], profileId: number): Promise<void> {
    try {
        await waitForListWrites(profileId);
        const ids = new Set(mods.filter(mod => ModUpdateService.isOnlineMod(mod)).map(mod => mod.modId));
        if (!ids.size) return;
        const items = (await (await StorageAPI.getProfiles()).getProfileMods(profileId)).filter(row => ids.has(row.modId));
        if (items.length !== ids.size) throw new Error(t('download.targetChanged'));
        const entries = await loadOrderedMods(items);
        const count = entries.length;
        await operationStatus(t('Batch Download Friendly', {count, concurrency: Math.min(3, count)}));
        const {issues} = await prepareFiles(entries);
        if (issues.length) {
            reportIssues(t('Download Failed'), issues);
            await operationStatus(t('Batch Download Failed Summary', {success: count - issues.length, total: count, failed: issues.length}), 'error');
        } else {
            await operationStatus(t('batch.downloadFinishWithCount', {count}), 'success');
        }
    } catch (error) {
        reportError(t('Download Failed'), error);
        await operationStatus(t('Download Failed'), 'error');
    }
}
