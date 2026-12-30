import {t} from 'i18next';
import {NexusModsApi} from '@/apis/nexusmods';
import type {ISearchProvider} from './ISearchProvider';
import {SearchSource, type SearchParams, type SearchProviderStatus, type SearchResult} from './types';

function imageUrl(value?: string): string {
    if (!value) return '';
    try {
        const url = new URL(value, 'https://www.nexusmods.com');
        if (url.protocol === 'https:' && !url.username && !url.password && !url.port
            && (url.hostname.endsWith('.nexusmods.com') || url.hostname.endsWith('.nexus-cdn.com'))) {
            return url.origin + url.pathname;
        }
    } catch {
        // Missing or malformed images must not hide an otherwise valid mod.
    }
    return '';
}

export class NexusModsSearchProvider implements ISearchProvider {
    public readonly source = SearchSource.NEXUSMODS;
    public readonly displayName = 'Nexus Mods';
    public readonly icon = 'https://www.nexusmods.com/favicon.ico';

    public async checkStatus(): Promise<SearchProviderStatus> {
        try {
            const authenticated = await NexusModsApi.checkStatus();
            return {
                available: authenticated,
                requiresAuth: true,
                authenticated,
                error: authenticated ? undefined : t('nexusmods.apiKeyRequired'),
            };
        } catch {
            return {available: false, requiresAuth: true, authenticated: false, error: t('nexusmods.searchFailed')};
        }
    }

    public async search(params: SearchParams): Promise<SearchResult> {
        const domain = params.nexusmodsGameDomain;
        const result = await NexusModsApi.searchMods({...params, domain});
        return {
            ...result,
            source: this.source,
            items: result.items.map(mod => ({
                id: `nexusmods_${domain}_${mod.modId}`,
                platformId: mod.modId,
                nameId: String(mod.modId),
                name: mod.name || '',
                summary: mod.summary || '',
                profileUrl: NexusModsApi.getModUrl(domain, mod.modId),
                thumbnailUrl: imageUrl(mod.thumbnailLargeUrl || mod.thumbnailUrl || mod.pictureUrl),
                author: {
                    id: 0,
                    name: mod.author || mod.uploader?.name || 'Unknown',
                    avatarUrl: imageUrl(mod.uploader?.avatar),
                },
                stats: {downloads: mod.downloads || 0, subscribers: mod.endorsements || 0},
                source: this.source,
                rawData: mod,
            })),
        };
    }

    public getSearchPlaceholder(): string {
        return t('nexusmods.searchPlaceholder');
    }
}

let instance: NexusModsSearchProvider;

export function getNexusModsSearchProvider(): NexusModsSearchProvider {
    return instance ??= new NexusModsSearchProvider();
}
