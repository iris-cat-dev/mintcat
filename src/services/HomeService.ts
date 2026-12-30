import { exists, stat } from "@tauri-apps/plugin-fs";
import { path } from "@tauri-apps/api";
import { invoke } from "@tauri-apps/api/core";
import { ModioApi } from "@/apis/modio";
import { ModcatApi, MODCAT_PLATFORM } from "@/apis/modcat";
import {NexusModsApi, NEXUSMODS_DRG_DOMAIN, NEXUSMODS_ROGUE_CORE_DOMAIN, NEXUSMODS_PLATFORM,
    type NexusModsParsedUrl} from "@/apis/nexusmods";
import {activeTarget} from "@/storage/dao/InstallDAO";
import {nexusVersions} from "./ModCatalog";
import {downloadNexusLink} from "./ModVersions";
import {runVersionWrite} from "./ListWrites";
import {t} from "i18next";
import { StorageAPI } from "@/storage";
import {ModMapper, type ImportMod} from '@/mappers/ModMapper';
import { ProfileService } from "@/services/ProfileService.ts";
import { IoC } from "@/core/IoC";
import type { ProfileFolderData } from "@/storage/dao/ProfileDAO";
import type { ProfileTreeEdit } from "@/models/profile/types";
import type { ModInfo } from "@/apis/modio/ModInfo.ts";
import { asyncPoolAll } from "@/utils/AsyncPool";
import { parseModLink } from "@/utils/ModLinks";
import {diagnosticDetail} from './OperationReport';

/** 删除分组时若会清空配置下的全部分组则抛出 */
export class LastGroupCannotDeleteError extends Error {
    constructor() {
        super("LastGroupCannotDeleteError");
        this.name = "LastGroupCannotDeleteError";
    }
}

export type ModImportInput =
    | { kind: "local" | "online"; items: string[] }
    | { kind: "subscribed"; items: ModInfo[] };

export interface ModImportTarget {
    profileId: number;
    folderId: number;
}

interface ModImportOutcome {
    status: "added" | "exists" | "failed";
    reason?: string;
    detail?: string;
    dependencyId?: number;
}

export type ModImportResult = ModImportOutcome & { input: string };

async function append(target: ModImportTarget, item: ImportMod | {existing: number; source: string; name: string}) {
    const added = await invoke<boolean>('append_profile_mod', {...target, item});
    return added ? 'added' : 'exists';
}

class HomeService {
    public async applyEdit(profileId: number, edit: ProfileTreeEdit): Promise<void> {
        const service = await IoC.get(ProfileService);
        await service.getTreeService().applyEdit(profileId, edit);
    }

    public async importMods(input: ModImportInput, target: ModImportTarget): Promise<ModImportResult[]> {
        const results: ModImportResult[] = [];
        // 按输入顺序写入同一配置，避免并发计算出相同的排序位置。
        for (const item of input.items) {
            const label = typeof item === "string" ? item : item.name;
            try {
                let outcome: ModImportOutcome;
                if (typeof item !== "string") {
                    outcome = await this.addModioMod(item, target);
                } else if (input.kind === "local") {
                    outcome = await this.addModFromPath(item, target);
                } else {
                    outcome = await this.addModFromUrl(item, target);
                }
                results.push({ input: label, ...outcome });
            } catch (error) {
                results.push({input: label, status: "failed", reason: "Add Mod Error", detail: diagnosticDetail(error)});
            }
        }

        // 依赖解析失败不应把已经写入的主模组记作未添加。
        const depIds = new Set<number>();
        for (const result of results) {
            if (result.dependencyId) depIds.add(result.dependencyId);
        }
        const { errors } = await asyncPoolAll([...depIds], async (id) => {
            const dependencies = await ModioApi.getDependencies(id);
            if (!dependencies) throw new Error("Failed to fetch mod dependencies");
            for (const mod of dependencies) {
                await append(target, ModMapper.fromModioResponse(mod));
            }
        }, 2);
        for (const { item, error } of errors) {
            for (const result of results) {
                if (result.dependencyId !== item) continue;
                result.reason = "Fetch Dependence Error";
                result.detail = diagnosticDetail(error);
            }
        }
        return results;
    }

