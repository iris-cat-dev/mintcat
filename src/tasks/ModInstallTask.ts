import {type ITask, type ITaskContext, Task} from 'tauri-plugin-task-queue';
import {t} from 'i18next';
import {IntegrateApi} from '@/apis/IntegrateApi';
import {ModSourceType} from '@/models/mod/types';
import {assertPlan, installRequest} from '@/services/InstallService';
import {getRoomSyncOptions, inspectManifest} from '@/services/InstallManifest';
import {prepareFiles} from '@/services/ModDownloads';
import {ensureInternalAssets} from '@/services/InternalAssetService';
import {installHashes, saveInstallHashes} from '@/storage/dao/InstallDAO';

@Task({
    type: 'mod_install', name: t('Mod installation'), description: t('install.modsToGameDir'),
    schema: null, estimatedDuration: 120,
})
export class ModInstallTask implements ITask {
    constructor(private readonly params: {requestId: string}) {}

    async run(context: ITaskContext): Promise<void> {
        const request = installRequest(this.params.requestId);
        const {plan, prompts} = request;
        const {target, entries, ue4ss, compressModPak} = plan;
        const {gamePath, gameName, profileId, gameId} = target;
        const isRc = gameName.toLowerCase() === 'rc';
        const step = (n: number, text: string) => context.setStep(t(text), n, 9);
        const checkCancelled = () => {
            if (context.checkCancelled()) throw new Error('Task cancelled');
        };
        const confirm = async (answer: Promise<boolean>) => {
            if (!await answer) {
                request.declined = true;
                throw new Error(t('User Cancels Installation'));
            }
        };

        await step(1, 'Validate game environment');
        if (await IntegrateApi.checkSteamGame(gamePath)) throw new Error(t('Game Not Closed'));
        await IntegrateApi.requireMultiPakRuntime();
        const {hasForeign, fileNames} = await IntegrateApi.checkForeignPaksInPaksDir(gamePath);
        if (hasForeign) await confirm(prompts.foreignPaks(fileNames));

        await step(2, 'Load mod configuration');
        await context.setMessage(`${t('Found')} ${entries.length} ${t('enabled mods')}`);
        await step(3, 'Check Mod Updates');
        checkCancelled();
        const {results: mods, issues} = await prepareFiles(entries, plan.pins, () => context.checkCancelled());
        checkCancelled();
        if (issues.length) {
            request.issues = issues;
            throw new Error(t('install.filesFailed', {count: issues.length}));
        }

        await step(4, 'Validate mod files');
        const room = await getRoomSyncOptions(gamePath, ue4ss, entries.map(entry => entry.item));
        await step(5, 'Check installation status');
        const installType = await IntegrateApi.checkInstalled(gamePath, 0);
        if (installType === 'old_version_mint_installed') await confirm(prompts.oldInstallation());

        await step(6, 'Check internal assets');
        const assets = await ensureInternalAssets({
            setMessage: context.setMessage.bind(context),
            updateProgress: context.updateProgress.bind(context), checkCancelled: context.checkCancelled.bind(context),
            game: isRc ? 'rc' : 'drg', includeUe4ss: ue4ss, receiverOnly: room.receiverOnly,
        });
        await step(7, 'Check installation status');
        const {hash, files} = await inspectManifest(mods, ue4ss, compressModPak, assets, room, gamePath);
        const {savedHash, installedHash} = await installHashes(profileId, gameId);
        const modList = mods.map((item, index) => {
            const file = files[index];
            if (!file.cachePath || (!file.isUnpacked && !file.fileSize && !file.mtime)) {
                throw new Error(`${t('File Not Found')}: ${item.displayName}`);
            }
            const audio = !file.isUnpacked && !!item.tags?.includes('Audio') &&
                (item.download?.fileSize ?? 0) >= 10 * 1024 * 1024;
            const sync = room.selected.has(item.modId!);
            if (sync && audio) throw new Error(t('roomSync.audioOnly', {name: item.displayName}));
            return {
                name: item.nameId || item.displayName, pak_path: file.cachePath,
                modio_id: item.sourceType === ModSourceType.Modio ? item.platformId : undefined,
                is_unpacked: file.isUnpacked, is_audio_only: audio, sync_to_room: sync,
                room_display_name: sync ? item.displayName : undefined,
            };
        });
        if (!files.some(file => file.isUnpacked) && installType === 'mintcat_installed' &&
            hash === savedHash && hash === installedHash) {
            await assertPlan(plan);
            await context.setMessage(t('Mod Already Install'));
            await context.updateProgress(100);
            return;
        }

        // Build and validate the entire payload *before* removing the old installation.
        await step(8, 'Uninstall old version');
        if (await IntegrateApi.checkSteamGame(gamePath)) throw new Error(t('Game Not Closed'));
        await assertPlan(plan);
        checkCancelled();
        // A provisioned receiver snapshots and validates shared files in the native installer.
        if (!room.resource) await IntegrateApi.uninstall(gamePath, true);
        await step(9, 'Install mods');
        await context.setMessage(t('Writing mod files...'));
        await IntegrateApi.install(gamePath, JSON.stringify(modList), !ue4ss, compressModPak,
            ue4ss ? assets.ue4ssZipPath : undefined,
            isRc ? undefined : assets.drgZipPath, isRc ? assets.rcZipPath : undefined);
        await saveInstallHashes(target, hash);
        await context.setMessage(t('Installation Finish'));
        await context.updateProgress(100);
    }
}
