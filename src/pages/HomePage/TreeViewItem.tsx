import {t} from "i18next";
import React, {useState} from "react";
import {Button, Dropdown, MenuProps, Select, Spin, Tooltip} from "antd";
import {
    ClockCircleOutlined,
    DeleteOutlined,
    DragOutlined,
    EditOutlined,
    ExclamationCircleOutlined,
    ExportOutlined,
    FolderAddOutlined,
    FolderOpenOutlined,
    FolderOutlined,
    LinkOutlined,
    LockOutlined,
    PlusCircleOutlined,
    SyncOutlined,
    VerticalAlignTopOutlined,
    WarningOutlined,
} from "@ant-design/icons";
import {open} from "@tauri-apps/plugin-shell";
import {listModVersions, type VersionOption} from "@/services/ModVersions";
import {reportError} from "@/services/OperationReport";
import type {ModListStore, ModRow, MoveSelection} from "./ModListStore";
import {ModSourceType} from "@/models/mod/types";
import type {ProfileTreeMove} from "@/models/profile/types";
import {ModUpdateService} from "@/services/ModUpdateService.ts";
import {TimeUtils} from "@/utils/TimeUtils.ts";
import type {FolderInfo} from "./TreeView";
import type {RoomSyncStatus} from "@/services/InstallManifest";

function useDownloadProgress(modId: number) {
    const subscribe = React.useCallback((notify: () => void) =>
        ModUpdateService.subscribeProgress(modId, notify), [modId]);
    return React.useSyncExternalStore(subscribe, () => ModUpdateService.getProgress(modId) ?? 100);
}

function ModTreeViewFolder({nodeData, onMenuClick, getFolders, onMoveNode}: TreeViewItemProps) {
    const [open, setOpen] = useState(false);
    const moveToChildren: MenuProps['items'] = open ? getFolders(nodeData.key).map(f => ({
            key: `move_to_${f.key}`,
            label: f.title,
            icon: <FolderOutlined />,
        })) : [];

    const contextMenusGroup: MenuProps['items'] = [
        {label: t('Add Mod'), key: 'add_mod', icon: <PlusCircleOutlined />},
        {label: t('Add New Group'), key: 'add_new_group', icon: <FolderAddOutlined />},
        {label: t('Add Sub Group'), key: 'add_sub_group', icon: <FolderAddOutlined />},
        {label: t('Rename Group'), key: 'rename_group', icon: <EditOutlined />},
        ...(moveToChildren.length > 0 ? [{
            label: t('Move To'),
            key: 'move_to',
            icon: <DragOutlined />,
            children: moveToChildren,
        }] : []),
        {label: t('Delete Group'), key: 'delete_group', icon: <DeleteOutlined />}
    ];
    
    return (
        <Dropdown trigger={['contextMenu']} onOpenChange={setOpen}
                  menu={{
                      items: contextMenusGroup,
                      onClick: (e) => {
                          // 处理 "移动到" 子菜单点击
                          if (e.key.startsWith('move_to_folder-')) {
                              const targetFolderKey = e.key.replace('move_to_', '');
                              onMoveNode({source: nodeData.key, target: targetFolderKey, position: 'inside'});
                          } else {
                              onMenuClick(e.key, nodeData.key);
                          }
                      }
                  }}>
                    <span style={{
                        width: "100%",
                        display: "block",
                        paddingLeft: "6px",
                        borderRadius: "6px",
                        backgroundColor: "rgba(238,238,238,0.2)",
                    }}
                          onClick={(e) => e.stopPropagation()}
                          onMouseDown={(e) => e.stopPropagation()}
                          onFocus={(e) => e.stopPropagation()}
                    >
                      <b><FolderOutlined/> {nodeData.title}</b>
                    </span>
        </Dropdown>
    );
}


