import {t} from "i18next";
import React, {useState} from "react";
import {Checkbox, Dropdown, MenuProps, Select, Spin, Switch, Tag, theme, Tooltip} from "antd";
import {
    ClockCircleOutlined,
    DeleteOutlined,
    DragOutlined,
    EditOutlined,
    ExclamationCircleOutlined,
    ExportOutlined,
    FolderAddOutlined,
    FolderOutlined,
    LinkOutlined,
    LockOutlined,
    PlusCircleOutlined,
    SyncOutlined,
    VerticalAlignTopOutlined,
    WarningOutlined,
} from "@ant-design/icons";
import {open} from "@tauri-apps/plugin-shell";
import {ModSourceType} from "@/storage/db/Schema.ts";
import {listModVersions, type VersionOption} from "@/services/ModVersions";
import {reportError} from "@/services/OperationReport";
import type {ModListStore, ModRow} from "./ModListStore";
import {ModUpdateService} from "@/services/ModUpdateService.ts";
import {TimeUtils} from "@/utils/TimeUtils.ts";
import type {FolderInfo} from "./TreeView";
import type {RoomSyncStatus} from "@/services/InstallManifest";

const {useToken} = theme;

function useDownloadProgress(modId: number) {
    const subscribe = React.useCallback((notify: () => void) =>
        ModUpdateService.subscribeProgress(modId, notify), [modId]);
    return React.useSyncExternalStore(subscribe, () => ModUpdateService.getProgress(modId) ?? 100);
}

