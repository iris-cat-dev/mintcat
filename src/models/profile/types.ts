/**
 * Profile Tree Types
 *
 * Contains enumerations and type definitions for profile tree structure
 */

/**
 * 树节点类型枚举
 */
export enum ProfileTreeType {
    FOLDER = "folder",
    ITEM = "item"
}

/**
 * 预定义文件夹类型枚举
 */
export enum ProfileTreeGroupType {
    ROOT = 0
}

export type ProfileTreeMove = {
    profileModIds: number[];
    folderId: number | null;
} | {
    source: string;
    target: string;
    position: 'inside' | 'before' | 'after';
};

export type ProfileTreeEdit = ProfileTreeMove | { order: string } | { pinToTop: string };
