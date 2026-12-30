import {t} from 'i18next';
import {exists} from '@tauri-apps/plugin-fs';
import {ModioApi} from '@/apis/modio';
import type {ModFile} from '@/apis/modio/ModInfo';
import {CacheApi} from '@/apis/CacheApi';
import {NexusModsApi} from '@/apis/nexusmods';
import {nexusVersions} from '@/apis/nexusmods/catalog';
import {ModSourceType} from '@/models/mod/types';
import {MODCAT_PLATFORM, ModcatApi} from '@/apis/modcat';
import {IntegrateApi} from '@/apis/IntegrateApi';
import {StorageAPI} from '@/storage';
import {currentSelection, profilePins, type Pin} from '@/storage/dao/InstallDAO';
import type {CompleteModData} from '@/storage/dao/ModDAO';
import type {ProfileModData} from '@/storage/dao/ProfileDAO';
import {modcatVersions} from './ModCatalog';
import {ModUpdateService} from './ModUpdateService';

export interface VersionOption {label: string; value: string; description?: string}
interface FileOption extends VersionOption {url: string; size: number; modioFile?: ModFile}

async function files(mod: CompleteModData): Promise<FileOption[]> {
    if (mod.sourceType === ModSourceType.Nexusmods) return nexusVersions(mod);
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
        url: file.download?.binary_url, size: file.filesize, modioFile: file,
    }));
}

async function requireMod(modId: number) {
    const mod = await (await StorageAPI.getMods()).getCompleteModData(modId);
    if (!mod) throw new Error(t('Mod Not Found'));
    return mod;
}

export async function listModVersions(modId: number): Promise<VersionOption[]> {
    return (await files(await requireMod(modId))).map(({label, value, description}) => ({label, value, description}));
}

async function downloadVersion(mod: CompleteModData, profileModId: number, expected: string,
                               option: VersionOption, pinned: boolean, expectedFileId?: string, cancelled?: () => boolean) {
    const choices = await files(mod);
    // Old libraries may only have a file ID as the label. For Nexus the ID is authoritative;
    // a label-only pin must not silently pick one of several files with the same version.
    const nexus = mod.sourceType === ModSourceType.Nexusmods;
    const matches = choices.filter(v => option.value
        ? v.value === option.value && (nexus || v.label === option.label) : v.label === option.label);
    const file = matches.length === 1 ? matches[0] : undefined;
    if (!file?.url) throw new Error(t('install.versionMissing', {version: option.label}));
    if (!pinned && file !== choices[0]) throw new Error(t('download.targetChanged'));
    const modId = mod.modId!;
    const target = {...mod, modioFile: file.modioFile, version: {...mod.version, modId,
        currentVersion: pinned && expectedFileId === file.value ? expected : file.label},
        download: {modId, downloadUrl: file.url, fileSize: file.size, downloadProgress: 0}};
    return ModUpdateService.updateModFile(target, mod, {profileModId, expected, expectedFileId, fileId: file.value, pinned}, cancelled);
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
    const {nameId} = mod;
    if (mod.sourceType === MODCAT_PLATFORM) {
        try {
            const fileId = new URL(mod.download?.downloadUrl).searchParams.get('FileId');
            return !!fileId && CacheApi.matchesModCacheFile(path, `modcat-${nameId}-${fileId}`, version, fileId);
        } catch {
            return false;
        }
    }
    if (mod.sourceType === ModSourceType.Nexusmods) {
        const versions = mod.version?.availableVersions;
        if (!versions?.includes(version) || versions.indexOf(version) !== versions.lastIndexOf(version)) return false;
        const page = NexusModsApi.parseModLinks(mod.url || '');
        const file = NexusModsApi.parseModLinks(mod.download?.downloadUrl || '');
        if (!page || !file?.fileId || page.domain !== file.domain || page.modId !== file.modId ||
            String(file.modId) !== nameId) return false;
        const stem = `nexusmods-${file.domain}-${nameId}-${file.fileId}-${nameId}`;
        return CacheApi.matchesModCacheFile(path, stem, version, String(file.fileId));
    }
    return mod.sourceType === ModSourceType.Modio && CacheApi.matchesModCacheFile(path, nameId, version);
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

export async function ensurePinnedFile(mod: CompleteModData, item: ProfileModData, pins: Map<number, Pin>, cancelled?: () => boolean) {
    const cached = cachedProfileFile(mod, item, pins);
    const path = cached.download?.cachePath;
    if (path && await exists(path) && await IntegrateApi.validateZipFile(path)) return cached;
    const pin = pins.get(item.id!);
    return downloadVersion(mod, item.id!, item.usedVersion, {label: item.usedVersion, value: pin?.fileId || ''}, true, pin?.fileId, cancelled);
}