function ModTreeViewVersionSelect({nodeData, list}: {nodeData: ModRow; list: ModListStore}) {
    const [open, setOpen] = useState(false);
    const [fetching, setFetching] = useState(false);
    const [options, setOptions] = useState<VersionOption[]>([]);
    const openVersions = async () => {
        setOpen(true);
        if (fetching) return;
        setFetching(true);
        setOptions([]);
        try {
            setOptions(await listModVersions(nodeData.modId));
        } catch (error) {
            reportError(`${t("Fetch Mod Info Error")}: ${nodeData.title}`, error);
        } finally {
            setFetching(false);
        }
    };
    const onSelect = (value: string) => {
        const option = options.find(item => item.value === value);
        if (option) void list.selectVersion(nodeData.profileModId, option, option === options[0]);
    };
    const label = `${t("modList.version")}: ${nodeData.title}`;
    const lock = nodeData.locked && <LockOutlined className="mod-version-lock"/>;

    // 虚拟滚动只挂载轻量按钮，用户打开时才创建下拉框和弹层。
    if (!open) {
        return (
            <button type="button" className="mod-version-button" aria-label={label} aria-haspopup="listbox"
                    disabled={nodeData.switching} onClick={openVersions}
                    title={nodeData.locked ? t("mod.versionLockedUnlockLatest") : nodeData.displayVersion}>
                <span>{nodeData.displayVersion}</span>
                {nodeData.switching ? <SyncOutlined spin/> : lock || <i/>}
            </button>
        );
    }
    return (
        <Select size="small" autoFocus defaultOpen
                aria-label={label}
                suffixIcon={lock || undefined}
                popupMatchSelectWidth={false}
                variant="borderless"
                value={nodeData.displayVersion}
                notFoundContent={fetching ? <Spin size="small"/> : null}
                options={options}
                optionRender={option => option.data.description || option.label}
                onSelect={onSelect}
                onOpenChange={setOpen}
                disabled={nodeData.switching}
                loading={nodeData.switching}
        />
    );
}


function ModTreeViewWarning({nodeData}: {nodeData: ModRow}) {
    const {online} = nodeData;
    const isExpired = online && !nodeData.locked && nodeData.downloadProgress === 100 &&
        TimeUtils.hasUpdate(nodeData.onlineUpdateDate, nodeData.lastUpdateDate);
    const isOnlineUnavailable = online && !nodeData.onlineAvailable;
    const {conflict, localNoFound: isLocalNoFound} = nodeData;

    const conflictTooltip = conflict
        ? `${t("File conflict")}: ${conflict.conflictingFiles.length} ${t("files conflict with")} ${conflict.conflictingMods.length} ${t("other mods")}`
        : null;

    return (
        <>
            {
                conflict &&
                <Tooltip title={conflictTooltip}>
                                <span style={{color: "#faad14", marginRight: "4px"}}>
                                    <WarningOutlined/>
                                </span>
                </Tooltip>
            }

            {
                isExpired &&
                <Tooltip title={t("Discovered New Version")}>
                                <span style={{color: "orange", marginRight: "4px"}}>
                                    <ClockCircleOutlined/>
                                </span>
                </Tooltip>
            }

            {isOnlineUnavailable && (
                <span className="text-red mr-4" title={t("mod.unavailableOrDeletedByAuthor")}>
                    <ExclamationCircleOutlined/>
                </span>
            )}
            {isLocalNoFound && (
                <span className="text-red mr-4" title={t("File Not Found")}>
                    <ExclamationCircleOutlined/>
                </span>
            )}

        </>
    )
}


function progressBackground(downloadProgress: number): React.CSSProperties | undefined {
    if (downloadProgress === 100) return;
    return {
        background: `linear-gradient(
            90deg,
            rgba(22, 119, 255, 0.35) 0%,
            rgba(22, 119, 255, 0.2) ${downloadProgress * 0.8}%,
            rgba(22, 119, 255, 0.05) ${downloadProgress}%,
            transparent ${downloadProgress}%
        )`,
    };
}

function ModTreeViewTitle({nodeData, downloading}: {nodeData: ModRow; downloading: boolean}) {
    if (!nodeData.online) {
        return <span className="mod-list-title" title={nodeData.title}
                     style={{color: nodeData.enabled ? 'var(--ant-color-text)' : 'var(--ant-color-text-secondary)'}}>
            {nodeData.title}
        </span>;
    }

    return (
        <a className="mod-list-title" title={nodeData.title}
           style={{color: nodeData.enabled && !downloading ? 'var(--ant-color-primary)' : 'var(--ant-color-text-disabled)'}}
           onClick={() => open(nodeData.url)}>
            {nodeData.title}
        </a>
    );
}

