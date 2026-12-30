import {message} from 'antd';
import {t} from 'i18next';
import {save} from '@tauri-apps/plugin-dialog';
import {copyFile, exists} from '@tauri-apps/plugin-fs';
import {revealItemInDir} from '@tauri-apps/plugin-opener';
import {ModSourceType} from '@/models/mod/types';
import {ClipboardApi} from '@/apis/ClipboardApi';
import {StorageAPI} from '@/storage';
import {installHashes} from '@/storage/dao/InstallDAO';
import type {CompleteModData} from '@/storage/dao/ModDAO';
import type {ProfileModData} from '@/storage/dao/ProfileDAO';
import {getInternalAssetPaths} from '@/services/InternalAssetService';
import {computeInstallManifestHash, getRoomSyncOptions} from '@/services/InstallManifest';
import {ModUpdateService} from '@/services/ModUpdateService';
import {refreshOnlineMetadata} from '@/services/ModCatalog';
import {cachedProfileFile, pinsFor, profileFile} from '@/services/ModVersions';
import {reportError} from '@/services/OperationReport';
import {isUe4ssEnabled} from '@/utils/Ue4ssSetting';
import type {ModListStore} from './ModListStore';

/** 使用完整、有序、已写入的成员计算清单；筛选结果和乐观开关不参与。 */
export async function readInstallState(list: ModListStore, stale: () => boolean) {
    const {id, gameId} = list.profile;
    const [settings, games, {savedHash, installedHash}] = await Promise.all([
        StorageAPI.getSettings(), StorageAPI.getGames(), installHashes(id!, gameId),
    ]);
    const [activeGame, ue4ss, compressModPak] = await Promise.all([
        games.getActiveGame(), settings.getValue('ue4ss'), settings.getIntegratorCompressModPak(),
    ]);
    if (stale() || activeGame?.id !== gameId) return;
    const ue4ssEnabled = isUe4ssEnabled(ue4ss);
    const enabledProfileMods: ProfileModData[] = [];
    const enabledMods: CompleteModData[] = [];
    for (const {item, mod} of list.entries.values()) {
        if (!item.isEnabled) continue;
        enabledProfileMods.push(item);
        enabledMods.push(mod);
    }
    const room = await getRoomSyncOptions(activeGame.installPath, ue4ssEnabled, enabledProfileMods);
    if (stale()) return;
    let hasUnsavedChanges = !savedHash || savedHash !== installedHash;
    if (!hasUnsavedChanges) {
        const game = activeGame.name?.toLowerCase() === 'rc' ? 'rc' : 'drg';
        const [assetPaths, pins] = await Promise.all([
            getInternalAssetPaths(game, ue4ssEnabled, room.receiverOnly),
            pinsFor(enabledProfileMods),
        ]);
        for (let i = 0; i < enabledMods.length; i++) {
            enabledMods[i] = cachedProfileFile(enabledMods[i], enabledProfileMods[i], pins);
        }
        if (stale()) return;
        const hash = await computeInstallManifestHash(
            enabledMods, ue4ssEnabled, compressModPak, assetPaths, room, activeGame.installPath ?? '',
        );
        hasUnsavedChanges = hash !== savedHash;
    }
    return {hasUnsavedChanges, roomSync: room.status};
}

export async function updateProfileMods(profileId: number, onLoading: (loading: boolean) => void) {
    onLoading(true);
    try {
        const profileMods = await (await StorageAPI.getProfiles()).getProfileMods(profileId);
        const mods = await (await StorageAPI.getMods()).getBatchCompleteModDataOptimized(profileMods.map(item => item.modId));
        await ModUpdateService.batchCheckLocalModCache(mods);
        const {errors} = await refreshOnlineMetadata(mods);
        return !errors.length;
    } finally {
        onLoading(false);
    }
}

export async function copyLinks(mods: CompleteModData[], mode: 'profile' | 'selection' | 'single') {
    try {
        const urls: string[] = [];
        for (const mod of mods) {
            if (mode === 'profile' && !ModUpdateService.isOnlineMod(mod)) continue;
            const url = mod.url || (mode === 'single' && mod.sourceType === ModSourceType.Local ? mod.download?.cachePath : undefined);
            if (url) urls.push(url);
        }
        if (!urls.length) {
            if (mode === 'profile') message.warning(t('tree.noOnlineMods'));
            return;
        }
        await ClipboardApi.writeText(urls.join('\n') + (mode === 'profile' ? '\n' : ''));
        if (mode === 'selection') message.success(t('Copied URL Count', {count: urls.length}));
        else message.success(t('Copied To Clipboard') + (mode === 'single' ? `: ${urls[0]}` : ''));
    } catch (error) {
        reportError(t('Copy Failed'), error);
    }
}

export async function revealLocalMod(mod: CompleteModData) {
    if (mod.sourceType !== ModSourceType.Local) return;
    let failure: unknown;
    for (const path of new Set([mod.url, mod.download?.cachePath])) {
        if (!path) continue;
        try {
            if (!await exists(path)) continue;
            await revealItemInDir(path);
            return;
        } catch (error) {
            failure = error;
        }
    }
    if (failure) reportError(`${t('tree.revealFailed')}: ${mod.displayName}`, failure);
    else message.warning(`${t('File Not Found')}: ${mod.url || mod.download?.cachePath || mod.displayName}`);
}

export async function exportMod(item: ProfileModData) {
    try {
        const data = await (await StorageAPI.getMods()).getCompleteModData(item.modId);
        if (!data) return message.error(t('Mod Not Found'));
        const mod = await profileFile(data, item);
        const {cachePath, downloadStatus} = mod.download ?? {};
        if (!cachePath || downloadStatus !== 'completed') {
            if (downloadStatus === 'downloading') message.warning(t('mod.downloadingPleaseWait'));
            else if (downloadStatus === 'failed') message.error(t('mod.downloadFailedClickUpdateAgain'));
            else message.warning(t('mod.pleaseClickUpdateToDownload'));
            return;
        }
        if (!await exists(cachePath)) return message.error(`${t('File Not Found')}: ${cachePath}`);
        const path = await save({filters: [{name: mod.displayName, extensions: ['zip', 'pak']}]});
        if (!path) return;
        await copyFile(cachePath, path);
        message.success(t('Export Success'));
    } catch (error) {
        reportError(t('Export Failed'), error);
    }
}
