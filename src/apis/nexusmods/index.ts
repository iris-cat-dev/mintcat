import {t} from 'i18next';
import {NetworkApi} from '@/apis/NetworkApi';
import {AuthResolver, NetworkRequestError} from '@/services/network';
import packageJson from '../../../package.json';
import {
    NEXUSMODS_DRG_DOMAIN,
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
export {showNexusModsApiKeyRequiredMessage} from './authPrompt';

const authResolver = new AuthResolver();
const SEARCH_QUERY = `
    query NexusModsSearch($filter: ModsFilter, $sort: [ModsSort!], $offset: Int, $count: Int) {
        mods(filter: $filter, sort: $sort, offset: $offset, count: $count) {
            nodes {
                modId name summary author downloads endorsements
                pictureUrl thumbnailUrl thumbnailLargeUrl
                game { domainName }
                uploader { name avatar }
            }
            totalCount
        }
    }`;

interface SearchResponse {
    data?: {mods?: {nodes: NexusModsModNode[]; totalCount?: number}};
    errors?: {message?: string}[];
}

export class NexusModsDownloadRequiresVisitError extends Error {
    constructor(public readonly fallbackUrl: string) {
        super(t('nexusmods.downloadRequiresVisit'));
        this.name = 'NexusModsDownloadRequiresVisitError';
    }
}

export class NexusModsAuthenticationRequiredError extends Error {
    constructor() {
        super(t('nexusmods.apiKeyRequired'));
        this.name = 'NexusModsAuthenticationRequiredError';
    }
}

function supportedDomain(domain: string): boolean {
    return domain === NEXUSMODS_DRG_DOMAIN || domain === NEXUSMODS_ROGUE_CORE_DOMAIN;
}

function positiveInteger(value: unknown): number {
    if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function unixSeconds(value: unknown): number {
    const n = positiveInteger(value);
    if (n) return n >= 1e12 ? Math.floor(n / 1000) : n;
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(value)) return 0;
    return Math.floor(Date.parse(value) / 1000) || 0;
}

function validateTarget(domain: string, modId: number): void {
    if (!supportedDomain(domain) || !positiveInteger(modId)) {
        throw new Error(t('nexusmods.invalidTarget'));
    }
}

export function isNexusModsDownloadUrl(value: string): boolean {
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password && !url.port
            && (url.hostname === 'cf-files.nexusmods.com' || url.hostname === 'cf-files.nexus-cdn.com');
    } catch {
        return false;
    }
}

function filePriority(file: NexusModsFile): number {
    if (file.category_id === 4 || /^old[ _]versions?$/i.test(file.category_name)) return 0;
    if (file.is_primary) return 3;
    if (file.category_id === 1 || file.category_name?.toLowerCase() === 'main') return 2;
    return 1;
}

export class NexusModsApi {
    public static getGameDomain(gameName?: string): string | undefined {
        switch (gameName?.toLowerCase()) {
            case 'drg': return NEXUSMODS_DRG_DOMAIN;
            case 'rc': return NEXUSMODS_ROGUE_CORE_DOMAIN;
        }
    }

    public static getModUrl(domain: string, modId: number): string {
        validateTarget(domain, modId);
        return `https://www.nexusmods.com/${domain}/mods/${modId}`;
    }

    public static getModFilesUrl(domain: string, modId: number, fileId?: number): string {
        if (fileId !== undefined && !positiveInteger(fileId)) throw new Error(t('nexusmods.invalidTarget'));
        return `${this.getModUrl(domain, modId)}?tab=files${fileId ? `&file_id=${fileId}` : ''}`;
    }

