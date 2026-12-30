import { invoke } from "@tauri-apps/api/core";
import { t } from "i18next";
import { exists } from "@tauri-apps/plugin-fs";
import { ModioApi } from "@/apis/modio";
import type {ModFile} from "@/apis/modio/ModInfo";
import type {NexusModsParsedUrl} from "@/apis/nexusmods";
import {downloadNexusFile} from "@/apis/nexusmods/download";
import { ModcatApi, MODCAT_PLATFORM } from "@/apis/modcat";
import { ModSourceType } from "@/models/mod/types";
import { TimeUtils } from "@/utils/TimeUtils.ts";
import { StorageAPI } from "@/storage";
import {operationStatus} from "./OperationStatus";
import {runTask} from "./RunTask";
import type { CompleteModData } from "@/storage/dao/ModDAO";
import {TaskPriority, TaskStatus} from "tauri-plugin-task-queue";
import { asyncPoolAll } from "@/utils/AsyncPool";

const DOWNLOAD_LIMIT = 3;

// Short-lived authorization and file scan evidence never belong in the library or event payloads.
export type TransferMod = CompleteModData & {modioFile?: ModFile; nexusAuth?: NexusModsParsedUrl};

export interface VersionSelection {
    profileModId: number;
    expected: string;
    expectedFileId?: string;
    fileId: string;
    pinned: boolean;
}

/**
 * ModUpdateService 服务层
 *
 * 封装模组更新相关的业务逻辑
 * - 检查模组更新
 * - 下载模组文件
 * - 检查本地模组缓存
 * - 检查本地模组修改
 */
export class ModUpdateService {

    private static readonly listeners = new Set<(mod: CompleteModData) => void>();
    private static readonly progress = new Map<number, number>();
    private static readonly progressListeners = new Map<number, Set<() => void>>();
    private static readonly transfers = new Map<number, {target: string; task: Promise<CompleteModData>}>();
    private static readonly waiting: Array<() => void> = [];
    private static active = 0;

    // 完整元数据包含临时下载地址，仅通知本窗口，不通过原生事件广播。
    public static subscribe(notify: (mod: CompleteModData) => void) {
        this.listeners.add(notify);
        return () => { this.listeners.delete(notify); };
    }

    public static publish(mod: CompleteModData) {
        this.listeners.forEach(notify => notify(mod));
    }

    public static isOnlineMod(mod: CompleteModData): boolean {
        return mod.sourceType === ModSourceType.Modio || mod.sourceType === MODCAT_PLATFORM ||
            mod.sourceType === ModSourceType.Nexusmods;
    }

    public static async needsOnlineModDownload(mod: CompleteModData): Promise<boolean> {
        const cachePath = mod.download?.cachePath || "";
        const pathExists = cachePath ? await exists(cachePath) : false;
        const onlineUpdateDate = mod.status?.onlineUpdateDate || 0;
        const lastUpdateDate = mod.status?.lastUpdateDate || 0;
        const downloadProgress = mod.download?.downloadProgress || 0;

        return !cachePath ||
            !pathExists ||
            onlineUpdateDate > lastUpdateDate ||
            downloadProgress !== 100;
    }

    public static subscribeProgress(modId: number, notify: () => void) {
        let listeners = this.progressListeners.get(modId);
        if (!listeners) this.progressListeners.set(modId, listeners = new Set());
        listeners.add(notify);
        return () => {
            listeners.delete(notify);
            if (!listeners.size) this.progressListeners.delete(modId);
        };
    }

    public static hasPendingDownloads(): boolean {
        return this.transfers.size > 0;
    }

    public static getProgress(modId: number): number | undefined {
        return this.progress.get(modId);
    }

    // 高频进度只唤醒该 Mod 的可见组件，不广播整条旧记录，也不写数据库。
    private static setProgress(modId: number, percent?: number) {
        if (this.progress.get(modId) === percent) return;
        if (percent === undefined) this.progress.delete(modId);
        else this.progress.set(modId, percent);
        this.progressListeners.get(modId)?.forEach(notify => notify());
    }

