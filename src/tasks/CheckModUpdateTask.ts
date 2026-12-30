import { ITask, ITaskContext, Task } from 'tauri-plugin-task-queue';
import { ProfileService } from '@/services/ProfileService';
import { IoC } from '@/core/IoC.ts';
import { StorageAPI } from '@/storage';
import { TimeUtils } from '@/utils/TimeUtils';
import { ModioApi } from '@/apis/modio';
import {NexusModsApi} from '@/apis/nexusmods';
import {missingNexusMod, nexusIdentity} from '@/apis/nexusmods/catalog';
import {asyncPoolAll} from '@/utils/AsyncPool';
import { ModcatApi, MODCAT_PLATFORM } from '@/apis/modcat';
import type { ModcatModVersionEntity } from '@/apis/modcat/types';
import { ModSourceType } from '@/models/mod/types';
import { t } from 'i18next';
import { ensureInternalAssets } from '@/services/InternalAssetService';
import {ModUpdateService} from '@/services/ModUpdateService';
import type {CompleteModData, ModStatusData} from '@/storage/dao/ModDAO';
import { isUe4ssEnabled } from '@/utils/Ue4ssSetting';

/** 将秒级时间戳格式化为 ModCat API Since 参数格式 "YYYY-MM-DD HH:mm:ss" */
function formatSinceForModcat(seconds: number): string {
    const d = new Date(seconds * 1000);
    const Y = d.getFullYear();
    const M = String(d.getMonth() + 1).padStart(2, '0');
    const D = String(d.getDate()).padStart(2, '0');
    const h = String(d.getHours()).padStart(2, '0');
    const m = String(d.getMinutes()).padStart(2, '0');
    const s = String(d.getSeconds()).padStart(2, '0');
    return `${Y}-${M}-${D} ${h}:${m}:${s}`;
}

/** 将批量返回的版本列表按 ModId 分组 */
function groupVersionsByModId(versions: ModcatModVersionEntity[]): Map<string, ModcatModVersionEntity[]> {
    const map = new Map<string, ModcatModVersionEntity[]>();
    for (const v of versions) {
        const id = v.ModId ?? '';
        if (!map.has(id)) map.set(id, []);
        map.get(id)!.push(v);
    }
    return map;
}

