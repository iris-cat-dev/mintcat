import React from "react";
import {t} from "i18next";
import {
    Button, Checkbox, Divider, Dropdown,
    Flex, message, Select,
    SelectProps, Space, Spin, Tooltip, TreeProps, Typography,
} from 'antd';
import {
    CheckSquareOutlined, ClearOutlined, CloseCircleOutlined, CloseOutlined, CopyOutlined,
    DeleteOutlined,
    EditOutlined, FieldTimeOutlined, LoadingOutlined, MinusSquareOutlined, PauseCircleOutlined, PlayCircleOutlined,
    PlusCircleOutlined, SaveOutlined, SortAscendingOutlined, SortDescendingOutlined, SyncOutlined,
    WarningOutlined
} from "@ant-design/icons";
import * as checkbox from "antd/es/checkbox";

import {openWindow} from "@/dialogs/AddModDialog/open";
import ProfileEditDialog from "@/dialogs/ProfileEditDialog/index.tsx";
import {InputDialog} from "@/dialogs/InputDialog.tsx";
import {ModListStore, type ListChange} from "./ModListStore";
import {copyLinks, exportMod, readInstallState, updateProfileMods} from "./HomeActions";
import {enqueueListWrite} from "@/services/ListWrites";
import {downloadSelection} from "@/services/ModDownloads";
import {installCurrentProfile} from "@/components/InstallActions";
import {reportError, reportIssues} from "@/services/OperationReport";
import {MessageBox} from "@/components/MessageBox.ts";
import {ModUpdateService} from "@/services/ModUpdateService.ts";
import {IntegrateApi} from "@/apis/IntegrateApi.ts";
import {autoBind} from "@/utils/ReactUtils.ts";
import {homeService, LastGroupCannotDeleteError} from "@/services/HomeService.ts";
import {DialogProfileService} from "@/services/DialogProfileService";
import StatusBar from "@/components/StatusBar";
import {ProfileService} from "@/services/ProfileService";
import {CountLabel} from "./CountLabel.tsx";
import {BasePage} from "../IBasePage.ts";
import {listenEvent, type UnlistenFn} from "@/events";
import {AddModType, summarizeImport} from "@/dialogs/AddModDialog";
import {SearchBox} from "@/pages/HomePage/SearchBox.tsx";
import type {CompleteModData} from "@/storage/dao/ModDAO";
import type {ProfileTreeEdit} from "@/models/profile/types";
import {TreeView} from "./TreeView.tsx";
import {IoC} from "@/core/IoC.ts";
import {runTask} from '@/services/RunTask';
import type {RoomSyncStatus} from "@/services/InstallManifest";


interface ModListPageState {
    profileOptions?: SelectProps['options'];
    treeProfileId?: number;
    treeData?: TreeProps['treeData'];
    isMultiSelect?: boolean;
    expandedKeys?: any[];
    searchExpandedKeys?: string[];
    selectedKeys?: any[];
    checkedKeys?: any[];
    defaultProfile?: string;
    loading?: boolean;
    leafKeys: string[];
    enableCount?: number;
    totalCount?: number;
    sortOrder?: string;
    hasUnsavedChanges?: boolean;
    roomSync?: RoomSyncStatus;
}


export class HomePage extends BasePage<any, ModListPageState> {

    private readonly profileEditDialogRef: React.RefObject<ProfileEditDialog> = React.createRef();

    private readonly inputDialogRef: React.RefObject<InputDialog> = React.createRef();

    private treeLoad = 0;
    private profileListLoad = 0;
    private list?: ModListStore;
    private filters: string[] = [];
    private updatesDuringLoad?: Map<number, CompleteModData>;
    private filterFrame?: number;
    private manifestFrame?: number;
    private manifestRequest = 0;
    private eventGeneration = 0;
    private listeners: UnlistenFn[] = [];

