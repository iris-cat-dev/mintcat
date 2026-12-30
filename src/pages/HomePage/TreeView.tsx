import React from "react";
import {Tree, TreeProps} from 'antd';
import type {ProfileTreeMove} from "@/models/profile/types";
import {autoBind} from "@/utils/ReactUtils";
import {TreeViewItem} from "./TreeViewItem";
import type {RoomSyncStatus} from "@/services/InstallManifest";
import type {ModListStore} from "./ModListStore";
import {bindTreeDrag} from "./TreeDrag";

const rowHeight = 32;
const rowStyle = {'--mod-row-height': `${rowHeight}px`} as React.CSSProperties;

export interface FolderInfo {
    key: string;
    title: string;
}

export interface TreeViewProps {
    list: ModListStore;
    treeData?: TreeProps['treeData'];
    roomSync?: RoomSyncStatus;
    expandedKeys?: any[];
    selectedKeys?: any[];
    checkedKeys: string[];
    filtering: boolean;
    onMenuClick: (key: string, nodeKey: string) => void;
    onTreeNodeSelect?: (keys: any) => void;
    onTreeNodeCheck?: (checkedKeys: any) => void;
    onTreeNodeExpand: (keys: string[], key: string, expanded: boolean) => void;
    onTreeRightClick?: (info: any) => void;
    onMoveNode: (move: ProfileTreeMove) => void;
    onDropFiles: (paths: string[], folderId?: number) => void;
}

export class TreeView extends React.Component<TreeViewProps, {height: number}> {
    state = {height: 0};
    private indexedTree?: TreeProps['treeData'];
    private folderItemOrderMap = new Map<string, number>();
    private readonly root = React.createRef<HTMLDivElement>();
    private unbindDrag?: () => void;
    private readonly resize = new ResizeObserver(([entry]) => {
        const height = Math.floor(entry.contentRect.height);
        if (height !== this.state.height) this.setState({height});
    });

    componentDidMount() {
        this.resize.observe(this.root.current!);
        this.unbindDrag = bindTreeDrag(this.root.current!, () => this.props);
    }

    componentWillUnmount() {
        this.resize.disconnect();
        this.unbindDrag?.();
    }

    shouldComponentUpdate(nextProps: TreeViewProps, nextState: {height: number}) {
        return (
            nextProps.list !== this.props.list ||
            nextProps.treeData !== this.props.treeData ||
            nextProps.filtering !== this.props.filtering ||
            nextProps.roomSync !== this.props.roomSync ||
            nextProps.expandedKeys !== this.props.expandedKeys ||
            nextProps.selectedKeys !== this.props.selectedKeys ||
            nextProps.checkedKeys !== this.props.checkedKeys ||
            nextState.height !== this.state.height
        );
    }

    /**
     * 移入菜单不展示源文件夹及其子树。
     */
    @autoBind
    private getFolderList(sourceKey: string): FolderInfo[] {
        if (this.props.filtering) return [];
        const folders: FolderInfo[] = [];
        const excluded = new Set([sourceKey]);
        for (const [key, folder] of this.props.list.folders) {
            if (key === sourceKey || excluded.has(`folder-${folder.parentFolderId}`)) {
                excluded.add(key);
            } else {
                folders.push({key, title: folder.name});
            }
        }

        return folders;
    }

    /**
     * 为每个文件夹下的叶子节点生成从 1 开始的序号
     */
    private buildFolderItemOrderMap(): void {
        if (this.indexedTree === this.props.treeData) return;
        this.indexedTree = this.props.treeData;
        this.folderItemOrderMap.clear();

        const assignOrder = (nodes: any[]) => {
            let currentIndex = 1;

            for (const node of nodes) {
                if (node.isLeaf) {
                    this.folderItemOrderMap.set(node.key, currentIndex);
                    currentIndex += 1;
                } else if (node.children) {
                    assignOrder(node.children);
                }
            }
        };

        if (this.props.treeData) {
            assignOrder(this.props.treeData as any[]);
        }
    }

    private getItemOrder(nodeKey: string): number | undefined {
        return this.folderItemOrderMap.get(nodeKey);
    }

    @autoBind
    private onTreeNodeSelect(keys: any) {
        if (this.props.onTreeNodeSelect) {
            this.props.onTreeNodeSelect(keys);
        }
    }

    @autoBind
    private onTreeNodeCheck(checkedKeys: any) {
        if (this.props.onTreeNodeCheck) {
            this.props.onTreeNodeCheck(checkedKeys);
        }
    }

    @autoBind
    private onTreeNodeExpand(keys: React.Key[], {node, expanded}: {node: {key: React.Key}; expanded: boolean}) {
        this.props.onTreeNodeExpand(keys as string[], String(node.key), expanded);
    }

    @autoBind
    private onTreeRightClick(info: any) {
        if (this.props.onTreeRightClick) {
            this.props.onTreeRightClick(info);
        }
    }

    @autoBind
    private moveNode(move: ProfileTreeMove) {
        this.props.onMoveNode(move);
    }

    @autoBind
    private getMoveSelection(source: string) {
        return this.props.list.moveSelection(this.props.checkedKeys, source);
    }

    @autoBind
    private menuClick(key: string, nodeKey: string) {
        this.props.onMenuClick(key, nodeKey);
    }

    @autoBind
    private onCustomTitleRender(nodeData: any) {
        const itemOrder = nodeData.isLeaf ? this.getItemOrder(nodeData.key) : undefined;
        // 必须用 JSX 挂载子组件，不能 TreeViewItem(...) 函数调用，否则 Hooks 会在 antd Tree 内部 memo/effect 中执行，触发 “Do not call Hooks inside useEffect”
        return (
            <TreeViewItem
                nodeData={nodeData}
                roomSync={this.props.roomSync}
                list={this.props.list}
                onMenuClick={this.menuClick}
                getFolders={this.getFolderList}
                onMoveNode={this.moveNode}
                getMoveSelection={this.getMoveSelection}
                filtering={this.props.filtering}
                itemOrder={itemOrder}
            />
        );
    }

    render() {
        this.buildFolderItemOrderMap();

        return (
            <div className="mod-tree-drop-zone" ref={this.root} style={rowStyle}>
                {this.state.height > 0 && <Tree
                    className="ant-tree-content"
                    blockNode
                    focusable={false}
                    tabIndex={-1}
                    virtual
                    itemHeight={rowHeight}
                    motion={false}
                    height={this.state.height}
                    checkable
                    defaultExpandParent={false}
                    expandedKeys={this.props.expandedKeys}
                    selectedKeys={this.props.selectedKeys}
                    checkedKeys={this.props.checkedKeys}
                    treeData={this.props.treeData}
                    onCheck={this.onTreeNodeCheck}
                    onSelect={this.onTreeNodeSelect}
                    onRightClick={this.onTreeRightClick}
                    onExpand={this.onTreeNodeExpand}
                    titleRender={this.onCustomTitleRender}
                />}
            </div>
        );
    }
}
