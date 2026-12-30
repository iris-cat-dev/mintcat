import {t} from 'i18next';
import {ModioApi} from '@/apis/modio';
import {ModcatApi, MODCAT_PLATFORM} from '@/apis/modcat';
import {NEXUSMODS_PLATFORM, NexusModsApi} from '@/apis/nexusmods';
import {ModUpdateService} from './ModUpdateService';
import {NetworkRequestError} from './network';
import {ModMapper} from '@/mappers/ModMapper';
import {ModSourceType} from '@/models/mod/types';
import {StorageAPI} from '@/storage';
import type {CompleteModData} from '@/storage/dao/ModDAO';
import {asyncPoolAll} from '@/utils/AsyncPool';
import {TimeUtils} from '@/utils/TimeUtils';
import {operationStatus} from './OperationStatus';
import {reportIssues} from './OperationReport';

export class MetadataWriteError extends Error {
    constructor() {
        super(t('mod.writeFailed'));
    }
}

interface Release {
    changes: Partial<CompleteModData>;
    version: string;
    versions: string[];
    url: string;
    size: number;
    updated: number;
}

export async function modcatVersions(nameId: string) {
    const detail = await ModcatApi.getModDetail(nameId);
    const versions = (detail?.ModVersionEntities ?? []).filter(v => v.FilesId)
        .sort((a, b) => Date.parse(b.CreatedAt) - Date.parse(a.CreatedAt));
    const approved = versions.findIndex(v => v.Status === 'Approved');
    if (approved > 0) versions.unshift(...versions.splice(approved, 1));
    return {detail, versions};
}

export async function nexusVersions(url: string) {
    const target = NexusModsApi.parseModLinks(url);
    if (!target) throw new Error(t('Invalid Mod Link'));
    const {domain, modId} = target;
    try {
        const files = await NexusModsApi.getModFiles(domain, modId);
        return files.map(file => ModMapper.nexusFile(domain, modId, file));
    } catch (error) {
        if (error instanceof NetworkRequestError && error.status === 404) return [];
        throw error;
    }
}

async function nexusRelease(mod: CompleteModData): Promise<Release | undefined> {
    const files = await nexusVersions(mod.url);
    const latest = files[0];
    if (!latest) return;
    return {
        changes: {}, version: latest.label, versions: files.map(file => file.label),
        url: latest.url, size: latest.size, updated: latest.updated || mod.status?.onlineUpdateDate || TimeUtils.now(),
    };
}

function tagChanges(tags: string[]) {
    if (!tags.length) return {};
    const parsed = ModMapper.parseTags(tags);
    return {tags: parsed.tags, approvalStatus: parsed.approval};
}

async function modcatRelease(mod: CompleteModData): Promise<Release | undefined> {
    const {detail, versions} = await modcatVersions(mod.nameId);
    if (!detail) return;
    const latest = versions[0];
    if (!latest) throw new Error(t('mod.noDownloadableVersion'));
    return {
        changes: tagChanges(detail.ModTypeEntities?.map(tag => tag.Types?.TypeName).filter(Boolean) ?? []),
        version: latest.VersionNumber || latest.VersionId || '-',
        versions: versions.map(v => v.VersionNumber || v.VersionId).filter(Boolean),
        url: ModcatApi.getDownloadUrl(latest.FilesId), size: Number(latest.Files?.Size || 0),
        updated: Date.parse(latest.UpdatedAt || latest.CreatedAt) || mod.status?.onlineUpdateDate || TimeUtils.now(),
    };
}