    public static parseModLinks(link: string): NexusModsParsedUrl | undefined {
        let url: URL;
        try {
            url = new URL(link);
        } catch {
            return undefined;
        }
        if (url.username || url.password || url.port) return undefined;
        // URLSearchParams.get takes the first match; reject ambiguous identities and credentials instead.
        for (const name of url.searchParams.keys()) {
            const lower = name.toLowerCase();
            if (lower === 'file_id' || (url.protocol === 'nxm:' && (lower === 'key' || lower === 'expires'))) {
                if (name !== lower || url.searchParams.getAll(name).length !== 1) return undefined;
            }
        }
        if (url.protocol === 'nxm:') {
            if (url.href.includes('#')) return undefined;
            const domain = url.hostname.toLowerCase();
            const path = /^\/mods\/(\d+)\/files\/(\d+)\/?$/i.exec(url.pathname);
            const modId = positiveInteger(path?.[1]);
            const fileId = positiveInteger(path?.[2]);
            if (!supportedDomain(domain) || !modId || !fileId) return undefined;
            return {
                domain, modId, fileId,
                key: url.searchParams.get('key') || undefined,
                expires: positiveInteger(url.searchParams.get('expires')) || undefined,
                userId: positiveInteger(url.searchParams.get('user_id')) || undefined,
            };
        }
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
        if (url.hostname !== 'www.nexusmods.com' && url.hostname !== 'nexusmods.com') return undefined;
        const path = /^\/(?:games\/)?([^/]+)\/mods\/(\d+)(?:\/files(?:\/(\d+))?)?\/?$/i.exec(url.pathname);
        const domain = path?.[1].toLowerCase();
        const modId = positiveInteger(path?.[2]);
        if (!supportedDomain(domain) || !modId) return undefined;
        const queryFile = url.searchParams.get('file_id');
        const fileId = positiveInteger(path[3] ?? queryFile);
        if (queryFile !== null && fileId !== positiveInteger(queryFile)) return undefined;
        if (!fileId && (path[3] || queryFile !== null)) return undefined;
        return {domain, modId, fileId: fileId || undefined};
    }

    public static getApiKey(): Promise<string> {
        return authResolver.getNexusmodsToken();
    }

    public static async isAuthenticated(): Promise<boolean> {
        return !!(await this.getApiKey());
    }

    public static isAuthenticationRequiredError(error: unknown): boolean {
        return error instanceof NexusModsAuthenticationRequiredError
            || (error instanceof NetworkRequestError && error.status === 401);
    }