    private async addModFromUrl(url: string, target: ModImportTarget): Promise<ModImportOutcome> {
        const link = parseModLink(url);
        if (!link) return { status: "failed", reason: "Invalid Mod Link" };
        if (link.source === 'nexusmods') return this.addNexusMod(link.target, target);

        const mods = await StorageAPI.getMods();
        const source = link.source === "modcat" ? MODCAT_PLATFORM : "Modio";
        const cached = await mods.getModByNameId(link.id, source);
        if (cached) {
            const status = await append(target, {existing: cached.modId!, source, name: cached.nameId});
            return {
                status,
                dependencyId: status === "added" && link.source === "modio" ? cached.platformId : undefined,
            };
        }

        if (link.source === "modio") {
            const info = await ModioApi.getModInfoByName(link.id);
            if (!info) return { status: "failed", reason: "mod.unavailableOrDeletedByAuthor" };
            return this.addModioMod(info, target);
        }

        const info = await ModcatApi.getModDetail(link.id);
        if (!info) return { status: "failed", reason: "mod.unavailableOrDeletedByAuthor" };
        return {status: await append(target, ModMapper.fromModcatResponse(info))};
    }

    public async addNexusMod(link: NexusModsParsedUrl, target: ModImportTarget): Promise<ModImportOutcome> {
        const active = await activeTarget();
        if (active?.profileId !== target.profileId) return {status: 'failed', reason: 'modImport.groupChanged'};
        const {domain, modId, fileId} = link;
        if (domain !== (active.gameName === 'rc' ? NEXUSMODS_ROGUE_CORE_DOMAIN : NEXUSMODS_DRG_DOMAIN)) {
            return {status: 'failed', reason: 'nexusmods.wrongGame'};
        }
        const url = NexusModsApi.getModUrl(domain, modId);
        const mods = await StorageAPI.getMods();
        const cached = await mods.getModByUrl(url);
        if (cached && !fileId && cached.sourceType === NEXUSMODS_PLATFORM) {
            const status = await append(target, {existing: cached.modId!, source: cached.sourceType, name: cached.nameId});
            return {status};
        }
        if (!await NexusModsApi.isAuthenticated()) return {status: 'failed', reason: 'nexusmods.apiKeyRequired'};
        const [info, files] = await Promise.all([NexusModsApi.getModInfo(domain, modId), nexusVersions(url)]);
        const selected = fileId ? files.find(file => file.value === String(fileId)) : files[0];
        if (!selected) return {status: 'failed', reason: 'mod.noDownloadableVersion'};
        const item = ModMapper.fromNexusmodsResponse(domain, modId, info, files, selected);
        const status = await append(target, item);
        // Only the main window receives nxm credentials. Pasted public links add metadata only.
        if (link.key) {
            const row = await mods.getModByUrl(url);
            const member = row && await (await StorageAPI.getProfiles()).getProfileMod(target.profileId, row.modId!);
            if (!member?.id) throw new Error(t('download.targetChanged'));
            await runVersionWrite(target.profileId, async () => {
                await downloadNexusLink(member.id!, member.modId, selected, selected === files[0], link);
            });
        }
        return {status};
    }

    private async addModioMod(info: ModInfo, target: ModImportTarget): Promise<ModImportOutcome> {
        const status = await append(target, ModMapper.fromModioResponse(info));
        return { status, dependencyId: info.dependencies ? info.id : undefined };
    }

