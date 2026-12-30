import { ModSourceType, ModApprovalStatus } from '@/models/mod/types';
import type {ModInfo} from '@/apis/modio/ModInfo';
import { TimeUtils } from '@/utils/TimeUtils';
import type { ModcatModEntity } from '@/apis/modcat/types';
import { MODCAT_PLATFORM, ModcatApi } from '@/apis/modcat';

// The native transaction resolves the game from the selected profile and allocates all database IDs.
export interface ImportMod {
    source: string;
    nameId: string;
    platformId: number;
    displayName: string;
    url: string;
    approval: string;
    tags: string[];
    version: string;
    versions: string[];
    downloadUrl: string;
    fileSize: number;
    updated: number;
    pin?: {fileId: number; version: string; size: number};
}

export class ModMapper {

    static fromModioResponse(info: ModInfo): ImportMod {
        const {tags, versions, approval} = ModMapper.parseTags(info.tags?.map(tag => tag.name) ?? []);
        return {
            source: ModSourceType.Modio, platformId: info.id, nameId: info.name_id,
            displayName: info.name || info.name_id, url: info.profile_url || `https://mod.io/g/drg/m/${info.name_id}`,
            approval, tags, versions, version: info.modfile?.version || info.modfile?.filename || '-',
            downloadUrl: info.modfile?.download?.binary_url || '', fileSize: info.modfile?.filesize || 0,
            updated: TimeUtils.fromModio(info.date_updated) || TimeUtils.now(),
        };
    }

    static fromModcatResponse(mod: ModcatModEntity): ImportMod {
        const tags = mod.ModTypeEntities?.map(tag => tag.Types?.TypeName).filter(Boolean) ?? [];
        const files = (mod.ModVersionEntities ?? []).filter(v => v.FilesId)
            .sort((a, b) => Date.parse(b.CreatedAt) - Date.parse(a.CreatedAt));
        const file = files.find(v => v.Status === 'Approved') ?? files[0];
        return {
            source: MODCAT_PLATFORM, platformId: 0, nameId: mod.ModId, displayName: mod.Name || mod.ModId,
            url: ModcatApi.getModUrl(mod.ModId), approval: ModApprovalStatus.Approved,
            tags: ModMapper.filterTagsForStorage(tags), version: file?.VersionNumber || file?.VersionId || '-',
            versions: files.map(v => v.VersionNumber || v.VersionId).filter(Boolean),
            downloadUrl: file ? ModcatApi.getDownloadUrl(file.FilesId) : '', fileSize: Number(file?.Files?.Size) || 0,
            updated: Date.parse(file?.UpdatedAt || file?.CreatedAt) || TimeUtils.now(),
        };
    }

    static fromLocalPath(url: string, fileName: string, mtime?: Date): ImportMod {
        return {
            source: ModSourceType.Local, platformId: 0, nameId: fileName, displayName: fileName, url,
            tags: [], approval: ModApprovalStatus.Unknown, version: '-', versions: [],
            downloadUrl: '', fileSize: 0, updated: mtime?.getTime() ?? TimeUtils.now(),
        };
    }

    // =============================
    // 辅助方法
    // =============================

    /** 匹配“像版本号”的 tag（如 1.35.0、2.0、v1.2），避免把版本号误归为普通 tag */
    private static readonly VERSION_LIKE_TAG = /^v?\d+\.\d+(\.\d+)*$/i;

    /**
     * 从原始标签列表中筛掉“版本号”类标签，只保留用于展示的 tag。
     * 添加/更新 mod 时统一用此方法写库，避免把版本写入 tags。
     */
    public static filterTagsForStorage(rawTags: string[]): string[] {
        return ModMapper.parseTags(rawTags ?? []).tags;
    }


    /**
     * 从原始标签列表中提取审核状态。
     */
    public static extractApprovalStatus(rawTags: string[]): ModApprovalStatus {
        return ModMapper.parseTags(rawTags ?? []).approval;
    }

    /**
     * 从原始标签列表中提取版本号列表（最新在前）。
     */
    public static extractVersions(rawTags: string[]): string[] {
        return ModMapper.parseTags(rawTags ?? []).versions;
    }

    /**
     * 完整解析原始标签，返回 tags、versions、approval。
     * 供需要同时获取多个结果的调用方使用，避免多次 parseTags。
     */
    public static parseTags(rawTags: string[]): {
        tags: string[];
        versions: string[];
        approval: ModApprovalStatus;
    } {
        const tags: string[] = [];
        const versions: string[] = [];
        let approval: ModApprovalStatus = ModApprovalStatus.Unknown;

        for (const tag of rawTags) {
            if (ModMapper.VERSION_LIKE_TAG.test(tag.trim())) {
                versions.push(tag.trim());
            } else if (tag === "Verified" || tag === "Auto-Verified") {
                approval = ModApprovalStatus.Verified;
            } else if (tag === "Approved") {
                approval = ModApprovalStatus.Approved;
            } else if (tag === "Sandbox") {
                approval = ModApprovalStatus.Sandbox;
            } else {
                tags.push(tag);
            }
        }

        versions.reverse();

        return { tags, versions, approval };
    }

}
