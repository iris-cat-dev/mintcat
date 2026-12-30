import type {SearchParams} from '@/apis/search/types';

export const NEXUSMODS_PLATFORM = 'nexusmods';
export const NEXUSMODS_DRG_DOMAIN = 'deeprockgalactic';
export const NEXUSMODS_ROGUE_CORE_DOMAIN = 'deeprockgalacticroguecore';

export interface NexusModsParsedUrl {
    domain: string;
    modId: number;
    fileId?: number;
    // Only nxm callbacks can contain these short-lived credentials. Never persist them.
    key?: string;
    expires?: number;
    userId?: number;
}

export interface NexusModsSearchParams extends Pick<SearchParams, 'query' | 'page' | 'pageSize' | 'sortBy' | 'sortOrder'> {
    domain: string;
    offset?: number;
}

export interface NexusModsModNode {
    modId: number;
    name: string;
    summary?: string;
    author?: string;
    downloads?: number;
    endorsements?: number;
    pictureUrl?: string;
    thumbnailUrl?: string;
    thumbnailLargeUrl?: string;
    game?: {domainName?: string};
    uploader?: {name?: string; avatar?: string};
}

export interface NexusModsSearchResult {
    items: NexusModsModNode[];
    total: number;
    page: number;
    pageSize: number;
    hasMore: boolean;
}

export interface NexusModsV1Mod {
    mod_id?: number;
    id?: number;
    game_id?: number;
    domain_name?: string;
    name?: string;
    summary?: string;
    description?: string;
    picture_url?: string;
    mod_downloads?: number;
    unique_downloads?: number;
    endorsement_count?: number;
    endorsements?: number;
    version?: string;
    author?: string;
    uploaded_by?: string;
    // Normalized to Unix seconds, even when the API returned ISO-8601 *_time fields.
    updated_timestamp?: number;
    created_timestamp?: number;
    updated_time?: number;
    created_time?: number;
}

export interface NexusModsFile {
    file_id?: number;
    id?: number | number[];
    name?: string;
    version?: string;
    file_name?: string;
    category_id?: number;
    category_name?: string;
    is_primary?: boolean;
    uploaded_timestamp?: number;
    uploaded_time?: string;
    size_in_bytes?: number;
    size?: number;
    size_kb?: number;
}

export interface NexusModsDownloadLink {
    name?: string;
    URI?: string;
    uri?: string;
}
