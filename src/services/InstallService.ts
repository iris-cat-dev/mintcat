import {t} from 'i18next';
import {TaskPriority, TaskStatus} from 'tauri-plugin-task-queue';
import {exists} from '@tauri-apps/plugin-fs';
import {IntegrateApi} from '@/apis/IntegrateApi';
import {StorageAPI} from '@/storage';
import {activeTarget, type InstallTarget, type Pin} from '@/storage/dao/InstallDAO';
import {emitEvent, emitVoidEvent} from '@/events';
import {isUe4ssEnabled} from '@/utils/Ue4ssSetting';
import {waitForListWrites} from './ListWrites';
import {loadOrderedMods, type ModEntry} from './ModDownloads';
import {pinsFor} from './ModVersions';
import {reportError, reportIssues, type OperationIssue} from './OperationReport';
import {runTask} from './RunTask';

export interface InstallPrompts {
    foreignPaks(names: string[]): Promise<boolean>;
    oldInstallation(): Promise<boolean>;
}

export interface InstallPlan {
    target: InstallTarget;
    entries: ModEntry[];
    pins: Map<number, Pin>;
    ue4ss: boolean;
    compressModPak: boolean;
}

export interface InstallRequest {
    id: string;
    plan: InstallPlan;
    prompts: InstallPrompts;
    issues?: OperationIssue[];
    declined?: boolean;
}

// Native install events have no request ID. Only one operation may own them.
// Keep signed download URLs in this window, never in the queue's serialized logs.
let busy = false;
let current: InstallRequest | undefined;

export function installRequest(id: string) {
    if (!current || current.id !== id) throw new Error(t('install.changed'));
    return current;
}

export async function assertTarget(target: InstallTarget) {
    const active = await activeTarget();
    if (active?.gameId !== target.gameId || active.profileId !== target.profileId ||
        active.gamePath !== target.gamePath || active.gameName !== target.gameName) throw new Error(t('install.changed'));
}

// Validate again immediately before the destructive step. Never adopt new IDs or
// paths when a selection changes while downloads or a confirmation are pending.
export async function assertPlan(plan: InstallPlan) {
    const {target, entries} = plan;
    await waitForListWrites(target.profileId);
    const items = (await (await StorageAPI.getProfiles()).getProfileMods(target.profileId)).filter(row => row.isEnabled);
    const pins = await pinsFor(items);
    if (items.length !== entries.length || items.some((item, i) => {
        const captured = entries[i].item;
        return item.id !== captured.id || item.modId !== captured.modId || item.usedVersion !== captured.usedVersion ||
            item.syncToRoom !== captured.syncToRoom ||
            (plan.pins.has(item.id!) && pins.get(item.id!)?.fileId !== plan.pins.get(item.id!)?.fileId);
    })) throw new Error(t('install.changed'));
    await assertTarget(target);
}

export async function submitInstall(prompts: InstallPrompts, launch: boolean): Promise<boolean> {
    if (busy) return false;
    busy = true;
    let launching = false;
    try {
        const target = await activeTarget();
        if (!target?.gamePath || !await exists(target.gamePath)) {
            await emitEvent('install-failed-game-path-not-found', t('Game Path Not Found'));
            return false;
        }
        await waitForListWrites(target.profileId);
        const items = target.profileId ? await (await StorageAPI.getProfiles()).getProfileMods(target.profileId) : [];
        if (!launch || items.length) {
            if (!target.profileId) throw new Error(t('No active profile'));
            const enabled = items.filter(item => item.isEnabled);
            const settings = await StorageAPI.getSettings();
            const [entries, pins, ue4ssSetting, compressModPak] = await Promise.all([
                loadOrderedMods(enabled), pinsFor(enabled), settings.getValue('ue4ss'), settings.getIntegratorCompressModPak(),
            ]);
            const ue4ss = isUe4ssEnabled(ue4ssSetting);
            await assertTarget(target);
            const request: InstallRequest = {
                id: crypto.randomUUID(), plan: {target, entries, pins, ue4ss, compressModPak}, prompts,
            };
            current = request;
            const result = await runTask({taskType: 'mod_install', priority: TaskPriority.High,
                params: {requestId: request.id, gameId: target.gameId, profileId: target.profileId}});
            if (result.status !== TaskStatus.Completed) {
                if (request.declined || result.status === TaskStatus.Cancelled) return false;
                if (request.issues?.length) reportIssues(t('Installation Failed'), request.issues);
                else reportError(t('Installation Failed'), result.error || t('Unknown'));
                return false;
            }
            await emitVoidEvent('mods-installed');
        }
        if (launch) {
            await assertTarget(target);
            launching = true;
            await IntegrateApi.launchGame(target.gameName, target.gamePath);
        }
        return true;
    } catch (error) {
        reportError(t(launching ? 'game.launchFailed' : 'Installation Failed'), error);
        return false;
    } finally {
        busy = false;
        current = undefined;
    }
}
