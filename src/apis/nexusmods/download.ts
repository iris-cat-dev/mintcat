import {remove, size} from '@tauri-apps/plugin-fs';
import {t} from 'i18next';
import {CacheApi} from '@/apis/CacheApi';
import {DownloadApi, DownloadError} from '@/apis/DownloadApi';
import {IntegrateApi} from '@/apis/IntegrateApi';
import type {CompleteModData} from '@/storage/dao/ModDAO';
import {
    isNexusModsDownloadUrl, NexusModsApi, NexusModsDownloadRequiresVisitError,
    type NexusModsFile, type NexusModsParsedUrl,
} from './index';
import {nexusIdentity} from './catalog';
import {requestNexusDownload} from './downloadWebview';

async function resolveUrl(domain: string, modId: number, fileId: number, cancelled: () => boolean,
                          files?: NexusModsFile[], credentials?: NexusModsParsedUrl) {
    const resolve = async (auth?: NexusModsParsedUrl) => {
        const links = await NexusModsApi.getDownloadLinks(domain, modId, fileId, auth);
        return links[0].URI ?? links[0].uri;
    };
    try {
        return await resolve(credentials);
    } catch (error) {
        if (credentials || !(error instanceof NexusModsDownloadRequiresVisitError)) throw error;
    }
    // Free accounts authorize exactly this file in the official download page.
    if (cancelled()) throw new Error('Task cancelled');
    const callback = await requestNexusDownload(domain, modId, fileId, files);
    if (cancelled()) throw new Error('Task cancelled');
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
    if (target?.domain !== domain || target.modId !== modId || !target.fileId
        || mod.download.downloadUrl.split('#', 1)[0] !== NexusModsApi.getModFilesUrl(domain, modId, target.fileId)
        || (credentials && (credentials.domain !== domain || credentials.modId !== modId || credentials.fileId !== target.fileId))) {
        throw new Error(t('download.targetChanged'));
    }
    const {fileId} = target;
    const identity = {
        source: 'nexusmods', nameId: mod.nameId, domain, fileId: String(fileId),
        version: mod.version?.currentVersion || '-',
    } as const;
    let bytes = mod.download.fileSize || 0;
    let approximate = false;
    let {cachePath, hit} = await CacheApi.checkCacheFile(identity, bytes, !bytes);
    if (hit) return {cachePath, downloaded: false};
    if (cancelled()) throw new Error('Task cancelled');

    // Never relax an exact byte count merely because it is a multiple of 1024.
    // Legacy rows do not record precision, so confirm it against this REST file.
    let files: NexusModsFile[] | undefined;
    if (bytes % 1024 === 0) {
        files = await NexusModsApi.getModFiles(domain, modId);
        const file = files.find(candidate => NexusModsApi.getFileId(candidate) === fileId);
        if (!file) throw new Error(t('mod.noDownloadableVersion'));
        const reported = NexusModsApi.getFileSizeBytes(file);
        if (!bytes) bytes = reported;
        approximate = !file.size_in_bytes && bytes === reported;
        if (approximate && bytes) {
            ({cachePath, hit} = await CacheApi.checkCacheFile(identity, bytes, true));
            if (hit) return {cachePath, downloaded: false};
        }
    }
    if (cancelled()) throw new Error('Task cancelled');

    const download = async (url: string) => {
        if (cancelled()) throw new Error('Task cancelled');
        await DownloadApi.downloadFile(url, cachePath, {resume: true, timeoutSecs: 900}, progress);
    };
    const url = await resolveUrl(domain, modId, fileId, cancelled, files, credentials);
    try {
        await download(url);
    } catch (error) {
        // Rust owns transport retries. Only replace a rejected signed URL once,
        // without replaying an nxm key or falling back to a different file.
        if (!(error instanceof DownloadError) || error.errorCode === 'cancelled' || cancelled()
            || ![401, 403, 404, 410].includes(error.httpStatus)) throw error;
        const fresh = await resolveUrl(domain, modId, fileId, cancelled, files);
        if (fresh === url) throw error;
        await download(fresh);
    }
    const difference = bytes ? Math.abs(await size(cachePath) - bytes) : 0;
    if (difference >= (approximate ? 1024 : 1) || !await IntegrateApi.validateZipFile(cachePath)) {
        await remove(cachePath);
        throw new Error(t('Downloaded file is corrupted'));
    }
    return {cachePath, downloaded: true};
}
