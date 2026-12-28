import React from 'react';
import {t} from "i18next";
import {Button, Flex, Form, List, message, Select, Spin, Tabs, Tag, Typography} from 'antd';
import {getCurrentWindow} from "@tauri-apps/api/window";
import {emitVoidEvent, listenEvent, type UnlistenFn} from "@/events";
import {LocalTab} from "@/dialogs/AddModDialog/LocalTab.tsx";
import {OnlineTab} from "@/dialogs/AddModDialog/OnlineTab.tsx";
import {SubscribedTab} from "@/dialogs/AddModDialog/SubscribedTab.tsx";
import {BasePage} from "@/pages/IBasePage.ts";
import {autoBind} from "@/utils/ReactUtils.ts";
import {DialogProfileService} from "@/services/DialogProfileService.ts";
import StatusBar from "@/components/StatusBar.tsx";
import type {ModInfo} from "@/apis/modio/ModInfo.ts";
import type {ProfileFolderData} from "@/storage/dao/ProfileDAO";
import {homeService, type ModImportInput, type ModImportResult} from "@/services/HomeService.ts";

export enum AddModType {
    ONLINE = "online",
    LOCAL = "local",
    SUBSCRIBED = "subscribed"
}

export function summarizeImport(items: ModImportResult[]) {
    const counts = {added: 0, exists: 0, failed: 0};
    for (const item of items) counts[item.status]++;
    const level = counts.failed === items.length ? "error" : items.some(item => item.reason) ? "warning" : "success";
    return {summary: t("modImport.summary", counts), level} as const;
}

const LAST_SELECTED_GROUP_KEY = 'add-mod-dialog-last-group-id';

interface AddModDialogStates {
    addModType: string;
    folders: ProfileFolderData[];
    groupId?: number;
    loading: boolean;
    text: string;
    report?: {summary: string; items: ModImportResult[]};
}

export class AddModDialog extends BasePage<unknown, AddModDialogStates> {
    private readonly dialogProfileService = new DialogProfileService();
    private readonly onlineFormRef = React.createRef<{submit: () => string[]}>();
    private readonly localFormRef = React.createRef<{submit: () => string[]}>();
    private readonly subscribedFormRef = React.createRef<{submit: () => ModInfo[]}>();
    private unlistenInitData?: UnlistenFn;
    private unlistenClose?: UnlistenFn;

    state: AddModDialogStates = {addModType: AddModType.LOCAL, folders: [], loading: false, text: ""};

    private selectedInput(): ModImportInput {
        switch (this.state.addModType) {
            case AddModType.ONLINE:
                return {kind: "online", items: this.onlineFormRef.current?.submit() ?? []};
            case AddModType.SUBSCRIBED:
                return {kind: "subscribed", items: this.subscribedFormRef.current?.submit() ?? []};
            default:
                return {kind: "local", items: this.localFormRef.current?.submit() ?? []};
        }
    }

    @autoBind
    private async handleOk() {
        if (this.state.loading) return;
        const input = this.selectedInput();
        if (!input.items.length) {
            message.warning(t("Please input mod"));
            return;
        }

        this.setState({loading: true});
        try {
            // 主窗口可能已切换配置。确认分组仍属于当前配置后，整批固定用同一目标。
            const folders = await this.dialogProfileService.getActiveProfileFolders();
            const group = folders.find(folder => folder.id === this.state.groupId);
            if (!group?.id) {
                this.setState({folders, groupId: this.resolveGroupId(0, folders)});
                message.warning(t("modImport.groupChanged"));
                return;
            }
            const items = await homeService.importMods(input, {profileId: group.profileId, folderId: group.id});
            const {summary, level} = summarizeImport(items);
            this.setState({report: {summary, items}});
            await StatusBar.log(summary, level);
            await emitVoidEvent("mods-added");
        } catch (error) {
            console.error("[AddModDialog] Import failed", error);
            message.error(t("Add Mod Error"));
        } finally {
            this.setState({loading: false});
        }
    }