function ModTreeViewFolder({nodeData, onMenuClick, getFolders, onMoveToFolder}: {
    nodeData: any;
    onMenuClick: any;
    getFolders: (source: string) => FolderInfo[];
    onMoveToFolder?: (sourceKey: string, targetFolderKey: string) => void;
}) {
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
                              onMoveToFolder?.(nodeData.key, targetFolderKey);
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
    const [fetching, setFetching] = useState(false);
    const [options, setOptions] = useState<VersionOption[]>([]);
    const onDropdownVisibleChange = async (visible: boolean) => {
        if (!visible || fetching) return;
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
    const {token} = useToken();

    return (
        <Tooltip title={nodeData.locked ? t("mod.versionLockedUnlockLatest") : ""}>
            <Select size={"small"}
                    suffixIcon={nodeData.locked
                        ? <LockOutlined style={{color: token.colorWarning, fontSize: "10px"}}/>
                        : null}
                    popupMatchSelectWidth={false}
                    variant="filled"
                    style={{
                        marginRight: "4px",
                        maxWidth: "80px",
                        fontSize: "12px",
                        color: token.colorTextSecondary,
                    }}
                    value={nodeData.displayVersion}
                    notFoundContent={fetching ? <Spin size="small"/> : null}
                    options={options}
                    onSelect={onSelect}
                    onOpenChange={onDropdownVisibleChange}
                    disabled={nodeData.switching}
                    loading={nodeData.switching}
            />
        </Tooltip>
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

            {
                isOnlineUnavailable &&
                <Tooltip title={t("mod.unavailableOrDeletedByAuthor")}>
                                <span className="text-red mr-4">
                                    <ExclamationCircleOutlined/>
                                </span>
                </Tooltip>
            }

            {
                isLocalNoFound &&
                <Tooltip title={t("File Not Found")}>
                                <span className="text-red mr-4">
                                    <ExclamationCircleOutlined/>
                                </span>
                </Tooltip>
            }

        </>
    )
}


function ModTreeViewProgressBackground({nodeData, children, ...restProps}) {
    const downloadProgress = useDownloadProgress(nodeData.modId);

    const isDownloading = downloadProgress !== 100;

    // 渐变背景样式：从左到右的进度色块
    const progressStyle: React.CSSProperties = isDownloading ? {
        background: `linear-gradient(
            90deg,
            rgba(22, 119, 255, 0.35) 0%,
            rgba(22, 119, 255, 0.2) ${downloadProgress * 0.8}%,
            rgba(22, 119, 255, 0.05) ${downloadProgress}%,
            transparent ${downloadProgress}%
        )`,
    } : {};

    const stopBubble = (e: React.SyntheticEvent) => e.stopPropagation();

    return (
        <div style={{
            width: "100%",
            boxSizing: "border-box",
            display: "flex",
            alignItems: "center",
            borderRadius: "4px",
            padding: "2px 4px",
            transition: "background 0.3s ease",
            ...progressStyle
        }} {...restProps}
            onClick={stopBubble}
            onMouseDown={stopBubble}
            onFocus={stopBubble}
        >
            {children}
        </div>
    );
}


function ModTreeViewProgressPercent({nodeData}) {
    const downloadProgress = useDownloadProgress(nodeData.modId);

    if (downloadProgress === 100) return null;

    return (
        <Tag color="blue">{downloadProgress.toFixed(2)}%</Tag>
    );
}


function ModTreeViewLocalTitle({nodeData}: {nodeData: ModRow}) {
    const {token} = useToken();
    const {enabled} = nodeData;
    return (
        <span style={{color: enabled ? token.colorText : token.colorTextSecondary}}>
            {nodeData.title}
        </span>
    );
}


function ModTreeViewTitle({nodeData}: {nodeData: ModRow}) {
    const downloadProgress = useDownloadProgress(nodeData.modId);
    const {enabled} = nodeData;
    const {token} = useToken();

    return (
        <a style={{
            color: enabled &&
            downloadProgress === 100 ? token.colorPrimary : token.colorTextDisabled
        }}
           onClick={async () => {
               await open(nodeData.url);
           }}
        >
            {nodeData.title}
        </a>
    )

}


export interface TreeViewItemProps {
    nodeData: any;
    roomSync?: RoomSyncStatus;
    list: ModListStore;
    onMenuClick: any;
    getFolders: (source: string) => FolderInfo[];
    onMoveToFolder?: (sourceKey: string, targetFolderKey: string) => void;
    itemOrder?: number;
}

/** 必须用 JSX `<TreeViewItem />` 渲染，勿当作普通函数调用，否则会违反 Hooks 规则（见 TreeView titleRender）。 */
export const TreeViewItem = React.memo(function TreeViewItem(props: TreeViewItemProps) {
    return props.nodeData.isLeaf
        ? <ModTreeViewLeaf key={props.nodeData.profileModId} {...props}/>
        : <ModTreeViewFolder {...props}/>;
});

function ModTreeViewLeaf({
    nodeData: {profileModId},
    roomSync,
    list,
    onMenuClick,
    getFolders,
    onMoveToFolder,
    itemOrder,
}: TreeViewItemProps) {
    const {token} = useToken();
    const subscribe = React.useCallback((notify: () => void) =>
        list.subscribe(profileModId, notify), [list, profileModId]);
    const nodeData = React.useSyncExternalStore(subscribe, () => list.snapshot(profileModId));
    const {enabled, savingSync, online} = nodeData;

    // 只为实际打开的菜单计算目标分组；滚动时不遍历树。
    const [menuOpen, setMenuOpen] = useState(false);
    const moveToChildren: MenuProps['items'] = menuOpen ? getFolders(nodeData.key).map(f => ({
            key: `move_to_${f.key}`,
            label: f.title,
            icon: <FolderOutlined />,
        })) : [];

    const contextMenus: MenuProps['items'] = [
        {label: t('Add New Group'), key: 'add_new_group', icon: <FolderAddOutlined />},
        {label: t('Rename'), key: 'rename', icon: <EditOutlined />},
        {label: t('Update'), key: 'update', icon: <SyncOutlined />},
        {label: t('Pin to Top'), key: 'pin_to_top', icon: <VerticalAlignTopOutlined />},
        ...(moveToChildren.length > 0 ? [{
            label: t('Move To'),
            key: 'move_to',
            icon: <DragOutlined />,
            children: moveToChildren,
        }] : []),
        {label: t('Delete'), key: 'delete', icon: <DeleteOutlined />},
        {label: t('Copy Link'), key: 'copy_link', icon: <LinkOutlined />},
        {label: t('Export'), key: 'export', icon: <ExportOutlined />}
    ];

        return (
            <Dropdown trigger={['contextMenu']} onOpenChange={setMenuOpen}
                      menu={{
                          items: contextMenus,
                          onClick: (e) => {
                              // 处理 "移动到" 子菜单点击
                              if (e.key.startsWith('move_to_folder-')) {
                                  const targetFolderKey = e.key.replace('move_to_', '');
                                  onMoveToFolder?.(nodeData.key, targetFolderKey);
                              } else {
                                  onMenuClick(e.key, nodeData.key);
                              }
                          }
                      }}>
                <ModTreeViewProgressBackground nodeData={nodeData}>
  
                <span style={{
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        minWidth: "40px",
                        height: "18px",
                        borderRadius: "9px",
                        backgroundColor: enabled ? token.colorPrimaryBg : token.colorBgTextHover,
                        color: enabled ? token.colorPrimary : token.colorTextDisabled,
                        fontSize: "11px",
                        fontWeight: 600,
                        marginRight: "6px",
                        padding: "0 5px",
                        lineHeight: 1,
                        fontVariantNumeric: "tabular-nums",
                        flexShrink: 0,
                    }}>
                        {itemOrder ?? 1}
                    </span>

                    <Switch checked={enabled} size="small" style={{marginRight: "8px", marginTop: "-3px"}}
                            onChange={checked => void list.setEnabled([profileModId], checked)}/>
                    {roomSync && (
                        <Tooltip title={t(`roomSync.${roomSync}`)}>
                            <span onClick={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()}
                                  style={{whiteSpace: "nowrap", marginRight: 8}}>
                                <Checkbox checked={nodeData.syncToRoom}
                                          disabled={savingSync || !nodeData.profileModId || (roomSync !== 'ready' && !nodeData.syncToRoom)}
                                          onChange={e => void list.setRoomSync(profileModId, e.target.checked)}>
                                    {t('roomSync.label')}
                                </Checkbox>
                            </span>
                        </Tooltip>
                    )}

                    {online && <ModTreeViewVersionSelect list={list} nodeData={nodeData}/>}
                    {online && <ModTreeViewTitle nodeData={nodeData}/>}
                    <ModTreeViewWarning nodeData={nodeData}/>

                    {
                        nodeData.sourceType === ModSourceType.Local &&
                        <ModTreeViewLocalTitle nodeData={nodeData} />
                    }

                    {/* 右侧区域：tags 靠右 */}
                    <span style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: "4px" }}>
                        {nodeData.tags.map(tagName => (
                            <Tag key={tagName}>{tagName}</Tag>
                        ))}

                        {nodeData.required === true && (
                            <Tag color="orange">RequiredByAll</Tag>)}

                        {nodeData.versions.length > 0 && nodeData.versions[0] !== "1.40" && (
                            <Tag color="red">{nodeData.versions[0]}</Tag>)}

                        {nodeData.approval === "Verified" ? (
                                <Tag color="blue" title={t("Verified")}>V</Tag>) :
                            nodeData.approval === "Approved" ? (
                                    <Tag color="green" title={t("Approved")}>A</Tag>) :
                                nodeData.approval === "Sandbox" ? (
                                        <Tag color="orange" title={t("Sandbox")}>S</Tag>) :
                                    null}

                        {online &&
                            <ModTreeViewProgressPercent nodeData={nodeData}/>
                        }
                    </span>
                </ModTreeViewProgressBackground>
            </Dropdown>
        );
}
