import {t} from 'i18next';
import {NEXUSMODS_DRG_DOMAIN, NexusModsApi, type NexusModsModNode} from '@/apis/nexusmods';
import type {ISearchProvider} from './ISearchProvider';
import {SearchSource, type SearchParams, type SearchProviderStatus, type SearchResult, type SearchResultItem} from './types';

export class NexusModsSearchProvider implements ISearchProvider {
    public readonly source = SearchSource.NEXUSMODS;
    public readonly displayName = 'Nexus Mods';
    public readonly icon = 'https://www.nexusmods.com/favicon.ico';

    public async checkStatus(): Promise<SearchProviderStatus> {
        const authenticated = await NexusModsApi.isAuthenticated();
        const available = authenticated && await NexusModsApi.checkStatus();
        return {
            available,
            requiresAuth: true,
            authenticated: available,
            error: available ? undefined : t(authenticated ? 'nexusmods.searchFailed' : 'nexusmods.apiKeyRequired'),
        };
    }

    public async search(params: SearchParams): Promise<SearchResult> {
        const {query, page, pageSize, sortBy, sortOrder, nexusmodsGameDomain: domain = NEXUSMODS_DRG_DOMAIN} = params;
        const result = await NexusModsApi.searchMods({query, page, pageSize, sortBy, sortOrder, domain});
        return {
            items: result.items.map((mod) => this.mapMod(mod, domain)),
            total: result.total,
            page,
            pageSize,
            hasMore: result.hasMore,
            source: this.source,
        };
    }

    public getSearchPlaceholder(): string {
        return t('Search on Nexus Mods');
    }

    private mapMod(mod: NexusModsModNode, domain: string): SearchResultItem {
        const nameId = `${domain}-${mod.modId}`;
        return {
            id: `nexusmods_${nameId}`,
            platformId: mod.modId,
            nameId,
            name: mod.name,
            summary: mod.summary || '',
            profileUrl: NexusModsApi.getModUrl(domain, mod.modId),
            thumbnailUrl: NexusModsApi.normalizeImageUrl(mod.thumbnailLargeUrl || mod.thumbnailUrl || mod.pictureUrl),
            author: {
                id: Number(mod.uploader?.id) || 0,
                name: mod.author || mod.uploader?.name || 'Unknown',
                avatarUrl: NexusModsApi.normalizeImageUrl(mod.uploader?.avatar),
            },
            stats: {
                downloads: mod.downloads || 0,
                subscribers: 0,
                endorsements: mod.endorsements,
            },
            source: this.source,
        };
    }
}

let nexusModsProviderInstance: NexusModsSearchProvider | null = null;

export function getNexusModsSearchProvider(): NexusModsSearchProvider {
    return nexusModsProviderInstance ??= new NexusModsSearchProvider();
}
