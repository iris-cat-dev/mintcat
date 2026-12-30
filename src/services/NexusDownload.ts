import {t} from 'i18next';
import {emitTo, listen} from '@tauri-apps/api/event';
import {getCurrentWindow} from '@tauri-apps/api/window';
import {NexusModsApi, type NexusModsParsedUrl} from '@/apis/nexusmods';
import {ModSourceType} from '@/models/mod/types';
import {StorageAPI} from '@/storage';
import {currentSelection} from '@/storage/dao/InstallDAO';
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
}

async function download({profileId, auth, version, size}: ManagerRequest) {
    const {domain, modId, fileId} = auth;
    const mods = await StorageAPI.getMods();
    const record = await mods.getModByUrl(NexusModsApi.getModUrl(domain, modId));
    if (!fileId || record?.sourceType !== ModSourceType.Nexusmods) throw new Error(t('download.targetChanged'));
    const id = record.modId!;
    const member = await (await StorageAPI.getProfiles()).getProfileMod(profileId, id);
    if (!member?.id) throw new Error(t('download.targetChanged'));
    const [mod, selected] = await Promise.all([mods.getCompleteModData(id), currentSelection(member.id, id)]);
    if (!mod || !selected || mod.url !== record.url) throw new Error(t('download.targetChanged'));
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
