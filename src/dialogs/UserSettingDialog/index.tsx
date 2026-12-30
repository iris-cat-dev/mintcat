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

const accessKeys = [
    {
        platform: 'mintcat', label: 'MintCat', url: 'https://vip.mintcat.work',
        title: 'userSetting.mintcatConfig', placeholder: 'userSetting.placeholderMintcatOAuth', description: 'userSetting.descMintcatOAuth',
    },
    {
        platform: 'mod.io', label: 'mod.io', url: 'https://mod.io/me/access',
        title: 'userSetting.modioConfig', placeholder: 'userSetting.placeholderModioOAuth', description: 'userSetting.descModioOAuth',
    },
    {
        platform: NEXUSMODS_PLATFORM, label: 'Nexus Mods', url: 'https://www.nexusmods.com/users/myaccount?tab=api%20access',
        title: 'nexusmods.apiKeyTitle', placeholder: 'nexusmods.apiKeyPlaceholder', description: 'nexusmods.apiKeyDescription',
    },
    {
        platform: MODCAT_PLATFORM, label: 'ModCat', url: 'https://modcat.top',
        title: 'userSetting.modcatConfig', placeholder: 'userSetting.placeholderModcatOAuth', description: 'userSetting.descModcatOAuth',
    },
] as const;

type Platform = typeof accessKeys[number]['platform'];

interface UserSettingDialogStates {
    isModalOpen?: boolean;
    activeTab: string;
    userId?: number;
    nexusmodsEdited: boolean;
    saving: boolean;
    profileUrl?: string;
    username?: string;
    modioId?: number;
    userEmail?: string;
    oauths?: Partial<Record<Platform, string>>;
    vipStatus?: 'Active' | 'Expired' | 'None';
    vipType?: string | null;
    vipExpirationTime?: string | null;
}

class UserSettingDialog extends React.Component<any, UserSettingDialogStates> {
    private appService = new AppService();
    private loadSequence = 0;
    private pendingSave: Promise<void> = Promise.resolve();

    public constructor(props: any) {
        super(props);

        this.state = {
            isModalOpen: false,
            activeTab: 'mintcat',
            nexusmodsEdited: false,
            saving: false,
            username: "",
            modioId: 0,
            userEmail: "",
            vipStatus: "None",
            vipType: null,
            vipExpirationTime: null,
        }

    }

    @autoBind
    public async show(initialPlatform: Platform = 'mintcat') {
        if (this.state.saving) return;
        if (this.state.isModalOpen) {
            this.setState({activeTab: initialPlatform});
            return;
        }
        this.setState({
            isModalOpen: true, activeTab: initialPlatform, userId: undefined, oauths: undefined,
            nexusmodsEdited: false, profileUrl: undefined, username: "", modioId: 0,
            vipStatus: "None", vipType: null, vipExpirationTime: null,
        });
        await this.loadUserInfo(++this.loadSequence);
    }

    @autoBind
    private async loadUserInfo(sequence: number) {
        try {
            // 先显示本地密钥，避免慢速的账号查询覆盖用户刚粘贴的内容。
            const userId = (await this.appService.getActiveUser())?.id;
            if (!userId) throw new Error('No active user');
            const entries = await Promise.all(accessKeys.map(async ({platform}) => {
                const auth = await this.appService.getOAuthByPlatform(platform, userId);
                return [platform, auth?.oauth || ""] as const;
            }));
            if (sequence !== this.loadSequence) return;
            this.setState({userId, oauths: Object.fromEntries(entries)});

            const vm = await IoC.get(AppViewModel);
            // 检查OAuth是否有效
            await vm.checkOauth();

            if (sequence !== this.loadSequence) return;
            await this.refreshVipStatus(sequence);
            if (sequence !== this.loadSequence) return;
            const userInfo = await ModioApi.getUserInfo();
            if (userInfo) {
                const url = await CacheApi.cacheAvatar(userInfo.id, userInfo.avatar.thumb_100x100);
                if (sequence !== this.loadSequence) return;
                this.setState({
                    profileUrl: url,
                    username: userInfo.username,
                    modioId: userInfo.id,
                    userEmail: "",
                })
            }
        } catch {
            if (sequence === this.loadSequence) message.error(t("userSetting.loadUserInfoFailed"));
        }
    }

    @autoBind
    private async handleCancel() {
        if (this.state.saving) return;
        this.setState({saving: true});
        await this.pendingSave;
        this.close();
    }

    private close() {
        ++this.loadSequence;
        this.setState({isModalOpen: false, oauths: undefined, userId: undefined, saving: false, nexusmodsEdited: false});
        void emitVoidEvent("user-setting-dialog-closed");
    }

