import {Flex, Typography} from 'antd';
import {t} from 'i18next';
import type {ModFile} from '@/apis/modio/ModInfo';
import {MessageBox} from '@/components/MessageBox';
import {formatBytes} from '@/utils/formatBytes';

type RiskFile = Pick<ModFile, 'mod_id' | 'id' | 'filename' | 'version' | 'filesize'> & {checksum: string};

// Serialize only the dialogs, including their exit animations, not the transfers.
let pending = Promise.resolve();

export function confirmDownloadRisk(name: string, file: RiskFile, cancelled?: () => boolean) {
    const answer = pending.then(async () => {
        if (cancelled?.()) return false;
        let afterClose: () => void;
        const closed = new Promise<void>(resolve => { afterClose = resolve; });
        const confirmed = await MessageBox.confirm({
            zIndex: 1300, width: 520,
            title: t('downloadRisk.title'),
            content: <Flex vertical gap={8} style={{overflowWrap: 'anywhere'}}>
                <Typography.Text>{t('downloadRisk.warning')}</Typography.Text>
                <div>
                    <div>{t('downloadRisk.mod', {id: file.mod_id, name})}</div>
                    <div>{t('downloadRisk.file', {id: file.id, name: file.filename || '-'})}</div>
                    <div>{t('Version')}: {file.version || '-'} · {formatBytes(file.filesize)}</div>
                    <Typography.Text type="secondary">MD5: {file.checksum}</Typography.Text>
                </div>
            </Flex>,
            okText: t('downloadRisk.continue'), cancelText: t('Cancel'),
            okButtonProps: {danger: true}, focusable: {autoFocusButton: 'cancel'},
            afterClose,
        });
        await closed;
        return confirmed;
    });
    pending = answer.then(() => {}, () => {});
    return answer;
}
