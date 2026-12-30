import {useEffect, useRef} from 'react';
import {onOpenUrl, getCurrent} from '@tauri-apps/plugin-deep-link';
import {listen} from '@tauri-apps/api/event';
import {message} from 'antd';
import {t} from 'i18next';
import {OAuthService} from '@/services/OAuthService';
import {NexusModsApi} from '@/apis/nexusmods';
import {acceptNexusCallback} from '@/apis/nexusmods/downloadWebview';
import {listenForManagerDownloads} from '@/services/NexusDownload';
import {homeService} from '@/services/HomeService';
import {ProfileService} from '@/services/ProfileService';
import {reportError} from '@/services/OperationReport';
import {operationStatus} from '@/services/OperationStatus';
import {StorageAPI} from '@/storage';
import {IoC} from '@/core/IoC';

/** The OS may deliver a link before the library and main window are ready. */
export function useDeepLinkHandler(isAppReady: boolean) {
    const pending = useRef(new Set<string>());
    const ready = useRef(false);
    useEffect(() => {
        ready.current = isAppReady;
        if (!isAppReady) return;
        pending.current.forEach(handleDeepLink);
        pending.current.clear();
    }, [isAppReady]);

    useEffect(() => {
        let disposed = false;
        const receive = (urls: string[] | null) => {
            if (disposed) return;
            for (const url of urls ?? []) {
                if (ready.current) void handleDeepLink(url);
                else pending.current.add(url);
            }
        };
        const registrations = [
            onOpenUrl(receive),
            listen<string>('single-instance-deep-link', event => receive([event.payload]), {target: 'main'}),
            listenForManagerDownloads(),
        ];
        const unlisteners: (() => void)[] = [];
        for (const registration of registrations) {
            registration.then(stop => {
                if (disposed) stop();
                else unlisteners.push(stop);
            }).catch(() => console.error('[DeepLink] Failed to register URL listener'));
        }
        getCurrent().then(receive).catch(() => console.error('[DeepLink] Failed to get startup URLs'));
        return () => {
            disposed = true;
            unlisteners.forEach(stop => stop());
        };
    }, []);
}

const activeDownloads = new Set<string>();

async function handleDeepLink(url: string) {
    if (/^nxm:\/\//i.test(url)) {
        let activeId: string | undefined;
        try {
            // A pending native browser owns its callbacks, even after a profile switch.
            if (await acceptNexusCallback(url)) return;
            const link = NexusModsApi.parseModLinks(url);
            if (!link?.fileId) return void message.error(t('nexusmods.invalidNxmLink'));
            if (!link.key || !link.expires) return void message.warning(t('nexusmods.nxmCredentialsRequired'));
            if (link.expires <= Date.now() / 1000) return void message.warning(t('nexusmods.downloadLinkExpired'));
            const id = `${link.domain}/${link.modId}/${link.fileId}`;
            if (activeDownloads.has(id)) return;
            activeDownloads.add(id);
            activeId = id;
            if (!await NexusModsApi.isAuthenticated()) return void message.warning(t('nexusmods.apiKeyRequired'));
            const profile = await (await IoC.get(ProfileService)).ensureActiveProfile();
            const folders = await (await StorageAPI.getProfiles()).getProfileFolders(profile.id!);
            const folder = folders.find(f => !f.parentFolderId);
            if (!folder?.id) return void message.error(t('modImport.selectGroup'));
            await operationStatus(t('nexus.received'));
            await homeService.addNexusMod(link, {profileId: profile.id!, folderId: folder.id}, true);
        } catch (error) {
            reportError(t('Download Failed'), error);
            await operationStatus(t('Download Failed'), 'error');
        } finally {
            if (activeId) activeDownloads.delete(activeId);
        }
        return;
    }
    if (url.startsWith('mintcat://') && url.includes('oauth/callback')) {
        const params = OAuthService.parseOAuthUrl(url);
        if (!params) return;
        try {
            await OAuthService.processOAuthCallback(params);
        } catch {
            console.error('[DeepLink] OAuth callback processing failed');
        }
    }
}
