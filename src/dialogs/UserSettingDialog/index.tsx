import React from "react";
import {t} from "i18next";
import {Avatar, Button, Divider, Flex, Input, message, Modal, Tabs, Typography} from "antd";
import {UserOutlined, LinkOutlined, KeyOutlined, CrownOutlined} from "@ant-design/icons";
import {open as openShell} from "@tauri-apps/plugin-shell";

import {ModioApi} from "@/apis/modio";
import {MODCAT_PLATFORM} from "@/apis/modcat";
import {NEXUSMODS_PLATFORM, NexusModsApi} from "@/apis/nexusmods";
import {CacheApi} from "@/apis/CacheApi";
import {validateVipStatus} from "@/apis/mintcat";
import {AppViewModel} from "@/AppViewModel";
import {IoC} from "@/core/IoC.ts";
import {AppService} from "@/services/AppService.ts";
import { autoBind } from "@/utils/ReactUtils";
import { emitVoidEvent } from "@/events";

const {Text, Title} = Typography;

interface UserSettingDialogStates {
    isModalOpen?: boolean;
    profileUrl?: string;
    username?: string;
    modioId?: number;
    userEmail?: string;
    modioOAuth?: string;
    mintcatOAuth?: string;
    modcatOAuth?: string;
    nexusmodsOAuth?: string;
    nexusmodsEdited: boolean;
    activeTab: string;
    saving: boolean;
    vipStatus?: 'Active' | 'Expired' | 'None';
    vipType?: string | null;
    vipExpirationTime?: string | null;
}

class UserSettingDialog extends React.Component<any, UserSettingDialogStates> {
    private appService = new AppService();

    public constructor(props: any) {
        super(props);

        this.state = {
            isModalOpen: false,
            username: "",
            modioId: 0,
            userEmail: "",
            modioOAuth: "",
            mintcatOAuth: "",
            modcatOAuth: "",
            nexusmodsEdited: false,
            activeTab: "mintcat",
            saving: false,
            vipStatus: "None",
            vipType: null,
            vipExpirationTime: null,
        }

    }

    @autoBind
    public async show() {
        this.setState({
            isModalOpen: true,
            nexusmodsOAuth: undefined,
            nexusmodsEdited: false,
        });
        await this.loadUserInfo();
    }

    @autoBind
    private async loadUserInfo() {
        try {
            // The API key is local to the active user, independent of mod.io and VIP availability.
            const nexusmodsOAuth = await NexusModsApi.getApiKey();
            this.setState({nexusmodsOAuth});
            const vm = await IoC.get(AppViewModel);
            // 检查OAuth是否有效
            await vm.checkOauth();

            // 加载各平台 OAuth（始终从 DB 拉取并展示，即使用户信息接口失败如 token 过期）
            const mintcatOAuth = await this.appService.getOAuthByPlatform('mintcat');
            const modcatOAuth = await this.appService.getOAuthByPlatform(MODCAT_PLATFORM);
            const modioOAuth = await this.appService.getOAuthByPlatform('mod.io');

            // 通过后端接口验证真实 VIP 状态
            const vipInfo = await validateVipStatus();

            const userInfo = await ModioApi.getUserInfo();
            if (userInfo) {
                const url = await CacheApi.cacheAvatar(userInfo.id, userInfo.avatar.thumb_100x100);
                this.setState({
                    profileUrl: url,
                    username: userInfo.username,
                    modioId: userInfo.id,
                    userEmail: "",
                    modioOAuth: modioOAuth?.oauth || "",
                    mintcatOAuth: mintcatOAuth?.oauth || "",
                    modcatOAuth: modcatOAuth?.oauth || "",
                    vipStatus: vipInfo?.vipStatus ?? "None",
                    vipType: vipInfo?.vipType ?? null,
                    vipExpirationTime: vipInfo?.vipExpirationTime ?? null,
                })
            } else {
                this.setState({
                    modioOAuth: modioOAuth?.oauth || "",
                    mintcatOAuth: mintcatOAuth?.oauth || "",
                    modcatOAuth: modcatOAuth?.oauth || "",
                    vipStatus: vipInfo?.vipStatus ?? "None",
                    vipType: vipInfo?.vipType ?? null,
                    vipExpirationTime: vipInfo?.vipExpirationTime ?? null,
                })
            }
        } catch (error) {
            message.error(t("userSetting.loadUserInfoFailed") + error);
        }
    }

    @autoBind
    private handleCancel() {
        if (this.state.saving) return;
        this.setState({
            isModalOpen: false,
            nexusmodsOAuth: undefined,
            nexusmodsEdited: false,
        });
        emitVoidEvent("user-setting-dialog-closed");
    }

    @autoBind
    private async onOpenModioClick() {
        await openShell("https://mod.io/me/access");
    }

    @autoBind
    private async onVIPClick() {
        await openShell("https://vip.mintcat.work");
    }

