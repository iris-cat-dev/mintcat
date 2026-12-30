import { invoke } from '@tauri-apps/api/core';
import { ProfileTreeItem } from '@/models/profile/ProfileTreeItem';
import { ProfileTreeType, ProfileTreeGroupType, type ProfileTreeEdit } from '@/models/profile/types';
import type { ProfileData, ProfileTreeRow } from '@/storage/dao/ProfileDAO';
import { StorageAPI } from '@/storage';

interface SortGroup {
    parentFolderId: number | null;
    before: string[];
    after: string[];
}

/**
 * ProfileTreeService
 * 负责 ProfileTree 的业务逻辑和数据转换
 * 作为 DAO 层和 ViewModel 层的桥梁
 */
export class ProfileTreeService {

    public async loadProfileTreeRoot(profile: Pick<ProfileData, 'id'>): Promise<ProfileTreeItem> {
        if (profile.id == null) throw new Error('Missing profile ID');
        const profiles = await StorageAPI.getProfiles();
        const tree = await profiles.getProfileTree(profile.id);

        const root = new ProfileTreeItem(ProfileTreeGroupType.ROOT, ProfileTreeType.FOLDER, 'root');
        this.addChildren(root, tree.children);
        return root;
    }

    private addChildren(parent: ProfileTreeItem, siblings: ProfileTreeRow[]): void {
        for (const row of siblings) {
            if (row.id == null) throw new Error('Missing profile tree row ID');
            if ('modId' in row) {
                parent.children.push(new ProfileTreeItem(
                    row.modId, ProfileTreeType.ITEM, '', row.isEnabled, row.usedVersion, row.syncToRoom, row.id
                ));
            } else {
                const folder = new ProfileTreeItem(row.id, ProfileTreeType.FOLDER, row.name);
                parent.children.push(folder);
                this.addChildren(folder, row.children);
            }
        }
    }

    private findNode(parent: ProfileTreeItem, key: string): { parent: ProfileTreeItem; node: ProfileTreeItem } | undefined {
        for (const node of parent.children) {
            if (node.key === key) return { parent, node };
            if (node.type === ProfileTreeType.FOLDER) {
                const found = this.findNode(node, key);
                if (found) return found;
            }
        }
    }

    public getGroupName(root: ProfileTreeItem, id: number): string | undefined {
        return this.findNode(root, `folder-${id}`)?.node.name;
    }

    public async applyEdit(profileId: number, edit: ProfileTreeEdit): Promise<void> {
        if ('profileModIds' in edit) {
            return invoke<void>('move_profile_mods', { profileId, ...edit });
        }
        if ('position' in edit) {
            const { source, target, position } = edit;
            return invoke<void>('move_profile_node', { profileId, source, target, position });
        }

        // 在前一次写入完成后重读完整树。筛选后的 UI 节点不能作为排序依据。
        const root = await this.loadProfileTreeRoot({ id: profileId });
        const groups: SortGroup[] = [];
        const sortGroup = (parent: ProfileTreeItem, compare: (a: ProfileTreeItem, b: ProfileTreeItem) => number) => {
            if (parent.children.length < 2) return;
            const before = parent.children.map(item => item.key);
            const after = [...parent.children].sort(compare).map(item => item.key);
            if (before.some((key, i) => key !== after[i])) {
                groups.push({ parentFolderId: parent === root ? null : parent.id, before, after });
            }
        };

        if ('pinToTop' in edit) {
            const found = this.findNode(root, edit.pinToTop);
            if (!found) throw new Error(`Missing profile tree node ${edit.pinToTop}`);
            sortGroup(found.parent, (a, b) => Number(b === found.node) - Number(a === found.node));
        } else {
            const compare = await this.getComparator(root, edit.order);
            const visit = (parent: ProfileTreeItem) => {
                sortGroup(parent, compare);
                for (const child of parent.children) {
                    if (child.type === ProfileTreeType.FOLDER) visit(child);
                }
            };
            visit(root);
        }

        if (groups.length) await invoke<void>('sort_profile_tree', { profileId, groups });
    }

    private async getComparator(root: ProfileTreeItem, order: string) {
        const modIds: number[] = [];
        const collect = (parent: ProfileTreeItem) => {
            for (const child of parent.children) {
                if (child.type === ProfileTreeType.ITEM) modIds.push(child.id);
                else collect(child);
            }
        };
        collect(root);
        const mods = await (await StorageAPI.getMods()).getBatchCompleteModDataOptimized(modIds);
        const byId = new Map(mods.map(mod => [mod.modId, mod]));
        if (modIds.some(id => !byId.has(id))) throw new Error('Incomplete mod data for sorting');

        const [field, direction] = order.split('_');
        const sign = direction === 'asc' ? 1 : -1;
        const approval: Record<string, number> = { Verified: 0, Approved: 1, Sandbox: 2 };
        return (a: ProfileTreeItem, b: ProfileTreeItem): number => {
            // 延续原排序菜单的行为：同级 Mod 在前，文件夹保持相对顺序。
            if (a.type !== b.type) return a.type === ProfileTreeType.ITEM ? -1 : 1;
            if (a.type === ProfileTreeType.FOLDER) return 0;
            const left = byId.get(a.id)!;
            const right = byId.get(b.id)!;
            switch (field) {
                case 'name':
                    return sign * left.displayName.localeCompare(right.displayName);
                case 'time':
                    return sign * ((left.status?.lastUpdateDate ?? 0) - (right.status?.lastUpdateDate ?? 0)) || a.id - b.id;
                case 'verified':
                    return sign * ((approval[left.approvalStatus] ?? 2) - (approval[right.approvalStatus] ?? 2)) || a.id - b.id;
                default:
                    throw new Error(`Unknown sort order: ${order}`);
            }
        };
    }

    public copyProfile(profileId: number, name: string): Promise<void> {
        return invoke<void>('copy_profile', { profileId, name });
    }
}