    public constructor(props: any) {
        super(props);

        this.state = {
            profileOptions: [],
            expandedKeys: [],
            selectedKeys: [],
            checkedKeys: [],
            defaultProfile: "",
            loading: false,
            leafKeys: [],
            enableCount: 0,
            totalCount: 0,
            sortOrder: "name_asc",
            hasUnsavedChanges: false,
        }

    }

    private async refreshUnsavedState(): Promise<void> {
        const list = this.list;
        if (!list) return;
        const request = ++this.manifestRequest;
        const stale = () => request !== this.manifestRequest || this.list !== list;
        try {
            const status = await readInstallState(list, stale);
            if (status && !stale() && (status.hasUnsavedChanges !== this.state.hasUnsavedChanges ||
                status.roomSync !== this.state.roomSync)) this.setState(status);
        } catch (error) {
            console.warn('[HomePage] refreshUnsavedState failed', error);
        }
    }

    private readonly onListChange = (list: ModListStore, kind: ListChange) => {
        if (list !== this.list) return;
        if (kind === 'reconcile') {
            void this.updateTreeView(false, true);
            return;
        }
        if (kind === 'enabled') {
            this.setState({enableCount: list.enableCount});
            if (this.filters.some(filter => filter.startsWith('enabled:'))) this.filterList();
            return;
        }
        if (kind === 'metadata') {
            if (this.filters.length) this.filterList();
            return;
        }
        ++this.manifestRequest;
        if (this.manifestFrame != null) return;
        this.manifestFrame = requestAnimationFrame(() => {
            this.manifestFrame = undefined;
            void this.refreshUnsavedState();
        });
    };

    /** 多选时用勾选列表，否则用高亮列表（兼容） */
    private getBulkOpKeys(): string[] {
        return this.state.isMultiSelect ? (this.state.checkedKeys || []) : (this.state.selectedKeys || []);
    }

    private isAllSelected(): boolean {
        const allKeys = this.state.leafKeys;
        if (allKeys.length === 0) return false;
        const checkedSet = new Set(this.getBulkOpKeys());
        return allKeys.every(key => checkedSet.has(key));
    }

    @autoBind
    private onMultiSelectAllClick() {
        const allKeys = this.state.leafKeys;
        const isAllSelected = this.isAllSelected();
        this.setState({ checkedKeys: isAllSelected ? [] : allKeys });
    }

    // Multi Operations
    @autoBind
    private onMultiCheckboxChange(e: checkbox.CheckboxChangeEvent) {
        const enabled = e.target.checked;
        this.setState((state) => ({
            isMultiSelect: enabled,
            checkedKeys: enabled ? (state.selectedKeys?.length ? [...state.selectedKeys] : []) : [],
        }));
    }

    @autoBind
    private async onMultiDeleteClick() {
        const list = this.list;
        if (!list) return;
        const modIds = list.selection(this.getBulkOpKeys(), item => item.modId);
        if (!modIds.length) return;

        const confirm = await MessageBox.confirm({
            title: t("Delete Mods"),
            content: t("dialog.confirmDeleteSelectedMods"),
        });

        if (confirm && list === this.list) {
            await this.enqueueTreeChange(() => homeService.removeMods(list.profile.id!, modIds));
        }
    }

    @autoBind
    private async onMultiEnableClick(isEnable: boolean) {
        const list = this.list;
        if (list) await list.setEnabled(list.selection(this.getBulkOpKeys(), item => item.id!), isEnable);
    }

    @autoBind
    private async onMultiUpdateClick() {
        const list = this.list;
        if (!list) return;
        const mods = list.selection(this.getBulkOpKeys(), (_, mod) => mod);
        if (mods.length) await downloadSelection(mods, list.profile.id!);
    }

    @autoBind
    private async onMultiCopyClick() {
        const list = this.list;
        if (list) await copyLinks(list.selection(this.getBulkOpKeys(), (_, mod) => mod), 'selection');
    }

    // Menu Bar Operations
    @autoBind
    private async onMenuBarCopyListClick() {
        if (this.list) await copyLinks(Array.from(this.list.entries.values(), entry => entry.mod), 'profile');
    }