    @autoBind
    private async onOAuthChange(e: any) {
        const value = e.target.value;
        this.setState({
            modioOAuth: value
        });

        if (value.length !== 0 && value.length < 20) {
            message.error({
                content: t("userSetting.invalidOAuth"),
                key: "oauth-invalid"
            });
            return;
        }

        try {
            const activeUser = await this.appService.getActiveUser();
            if (activeUser) {
                await this.appService.setOAuth(activeUser.id, 'mod.io', value);
            }
        } catch (error) {
            console.error('Failed to save OAuth:', error);
            message.error(t("userSetting.saveOAuthFailed"));
        }
    }

    @autoBind
    private async onMintcatOAuthChange(e: any) {
        const value = e.target.value;
        this.setState({
            mintcatOAuth: value
        });

        if (value.length !== 0 && value.length < 20) {
            message.error({
                content: t("userSetting.invalidOAuth"),
                key: "mintcat-oauth-invalid"
            });
            this.setState({
                vipStatus: "None",
                vipType: null,
                vipExpirationTime: null,
            });
            return;
        }

        try {
            const activeUser = await this.appService.getActiveUser();
            if (activeUser) {
                await this.appService.setOAuth(activeUser.id, 'mintcat', value);
            }

            if (!value.trim()) {
                this.setState({
                    vipStatus: "None",
                    vipType: null,
                    vipExpirationTime: null,
                });
                return;
            }

            const vipInfo = await validateVipStatus();
            this.setState({
                vipStatus: vipInfo?.vipStatus ?? "None",
                vipType: vipInfo?.vipType ?? null,
                vipExpirationTime: vipInfo?.vipExpirationTime ?? null,
            });
        } catch (error) {
            console.error('Failed to save MintCat OAuth:', error);
            message.error(t("userSetting.saveOAuthFailed"));
        }
    }

    @autoBind
    private async onOpenMintcatClick() {
        await openShell("https://vip.mintcat.work");
    }

    @autoBind
    private async onModcatOAuthChange(e: any) {
        const value = e.target.value;
        this.setState({
            modcatOAuth: value
        });

        if (value.length !== 0 && value.length < 20) {
            message.error({
                content: t("userSetting.invalidOAuth"),
                key: "modcat-oauth-invalid"
            });
            return;
        }

        try {
            const activeUser = await this.appService.getActiveUser();
            if (activeUser) {
                await this.appService.setOAuth(activeUser.id, MODCAT_PLATFORM, value);
            }
        } catch (error) {
            console.error('Failed to save ModCat OAuth:', error);
            message.error(t("userSetting.saveOAuthFailed"));
        }
    }

    @autoBind
    private async onOpenModcatClick() {
        await openShell("https://modcat.top");
    }

    @autoBind
    private async handleSave() {
        const {nexusmodsEdited, nexusmodsOAuth, activeTab} = this.state;
        const key = nexusmodsOAuth?.trim();
        if (!nexusmodsEdited && !(activeTab === NEXUSMODS_PLATFORM && key)) {
            this.handleCancel();
            return;
        }
        this.setState({saving: true, activeTab: NEXUSMODS_PLATFORM});
        try {
            if (key && !await NexusModsApi.checkStatus(key)) {
                message.error(t("nexusmods.apiKeyInvalid"));
                return;
            }
            if (nexusmodsEdited) {
                const user = await this.appService.getActiveUser();
                if (!user?.id) {
                    message.error(t("userSetting.saveOAuthFailed"));
                    return;
                }
                await this.appService.setOAuth(user.id, NEXUSMODS_PLATFORM, key);
            }
            if (key) message.success(t("nexusmods.apiKeyVerified"));
            this.setState({isModalOpen: false, nexusmodsOAuth: undefined, nexusmodsEdited: false});
            emitVoidEvent("user-setting-dialog-closed");
        } catch {
            message.error(t("nexusmods.apiKeySaveFailed"));
        } finally {
            this.setState({saving: false});
        }
    }