@Task({
    type: 'check_mod_update',
    name: t('Check Mod Updates'),
    description: t('Check mod updates online'),
    schema: null,
    estimatedDuration: 30
})
export class CheckModUpdateTask implements ITask {
    async run(context: ITaskContext): Promise<void> {
        const TOTAL_STEPS = 6;

        // Step 1: Check internal assets required by the current UE4SS setting.
        await context.setStep(t('Check internal assets'), 1, TOTAL_STEPS);
        const settings = await StorageAPI.getSettings();
        const activeGame = await (await StorageAPI.getGames()).getActiveGame();
        await ensureInternalAssets({
            game: activeGame?.name?.toLowerCase() === 'rc' ? 'rc' : 'drg',
            setMessage: context.setMessage.bind(context),
            updateProgress: context.updateProgress.bind(context),
            checkCancelled: context.checkCancelled.bind(context),
            includeUe4ss: isUe4ssEnabled(await settings.getValue('ue4ss')),
        });

        // Step 2: Load mod list
        await context.setStep(t('Load mod list'), 2, TOTAL_STEPS);
        await context.setMessage(t("Mod Update Check Start"));

        const modsApi = await StorageAPI.getMods();
        const profilesApi = await StorageAPI.getProfiles();
        const updateStatus = async (mod: CompleteModData, changes: Omit<ModStatusData, 'modId'>) => {
            const status = {...changes, modId: mod.modId!};
            if (!await modsApi.upsertModStatus(status)) throw new Error(t('mod.writeFailed'));
            mod.status = {...mod.status, ...status};
            ModUpdateService.publish({...mod});
        };
        
        // 只获取当前活跃 profile 下的 mod，而不是全部 mod
        const activeProfile = await profilesApi.getActiveProfile();
        if (!activeProfile?.id) {
            await context.setMessage(t('No active profile'));
            await context.updateProgress(100);
            return;
        }
        const profiles = await IoC.get(ProfileService);
        const updateTime = profiles.getLastUpdate(activeProfile.id) || (TimeUtils.nowSeconds() - 60 * 60 * 24 * 30);
        
        const profileModList = await profilesApi.getProfileMods(activeProfile.id);
        const modIds = profileModList.map(pm => pm.modId!).filter(id => id != null);
        
        if (modIds.length === 0) {
            await context.setMessage(t('profile.currentHasNoMods'));
            await context.updateProgress(100);
            return;
        }
        
        const allMods = await modsApi.getBatchCompleteModDataOptimized(modIds);
        
        // 分类 mod
        const modioMods = allMods.filter(m => m.sourceType === ModSourceType.Modio);
        const modcatMods = allMods.filter(m => m.sourceType === MODCAT_PLATFORM);
        const nexusMods = allMods.filter(m => m.sourceType === ModSourceType.Nexusmods);

        if (!modioMods.length && !modcatMods.length && !nexusMods.length) {
            await context.setMessage(t('No mods to check'));
            await context.updateProgress(100);
            return;
        }

        // Step 3: Check Modio mods via events API
        await context.setStep(t('Check Modio updates'), 3, TOTAL_STEPS);
        
        if (modioMods.length > 0) {
            // Check modio OAuth first; skip Modio check without auth to avoid confusing errors
            const oAuthDAO = await StorageAPI.getOAuths();
            const modioOAuth = await oAuthDAO.getActiveUserOAuthByPlatform('mod.io');
            const hasModioAuth = !!(modioOAuth?.oauth);

            if (!hasModioAuth) {
                await context.setMessage(t('modio.skipUpdateCheckNoOAuth'));
            } else {
                const byPlatformId = new Map(modioMods.map(mod => [mod.platformId, mod]));
                await context.setMessage(`${t('Checking Modio mods...')} (${byPlatformId.size} ${t('mods')})`);
                const events = await ModioApi.getEvents(updateTime, Array.from(byPlatformId.keys()).join(','));
                for (const event of events) {
                    if (context.checkCancelled()) throw new Error('Task cancelled');
                    const mod = byPlatformId.get(event.mod_id);
                    if (!mod) continue;
                    const onlineUpdateDate = TimeUtils.fromModio(event.date_added);
                    if (event.event_type === 'MODFILE_CHANGED') {
                        await updateStatus(mod, {onlineUpdateDate});
                    } else if (event.event_type === 'MOD_UNAVAILABLE' || event.event_type === 'MOD_DELETED') {
                        await updateStatus(mod, {isOnlineAvailable: false, onlineUpdateDate, lastUpdateDate: onlineUpdateDate});
                    }
                }
            }
        }

        // Step 4: Check ModCat mods via batch GetVersionsByModIds（批量获取版本，仅 Since 之后的新版本）
        await context.setStep(t('Check ModCat updates'), 4, TOTAL_STEPS);
        
        if (modcatMods.length > 0) {
            await context.setMessage(`${t('Checking ModCat mods...')} (${modcatMods.length} ${t('mods')})`);
            if (context.checkCancelled()) {
                throw new Error('Task cancelled');
            }

            const modcatModIds = modcatMods.map(m => m.nameId).filter((id): id is string => !!id);
            const sinceStr = formatSinceForModcat(updateTime);

            const allVersions = await ModcatApi.getVersionsByModIds(modcatModIds, sinceStr);
            const versionsByModId = groupVersionsByModId(allVersions);

            for (let i = 0; i < modcatMods.length; i++) {
                if (context.checkCancelled()) {
                    throw new Error('Task cancelled');
                }
                await context.updateProgress(Math.floor((i / modcatMods.length) * 30) + 50);

                const mod = modcatMods[i];
                const modId = mod.nameId;
                if (!modId) continue;

                const versions = versionsByModId.get(modId) ?? [];
                const latestVersion = versions
                    .filter(v => v.Status === "Approved" && v.FilesId)
                    .sort((a, b) => {
                        const dateA = new Date(a.CreatedAt || 0).getTime();
                        const dateB = new Date(b.CreatedAt || 0).getTime();
                        return dateB - dateA;
                    })[0];

                if (latestVersion) {
                    const onlineUpdateDate = latestVersion.UpdatedAt
                        ? new Date(latestVersion.UpdatedAt).getTime()
                        : TimeUtils.now();
                    const currentLastUpdate = mod.status?.lastUpdateDate || 0;
                    await updateStatus(mod, onlineUpdateDate > currentLastUpdate
                        ? {onlineUpdateDate, isOnlineAvailable: true} : {isOnlineAvailable: true});
                }
                // 若批量结果中无该 mod 的新版本，不修改状态（表示自 Since 以来无新版本）
            }
        }

        // Check availability without changing the selected version or evicting an offline cache.
        if (nexusMods.length) {
            await context.setStep(t('nexus.checkUpdates'), 5, TOTAL_STEPS);
            if (await NexusModsApi.isAuthenticated()) {
                let checked = 0;
                const {errors} = await asyncPoolAll(nexusMods, async mod => {
                    if (context.checkCancelled()) throw new Error('Task cancelled');
                    const {domain, modId} = nexusIdentity(mod);
                    const [latest] = await NexusModsApi.getModFiles(domain, modId).catch(missingNexusMod) ?? [];
                    if (context.checkCancelled()) throw new Error('Task cancelled');
                    await context.updateProgress(80 + Math.floor(19 * ++checked / nexusMods.length));
                    if (!latest) return updateStatus(mod, {isOnlineAvailable: false});
                    const fileId = NexusModsApi.getFileId(latest);
                    const previous = NexusModsApi.parseModLinks(mod.download?.downloadUrl || '');
                    const changed = previous?.domain !== domain || previous.modId !== modId || previous.fileId !== fileId;
                    const uploaded = TimeUtils.secondsToMs(latest.uploaded_timestamp || 0);
                    const last = mod.status?.lastUpdateDate || 0;
                    // Promoting an older upload changes the primary file without a newer timestamp.
                    const onlineUpdateDate = changed && uploaded <= last ? Math.max(TimeUtils.now(), last + 1) : uploaded;
                    await updateStatus(mod, {isOnlineAvailable: true, ...(onlineUpdateDate && {onlineUpdateDate})});
                }, 3);
                if (errors.length) throw errors[0].error;
            } else {
                await context.setMessage(t('nexusmods.apiKeyRequired'));
            }
        }

        await context.setStep(t('Complete'), TOTAL_STEPS, TOTAL_STEPS);
        profiles.setLastUpdate(activeProfile.id, TimeUtils.nowSeconds());

        await context.setMessage(t("Mod Update Check Finish"));
        await context.updateProgress(100);
    }
}