    @autoBind
    private async onMenuBarAddModClick() {
        openWindow(AddModType.LOCAL, 0, "").then();
    }

    @autoBind
    private async onMenuBarSaveChangesClick() {
        await installCurrentProfile();
    }

    @autoBind
    private async onMenuBarUpdateClick() {
        const profileId = this.list?.profile.id;
        if (!profileId) return;
        try {
            const success = await updateProfileMods(profileId, loading => this.setState({loading}));
            if (success) message.success(t("Update Finish"));
        } catch (error) {
            this.setState({loading: false});
            reportError(t("Update Failed"), error);
        }
    }

    @autoBind
    private async onMenuBarCleanMissingLocalModsClick() {
        const profileId = this.list?.profile.id;
        if (!profileId) return;
        const confirm = await MessageBox.confirm({
            title: t("Clean Missing Local Mods"),
            content: t("dialog.confirmCleanMissingLocalMods"),
        });

        if (!confirm || profileId !== this.list?.profile.id) return;
        await this.enqueueTreeChange(async () => {
            const cleanedCount = await homeService.cleanMissingLocalMods(profileId);
            if (cleanedCount > 0) message.success(`${t("Clean Complete")}: ${cleanedCount} ${t("mods removed")}`);
            else message.info(t("clean.noMissingLocalModsFound"));
        });
    }

    @autoBind
    private async onMenuBarCheckConflictsClick() {
        try {
            const result = await runTask({taskType: 'mod_conflict_check', params: {}});
            if (result.status === 'failed') reportError(t('Conflict check failed'), result.error);
        } catch (error) {
            reportError(t('error.startConflictCheck'), error);
        }
    }

    @autoBind
    private async onMenuBarUninstallModsClick() {
        try {
            const confirm = await MessageBox.confirm({
                title: t("Uninstall Mods From Game"),
                content: t(
                    "dialog.confirmUninstallModsFromGame",
                ),
            });
            if (!confirm) {
                return;
            }
            await IntegrateApi.uninstallMods();
        } catch (error) {
            console.error('[HomePage] Uninstall mods failed:', error);
            message.error(t("Uninstall Failed"));
        }
    }

    private enqueueTreeChange(change: () => Promise<void>, resetProfile = false, reuseMetadata = true) {
        void enqueueListWrite(change).catch(error => {
            if (error instanceof LastGroupCannotDeleteError) message.warning(t("group.cannotDeleteLast"));
            else reportError(t("profile.treeChangeFailed"), error);
        });
        // 刷新先等待写入队列，失败同样从库重读。只有最后一次请求能提交到界面。
        return this.updateTreeView(resetProfile, !resetProfile && reuseMetadata);
    }

    private applyTreeEdit(profileId: number, edit: ProfileTreeEdit) {
        return this.enqueueTreeChange(async () => {
            await homeService.applyEdit(profileId, edit);
            if ('order' in edit) {
                this.setState(state => state.treeProfileId === profileId ? {sortOrder: edit.order} : null);
            }
        });
    }

    private importDroppedFiles(profileId: number, paths: string[], folderId?: number) {
        return this.enqueueTreeChange(async () => {
            const folders = await new DialogProfileService().getActiveProfileFolders();
            if (!folderId || !folders.some(folder => folder.id === folderId && folder.profileId === profileId)) {
                message.warning(t("modImport.groupChanged"));
                return;
            }
            const results = await homeService.importMods({kind: "local", items: paths}, {profileId, folderId});
            const {summary, level} = summarizeImport(results);
            const errors = results.filter(item => item.reason);
            if (errors.length) {
                reportIssues(summary, errors.map(item => ({
                    name: item.input.split(/[\\/]/).pop() || item.input,
                    reason: t(item.reason),
                    detail: [item.input, item.detail].filter(Boolean).join('\n'),
                })));
            } else {
                message.success(summary);
            }
            await StatusBar.log(summary, level);
        });
    }

    @autoBind
    private onEditProfileClick() {
        this.profileEditDialogRef
            .current?.setCallback(async () => {
            await Promise.all([this.updateProfileSelect(), this.updateTreeView()]);
        }).show();
    }