    // No relay or redirects: the API header and any nxm query key belong to this origin only.
    private static async request<T>(path: string, body?: string, apiKey?: string): Promise<T> {
        const key = apiKey ?? await this.getApiKey();
        if (!key) throw new NexusModsAuthenticationRequiredError();
        const {data} = await NetworkApi.request<T>({
            url: `https://api.nexusmods.com${path}`,
            method: body ? 'POST' : 'GET',
            headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                'Application-Name': 'MintCat',
                'Application-Version': packageJson.version,
                apikey: key,
            },
            body,
            proxyPolicy: 'direct',
            redirect: 'error',
            parseAs: 'json',
            throwOnHttpError: true,
        });
        return data;
    }

    public static async checkStatus(apiKey?: string): Promise<boolean> {
        try {
            const user = await this.request<{user_id: number}>('/v1/users/validate.json', undefined, apiKey?.trim());
            return !!positiveInteger(user?.user_id);
        } catch (error) {
            if (this.isAuthenticationRequiredError(error)) return false;
            throw error;
        }
    }

    public static async searchMods(params: NexusModsSearchParams): Promise<NexusModsSearchResult> {
        const {domain, page, pageSize, offset = page * pageSize} = params;
        if (!supportedDomain(domain)) throw new Error(t('nexusmods.invalidTarget'));
        const query = params.query?.trim();
        const filters: unknown[] = [{gameDomainName: [{value: domain, op: 'EQUALS'}]}];
        if (query) {
            filters.push({op: 'OR', filter: [
                {nameStemmed: [{value: query, op: 'MATCHES'}]},
                {name: [{value: `*${query}*`, op: 'WILDCARD'}]},
                {description: [{value: query, op: 'MATCHES'}]},
                {author: [{value: query, op: 'MATCHES'}]},
                {uploader: [{value: query, op: 'MATCHES'}]},
            ]});
        }
        const fields = {name: 'name', downloads: 'downloads', subscribers: 'downloads', date: 'updatedAt', rating: 'endorsements'};
        const field = fields[params.sortBy] ?? (query ? 'relevance' : 'updatedAt');
        const variables = {
            filter: {op: 'AND', filter: filters},
            sort: [{[field]: {direction: params.sortOrder === 'asc' ? 'ASC' : 'DESC'}}],
            offset,
            count: pageSize,
        };
        const result = await this.request<SearchResponse>('/v2/graphql', JSON.stringify({query: SEARCH_QUERY, variables}));
        const mods = result?.data?.mods;
        if (!Array.isArray(mods?.nodes)) {
            if (result?.errors?.some(e => /authentication|unauthori[sz]ed|api key/i.test(e.message))) {
                throw new NexusModsAuthenticationRequiredError();
            }
            throw new Error(t('nexusmods.searchFailed'));
        }
        for (const mod of mods.nodes) {
            if (!positiveInteger(mod?.modId) || (mod.game?.domainName && mod.game.domainName !== domain)) {
                throw new Error(t('nexusmods.invalidTarget'));
            }
            mod.modId = Number(mod.modId);
        }
        const count = mods.nodes.length;
        const hasMore = count > 0 && (mods.totalCount == null ? count === pageSize : offset + count < mods.totalCount);
        return {items: mods.nodes, total: mods.totalCount ?? offset + count, page, pageSize, hasMore};
    }

    public static async getModInfo(domain: string, modId: number): Promise<NexusModsV1Mod> {
        validateTarget(domain, modId);
        const mod = await this.request<NexusModsV1Mod>(`/v1/games/${domain}/mods/${modId}.json`);
        if (positiveInteger(mod?.mod_id ?? mod?.id) !== modId || (mod.domain_name && mod.domain_name !== domain)) {
            throw new Error(t('nexusmods.invalidTarget'));
        }
        mod.mod_id = modId;
        mod.game_id = positiveInteger(mod.game_id) || undefined;
        mod.updated_time = mod.updated_timestamp = unixSeconds(mod.updated_timestamp) || unixSeconds(mod.updated_time);
        mod.created_time = mod.created_timestamp = unixSeconds(mod.created_timestamp) || unixSeconds(mod.created_time);
        return mod;
    }

    public static getFileId(file?: NexusModsFile): number {
        // V1 may send a composite id array alongside file_id. It is not a file number.
        return positiveInteger(file?.file_id ?? file?.id);
    }

    public static getFileSizeBytes(file?: NexusModsFile): number {
        // size and size_kb are rounded; only size_in_bytes can verify a download.
        return positiveInteger(file?.size_in_bytes);
    }

    public static async getModFiles(domain: string, modId: number): Promise<NexusModsFile[]> {
        validateTarget(domain, modId);
        const data = await this.request<{files: NexusModsFile[]} | NexusModsFile[]>(`/v1/games/${domain}/mods/${modId}/files.json`);
        const files = Array.isArray(data) ? data : data?.files;
        if (!Array.isArray(files)) throw new Error(t('nexusmods.invalidResponse'));
        const accepted = files.filter(file => {
            const id = this.getFileId(file);
            if (!id || file.category_id === 6 || file.category_id === 7
                || /^(archived|removed|deleted|unavailable)$/i.test(file.category_name?.trim())) return false;
            file.file_id = id;
            file.uploaded_timestamp = unixSeconds(file.uploaded_timestamp) || unixSeconds(file.uploaded_time);
            return true;
        });
        return accepted.sort((a, b) => filePriority(b) - filePriority(a)
            || b.uploaded_timestamp - a.uploaded_timestamp || b.file_id - a.file_id);
    }

    public static async getDownloadLinks(domain: string, modId: number, fileId: number,
                                         credentials?: NexusModsParsedUrl): Promise<NexusModsDownloadLink[]> {
        validateTarget(domain, modId);
        if (!positiveInteger(fileId)) throw new Error(t('nexusmods.invalidTarget'));
        let path = `/v1/games/${domain}/mods/${modId}/files/${fileId}/download_link.json`;
        if (credentials) {
            if (credentials.domain !== domain || credentials.modId !== modId || credentials.fileId !== fileId) {
                throw new Error(t('nexusmods.invalidNxmLink'));
            }
            if (!credentials.key?.trim() || !positiveInteger(credentials.expires)) {
                throw new Error(t('nexusmods.nxmCredentialsRequired'));
            }
            if (credentials.expires <= Date.now() / 1000) throw new Error(t('nexusmods.downloadLinkExpired'));
            path += `?${new URLSearchParams({key: credentials.key, expires: String(credentials.expires)})}`;
        }
        let links: NexusModsDownloadLink[];
        try {
            links = await this.request<NexusModsDownloadLink[]>(path);
        } catch (error) {
            if (!(error instanceof NetworkRequestError) || (error.status !== 401 && error.status !== 403)) throw error;
            throw new NexusModsDownloadRequiresVisitError(this.getModFilesUrl(domain, modId, fileId));
        }
        if (!Array.isArray(links)) throw new Error(t('nexusmods.invalidResponse'));
        if (!links.length) throw new NexusModsDownloadRequiresVisitError(this.getModFilesUrl(domain, modId, fileId));
        const trusted = links.filter(link => isNexusModsDownloadUrl(link?.URI ?? link?.uri)
            && (!link.URI || !link.uri || link.URI === link.uri));
        if (!trusted.length) throw new Error(t('nexusmods.invalidResponse'));
        return trusted;
    }
}
