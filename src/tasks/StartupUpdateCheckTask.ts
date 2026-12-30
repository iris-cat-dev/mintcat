import { t } from 'i18next';
import { ITask, ITaskContext, Task } from 'tauri-plugin-task-queue';
import { invoke } from '@tauri-apps/api/core';
import packageJson from '../../package.json';
import { getDownloadUrl, getUpdateManifest, type UpdateManifest, type UpdateCheckManifestItem } from '@/apis/mintcat';
import { compareVersion } from '@/apis/mintcat/release';
import { StorageAPI } from '@/storage';

type FrontendUpdateStatus = {
    activeVersion?: string | null;
};

function normalize(value: string | undefined | null): string {
    return (value ?? '').trim().toLowerCase();
}

function findFrontendUpdate(manifest: UpdateCheckManifestItem[], channel: string): UpdateCheckManifestItem | undefined {
    const requestedChannel = normalize(channel);
    return manifest.find((item) => {
        const name = normalize(item.name);
        const type = normalize(item.type);
        const itemChannel = normalize(item.channel);
        return itemChannel === requestedChannel && (name === 'mintcat-frontend' || (name === 'frontend' && type === 'frontend'));
    });
}

@Task({
    type: 'startup_update_check',
    name: t('Check Updates'),
    description: t('Check update manifest on startup'),
    schema: null,
    estimatedDuration: 5,
})
export class StartupUpdateCheckTask implements ITask {
    async run(context: ITaskContext): Promise<void> {
        await context.setStep(t('Check Updates'), 1, 1);
        await context.setMessage(t('Checking updates...'));
        await context.updateProgress(10);

        let manifest: UpdateManifest;
        try {
            manifest = await getUpdateManifest();
        } catch {
            await context.setMessage(t('error.release_check_network'), 'warning');
            await context.updateProgress(100);
            return;
        }
        await context.updateProgress(30);

        try {
            const settings = await StorageAPI.getSettings();
            const channel = await settings.getReleaseChannel();
            const frontend = findFrontendUpdate(manifest.items, channel);

            if (frontend?.latestVersion) {
                const status = await invoke<FrontendUpdateStatus>('get_frontend_update_status');
                const currentVersion = status.activeVersion || packageJson.version;

                if (compareVersion(frontend.latestVersion, currentVersion) > 0) {
                    const url = frontend.downloadUrl ?? frontend.url ?? frontend.path;
                    const checksum = frontend.sha256 ?? frontend.md5 ?? frontend.checksum;
                    if (url && checksum) {
                        await context.setMessage(t('Downloading frontend update...'));
                        await invoke('install_frontend_update_from_manifest', {
                            manifest: {
                                version: frontend.latestVersion,
                                url: getDownloadUrl(url, manifest.manifestUrl),
                                sha256: frontend.sha256,
                                md5: frontend.md5,
                                checksum: frontend.checksum,
                                signature: frontend.signature,
                                minAppVersion: frontend.minAppVersion,
                                maxAppVersion: frontend.maxAppVersion,
                                entry: frontend.entry ?? 'index.html',
                            },
                        });
                        await context.setMessage(t('Frontend update downloaded; restart to apply'));
                        await context.updateProgress(100);
                        return;
                    }
                }
            }
        } catch (error) {
            console.warn('[StartupUpdateCheckTask] Frontend update failed:', error);
        }

        await context.setMessage(t('Check Updates Finished'));
        await context.updateProgress(100);
    }
}
