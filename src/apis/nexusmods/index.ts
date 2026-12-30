import { remove } from '@tauri-apps/plugin-fs';
import { t } from 'i18next';
import { CacheApi } from '@/apis/CacheApi';
import { DownloadApi, DownloadError } from '@/apis/DownloadApi';
import { IntegrateApi } from '@/apis/IntegrateApi';
import { NetworkApi } from '@/apis/NetworkApi';
import { AuthResolver, NetworkRequestError } from '@/services/network';
import type { CompleteModData } from '@/storage/dao/ModDAO';
import packageJson from '../../../package.json';
import { captureNexusDownloadUrl } from './downloadWebview';
import {
    NEXUSMODS_DRG_DOMAIN,
    NEXUSMODS_PLATFORM,
    NEXUSMODS_ROGUE_CORE_DOMAIN,
    type NexusModsDownloadLink,
    type NexusModsFile,
    type NexusModsModNode,
    type NexusModsParsedUrl,
    type NexusModsSearchParams,
    type NexusModsSearchResult,
    type NexusModsV1Mod,
} from './types';

export * from './types';
export { showNexusModsApiKeyRequiredMessage } from './authPrompt';

const SEARCH_QUERY = `
    query NexusModsSearch($filter: ModsFilter, $sort: [ModsSort!], $offset: Int, $count: Int) {
        mods(filter: $filter, sort: $sort, offset: $offset, count: $count) {
            nodes {
                id uid modId gameId name summary description author downloads endorsements
                version fileSize pictureUrl thumbnailUrl thumbnailLargeUrl createdAt updatedAt
                game { id domainName name }
                uploader { name avatar }
            }
            totalCount
        }
    }
`;

type SearchResponse = {
    data?: { mods?: { nodes: NexusModsModNode[]; totalCount: number } };
    errors?: { message?: string; extensions?: { code?: string } }[];
};

type FileTarget = { domain: string; modId: number; fileId: number };

export class NexusModsAuthenticationRequiredError extends Error {
    constructor() {
        super(t('nexusmods.apiKeyRequired'));
        this.name = 'NexusModsAuthenticationRequiredError';
    }
}

function supportedDomain(domain: string) {
    return domain === NEXUSMODS_DRG_DOMAIN || domain === NEXUSMODS_ROGUE_CORE_DOMAIN;
}

function positiveId(value: number) {
    return Number.isSafeInteger(value) && value > 0;
}

function parseId(value: string | null): number | undefined {
    if (!value || !/^[1-9]\d*$/.test(value)) return undefined;
    const id = Number(value);
    return positiveId(id) ? id : undefined;
}

function modPath(domain: string, modId: number) {
    if (!supportedDomain(domain) || !positiveId(modId)) throw new Error(t('Invalid Mod Link'));
    return `${domain}/mods/${modId}`;
}

function sameFile(target: FileTarget, parsed: NexusModsParsedUrl): parsed is NexusModsParsedUrl & FileTarget {
    return parsed.domain === target.domain && parsed.modId === target.modId && parsed.fileId === target.fileId;
}

function isCdn(host: string) {
    return host === 'nexus-cdn.com' || host.endsWith('.nexus-cdn.com');
}

function trustedCdnUrl(value: string | undefined): string | undefined {
    if (!value) return undefined;
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' || !isCdn(url.hostname) || url.username || url.password || url.port || url.hash) {
            return undefined;
        }
        return url.href;
    } catch {
        return undefined;
    }
}

function fileRank(file: NexusModsFile) {
    const category = file.category_name?.toLowerCase();
    if (file.category_id === 4 || category?.startsWith('old')) return 3;
    if (file.is_primary) return 0;
    if (file.category_id === 1 || category === 'main') return 1;
    return 2;
}

function downloadable(file: NexusModsFile) {
    // Nexus v1 can omit category_name for deleted (6) and archived (7) files.
    return NexusModsApi.getFileId(file) > 0 && file.category_id !== 6 && file.category_id !== 7
        && !/^(?:archived|removed|deleted)$/i.test(file.category_name ?? '');
}

function compareFiles(a: NexusModsFile, b: NexusModsFile) {
    return fileRank(a) - fileRank(b)
        || (b.uploaded_timestamp ?? 0) - (a.uploaded_timestamp ?? 0)
        || NexusModsApi.getFileId(b) - NexusModsApi.getFileId(a);
}

export class NexusModsApi {
    public static async getApiKey(): Promise<string> {
        return (await AuthResolver.get()).getNexusmodsToken();
    }

