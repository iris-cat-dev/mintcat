import {t} from 'i18next';
import {emitTo, listen} from '@tauri-apps/api/event';
import {getCurrentWindow} from '@tauri-apps/api/window';
import {NexusModsApi, type NexusModsParsedUrl} from '@/apis/nexusmods';
import {ModSourceType} from '@/models/mod/types';
import {StorageAPI} from '@/storage';
import {activeTarget, currentSelection} from '@/storage/dao/InstallDAO';
import {emitVoidEvent} from '@/events';
import {runVersionWrite} from './ListWrites';
import {ModUpdateService} from './ModUpdateService';
import {reportError} from './OperationReport';
import {operationStatus} from './OperationStatus';

interface ManagerRequest {
    profileId: number;
    auth: NexusModsParsedUrl;
    version: string;
    size: number;
    uniqueVersion: boolean;
}

async function download({profileId, auth, version, size, uniqueVersion}: ManagerRequest) {
    const {domain, modId, fileId} = auth;
    const mods = await StorageAPI.getMods();
    const [active, record] = await Promise.all([
        activeTarget(), mods.getModByUrl(NexusModsApi.getModUrl(domain, modId)),
    ]);
    if (!fileId || active?.profileId !== profileId || record?.sourceType !== ModSourceType.Nexusmods ||
        active.gameId !== record.gameId || NexusModsApi.getGameDomain(active.gameName) !== domain) {
        throw new Error(t('download.targetChanged'));
    }
    const id = record.modId!;
    const member = await (await StorageAPI.getProfiles()).getProfileMod(profileId, id);
    if (!member?.id) throw new Error(t('download.targetChanged'));
    const [mod, selected] = await Promise.all([mods.getCompleteModData(id), currentSelection(member.id, id)]);
    if (!mod || !selected || selected.version !== member.usedVersion ||
        mod.url !== record.url || mod.gameId !== active.gameId ||
        mod.sourceType !== ModSourceType.Nexusmods || mod.nameId !== String(modId)) {
        throw new Error(t('download.targetChanged'));
    }
    // An incoming manager link is not permission to replace an existing selection.
    if (selected.version && selected.version !== '-' &&
        (selected.fileId ? selected.fileId !== String(fileId) : !uniqueVersion || selected.version !== version)) {
        throw new Error(t('nexusmods.lockedFile'));
    }
    await ModUpdateService.updateModFile({
        ...mod, nexusAuth: auth, version: {...mod.version, modId: id, currentVersion: version},
        download: {modId: id, downloadUrl: NexusModsApi.getModFilesUrl(domain, modId, fileId), fileSize: size},
    }, mod, {profileModId: member.id, expected: selected.version, expectedFileId: selected.fileId,
        fileId: String(fileId), pinned: true});
    await operationStatus(t('nexus.downloaded', {name: mod.displayName}), 'success');
}

function start(request: ManagerRequest) {
    return runVersionWrite(request.profileId, () => download(request))
        .catch(error => reportError(t('Download Failed'), error))
        .finally(() => emitVoidEvent('mods-added'));
}

// Only the main window can commit receipts. Forward a pasted manager link directly to it,
// never through the debuggable event bus, window URLs, task queue or SQLite.
export function listenForManagerDownloads() {
    return listen<ManagerRequest>('nexus-manager-download', event => start(event.payload), {target: 'main'});
}

export function downloadManagerFile(request: ManagerRequest) {
    return getCurrentWindow().label === 'main' ? start(request) : emitTo('main', 'nexus-manager-download', request);
}
