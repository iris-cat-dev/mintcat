import { invoke } from '@tauri-apps/api/core';
import { t } from 'i18next';
import React from 'react';
import { Button, Card, Flex, Form, Input, List, Radio, Space, Typography, message, type RadioChangeEvent } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';

import { StorageAPI } from '@/storage';
import { ButtonLayout, SettingLayout } from '@/pages/SettingPage/Layout.ts';
import { useEventListener } from '@/events';
import type { MintcatProxyMode } from '@/services/network';
import {
    getReleaseServerMode,
    MINTCAT_RELEASE_ORIGINS,
    probeAllUpdateManifests,
    setReleaseServerMode,
    type MintcatServerMode,
    type ProbeResult,
} from '@/apis/mintcat/routing';

const { Text } = Typography;

export function NetworkSettings() {
    const [serverMode, setServerMode] = React.useState(getReleaseServerMode);
    const [savingMode, setSavingMode] = React.useState(false);
    const [networkProxy, setNetworkProxy] = React.useState('');
    const [mintcatProxyMode, setMintcatProxyMode] = React.useState<MintcatProxyMode>('auto');
    const [probeResults, setProbeResults] = React.useState<ProbeResult[]>([]);
    const [probing, setProbing] = React.useState(false);

    const fetchSettings = React.useCallback(async () => {
        const settings = await StorageAPI.getSettings();
        setNetworkProxy(await settings.getNetworkProxy());
        setMintcatProxyMode(await settings.getMintcatProxyMode());
    }, []);

    React.useEffect(() => {
        void fetchSettings();
    }, [fetchSettings]);

    useEventListener('config-imported', () => {
        void fetchSettings();
    });

    const onServerModeChange = async (e: RadioChangeEvent) => {
        const mode = e.target.value as MintcatServerMode;
        setSavingMode(true);
        try {
            await setReleaseServerMode(mode);
            setServerMode(mode);
            message.success(t('Server changed'));
        } catch (err) {
            console.error('[NetworkSettings] network.applyServerModeFailed', err);
            message.error(t('network.applyServerModeFailed'));
        } finally {
            setSavingMode(false);
        }
    };

    const onNetworkProxyChange = async (value: string) => {
        const trimmed = value?.trim() ?? '';
        setNetworkProxy(trimmed);
        const settings = await StorageAPI.getSettings();
        await invoke('set_network_proxy', { proxy: trimmed || null });
        await settings.setNetworkProxy(trimmed);
    };

    const onMintcatProxyModeChange = async (e: any) => {
        const mode = e.target.value as MintcatProxyMode;
        setMintcatProxyMode(mode);
        await invoke('set_network_route', { mode });
        const settings = await StorageAPI.getSettings();
        await settings.setMintcatProxyMode(mode);
    };

    const onTestConnection = async () => {
        setProbing(true);
        setProbeResults([]);
        try {
            const results = await probeAllUpdateManifests();
            setProbeResults(results);
        } catch (e) {
            console.error('[NetworkSettings] Probe failed', e);
            message.error(t('Test Connection Failed'));
        } finally {
            setProbing(false);
        }
    };

    return (
        <Card title={t('Network Settings')} style={{ marginBottom: '10px' }}>
            <Form {...SettingLayout}>
                <Form.Item label={t('Release Resource Server')}>
                    <Radio.Group onChange={onServerModeChange} value={serverMode} disabled={savingMode}>
                        <Space orientation="vertical">
                            <Radio value="auto">{t('Auto Select')}</Radio>
                            {MINTCAT_RELEASE_ORIGINS.map((origin) => (
                                <Radio key={origin.id} value={origin.id}>
                                    {t(origin.labelKey)}
                                </Radio>
                            ))}
                        </Space>
                    </Radio.Group>
                </Form.Item>
                <Form.Item label={t('Test Connection')}>
                    <Flex vertical gap={8}>
                        <Button
                            type="default"
                            icon={<ReloadOutlined />}
                            loading={probing}
                            onClick={() => void onTestConnection()}
                            {...ButtonLayout}
                        >
                            {t('Test Connection')}
                        </Button>
                        {probeResults.length > 0 ? (
                            <List
                                size="small"
                                bordered
                                dataSource={probeResults}
                                renderItem={(item) => (
                                    <List.Item>
                                        <Space orientation="vertical" style={{ width: '100%' }}>
                                            <Text strong>{t(item.origin.labelKey)}</Text>
                                            {item.error ? (
                                                <Text type="danger">{t(item.error)}</Text>
                                            ) : (
                                                <Text type="success">
                                                    {t('Connected')}
                                                    {item.latencyMs != null ? ` ${item.latencyMs} ms` : ''}
                                                </Text>
                                            )}
                                        </Space>
                                    </List.Item>
                                )}
                            />
                        ) : null}
                    </Flex>
                </Form.Item>
                <Form.Item label={t('Network Proxy')}>
                    <Input
                        placeholder="http://127.0.0.1:7890"
                        value={networkProxy}
                        onChange={(e) => setNetworkProxy(e.target.value)}
                        onBlur={(e) => void onNetworkProxyChange(e.target.value)}
                    />
                </Form.Item>
                <Form.Item label={t('MintCat Proxy')}>
                    <Flex vertical gap={8}>
                        <Radio.Group onChange={onMintcatProxyModeChange} value={mintcatProxyMode}>
                            <Space orientation="vertical">
                                <Radio value="auto">{t('MintCat Proxy Auto')}</Radio>
                                <Radio value="enabled">{t('MintCat Proxy Enabled')}</Radio>
                                <Radio value="disabled">{t('MintCat Proxy Disabled')}</Radio>
                            </Space>
                        </Radio.Group>
                    </Flex>
                </Form.Item>
            </Form>
        </Card>
    );
}