    public static async isAuthenticated(): Promise<boolean> {
        return !!(await NexusModsApi.getApiKey());
    }

    public static isAuthenticationRequiredError(error: unknown): boolean {
        return error instanceof NexusModsAuthenticationRequiredError
            || (error instanceof NetworkRequestError && error.status === 401);
    }

    public static async checkStatus(): Promise<boolean> {
        try {
            await NexusModsApi.requestJson('/v1/users/validate.json');
            return true;
        } catch {
            return false;
        }
    }

    private static async requestJson<T>(path: string, body?: string): Promise<T> {
        const apikey = await NexusModsApi.getApiKey();
        if (!apikey) throw new NexusModsAuthenticationRequiredError();
        // Only the fixed Nexus API origin may receive the user's key. Neither
        // relay fallback nor redirects may forward it to another host.
        const { data } = await NetworkApi.request<T>({
            url: `https://api.nexusmods.com${path}`,
            method: body ? 'POST' : 'GET',
            headers: {
                apikey,
                Accept: 'application/json',
                'Content-Type': 'application/json',
                'Application-Name': 'MintCat',
                'Application-Version': packageJson.version,
            },
            body,
            redirect: 'error',
            proxyPolicy: 'direct',
            throwOnHttpError: true,
            parseAs: 'json',
        });
        return data;
    }

    public static getModUrl(domain: string, modId: number): string {
        return `https://www.nexusmods.com/${modPath(domain, modId)}`;
    }

    public static getModFilesUrl(domain: string, modId: number, fileId?: number): string {
        const page = `${NexusModsApi.getModUrl(domain, modId)}?tab=files`;
        if (fileId === undefined) return page;
        if (!positiveId(fileId)) throw new Error(t('Invalid Mod Link'));
        return `${page}&file_id=${fileId}`;
    }