    @autoBind
    private onSelectChange(value: string) {
        this.setState({defaultProfile: value});
        return this.enqueueTreeChange(async () => {
            const profiles = await IoC.get(ProfileService);
            await profiles.setActiveProfile(value);
            ModUpdateService.checkModUpdate().catch(err => {
                console.warn('[HomePage] Background mod update check failed:', err);
            });
        }, true);
    }

    /** 仅更新高亮选中（点击行时），避免与 onCheck 混用导致焦点跳到第一项 */
    @autoBind
    private onTreeNodeSelect(keys: any[]) {
        this.setState({ selectedKeys: keys ?? [] });
    }

    /** 仅更新勾选列表（点击复选框时），用于多选与批量操作 */
    @autoBind
    private onTreeNodeCheck(checkedKeys: any) {
        const keys = Array.isArray(checkedKeys) ? checkedKeys : (checkedKeys?.checked ?? []);
        // 不存父节点，否则清空筛选时 rc-tree 会勾选原先隐藏的子项。
        this.setState({checkedKeys: keys.filter((key: string) => key.startsWith("mod-"))});
    }

    @autoBind
    private onTreeNodeExpand(keys) {
        if (this.state.searchExpandedKeys) this.setState({searchExpandedKeys: keys});
        else this.setState({expandedKeys: keys});
    };

    @autoBind
    private onTreeRightClick(info) {
        this.setState({
            selectedKeys: [info.node.key],
        })
    };

    @autoBind
    private async updateProfileSelect() {
        const request = ++this.profileListLoad;
        const profiles = await IoC.get(ProfileService);
        const profileList = await profiles.getProfileList();
        if (request !== this.profileListLoad) return;

        const options: SelectProps['options'] = profileList.map(profileKey => ({
            value: profileKey,
            label: profileKey,
        }));
        this.setState({profileOptions: options});
    }

    @autoBind
    private async updateTreeView(resetProfile = false, reorderOnly = false): Promise<void> {
        const request = ++this.treeLoad;
        if (resetProfile) {
            this.list = undefined;
            ++this.manifestRequest;
            this.setState({
                treeProfileId: undefined, treeData: undefined, selectedKeys: [], checkedKeys: [],
                expandedKeys: [], leafKeys: [], enableCount: 0, totalCount: 0, loading: true,
                hasUnsavedChanges: false, roomSync: undefined, sortOrder: "name_asc",
            });
        }

        const updates = this.updatesDuringLoad = new Map<number, CompleteModData>();
        try {
            const stale = () => request !== this.treeLoad;
            const list = await ModListStore.load(this.list, reorderOnly, stale, this.onListChange);
            if (!list || stale()) return;
            for (const mod of updates.values()) list.updateMod(mod);
            this.updatesDuringLoad = undefined;
            this.list = list;
            this.showList(list, resetProfile);
            await this.refreshUnsavedState();
        } catch (error) {
            if (request !== this.treeLoad) return;
            this.updatesDuringLoad = undefined;
            reportError(t("profile.treeLoadFailed"), error);
            this.setState({loading: false});
        }
    }

    private showList(list: ModListStore, resetProfile = false) {
        const {treeData, visibleKeys, expandedKeys, searchExpandedKeys, leafKeys} = list.project(this.filters);
        const keepVisible = (keys: string[]) => keys.filter(key => visibleKeys.has(key));
        this.setState(state => {
            if (list !== this.list) return null;
            const reset = resetProfile || state.treeProfileId !== list.profile.id;
            return {
                treeProfileId: list.profile.id,
                defaultProfile: list.profile.name,
                treeData, leafKeys, searchExpandedKeys,
                expandedKeys: reset ? expandedKeys : state.expandedKeys,
                selectedKeys: reset ? [] : keepVisible(state.selectedKeys),
                checkedKeys: reset ? [] : keepVisible(state.checkedKeys),
                enableCount: list.enableCount,
                totalCount: list.entries.size,
                loading: reset ? false : state.loading,
                sortOrder: reset ? 'name_asc' : state.sortOrder,
                roomSync: reset ? undefined : state.roomSync,
                hasUnsavedChanges: reset ? false : state.hasUnsavedChanges,
            };
        });
    }

