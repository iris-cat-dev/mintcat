import {invoke} from '@tauri-apps/api/core';
import {t} from 'i18next';
import {NexusModsApi} from './index';

export async function requestNexusDownload(domain: string, modId: number, fileId: number): Promise<string> {
    // A manual Slow Download produces a CDN URL without a file ID. Bind it to
    // the exact REST archive, not the current primary file or a version label.
    const [mod, files] = await Promise.all([
        NexusModsApi.getModInfo(domain, modId),
        NexusModsApi.getModFiles(domain, modId),
    ]);
    const file = files.find(candidate => NexusModsApi.getFileId(candidate) === fileId);
    if (!file) throw new Error(t('nexusWindow.invalidTarget'));

    try {
        return await invoke<string>('request_nexus_download', {
            target: {domain, modId, fileId, gameId: mod.game_id, fileName: file.file_name},
            title: t('nexusWindow.title'),
            retryTitle: t('nexusWindow.retry'),
        });
    } catch (error) {
        switch (error) {
            case 'cancelled': throw new Error(t('nexusWindow.cancelled'));
            case 'timeout': throw new Error(t('nexusWindow.timeout'));
            case 'invalidTarget': throw new Error(t('nexusWindow.invalidTarget'));
            default: throw new Error(t('nexusWindow.openFailed'));
        }
    }
}

/** A pending browser owns nxm callbacks; otherwise the normal deep-link handler can install them. */
export async function acceptNexusCallback(url: string): Promise<boolean> {
    if (!/^nxm:\/\//i.test(url)) return false;
    return invoke<boolean>('accept_nexus_callback', {url});
}
