import {exists, remove, size} from '@tauri-apps/plugin-fs';
import {t} from 'i18next';
import {CacheApi} from '@/apis/CacheApi';
import {DownloadApi} from '@/apis/DownloadApi';
import {IntegrateApi} from '@/apis/IntegrateApi';
import type {CompleteModData} from '@/storage/dao/ModDAO';
import {isNexusModsDownloadUrl, NexusModsApi, NexusModsDownloadRequiresVisitError, type NexusModsParsedUrl} from './index';
import {nexusIdentity} from './catalog';
import {requestNexusDownload} from './downloadWebview';

async function resolveUrl(domain: string, modId: number, fileId: number, credentials?: NexusModsParsedUrl) {
    const resolve = async (auth?: NexusModsParsedUrl) => {
        const links = await NexusModsApi.getDownloadLinks(domain, modId, fileId, auth);
        const url = links.map(link => link.URI ?? link.uri).find(link => link && isNexusModsDownloadUrl(link));
        if (!url) throw new Error(t('nexus.invalidDownload'));
        return url;
    };
    try {
        return await resolve(credentials);
    } catch (error) {
        if (credentials || !(error instanceof NexusModsDownloadRequiresVisitError)) throw error;
    }
    // Free accounts authorize exactly this file in the official download page.
    const callback = await requestNexusDownload(domain, modId, fileId);
    if (isNexusModsDownloadUrl(callback)) return callback;
    const auth = NexusModsApi.parseModLinks(callback);
    if (!auth?.key || auth.domain !== domain || auth.modId !== modId || auth.fileId !== fileId) {
        throw new Error(t('nexusmods.invalidNxmLink'));
    }
    return resolve(auth);
}

export async function downloadNexusFile(mod: CompleteModData, progress: (loaded: number, total: number) => void,
                                        cancelled: () => boolean, credentials?: NexusModsParsedUrl) {
    const {domain, modId} = nexusIdentity(mod);
    const target = NexusModsApi.parseModLinks(mod.download?.downloadUrl || '');
    if (target?.domain !== domain || target.modId !== modId || !target.fileId) {
        throw new Error(t('download.targetChanged'));
    }
    const {fileId} = target;
    // Keep 0.6 cache identities: different games/files can have identical IDs or version labels.
    const name = `nexusmods-${domain}-${modId}-${fileId}-${modId}`;
    const cachePath = await CacheApi.getModCachePath(name, mod.version.currentVersion);
    const bytes = mod.download.fileSize;
    const valid = async () => (!bytes || await size(cachePath) === bytes) && await IntegrateApi.validateZipFile(cachePath);
    if (await exists(cachePath) && await valid()) return {cachePath, downloaded: false};
    if (cancelled()) throw new Error('Task cancelled');
    const url = await resolveUrl(domain, modId, fileId, credentials);
    if (cancelled()) throw new Error('Task cancelled');
    await DownloadApi.downloadFile(url, cachePath, {resume: true, timeoutSecs: 900}, progress);
    if (!await valid()) {
        await remove(cachePath);
        throw new Error(t('Downloaded file is corrupted'));
    }
    return {cachePath, downloaded: true};
}