    @autoBind
    private filterList(filters?: string[]) {
        if (filters) this.filters = filters;
        if (this.filterFrame != null) return;
        this.filterFrame = requestAnimationFrame(() => {
            this.filterFrame = undefined;
            if (this.list) this.showList(this.list);
        });
    }

    private async onMenuClick(profileId: number, key: string, nodeKey: string) {
        const list = this.list;
        if (!list || list.profile.id !== profileId) return;
        const id = Number(nodeKey.split('-')[1]);
        const entry = nodeKey.startsWith('mod-') ? list.entries.get(id) : undefined;
        switch (key) {
            case "pin_to_top":
                return this.applyTreeEdit(profileId, {pinToTop: nodeKey});
            case "add_new_group":
            case "add_sub_group": {
                const sub = key === "add_sub_group";
                this.inputDialogRef.current?.setCallback(
                    t(sub ? "Add Sub Group" : "Add New Group"), t("New Group"),
                    text => this.enqueueTreeChange(() => homeService.addGroup(profileId, sub ? id : 0, text)),
                ).show();
                break;
            }
            case "delete_group":
                return this.enqueueTreeChange(() => homeService.removeGroup(profileId, id));
            case "rename_group":
                this.inputDialogRef.current?.setCallback(
                    t("Rename Group"), list.folders.get(nodeKey)?.name ?? "",
                    text => this.enqueueTreeChange(() => homeService.renameGroup(id, text)),
                ).show();
                break;
            case "update":
                if (entry) await downloadSelection([entry.mod], profileId);
                break;
            case "add_mod":
                await openWindow(AddModType.LOCAL, id, "");
                break;
            case "rename":
                if (entry) this.inputDialogRef.current?.setCallback(
                    t("Rename"), entry.mod.displayName,
                    text => this.enqueueTreeChange(() => homeService.updateModDisplayName(id, text), false, false),
                ).show();
                break;
            case "delete":
                return this.enqueueTreeChange(() => homeService.removeMods(profileId, [id]));
            case "copy_link":
                if (entry) await copyLinks([entry.mod], 'single');
                break;
            case "export":
                if (entry) await exportMod(entry.item);
                break;
        }
    }

    async componentDidMount(): Promise<void> {
        const generation = ++this.eventGeneration;
        this.hookWindowResized();
        const reset = async () => {
            await Promise.all([this.updateProfileSelect(), this.updateTreeView(true)]);
        };
        const reload = () => this.updateTreeView();
        const listeners = await Promise.all([
            ModUpdateService.subscribe(data => {
                this.updatesDuringLoad?.set(data.modId!, data);
                this.list?.updateMod(data);
            }),
            listenEvent("mod-conflict-update", ({modId}) => this.list?.updateConflict(modId)),
            listenEvent("mods-installed", () => this.refreshUnsavedState()),
            listenEvent("mods-added", reload),
            listenEvent("active-game-change", reset),
            listenEvent("config-imported", reset),
        ]);
        if (generation !== this.eventGeneration) {
            listeners.forEach(unlisten => unlisten());
            return;
        }
        this.listeners = listeners;
        await reset();
    }

    componentWillUnmount(): void {
        ++this.treeLoad;
        ++this.profileListLoad;
        this.list = undefined;
        if (this.filterFrame != null) cancelAnimationFrame(this.filterFrame);
        if (this.manifestFrame != null) cancelAnimationFrame(this.manifestFrame);
        this.filterFrame = this.manifestFrame = undefined;
        ++this.eventGeneration;
        this.listeners.forEach(unlisten => unlisten());
        this.listeners = [];
    }