    public static parseModLinks(link: string): NexusModsParsedUrl | undefined {
        const input = link?.trim();
        if (!input || /[\s\\]/.test(input)) return undefined;
        // Check the raw path before URL normalization can hide dot segments,
        // credentials, an alternate port or an unexpected trailing path.
        const [path] = input.split(/[?#]/, 1);
        const nxm = /^nxm:\/\/([a-z0-9]+)\/mods\/(\d+)\/files\/(\d+)\/?$/i.exec(path);
        const match = nxm ?? /^https?:\/\/(?:www\.)?nexusmods\.com\/(?:games\/)?([a-z0-9]+)\/mods\/(\d+)(?:\/files\/(\d+))?\/?$/i.exec(path);
        if (!match) return undefined;
        const domain = match[1].toLowerCase();
        const modId = parseId(match[2]);
        if (!supportedDomain(domain) || !modId) return undefined;
        const params = new URL(input).searchParams;
        const fileId = parseId(match[3] ?? params.get('file_id'));
        if ((match[3] || params.has('file_id')) && !fileId) return undefined;
        if (params.getAll('file_id').length > 1 || (match[3] && params.has('file_id'))) return undefined;
        if (!nxm) return { domain, modId, fileId };

        if (input.includes('#') || ['key', 'expires', 'user_id'].some(key => params.getAll(key).length > 1)) return undefined;
        const key = params.get('key');
        const expires = parseId(params.get('expires'));
        const userId = parseId(params.get('user_id'));
        if (params.has('user_id') && !userId) return undefined;
        if (!params.has('key') && !params.has('expires')) return { domain, modId, fileId, userId };
        if (!key || /\s/.test(key) || !expires) return undefined;
        return { domain, modId, fileId, key, expires, userId };
    }

    public static normalizeImageUrl(value: string | undefined): string {
        if (!value?.trim()) return '';
        try {
            const url = new URL(value, 'https://www.nexusmods.com');
            if (url.protocol !== 'https:' || url.username || url.password || url.port) return '';
            if (!isCdn(url.hostname) && url.hostname !== 'nexusmods.com' && !url.hostname.endsWith('.nexusmods.com')) return '';
            return url.origin + url.pathname;
        } catch {
            return '';
        }
    }

    public static async searchMods(params: NexusModsSearchParams): Promise<NexusModsSearchResult> {
        const { page, pageSize, sortBy, sortOrder, domain = NEXUSMODS_DRG_DOMAIN } = params;
        if (!supportedDomain(domain)) throw new Error(t('Invalid Mod Link'));
        const query = params.query?.trim();
        const filter: unknown[] = [{ gameDomainName: [{ value: domain, op: 'EQUALS' }] }];
        // Apply all terms on the server so offsets, totals and the last page
        // describe the same result set, even for broad searches.
        if (query) {
            for (const term of query.split(/\s+/)) {
                const matches = [{ value: term, op: 'MATCHES' }];
                filter.push({ op: 'OR', filter: [
                    { nameStemmed: matches },
                    { name: [{ value: `*${term}*`, op: 'WILDCARD' }] },
                    { description: matches },
                    { author: matches },
                    { uploader: matches },
                ] });
            }
        }
        const relevance = query && (!sortBy || sortBy === 'rating');
        const field = relevance ? 'relevance' : ({
            name: 'name', downloads: 'downloads', subscribers: 'downloads', rating: 'endorsements', date: 'updatedAt',
        }[sortBy ?? 'date']);
        const direction = !relevance && sortOrder === 'asc' ? 'ASC' : 'DESC';
        const variables = {
            filter: { op: 'AND', filter }, sort: [{ [field]: { direction } }], offset: page * pageSize, count: pageSize,
        };
        const response = await NexusModsApi.requestJson<SearchResponse>(
            '/v2/graphql', JSON.stringify({ query: SEARCH_QUERY, variables }),
        );
        if (response?.errors?.some(error => error.extensions?.code === 'UNAUTHENTICATED'
            || error.message?.includes('Please provide an authentication method'))) {
            throw new NexusModsAuthenticationRequiredError();
        }
        const mods = response?.data?.mods;
        if (response?.errors?.length || !Array.isArray(mods?.nodes)) throw new Error(t('nexusmods.searchFailed'));
        const items = mods.nodes.filter(node => positiveId(node?.modId)
            && (!node.game?.domainName || node.game.domainName.toLowerCase() === domain));
        const total = mods.totalCount ?? items.length;
        return { items, total, page, pageSize, hasMore: (page + 1) * pageSize < total };
    }

    public static async getModInfo(domain: string, modId: number): Promise<NexusModsV1Mod> {
        const mod = await NexusModsApi.requestJson<NexusModsV1Mod>(`/v1/games/${modPath(domain, modId)}.json`);
        if (!mod || (mod.mod_id != null && mod.mod_id !== modId) || (mod.domain_name && mod.domain_name !== domain)) {
            throw new Error(t('Fetch Mod Info Error'));
        }
        return mod;
    }

    public static async getModFiles(domain: string, modId: number): Promise<NexusModsFile[]> {
        const data = await NexusModsApi.requestJson<{ files: NexusModsFile[] } | NexusModsFile[]>(
            `/v1/games/${modPath(domain, modId)}/files.json`,
        );
        const files = Array.isArray(data) ? data : data?.files;
        if (!Array.isArray(files)) throw new Error(t('Fetch Mod Info Error'));
        return files.filter(downloadable).sort(compareFiles);
    }

    public static pickDownloadableFile(files: NexusModsFile[], preferredFileId?: number): NexusModsFile | undefined {
        let best: NexusModsFile | undefined;
        for (const file of files) {
            if (!downloadable(file)) continue;
            if (preferredFileId !== undefined) {
                if (NexusModsApi.getFileId(file) === preferredFileId) return file;
            } else if (!best || compareFiles(file, best) < 0) {
                best = file;
            }
        }
        return best;
    }

    public static getFileId(file: NexusModsFile | undefined): number {
        const id = file?.file_id ?? file?.id ?? 0;
        return positiveId(id) ? id : 0;
    }

    public static getFileSizeBytes(file: NexusModsFile | undefined): number {
        const exact = file?.size_in_bytes ?? 0;
        if (positiveId(exact)) return exact;
        // Both legacy size fields are in KiB, independent of the file's size.
        const bytes = Math.round((file?.size_kb ?? file?.size ?? 0) * 1024);
        return positiveId(bytes) ? bytes : 0;
    }

    private static async downloadLink(target: FileTarget, grant?: NexusModsParsedUrl): Promise<string | undefined> {
        const { domain, modId, fileId } = target;
        const path = `/v1/games/${modPath(domain, modId)}/files/${fileId}/download_link.json`;
        const signed = grant?.key && grant.expires > Math.floor(Date.now() / 1000);
        const query = signed ? `?${new URLSearchParams({ key: grant.key, expires: String(grant.expires) })}` : '';
        try {
            const links = await NexusModsApi.requestJson<NexusModsDownloadLink[]>(path + query);
            if (!Array.isArray(links)) throw new Error(t('Download Failed'));
            for (const link of links) {
                const url = trustedCdnUrl(link.URI ?? link.uri);
                if (url) return url;
            }
            if (links.length) throw new Error(t('Download Failed'));
        } catch (error) {
            // A free account needs the per-file grant from the download page.
            // Never retry an invalid API key, a rate limit, or a network error.
            if (!(error instanceof NetworkRequestError) || (error.status !== 403
                && !(signed && (error.status === 400 || error.status === 410)))) throw error;
        }
        return undefined;
    }

    public static async downloadModFile(
        mod: CompleteModData,
        onProgress?: (loaded: number, total: number) => void,
        credential?: NexusModsParsedUrl,
    ): Promise<{ cachePath: string; downloaded: boolean }> {
        const parsed = NexusModsApi.parseModLinks(mod.download?.downloadUrl);
        if (!parsed?.fileId) throw new Error(t('mod.noDownloadableVersion'));
        const { domain, modId, fileId } = parsed;
        const target = { domain, modId, fileId };
        if (mod.nameId !== `${domain}-${modId}` || mod.url !== NexusModsApi.getModUrl(domain, modId)
            || mod.download.downloadUrl !== NexusModsApi.getModFilesUrl(domain, modId, fileId)
            || (credential && !sameFile(target, credential))) {
            throw new Error(t('download.targetChanged'));
        }

        const version = mod.version?.currentVersion || '-';
        const fileSize = mod.download.fileSize || 0;
        const identity = {source: NEXUSMODS_PLATFORM, nameId: mod.nameId, fileId: String(fileId), version} as const;
        let selected: NexusModsFile | undefined;
        const fileDetails = async () => {
            if (selected) return selected;
            const files = await NexusModsApi.getModFiles(domain, modId);
            selected = NexusModsApi.pickDownloadableFile(files, fileId);
            if (!selected) throw new Error(t('mod.noDownloadableVersion'));
            return selected;
        };
        // Offline hits need no key. Only relax the size check for a legacy
        // KiB measurement confirmed by the API, never for an exact byte count.
        let {cachePath, hit} = await CacheApi.checkCacheFile(identity, fileSize, !fileSize);
        if (!hit && fileSize > 0 && fileSize % 1024 === 0) {
            const file = await fileDetails();
            if (!file.size_in_bytes && NexusModsApi.getFileSizeBytes(file) === fileSize) {
                ({cachePath, hit} = await CacheApi.checkCacheFile(identity, fileSize, true));
            }
        }
        if (hit) {
            onProgress?.(fileSize, fileSize);
            return { cachePath, downloaded: false };
        }

        const resolveUrl = async (grant?: NexusModsParsedUrl) => {
            const direct = await NexusModsApi.downloadLink(target, grant);
            if (direct) return direct;
            const file = await fileDetails();
            const captured = await captureNexusDownloadUrl({ ...target, fileName: file.file_name });
            const cdn = trustedCdnUrl(captured);
            if (cdn) return cdn;
            const nxm = NexusModsApi.parseModLinks(captured);
            if (!nxm?.key || !sameFile(target, nxm)) throw new Error(t('download.targetChanged'));
            if (nxm.expires <= Math.floor(Date.now() / 1000)) throw new Error(t('nexusmods.downloadLinkExpired'));
            const url = await NexusModsApi.downloadLink(target, nxm);
            if (!url) throw new Error(t('nexusmods.downloadLinkExpired'));
            return url;
        };
        const download = (url: string) => DownloadApi.downloadFile(
            url, cachePath, { resume: true, timeoutSecs: 900 },
            (loaded, total) => onProgress?.(loaded, total || fileSize),
        );
        const url = await resolveUrl(credential);
        try {
            await download(url);
        } catch (error) {
            // Rust owns transport retries. Refresh only a rejected signed link,
            // once, and only for the already selected file ID.
            if (!(error instanceof DownloadError) || error.errorCode === 'cancelled'
                || ![401, 403, 404, 410].includes(error.httpStatus)) throw error;
            const fresh = await resolveUrl();
            if (fresh === url) throw error;
            await download(fresh);
        }
        if (!await IntegrateApi.validateZipFile(cachePath)) {
            try { await remove(cachePath); } catch { /* best effort */ }
            throw new Error(t('Downloaded file is corrupted'));
        }
        onProgress?.(fileSize, fileSize);
        return { cachePath, downloaded: true };
    }
}
