import {t} from 'i18next';
import {exists} from '@tauri-apps/plugin-fs';
import {ModioApi} from '@/apis/modio';
import {MODCAT_PLATFORM, ModcatApi} from '@/apis/modcat';
import {NEXUSMODS_PLATFORM, NexusModsApi, type NexusModsParsedUrl} from '@/apis/nexusmods';
import {CacheApi} from '@/apis/CacheApi';
import {IntegrateApi} from '@/apis/IntegrateApi';
import {StorageAPI} from '@/storage';
import {currentSelection, profilePins, type Pin} from '@/storage/dao/InstallDAO';
import type {CompleteModData} from '@/storage/dao/ModDAO';
import type {ProfileModData} from '@/storage/dao/ProfileDAO';
import {modcatVersions, nexusVersions} from './ModCatalog';
import {ModUpdateService} from './ModUpdateService';

export interface VersionOption {label: string; value: string}
interface FileOption extends VersionOption {url: string; size: number; version?: string}

async function files(mod: CompleteModData): Promise<FileOption[]> {
    if (mod.sourceType === NEXUSMODS_PLATFORM) return nexusVersions(mod.url);
    if (mod.sourceType === MODCAT_PLATFORM) {
        const {versions} = await modcatVersions(mod.nameId);
        return versions.map(v => ({label: v.VersionNumber || v.VersionId, value: v.FilesId,
            url: ModcatApi.getDownloadUrl(v.FilesId), size: Number(v.Files?.Size || 0)}));
    }
    let id = mod.platformId;
    if (!id) {
        id = await ModioApi.resolvePlatformIdByNameId(mod.nameId);
        if (!id) throw new Error(t('Fetch Mod Info Error'));
        if (!await (await StorageAPI.getMods()).updateMod(mod.modId!, {platformId: id})) throw new Error(t('mod.writeFailed'));
        mod.platformId = id;
    }
    const list = await ModioApi.getModFiles(id);
    return list.sort((a, b) => b.date_added - a.date_added || b.id - a.id).map(file => ({
        label: file.version || file.filename, value: String(file.id),
        url: file.download?.binary_url, size: file.filesize,
    }));
}

async function requireMod(modId: number) {
    const mod = await (await StorageAPI.getMods()).getCompleteModData(modId);
    if (!mod) throw new Error(t('Mod Not Found'));
    return mod;
}

export async function listModVersions(modId: number): Promise<VersionOption[]> {
    return (await files(await requireMod(modId))).map(({label, value}) => ({label, value}));
}

async function downloadVersion(mod: CompleteModData, profileModId: number, expected: string,
                               option: VersionOption, pinned: boolean, expectedFileId?: string) {
    const choices = await files(mod);
    let file = choices.find(v => v.label === option.label && (!option.value || v.value === option.value));
    if (!file && pinned && mod.sourceType === NEXUSMODS_PLATFORM) {
        // 0.6 backups only recorded a version string. Never guess between two same-version files.
        const matches = choices.filter(v => v.version === option.label && (!option.value || v.value === option.value));
        if (matches.length === 1) file = {...matches[0], label: option.label};
    }
    if (!file?.url) throw new Error(t('install.versionMissing', {version: option.label}));
    if (!pinned && file !== choices[0]) throw new Error(t('download.targetChanged'));
    return transferVersion(mod, profileModId, expected, file, pinned, expectedFileId);
}

function transferVersion(mod: CompleteModData, profileModId: number, expected: string,
                         file: FileOption, pinned: boolean, expectedFileId?: string, credential?: NexusModsParsedUrl) {
    const modId = mod.modId!;
    const target = {...mod, version: {...mod.version, modId, currentVersion: file.label},
        download: {modId, downloadUrl: file.url, fileSize: file.size, downloadProgress: 0}};
    return ModUpdateService.updateModFile(target, mod,
        {profileModId, expected, expectedFileId, fileId: file.value, pinned}, credential);
}

export async function downloadNexusLink(profileModId: number, modId: number, file: FileOption,
                                        latest: boolean, credential: NexusModsParsedUrl) {
    const expected = await currentSelection(profileModId, modId);
    const mod = await requireMod(modId);
    if (!expected || mod.sourceType !== NEXUSMODS_PLATFORM ||
        mod.url !== NexusModsApi.getModUrl(credential.domain, credential.modId)) {
        throw new Error(t('download.targetChanged'));
    }
    if (expected.version && expected.version !== '-' &&
        (expected.fileId ? expected.fileId !== file.value : expected.version !== file.label)) {
        throw new Error(t('nexusmods.lockedFile'));
    }
    return transferVersion(mod, profileModId, expected.version, file, !latest || !!expected.fileId,
        expected.fileId, credential);
}

export async function selectModVersion(profileModId: number, modId: number, option: VersionOption, latest: boolean) {
    const expected = await currentSelection(profileModId, modId);
    if (expected === undefined) throw new Error(t('download.targetChanged'));
    return downloadVersion(await requireMod(modId), profileModId, expected.version, option, !latest, expected.fileId);
}

export function locked(item: ProfileModData) {
    return !!item.usedVersion && item.usedVersion !== '-';
}

export async function pinsFor(items: ProfileModData[]) {
    const pinned = items.find(locked);
    return pinned ? profilePins(pinned.profileId) : new Map<number, Pin>();
}

function matchesUnpinnedCache(mod: CompleteModData, path: string, version: string) {
    if (!path) return false;
    let name = mod.nameId;
    let fileId: string | undefined;
    if (mod.sourceType === MODCAT_PLATFORM || mod.sourceType === NEXUSMODS_PLATFORM) {
        const parameter = mod.sourceType === MODCAT_PLATFORM ? 'FileId' : 'file_id';
        try {
            fileId = new URL(mod.download?.downloadUrl).searchParams.get(parameter);
            if (!fileId) return false;
            name = `${mod.sourceType}-${name}-${fileId}`;
        } catch {
            return false;
        }
    }
    return CacheApi.matchesModCacheFile(path, name, version, fileId);
}

// Old/imported libraries only know the label. A global current_version does not
// prove the cache matches it: a metadata-only refresh can leave an older ZIP.
export function cachedProfileFile(mod: CompleteModData, item: ProfileModData, pins: Map<number, Pin>): CompleteModData {
    if (!locked(item) || !ModUpdateService.isOnlineMod(mod)) return mod;
    const version = item.usedVersion!;
    const pin = pins.get(item.id!);
    const modId = item.modId;
    const path = mod.download?.cachePath || '';
    const legacy = !pin && matchesUnpinnedCache(mod, path, version);
    const cachePath = pin?.version === version ? pin.cachePath : legacy ? path : '';
    return {...mod, version: {...mod.version, modId, currentVersion: version},
        download: {modId, cachePath, fileSize: pin?.fileSize ?? (legacy ? mod.download.fileSize : 0),
            downloadProgress: cachePath ? 100 : 0, downloadStatus: cachePath ? 'completed' : 'pending'}};
}

export async function profileFile(mod: CompleteModData, item: ProfileModData) {
    return cachedProfileFile(mod, item, await pinsFor([item]));
}

export async function ensurePinnedFile(mod: CompleteModData, item: ProfileModData, pins: Map<number, Pin>) {
    const cached = cachedProfileFile(mod, item, pins);
    const path = cached.download?.cachePath;
    if (path && await exists(path) && await IntegrateApi.validateZipFile(path)) return cached;
    const pin = pins.get(item.id!);
    return downloadVersion(mod, item.id!, item.usedVersion, {label: item.usedVersion, value: pin?.fileId || ''}, true, pin?.fileId);
}