function ModTreeViewTags({nodeData}: {nodeData: ModRow}) {
    const {approval, required, tags} = nodeData;
    const color = approval === "Verified" ? "blue" : approval === "Approved" ? "green"
        : approval === "Sandbox" ? "orange" : undefined;
    if (!color && !required && !tags.length) return <span className="mod-list-empty">—</span>;
    const visibleTags = required ? 1 : 2;

    return (
        <span className="mod-list-tags" title={tags.join(', ')}>
            {color && <span className="mod-tag" data-color={color} title={t(approval)}>{approval[0]}</span>}
            {required && <span className="mod-tag" data-color="orange" title={t("RequiredByAll")}>{t("RequiredByAll")}</span>}
            {tags.slice(0, visibleTags).map(tag => <span className="mod-tag" key={tag}>{tag}</span>)}
            {tags.length > visibleTags && <small>+{tags.length - visibleTags}</small>}
        </span>
    );
}


export interface TreeViewItemProps {
    nodeData: any;
    roomSync?: RoomSyncStatus;
    list: ModListStore;
    onMenuClick: any;
    getFolders: (source: string) => FolderInfo[];
    getMoveSelection: (source: string) => MoveSelection;
    onMoveNode: (move: ProfileTreeMove) => void;
    filtering: boolean;
    itemOrder?: number;
}

/** 必须用 JSX `<TreeViewItem />` 渲染，勿当作普通函数调用，否则会违反 Hooks 规则（见 TreeView titleRender）。 */
export const TreeViewItem = React.memo(function TreeViewItem(props: TreeViewItemProps) {
    return props.nodeData.isLeaf
        ? <ModTreeViewLeaf key={props.nodeData.profileModId} {...props}/>
        : <ModTreeViewFolder {...props}/>;
});

function moveMenu(list: ModListStore, selection: MoveSelection, onMove: (move: ProfileTreeMove) => void) {
    const {profileModIds, commonFolderId} = selection;
    const items: MenuProps['items'] = [
        {key: 'root', label: t('tree.ungrouped'), icon: <FolderOutlined/>, disabled: commonFolderId === null},
    ];
    const paths = new Map<number, string>();
    for (const [key, folder] of list.folders) {
        const parent = paths.get(folder.parentFolderId);
        const label = parent ? `${parent} / ${folder.name}` : folder.name;
        paths.set(folder.id, label);
        items.push({key, label, icon: <FolderOutlined/>, disabled: commonFolderId === folder.id});
    }
    return {
        items,
        onClick: ({key}: {key: string}) => {
            const folderId = key === 'root' ? null : list.folders.get(key)?.id;
            if (folderId !== undefined && folderId !== commonFolderId) onMove({profileModIds, folderId});
        },
    };
}

export function MoveToGroup({list, checkedKeys, onMoveNode}: {
    list: ModListStore;
    checkedKeys: string[];
    onMoveNode: (move: ProfileTreeMove) => void;
}) {
    const [open, setOpen] = useState(false);
    return (
        <Dropdown trigger={['click']} onOpenChange={setOpen}
                  menu={open ? moveMenu(list, list.moveSelection(checkedKeys), onMoveNode) : {items: []}}>
            <Button type="text" size="small" icon={<DragOutlined/>}>{t('Move To')}</Button>
        </Dropdown>
    );
}

function modMenu({list, getMoveSelection, onMoveNode, onMenuClick, filtering}: TreeViewItemProps, nodeData: ModRow): MenuProps {
    const selection = getMoveSelection(nodeData.key);
    const count = selection.profileModIds.length;
    const destinations = moveMenu(list, selection, onMoveNode);

    const contextMenus: MenuProps['items'] = [
        {label: t('Add New Group'), key: 'add_new_group', icon: <FolderAddOutlined />},
        {label: t('Rename'), key: 'rename', icon: <EditOutlined />},
        {label: t('Update'), key: 'update', icon: <SyncOutlined />},
        {label: t('Pin to Top'), key: 'pin_to_top', icon: <VerticalAlignTopOutlined />, disabled: filtering},
        {
            label: count > 1 ? t('tree.moveSelected', {count}) : t('Move To'),
            key: 'move_to',
            icon: <DragOutlined />,
            children: destinations.items,
        },
        ...(nodeData.sourceType === ModSourceType.Local ? [{
            label: t('tree.revealLocal'), key: 'reveal_local', icon: <FolderOpenOutlined/>,
        }] : []),
        {label: t('Delete'), key: 'delete', icon: <DeleteOutlined />},
        {label: t('Copy Link'), key: 'copy_link', icon: <LinkOutlined />},
        {label: t('Export'), key: 'export', icon: <ExportOutlined />}
    ];

    return {
        items: contextMenus,
        onClick: ({key}) => {
            if (key === 'root' || key.startsWith('folder-')) {
                destinations.onClick({key});
            } else {
                onMenuClick(key, nodeData.key);
            }
        },
    };
}

