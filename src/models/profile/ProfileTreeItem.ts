import { ProfileTreeType } from './types';

/**
 * 配置树节点
 * 表示树中的一个 item（可以是 mod 或文件夹）
 */
export class ProfileTreeItem {
    public readonly children: ProfileTreeItem[] = [];

    public constructor(
        public readonly id: number,
        public readonly type: ProfileTreeType,
        public readonly name = "",
        public readonly enabled = true,
        public readonly usedVersion = "",
        public readonly syncToRoom = false,
        public readonly profileModId?: number,
    ) {}

    public get key(): string {
        return `${this.type === ProfileTreeType.FOLDER ? 'folder' : 'mod'}-${this.id}`;
    }
}
