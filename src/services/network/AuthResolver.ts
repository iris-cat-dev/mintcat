import type { OAuthDAO } from '@/storage/dao/OAuthDAO';
import { NEXUSMODS_PLATFORM } from '@/apis/nexusmods/types';
import type { NetworkAuthPolicy } from './RequestTypes';
import { IoC } from '@/core/IoC';

export class AuthResolver {
    constructor(private readonly oauths: OAuthDAO) {}

    static get() {
        return IoC.get(AuthResolver);
    }

    private getOAuthByPlatform(platform: string) {
        return this.oauths.getActiveUserOAuthByPlatform(platform);
    }

    public async getMintcatToken(): Promise<string> {
        const oauth = await this.getOAuthByPlatform('mintcat');
        return oauth?.oauth?.trim() ?? '';
    }

    public async getModioToken(): Promise<string> {
        const oauth = await this.getOAuthByPlatform('mod.io');
        return oauth?.oauth?.trim() ?? '';
    }

    public async getModioUid(fallbackUid: string): Promise<string> {
        const oauth = await this.getOAuthByPlatform('mod.io');
        return oauth?.uid?.toString().trim() || fallbackUid;
    }

    public async getModcatToken(): Promise<string> {
        const oauth = await this.getOAuthByPlatform('modcat');
        return oauth?.oauth?.trim() ?? '';
    }

    public async getNexusmodsToken(): Promise<string> {
        const oauth = await this.getOAuthByPlatform(NEXUSMODS_PLATFORM);
        return oauth?.oauth?.trim() ?? '';
    }

    public async resolveHeaders(policy: NetworkAuthPolicy = 'none'): Promise<Record<string, string>> {
        switch (policy) {
            case 'mintcatToken': {
                const token = await this.getMintcatToken();
                return token ? { Authorization: `Bearer ${token}` } : {};
            }
            case 'modioToken': {
                const token = await this.getModioToken();
                return token ? { Authorization: `Bearer ${token}` } : {};
            }
            case 'modcatToken': {
                const token = await this.getModcatToken();
                return token ? { Authorization: `Bearer ${token}` } : {};
            }
            case 'none':
            default:
                return {};
        }
    }
}

