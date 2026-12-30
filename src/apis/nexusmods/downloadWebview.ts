import { invoke } from '@tauri-apps/api/core';
import { message } from 'antd';
import { t } from 'i18next';

interface NexusDownloadTarget {
    domain: string;
    modId: number;
    fileId: number;
    fileName?: string;
}

/** Signed URLs are returned only to this caller, never published on the application event bus. */
export async function captureNexusDownloadUrl(target: NexusDownloadTarget): Promise<string> {
    const { domain, modId, fileId, fileName } = target;
    message.info(t('nexusmods.webviewAutoOpened'));
    try {
        return await invoke<string>('open_nexus_download_webview', {
            request: { domain, modId, fileId, fileName },
        });
    } catch (code) {
        switch (code) {
            case 'invalid_target': throw new Error(t('Invalid Mod Link'));
            case 'timeout': throw new Error(t('nexusmods.captureTimeout'));
            case 'cancelled': throw new Error(t('Task Cancelled'));
            default: throw new Error(t('nexusmods.webviewFailed'));
        }
    }
}
