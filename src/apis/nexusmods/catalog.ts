import {t} from 'i18next';
import {ModApprovalStatus, ModSourceType} from '@/models/mod/types';
import type {ImportMod} from '@/mappers/ModMapper';
import {NetworkRequestError} from '@/services/network';
import type {ModData} from '@/storage/dao/ModDAO';
import {NexusModsApi, type NexusModsFile, type NexusModsParsedUrl} from './index';

// Nexus mod and file IDs are scoped to a game. A bare numeric ID is never enough.
export function nexusIdentity(mod: ModData) {
    const link = mod.url?.startsWith('https://') && NexusModsApi.parseModLinks(mod.url);
    if (!link || String(link.modId) !== mod.nameId) throw new Error(t('Invalid Mod Link'));
    return {domain: link.domain, modId: link.modId};
}

// A missing mod is not the same as a rejected API key, rate limit or network failure.
export function missingNexusMod(error: unknown): undefined {
    if (error instanceof NetworkRequestError && error.status === 404) return undefined;
    throw error;
}

function fileOption(domain: string, modId: number, file: NexusModsFile) {
    const id = NexusModsApi.getFileId(file);
    const version = file.version?.trim();
    return {
        value: String(id), label: version && version !== '-' ? version : file.file_name || `file:${id}`,
        url: NexusModsApi.getModFilesUrl(domain, modId, id), size: NexusModsApi.getFileSizeBytes(file),
    };
}

export async function nexusVersions(mod: ModData) {
    const {domain, modId} = nexusIdentity(mod);
    const files = await NexusModsApi.getModFiles(domain, modId).catch(missingNexusMod) ?? [];
    return files.map(file => {
        const option = fileOption(domain, modId, file);
        return {...option, description: `${option.label} · ${file.name || file.file_name || ''} #${option.value}`};
    });
}

export async function fetchNexusMod({domain, modId, fileId}: NexusModsParsedUrl): Promise<ImportMod> {
    const [mod, files] = await Promise.all([
        NexusModsApi.getModInfo(domain, modId), NexusModsApi.getModFiles(domain, modId),
    ]);
    if (!files.length) throw new Error(t('mod.noDownloadableVersion'));
    const options = files.map(file => fileOption(domain, modId, file));
    const latest = options[0];
    const selected = fileId && options.find(file => file.value === String(fileId));
    if (fileId && !selected) throw new Error(t('install.versionMissing', {version: `#${fileId}`}));
    // The shared row always tracks latest. Only the importing profile owns an explicit file choice.
    return {
        source: ModSourceType.Nexusmods, nameId: String(modId), platformId: modId,
        displayName: mod.name || String(modId), url: NexusModsApi.getModUrl(domain, modId),
        tags: [], approval: ModApprovalStatus.Unknown,
        updated: (files[0].uploaded_timestamp || mod.updated_timestamp || mod.updated_time || 0) * 1000,
        version: latest.label, versions: options.map(v => v.label),
        downloadUrl: latest.url, fileSize: latest.size,
        pin: selected ? {fileId, version: selected.label, size: selected.size} : undefined,
    };
}