    @autoBind
    private async handleSave() {
        const {saving, userId, activeTab, nexusmodsEdited, oauths} = this.state;
        if (saving || !userId || !oauths) return;
        const key = oauths[NEXUSMODS_PLATFORM]?.trim() ?? "";
        if (!nexusmodsEdited && !(activeTab === NEXUSMODS_PLATFORM && key)) {
            return this.handleCancel();
        }
        this.setState({saving: true, activeTab: NEXUSMODS_PLATFORM});
        try {
            await this.pendingSave;
            if (key && !await NexusModsApi.checkStatus(key)) {
                message.error(t("nexusmods.apiKeyInvalid"));
                this.setState({saving: false});
                return;
            }
            if (nexusmodsEdited) await this.appService.setOAuth(userId, NEXUSMODS_PLATFORM, key);
            if (key) message.success(t("nexusmods.apiKeyVerified"));
            this.close();
        } catch {
            message.error(t("nexusmods.apiKeySaveFailed"));
            this.setState({saving: false});
        }
    }

    @autoBind
    private async onVIPClick() {
        await openShell("https://vip.mintcat.work");
    }

    private async refreshVipStatus(sequence: number) {
        const key = this.state.oauths?.mintcat;
        const vipInfo = await validateVipStatus();
        if (sequence !== this.loadSequence || key !== this.state.oauths?.mintcat) return;
        this.setState({
            vipStatus: vipInfo?.vipStatus ?? "None",
            vipType: vipInfo?.vipType ?? null,
            vipExpirationTime: vipInfo?.vipExpirationTime ?? null,
        });
    }

    private onOAuthChange(platform: Platform, value: string) {
        const {userId, saving} = this.state;
        if (!userId || saving) return;
        this.setState(state => ({oauths: {...state.oauths, [platform]: value}}));
        if (platform === NEXUSMODS_PLATFORM) {
            this.setState({nexusmodsEdited: true});
            return;
        }
        if (platform === 'mintcat' && value.length < 20) {
            this.setState({vipStatus: "None", vipType: null, vipExpirationTime: null});
        }
        if (value.length !== 0 && value.length < 20) {
            message.error({content: t("userSetting.invalidOAuth"), key: `${platform}-oauth-invalid`});
            return;
        }

        // 连续输入或清空时按操作顺序写入，避免较早的写入覆盖新密钥。
        this.pendingSave = this.pendingSave.then(async () => {
            await this.appService.setOAuth(userId, platform, value);
            if (platform === 'mintcat' && value && this.state.oauths?.mintcat === value) {
                const sequence = this.loadSequence;
                void this.refreshVipStatus(sequence).catch(() => {
                    if (sequence === this.loadSequence) message.error(t("userSetting.loadUserInfoFailed"));
                });
            }
        }).catch(() => {
            message.error(t("userSetting.saveOAuthFailed"));
        });
    }

    render() {
        const {activeTab, nexusmodsEdited, oauths, saving} = this.state;
        const validateKey = (activeTab === NEXUSMODS_PLATFORM || nexusmodsEdited) && oauths?.[NEXUSMODS_PLATFORM]?.trim();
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

                    {this.state.isModalOpen && (
                        <Tabs size="small" activeKey={activeTab}
                              onChange={activeTab => this.setState({activeTab})}
                              items={accessKeys.map(({platform, label, url, title, placeholder, description}) => ({
                            key: platform,
                            label,
                            children: (
                                <Flex vertical gap={8}>
                                    <Flex justify="space-between" align="center">
                                        <Text strong className="user-settings-config-title">{t(title)}</Text>
                                        <Button
                                            color="primary"
                                            variant="link"
                                            size="small"
                                            onClick={() => openShell(url)}
                                            icon={<LinkOutlined/>}
                                            className="user-settings-link"
                                        >
                                            {t("userSetting.getAccessKey")}
                                        </Button>
                                    </Flex>
                                    <Input.Password
                                        prefix={<KeyOutlined className="user-settings-input-icon" />}
                                        onChange={e => this.onOAuthChange(platform, e.target.value.trim())}
                                        autoComplete="off"
                                        allowClear
                                        disabled={saving || !oauths}
                                        value={this.state.oauths?.[platform] || ""}
                                        placeholder={t(placeholder)}
                                    />
                                    <Text type="secondary" className="user-settings-desc">
                                        {t(description)}
                                    </Text>
                                </Flex>
                            ),
                        }))} />
                    )}

                    {/* Footer Actions */}
                    <Button type="primary"
                            block
                            onClick={this.handleSave}
                            loading={saving}
                            disabled={!oauths}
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