    private resolveGroupId(groupId: number, folders: ProfileFolderData[]): number | undefined {
        if (folders.some(folder => folder.id === groupId)) return groupId;
        const cached = Number(localStorage.getItem(LAST_SELECTED_GROUP_KEY));
        return folders.find(folder => folder.id === cached)?.id ?? folders[0]?.id;
    }

    @autoBind
    private onSelectGroupChange(value: number) {
        this.setState({groupId: value});
        localStorage.setItem(LAST_SELECTED_GROUP_KEY, String(value));
    }

    async componentDidMount(): Promise<void> {
        this.hookWindowResized();
        this.unlistenClose = await getCurrentWindow().onCloseRequested(event => {
            if (this.state.loading) event.preventDefault();
        });
        this.unlistenInitData = await listenEvent("add-mod-dialog-init-data", async payload => {
            if (this.state.loading) return;
            const folders = await this.dialogProfileService.getActiveProfileFolders();
            this.setState({
                folders,
                groupId: this.resolveGroupId(payload.groupId, folders),
                addModType: payload.addModType,
                text: payload.text,
                report: undefined,
            });
        });
        await emitVoidEvent("add-mod-dialog-ready");
    }

    componentWillUnmount(): void {
        this.unlistenInitData?.();
        this.unlistenClose?.();
    }

    render() {
        const {report, loading, folders, groupId} = this.state;
        const close = () => getCurrentWindow().close();
        if (report) {
            const colors = {added: "success", exists: "default", failed: "error"};
            return (
                <Flex vertical gap="middle" className="add-mod-dialog">
                    <Typography.Text strong role="status">{report.summary}</Typography.Text>
                    <List size="small" dataSource={report.items} style={{maxHeight: "calc(100vh - 160px)", overflow: "auto"}}
                          renderItem={item => (
                              <List.Item>
                                  <div style={{overflowWrap: "anywhere"}}>
                                      <Tag color={colors[item.status]}>{t(`modImport.${item.status}`)}</Tag>
                                      {item.input}
                                      {item.reason && <div><Typography.Text type={item.status === "failed" ? "danger" : "warning"}>
                                          {t(item.reason)}
                                      </Typography.Text></div>}
                                      {item.detail && <details>
                                          <summary>{t('operation.details')}</summary>
                                          <pre style={{whiteSpace: "pre-wrap"}}>{item.detail}</pre>
                                      </details>}
                                  </div>
                              </List.Item>
                          )}
                    />
                    <Button type="primary" onClick={close} disabled={loading}>{t("Confirm")}</Button>
                </Flex>
            );
        }
        return (
            <div className="add-mod-dialog" style={{height: "100vh", overflow: "auto", boxSizing: "border-box"}}>
                <Spin spinning={loading} tip={t("Processing")}>
                    <Tabs activeKey={this.state.addModType}
                          onChange={addModType => this.setState({addModType})}
                          items={[
                              {
                                  key: AddModType.LOCAL,
                                  label: t("Local"),
                                  children: <LocalTab ref={this.localFormRef}/>,
                              },
                              {
                                  key: AddModType.ONLINE,
                                  label: t("Online"),
                                  children: <OnlineTab ref={this.onlineFormRef} text={this.state.text}/>,
                              },
                              {
                                  key: AddModType.SUBSCRIBED,
                                  label: t("mod.io Subscribed"),
                                  children: <SubscribedTab ref={this.subscribedFormRef}/>,
                              }
                          ]}
                    />
                    <Form layout="vertical">
                        <Form.Item label={t("Group")} required>
                            <Select value={groupId}
                                    options={folders.map(folder => ({label: folder.name, value: folder.id}))}
                                    onChange={this.onSelectGroupChange}
                                    placeholder={t("modImport.selectGroup")}
                            />
                        </Form.Item>
                    </Form>
                    <Flex gap="large" justify="center">
                        <Button type="primary" style={{width: 100}} loading={loading} disabled={!groupId} onClick={this.handleOk}>
                            {t("Confirm")}
                        </Button>
                        <Button style={{width: 100}} disabled={loading} onClick={close}>{t("Cancel")}</Button>
                    </Flex>
                </Spin>
            </div>
        );
    }
}