    /** 同一窗口的单项更新、批量更新和安装补下载共用三个名额。 */
    public static async updateModFile(mod: TransferMod, original: CompleteModData = mod, selection?: VersionSelection,
                                      cancelled = () => false): Promise<CompleteModData> {
        const id = mod.modId!;
        const target = JSON.stringify([mod.gameId, mod.sourceType, mod.nameId, mod.version?.currentVersion,
            mod.download?.downloadUrl, mod.download?.fileSize, mod.status?.onlineUpdateDate, selection,
            mod.modioFile?.id, mod.modioFile?.filehash?.md5, mod.modioFile?.virus_status, mod.modioFile?.virus_positive]);
        const existing = this.transfers.get(id);
        if (existing) {
            if (existing.target !== target) throw new Error(`${t("Version switch in progress")}: ${mod.displayName}`);
            return existing.task;
        }

        const task = this.transfer(mod, original, selection, cancelled);
        this.transfers.set(id, {target, task});
        try {
            return await task;
        } finally {
            this.transfers.delete(id);
        }
    }

    private static async transfer(target: TransferMod, original: CompleteModData, selection: VersionSelection | undefined,
                                  cancelled: () => boolean): Promise<CompleteModData> {
        if (this.active < DOWNLOAD_LIMIT) this.active++;
        else await new Promise<void>(resolve => this.waiting.push(resolve));

        const {nexusAuth, modioFile, ...mod} = target;
        const modId = mod.modId!;
        try {
            if (cancelled()) throw new Error('Task cancelled');
            await operationStatus(t("Batch downloading mod", {name: mod.displayName}));
            this.setProgress(modId, 0);
            const progress = (loaded: number, total: number) => {
                const size = total || mod.download?.fileSize;
                // 100% 要等文件校验和结果提交完成。
                if (size > 0) this.setProgress(modId, Math.min(99, Math.floor(loaded * 100 / size)));
            };
            let result: {cachePath: string; downloaded: boolean};
            switch (mod.sourceType) {
                case MODCAT_PLATFORM:
                    result = await ModcatApi.downloadModFile(mod, progress);
                    break;
                case ModSourceType.Modio:
                    result = await ModioApi.downloadModFile(target, progress, selection, cancelled);
                    break;
                case ModSourceType.Nexusmods:
                    result = await downloadNexusFile(mod, progress, cancelled, nexusAuth);
                    break;
                default:
                    throw new Error(t('Invalid Mod Link'));
            }
            const {cachePath, downloaded} = result;
            if (!cachePath || !await exists(cachePath)) throw new Error(`${t("File Not Found")}: ${mod.displayName}`);
            if (cancelled()) throw new Error('Task cancelled');

            const committed = await invoke<boolean>("commit_mod_download", {receipt: {
                modId, gameId: mod.gameId, source: mod.sourceType, nameId: mod.nameId,
                expectedVersion: original.version?.currentVersion ?? "-",
                expectedUrl: original.download?.downloadUrl ?? "",
                onlineDate: original.status?.onlineUpdateDate ?? 0,
                version: mod.version?.currentVersion || "-", url: mod.download?.downloadUrl ?? "",
                size: mod.download?.fileSize || 0, cachePath, downloaded, selection
            }});
            if (!committed) throw new Error(t("download.targetChanged"));
            const updated = {...mod, download: {...mod.download, modId, cachePath, downloadStatus: "completed", downloadProgress: 100},
                status: {...mod.status, modId, lastUpdateDate: original.status?.onlineUpdateDate || TimeUtils.now()}};
            if (!selection?.pinned) this.publish(updated);
            return updated;
        } finally {
            const next = this.waiting.shift();
            if (next) next();
            else this.active--;
            this.setProgress(modId);
        }
    }

    /**
     * 批量检查本地模组缓存（优化版本）
     * 只检查本地类型的模组，减少不必要的操作
     */
    public static async batchCheckLocalModCache(allMods: CompleteModData[]): Promise<void> {
        const localMods = allMods.filter(m => m.sourceType === ModSourceType.Local);
        if (localMods.length === 0) return;

        const modsApi = await StorageAPI.getMods();
        const {errors} = await asyncPoolAll(localMods, async mod => {
            const path = mod.download?.cachePath;
            const missing = !path || !await exists(path);
            if (missing === (mod.status?.isLocalNotFound ?? false)) return;
            const modId = mod.modId!;
            if (!await modsApi.upsertModStatus({modId, isLocalNotFound: missing})) throw new Error(t('mod.writeFailed'));
            this.publish({...mod, status: {...mod.status, modId, isLocalNotFound: missing}});
        });
        if (errors.length) throw errors[0].error;
    }

    /**
     * 检查模组更新（在线）- 通过任务系统执行
     */
    public static async checkModUpdate(): Promise<void> {
        const result = await runTask({
            taskType: 'check_mod_update',
            params: {},
            priority: TaskPriority.Low
        });
        if (result.status === TaskStatus.Failed) throw new Error(result.error || t('Update Failed'));
    }
}