    private async addModFromPath(modPath: string, target: ModImportTarget): Promise<ModImportOutcome> {
        if (!await exists(modPath)) return { status: "failed", reason: "Mod Path No Exists" };
        const fileInfo = await stat(modPath);
        if (fileInfo.isDirectory) {
            if (!await invoke<boolean>("is_valid_unpacked_mod", { path: modPath })) {
                return { status: "failed", reason: "modImport.invalidFolder" };
            }
        } else if (!fileInfo.isFile || !/\.(zip|pak)$/i.test(modPath)) {
            return { status: "failed", reason: "modImport.invalidFile" };
        }

        const item = ModMapper.fromLocalPath(modPath, await path.basename(modPath), fileInfo.mtime);
        return {status: await append(target, item)};
    }

    public async removeMods(profileId: number, modIds: number[]): Promise<void> {
        if (!modIds.length) return;
        const profiles = await StorageAPI.getProfiles();
        if (!await profiles.removeModsFromProfile(profileId, modIds)) {
            throw new Error(`Cannot remove ${modIds.length} mods from profile ${profileId}`);
        }
    }

    public async updateModDisplayName(modId: number, name: string): Promise<void> {
        const modsApi = await StorageAPI.getMods();
        if (!await modsApi.updateMod(modId, { displayName: name })) {
            throw new Error(`Cannot rename mod ${modId}`);
        }
    }

    public async renameGroup(groupId: number, name: string): Promise<void> {
        const profiles = await StorageAPI.getProfiles();
        if (!await profiles.updateFolder(groupId, {name})) {
            throw new Error(`Cannot rename folder ${groupId}`);
        }
    }

    public async addGroup(profileId: number, parentGroupId: number, groupName: string): Promise<void> {
        const profiles = await StorageAPI.getProfiles();

        const folder = await profiles.createFolder({
            profileId,
            name: groupName,
            parentFolderId: parentGroupId || null,
            folderType: "custom",
        });
        if (!folder) throw new Error(`Cannot add folder in profile ${profileId}`);
    }

    /**
     * 本次删除涉及的文件夹 id（含自身及所有子文件夹）
     */
    private collectFolderSubtreeIds(rootId: number, allFolders: ProfileFolderData[]): Set<number> {
        const ids = new Set<number>();
        const queue: number[] = [rootId];
        while (queue.length > 0) {
            const id = queue.shift()!;
            if (ids.has(id)) {
                continue;
            }
            ids.add(id);
            for (const f of allFolders) {
                if (f.parentFolderId === id && f.id != null) {
                    queue.push(f.id);
                }
            }
        }
        return ids;
    }

    public async removeGroup(profileId: number, groupId: number): Promise<void> {
        const profiles = await StorageAPI.getProfiles();
        const allFolders = await profiles.getProfileFolders(profileId);
        const subtreeIds = this.collectFolderSubtreeIds(groupId, allFolders);
        if (subtreeIds.size >= allFolders.length) {
            throw new LastGroupCannotDeleteError();
        }
        await profiles.deleteFolder(profileId, groupId);
    }

    /**
     * 清理本地文件不存在的 Local 类型 mod
     * @returns 清理的 mod 数量
     */
    public async cleanMissingLocalMods(profileId: number): Promise<number> {
        const modsApi = await StorageAPI.getMods();
        const profiles = await StorageAPI.getProfiles();

        // 获取当前 profile 中的 mod 列表
        const profileMods = await profiles.getProfileMods(profileId);
        const modIds = profileMods.map(pm => pm.modId!);
        
        // 获取这些 mod 的完整数据
        const completeMods = await modsApi.getBatchCompleteModDataOptimized(modIds);

        // 筛选出 sourceType === "Local" 且 isLocalNotFound === true 的 mod
        const missingLocalMods = completeMods.filter(mod => 
            mod.sourceType === "Local" && mod.status?.isLocalNotFound === true
        );

        await this.removeMods(profileId, missingLocalMods.map(mod => mod.modId!));
        return missingLocalMods.length;
    }
}

export const homeService = new HomeService();