    render() {
        const {activeTab, nexusmodsEdited, nexusmodsOAuth, saving} = this.state;
        const validateKey = (activeTab === NEXUSMODS_PLATFORM || nexusmodsEdited) && nexusmodsOAuth?.trim();
        const tabs = [
            {
                key: "mintcat", label: "MintCat", title: t("userSetting.mintcatConfig"),
                placeholder: t("userSetting.placeholderMintcatOAuth"), description: t("userSetting.descMintcatOAuth"),
                value: this.state.mintcatOAuth, onChange: this.onMintcatOAuthChange, onOpen: this.onOpenMintcatClick,
            },
            {
                key: "modio", label: "mod.io", title: t("userSetting.modioConfig"),
                placeholder: t("userSetting.placeholderModioOAuth"), description: t("userSetting.descModioOAuth"),
                value: this.state.modioOAuth, onChange: this.onOAuthChange, onOpen: this.onOpenModioClick,
            },
            {
                key: NEXUSMODS_PLATFORM, label: "Nexus Mods", title: t("nexusmods.apiKeyTitle"),
                placeholder: t("nexusmods.apiKeyPlaceholder"), description: t("nexusmods.apiKeyDescription"),
                value: nexusmodsOAuth ?? "",
                onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
                    this.setState({nexusmodsOAuth: event.target.value, nexusmodsEdited: true});
                },
                onOpen: () => openShell("https://www.nexusmods.com/users/myaccount?tab=api%20access"),
            },
            {
                key: "modcat", label: "ModCat", title: t("userSetting.modcatConfig"),
                placeholder: t("userSetting.placeholderModcatOAuth"), description: t("userSetting.descModcatOAuth"),
                value: this.state.modcatOAuth, onChange: this.onModcatOAuthChange, onOpen: this.onOpenModcatClick,
            },
        ];
        return (
            <Modal title={t("userSetting.title")}
                   open={this.state.isModalOpen}
                   zIndex={1200}
                   onCancel={this.handleCancel}
                   footer={null}
                   width={480}
                   centered
            >
                <Flex vertical gap={24} className="user-settings-root">
                    {/* User Profile Section */}
                    <Flex align="center" gap={20}>
                        <Avatar 
                            size={80}
                            icon={<UserOutlined/>}
                            src={this.state.profileUrl}
                            className="user-settings-avatar"
                        />
                        <Flex vertical gap={4}>
                            <Flex align="center" gap={8}>
                                <Title level={4} className="user-settings-title">
                                    {this.state.username || t("userSetting.guestUser")}
                                </Title>
                                {this.state.vipStatus === 'Active' && (
                                    <Button
                                        size="small"
                                        type="primary"
                                        icon={<CrownOutlined />}
                                        onClick={this.onVIPClick}
                                        className="user-settings-vip"
                                    >
                                        {t("userSetting.mintcatVip")}
                                    </Button>
                                )}
                                {this.state.vipStatus === 'Expired' && (
                                    <Button
                                        size="small"
                                        type="default"
                                        icon={<CrownOutlined style={{ color: "#8c8c8c" }} />}
                                        onClick={this.onVIPClick}
                                        className="user-settings-vip"
                                        style={{ color: "#8c8c8c", borderColor: "#d9d9d9" }}
                                    >
                                        {t("userSetting.vipExpired")}
                                    </Button>
                                )}
                            </Flex>
                            <Text type="secondary">
                                ID: {this.state.modioId || "N/A"}
                            </Text>
                            {this.state.vipStatus === 'Active' && this.state.vipExpirationTime && (
                                <Text type="secondary" style={{ fontSize: 12 }}>
                                    {t("userSetting.vipExpiration", { date: new Date(this.state.vipExpirationTime).toLocaleDateString() })}
                                </Text>
                            )}
                            {this.state.vipStatus === 'Expired' && this.state.vipExpirationTime && (
                                <Text type="secondary" style={{ fontSize: 12 }}>
                                    {t("userSetting.vipExpiredAt", { date: new Date(this.state.vipExpirationTime).toLocaleDateString() })}
                                </Text>
                            )}
                        </Flex>
                    </Flex>

                    <Divider className="user-settings-divider" />

                    <Tabs
                        size="small"
                        activeKey={activeTab}
                        onChange={activeTab => this.setState({activeTab})}
                        items={tabs.map(({key, label, title, placeholder, description, value, onChange, onOpen}) => {
                            const isNexus = key === NEXUSMODS_PLATFORM;
                            const Field = isNexus ? Input.Password : Input;
                            return {
                                key, label,
                                children: (
                                    <Flex vertical gap={8}>
                                        <Flex justify="space-between" align="center">
                                            <Text strong className="user-settings-section-title">{title}</Text>
                                            <Button type="link" size="small" onClick={onOpen}
                                                    icon={<LinkOutlined/>} className="user-settings-link-button">
                                                {t("userSetting.getAccessKey")}
                                            </Button>
                                        </Flex>
                                        <Field
                                            prefix={<KeyOutlined className="user-settings-oauth-icon"/>}
                                            disabled={isNexus && (saving || nexusmodsOAuth === undefined)}
                                            onChange={onChange}
                                            autoComplete="off"
                                            allowClear
                                            value={value}
                                            placeholder={placeholder}
                                        />
                                        <Text type="secondary" className="user-settings-help-text">{description}</Text>
                                    </Flex>
                                ),
                            };
                        })}
                    />

                    {/* Footer Actions */}
                    <Button type="primary"
                            block
                            onClick={this.handleSave}
                            loading={saving}
                            className="user-settings-save"
                    >
                        {validateKey ? t("nexusmods.apiKeyValidateSave") : t("userSetting.saveChanges")}
                    </Button>
                </Flex>
            </Modal>
        );
    }
}

export default UserSettingDialog;