    render() {
        const {treeProfileId} = this.state;
        return (
            <div className="mod-list-page-card">
                <ProfileEditDialog ref={this.profileEditDialogRef}/>
                <InputDialog ref={this.inputDialogRef}/>
                <Spin spinning={this.state.loading}
                      delay={500}
                      size={"large"}
                      indicator={null}
                      description={
                          <Flex gap={"large"}
                                vertical={false}
                                className="home-loading-tip"
                          >
                              <LoadingOutlined spin/>
                              <span>{t("Loading")}</span>
                              <Button type={"text"}
                                      icon={<CloseOutlined/>}
                                      onClick={() => {
                                          this.setState({
                                              loading: false,
                                          })
                                      }}
                              />
                          </Flex>
                      }
                >
                    <Flex vertical={true}>
                        <Space separator={<Divider orientation="vertical"/>} size={2}
                               className="home-menu-bar">
                            <Typography.Link>
                                <Tooltip title={t("Save Changes")}>
                                    <Button icon={<SaveOutlined/>} type={"text"}
                                            className={`tour-step-save ${this.state.hasUnsavedChanges ? "save-btn-unsaved" : ""}`}
                                            onClick={this.onMenuBarSaveChangesClick}/>
                                </Tooltip>
                                <Tooltip title={t("Uninstall Mods From Game")}>
                                    <Button icon={<DeleteOutlined/>} type={"text"}
                                            onClick={this.onMenuBarUninstallModsClick}/>
                                </Tooltip>
                                <Tooltip title={t("Add Mod")}>
                                    <Button icon={<PlusCircleOutlined/>} type={"text"}
                                            className="tour-step-add-mod"
                                            onClick={this.onMenuBarAddModClick}/>
                                </Tooltip>
                                <Tooltip title={t("Check Mod Updates")}>
                                    <Button icon={<SyncOutlined/>} type={"text"} onClick={this.onMenuBarUpdateClick}/>
                                </Tooltip>
                                <Tooltip title={t("Copy List")}>
                                    <Button icon={<CopyOutlined/>} type={"text"} onClick={this.onMenuBarCopyListClick}/>
                                </Tooltip>
                                <Tooltip title={t("Clean Missing Local Mods")}>
                                    <Button icon={<ClearOutlined/>} type={"text"} onClick={this.onMenuBarCleanMissingLocalModsClick}/>
                                </Tooltip>
                                <Tooltip title={t("Check Conflicts")}>
                                    <Button icon={<WarningOutlined/>} type={"text"} onClick={this.onMenuBarCheckConflictsClick}/>
                                </Tooltip>
                            </Typography.Link>
                            <Typography.Link>
                                <Dropdown
                                    disabled={treeProfileId == null}
                                    menu={{
                                        items: [
                                            {
                                                key: 'name_asc',
                                                label: t('Name A → Z'),
                                                icon: <SortAscendingOutlined />,
                                            },
                                            {
                                                key: 'name_desc',
                                                label: t('Name Z → A'),
                                                icon: <SortDescendingOutlined />,
                                            },
                                            { type: 'divider' },
                                            {
                                                key: 'time_desc',
                                                label: t('Time New → Old'),
                                                icon: <FieldTimeOutlined />,
                                            },
                                            {
                                                key: 'time_asc',
                                                label: t('Time Old → New'),
                                                icon: <FieldTimeOutlined />,
                                            },
                                            { type: 'divider' },
                                            {
                                                key: 'verified_asc',
                                                label: t('Verified → Sandbox'),
                                                icon: <SortAscendingOutlined />,
                                            },
                                            {
                                                key: 'verified_desc',
                                                label: t('Sandbox → Verified'),
                                                icon: <SortDescendingOutlined />,
                                            },
                                        ],
                                        onClick: ({key}) => this.applyTreeEdit(treeProfileId, {order: key}),
                                        selectedKeys: [this.state.sortOrder || 'name_asc'],
                                    }}
                                >
                                    <Tooltip title={t("Sort")}>
                                        <Button icon={<SortAscendingOutlined/>} type={"text"} />
                                    </Tooltip>
                                </Dropdown>
                            </Typography.Link>
                            <Typography.Link className="tour-step-profile">
                                <Select
                                    size={"small"}
                                    className="w-300"
                                    value={this.state.defaultProfile}
                                    options={this.state.profileOptions}
                                    onChange={this.onSelectChange}
                                />
                                <Tooltip title={t("Edit Profile")}>
                                    <Button icon={<EditOutlined/>} type={"text"} onClick={this.onEditProfileClick}/>
                                </Tooltip>
                            </Typography.Link>
                            <Typography.Link>
                                <SearchBox onFilter={this.filterList}/>
                            </Typography.Link>
                        </Space>
                        <div style={{
                            height: window.innerHeight - 145,
                            overflow: "hidden",
                            position: "relative",
                        }}>
                            {treeProfileId != null && this.list && <TreeView
                                list={this.list}
                                key={treeProfileId}
                                treeData={this.state.treeData}
                                roomSync={this.state.roomSync}
                                isMultiSelect={this.state.isMultiSelect}
                                expandedKeys={this.state.searchExpandedKeys ?? this.state.expandedKeys}
                                selectedKeys={this.state.selectedKeys}
                                checkedKeys={this.state.checkedKeys}
                                height={window.innerHeight - 145}
                                onMenuClick={(key, nodeKey) => this.onMenuClick(treeProfileId, key, nodeKey)}
                                onMoveNode={move => this.applyTreeEdit(treeProfileId, move)}
                                onDropFiles={(paths, folderId) => this.importDroppedFiles(treeProfileId, paths, folderId)}
                                onTreeNodeSelect={this.onTreeNodeSelect}
                                onTreeNodeCheck={this.onTreeNodeCheck}
                                onTreeNodeExpand={this.onTreeNodeExpand}
                                onTreeRightClick={this.onTreeRightClick}
                            />}
                        </div>
                        <Flex className="home-footer-bar" gap={4} align="center"
                              style={{ position: "relative", zIndex: 5 }}>
                            <Checkbox onChange={this.onMultiCheckboxChange}
                            />
                            {
                                this.state.isMultiSelect === true &&
                                <Space size={4} className="mr-auto">
                                    <Button type="text"
                                            size={"small"}
                                            icon={this.isAllSelected() ? <MinusSquareOutlined/> : <CheckSquareOutlined/>}
                                            onClick={this.onMultiSelectAllClick}>
                                        {this.isAllSelected() ? t("Deselect All") : t("All")}
                                    </Button>
                                    <Button type="text"
                                            size={"small"}
                                            icon={<CloseCircleOutlined/>}
                                            onClick={this.onMultiDeleteClick}>
                                        {t("Delete")}
                                    </Button>
                                    <Button type="text" size={"small"}
                                            icon={<PlayCircleOutlined/>}
                                            onClick={() => this.onMultiEnableClick(true)}>
                                        {t("Enable")}
                                    </Button>
                                    <Button type="text" size={"small"}
                                            icon={<PauseCircleOutlined/>}
                                            onClick={() => this.onMultiEnableClick(false)}>
                                        {t("Disable")}
                                    </Button>
                                    <Button type="text" size={"small"}
                                            icon={<SyncOutlined/>}
                                            onClick={this.onMultiUpdateClick}>
                                        {t("Update")}
                                    </Button>
                                    <Button type="text" size={"small"}
                                            icon={<CopyOutlined/>}
                                            onClick={this.onMultiCopyClick}>
                                        {t("Copy")}
                                    </Button>
                                </Space>
                            }
                            {!this.state.isMultiSelect && this.state.roomSync && (
                                <Tooltip title={t(`roomSync.${this.state.roomSync}`)}>
                                    <Typography.Text type="secondary" style={{fontSize: 12}}>
                                        {t(`roomSync.status.${this.state.roomSync}`)}
                                    </Typography.Text>
                                </Tooltip>
                            )}
                            <CountLabel enableCount={this.state.enableCount} totalCount={this.state.totalCount}/>
                        </Flex>
                    </Flex>
                </Spin>
            </div>
        )
    }
}