async function modioLookup(mods: CompleteModData[], fetchTags: boolean) {
    const ids = mods.filter(m => m.platformId > 0).map(m => m.platformId);
    const names = mods.filter(m => !m.platformId && m.nameId).map(m => m.nameId);
    const [byId, byName] = await Promise.allSettled([
        ids.length ? ModioApi.getModInfoByIdList(ids) : [],
        names.length ? ModioApi.getModInfoByNameList(names) : [],
    ]);
    const idIndex = new Map(byId.status === 'fulfilled' ? byId.value.map(m => [m.id, m] as const) : []);
    const nameIndex = new Map(byName.status === 'fulfilled' ? byName.value.map(m => [m.name_id, m] as const) : []);
    return async (mod: CompleteModData): Promise<Release | undefined> => {
        const response = mod.platformId > 0 ? byId : byName;
        if (response.status === 'rejected') throw response.reason;
        const info = mod.platformId > 0 ? idIndex.get(mod.platformId) : nameIndex.get(mod.nameId);
        if (!info) return;
        let tags = info.tags?.map(tag => tag.name) ?? [];
        if (info.id && (fetchTags || !tags.length)) {
            const remote = await ModioApi.getModTags(info.id);
            if (remote.length) tags = remote.map(tag => tag.name);
        }
        if (!info.modfile?.download?.binary_url) throw new Error(t('mod.noDownloadableVersion'));
        return {
            changes: {platformId: info.id, nameId: info.name_id || mod.nameId, url: info.profile_url || mod.url,
                originalName: info.name || mod.originalName, ...tagChanges(tags)},
            version: info.modfile.version || info.modfile.filename || '-',
            versions: tags.length ? ModMapper.extractVersions(tags) : mod.version?.availableVersions ?? [],
            url: info.modfile.download.binary_url, size: info.modfile.filesize || 0,
            updated: TimeUtils.fromModio(info.date_updated) || TimeUtils.now(),
        };
    };
}

// Return the committed records to the caller; an installation never reads the whole
// library again after each refresh, or adopts a different profile's selected file.
export async function refreshOnlineMetadata(mods: CompleteModData[], concurrency = 3,
    options: {fetchTags?: boolean; showStatus?: boolean} = {}) {
    const online = mods.filter(ModUpdateService.isOnlineMod);
    const updated = new Map<number, CompleteModData>();
    const errors: Array<{mod: CompleteModData; error: Error}> = [];
    if (!online.length) return {successCount: 0, errors, updated};
    const dao = await StorageAPI.getMods();
    const show = options.showStatus !== false;
    if (show) await operationStatus(t('Batch updating mod count', {count: online.length}));
    const lookup = await modioLookup(online.filter(m => m.sourceType === ModSourceType.Modio), options.fetchTags);
    const batch = await asyncPoolAll(online, async mod => {
        const modId = mod.modId!;
        const release = await (mod.sourceType === NEXUSMODS_PLATFORM ? nexusRelease(mod)
            : mod.sourceType === MODCAT_PLATFORM ? modcatRelease(mod) : lookup(mod));
        if (!release) {
            const status = {modId, isOnlineAvailable: false};
            if (!await dao.upsertModStatus(status)) throw new MetadataWriteError();
            ModUpdateService.publish({...mod, status: {...mod.status, ...status}});
            throw new Error(t('mod.unavailableOrDeletedByAuthor'));
        }
        const version = {modId, currentVersion: release.version, availableVersions: release.versions};
        const status = {modId, onlineUpdateDate: release.updated, isOnlineAvailable: true};
        // Metadata alone is not a download receipt. Invalidate before publishing the new version.
        const changed = release.version !== mod.version?.currentVersion ||
            (mod.sourceType === NEXUSMODS_PLATFORM && release.url !== mod.download?.downloadUrl) ||
            (release.size > 0 && mod.download?.fileSize !== release.size);
        const download = {modId, downloadUrl: release.url, fileSize: release.size,
            ...(changed ? {cachePath: '', downloadProgress: 0, downloadStatus: 'pending'} : {})};
        if ((Object.keys(release.changes).length && !await dao.updateMod(modId, release.changes)) ||
            !await dao.upsertModDownload(download) || !await dao.upsertModVersion(version) ||
            !await dao.upsertModStatus(status)) throw new MetadataWriteError();
        const data = {...mod, ...release.changes, version, download: {...mod.download, ...download},
            status: {...mod.status, ...status}};
        updated.set(modId, data);
        ModUpdateService.publish(data);
    }, concurrency);
    for (const {item, error} of batch.errors) errors.push({mod: item, error});
    if (show && errors.length) reportIssues(t('Update Failed'), errors.map(({mod, error}) => ({
        name: mod.displayName, reason: error.message, detail: error.stack,
    })));
    return {successCount: updated.size, errors, updated};
}