const stopBubble = (e: React.SyntheticEvent) => e.stopPropagation();

function ModTreeViewLeaf(props: TreeViewItemProps) {
    const {nodeData: {profileModId}, roomSync, list, itemOrder} = props;
    const subscribe = React.useCallback((notify: () => void) =>
        list.subscribe(profileModId, notify), [list, profileModId]);
    const nodeData = React.useSyncExternalStore(subscribe, () => list.snapshot(profileModId));
    const {enabled, savingSync, online, versions} = nodeData;
    const progress = useDownloadProgress(nodeData.modId);

    // 右键和更多按钮共用菜单；滚动时不创建触发器，也不遍历目标分组。
    const [menu, setMenu] = useState<'actions' | {left: number; top: number}>();
    const onContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
        e.preventDefault();
        const row = e.currentTarget.getBoundingClientRect();
        setMenu({left: e.clientX - row.left, top: e.clientY - row.top});
    };
    const actions = (
        <button type="button" className="mod-list-actions mod-list-center" aria-haspopup="menu"
                aria-label={`${t("Actions")}: ${nodeData.title}`} aria-expanded={menu === 'actions'}
                onClick={menu === 'actions' ? undefined : () => setMenu('actions')}/>
    );
    return (
        <>
            <span className="mod-list-order" aria-hidden="true">{itemOrder}</span>
            <div className="mod-list-row" style={progressBackground(progress)}
                 onContextMenu={onContextMenu} onClick={stopBubble} onMouseDown={stopBubble} onFocus={stopBubble}>
                <div className="mod-list-name">
                    <ModTreeViewTitle nodeData={nodeData} downloading={progress !== 100}/>
                    <ModTreeViewWarning nodeData={nodeData}/>
                    {online && progress !== 100 && <span className="mod-tag" data-color="blue">{progress.toFixed(2)}%</span>}
                </div>
                {online
                    ? <ModTreeViewVersionSelect list={list} nodeData={nodeData}/>
                    : <span className="mod-list-empty">{t("Local")}</span>}
                <span className="mod-list-compat" title={versions.join(', ')}>
                    {versions.length ? <>
                        <span className="mod-tag" data-color={versions[0] === "1.40" ? undefined : "red"}>{versions[0]}</span>
                        {versions.length > 1 && <small>+{versions.length - 1}</small>}
                    </> : <span className="mod-list-empty">—</span>}
                </span>
                <ModTreeViewTags nodeData={nodeData}/>
                <button type="button" role="switch" aria-checked={enabled} className="mod-list-center mod-enable"
                        aria-label={`${t("Enable")}: ${nodeData.title}`}
                        onClick={() => void list.setEnabled([profileModId], !enabled)}
                        onKeyDown={e => {
                            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                                e.preventDefault();
                                void list.setEnabled([profileModId], e.key === 'ArrowRight');
                            }
                        }}/>
                {roomSync && (
                    <input type="checkbox" className="mod-list-center mod-room-sync" checked={nodeData.syncToRoom ?? false}
                           title={t(`roomSync.${roomSync}`)}
                           aria-label={`${t('roomSync.label')}: ${nodeData.title}`}
                           disabled={savingSync || !profileModId || (roomSync !== 'ready' && !nodeData.syncToRoom)}
                           onChange={e => void list.setRoomSync(profileModId, e.target.checked)}/>
                )}
                {menu !== 'actions' && actions}
                {menu && (
                    <Dropdown open trigger={['click']} menu={modMenu(props, nodeData)}
                              onOpenChange={visible => { if (!visible) setMenu(undefined); }}>
                        {menu === 'actions' ? actions : <i style={{position: 'absolute', ...menu}}/>}
                    </Dropdown>
                )}
            </div>
        </>
    );
}
