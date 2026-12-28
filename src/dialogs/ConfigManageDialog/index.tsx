import {useState} from 'react';
import {Alert, Button, Flex, List, Modal, Tag, Typography, message} from 'antd';
import {CloseOutlined, FileSearchOutlined, FolderOpenOutlined} from '@ant-design/icons';
import {open} from '@tauri-apps/plugin-dialog';
import {dirname} from '@tauri-apps/api/path';
import {t} from 'i18next';
import {MessageBox} from '@/components/MessageBox';
import {emitVoidEvent, useEventListener} from '@/events';
import {DialogConfigService} from '@/services/DialogConfigService';
import {confirmLibraryImport} from '@/components/LibraryImport';
import type {ConfigDataType} from '@/storage/DataType';
import {TimeUtils} from '@/utils/TimeUtils';

const service = new DialogConfigService();

export function ConfigManageDialog() {
    const [visible, setVisible] = useState(false);
    const [configs, setConfigs] = useState<ConfigDataType[]>([]);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');

    const close = () => {
        setVisible(false);
        void emitVoidEvent('config-manage-dialog-closed');
    };

    const run = async (action: () => Promise<void>) => {
        setBusy(true);
        setError('');
        try {
            await action();
        } catch (cause) {
            const detail = cause instanceof Error ? cause.message : String(cause);
            setError(detail === 'Library changed' ? t('libraryImport.changed') :
                detail === 'Current library' ? t('libraryImport.current') :
                detail === 'Empty library' ? t('libraryImport.empty') : detail);
        } finally {
            setBusy(false);
        }
    };

    useEventListener('config-manage-dialog-open', () => {
        setVisible(true);
        void run(async () => setConfigs(await service.getExistingConfigList()));
    });

    const chooseFile = () => run(async () => {
        const path = await open({multiple: false, directory: false, filters: [
            {name: 'MintCat', extensions: ['sqlite', 'sqlite3', 'db', 'json', 'backup', 'mintcat', 'bak']},
            {name: t('All'), extensions: ['*']},
        ]});
        if (path && await confirmLibraryImport(path)) close();
    });

    const restore = (config: ConfigDataType) => run(async () => {
        if (config.path.endsWith('.sqlite')) {
            if (await confirmLibraryImport(config.path)) close();
            return;
        }
        if (!await MessageBox.confirm({title: t('Import Config'), zIndex: 1300,
            content: t('libraryImport.legacy', {version: config.version})})) return;
        if (!await service.importConfig(config)) throw new Error(t('Import Failed'));
        await emitVoidEvent('config-imported');
        message.success(t('libraryImport.complete'));
        close();
    });

    const remove = (config: ConfigDataType) => run(async () => {
        if (await MessageBox.confirm({title: t('Delete Config'), zIndex: 1300, content: t('dialog.confirmDeleteConfigFolder')})) {
            await service.deleteConfigPath(config.path);
            setConfigs(await service.getExistingConfigList());
        }
    });

    return <Modal title={t('Import Config')} open={visible} zIndex={1200} footer={null} width={620}
        closable={!busy} keyboard={!busy} mask={{closable: !busy}} onCancel={close}>
        <Flex vertical gap="middle">
            <Typography.Text type="secondary">{t('libraryImport.hint')}</Typography.Text>
            <Button type="primary" icon={<FileSearchOutlined/>} loading={busy} onClick={chooseFile}>
                {t('libraryImport.file')}
            </Button>
            {error && <Alert type="error" showIcon title={t('Import Failed')} description={error}/>}
            {configs.length > 0 && <List size="small" bordered header={t('libraryImport.detected')} dataSource={configs}
                style={{maxHeight: '44vh', overflow: 'auto'}} renderItem={item => <List.Item>
                    <Flex align="center" gap={8} style={{width: '100%'}}>
                        <Tag color="blue">{item.version}</Tag>
                        <Flex vertical style={{flex: 1, minWidth: 0}}>
                            <Typography.Text ellipsis={{tooltip: item.path}}>{item.path}</Typography.Text>
                            {item.saveTime && <Typography.Text type="secondary">{TimeUtils.formatFriendlySaveTime(item.saveTime)}</Typography.Text>}
                        </Flex>
                        <Button type="text" icon={<FolderOpenOutlined/>} aria-label={t('Config Directory')} disabled={busy}
                            onClick={() => run(async () => service.openPath(item.path.endsWith('.sqlite') ? await dirname(item.path) : item.path))}/>
                        {(item.version === '0.2' || item.version === '0.3') && <Button type="text" danger icon={<CloseOutlined/>}
                            aria-label={t('Delete Config')} disabled={busy} onClick={() => remove(item)}/>}
                        <Button disabled={busy} onClick={() => restore(item)}>{t('Import Config')}</Button>
                    </Flex>
                </List.Item>}/>}
        </Flex>
    </Modal>;
}
