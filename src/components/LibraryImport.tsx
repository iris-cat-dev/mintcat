import {applyLibraryImport, previewLibrary, type LibraryPreview} from '@/services/LibraryImport';
import {Alert, Flex, Modal, Typography} from 'antd';
import {t} from 'i18next';
import {MessageBox} from '@/components/MessageBox';

function ProfileCounts({preview}: {preview: LibraryPreview}) {
    return <Flex vertical gap={8}>
        <Typography.Text>{t('libraryImport.records', {count: preview.mods})}</Typography.Text>
        <div style={{maxHeight: '35vh', overflow: 'auto'}}>
            {preview.profiles.map(({game, name, total, enabled}, index) =>
                <Flex key={index} gap={12} justify="space-between">
                    <Typography.Text ellipsis={{tooltip: name}}>{game === 'drg' ? 'DRG' : 'Rogue Core'} · {name}</Typography.Text>
                    <Typography.Text type="secondary" style={{whiteSpace: 'nowrap'}}>{t('libraryImport.counts', {total, enabled})}</Typography.Text>
                </Flex>)}
        </div>
        {preview.missing > 0 && <Alert type="warning" showIcon title={t('libraryImport.missing', {count: preview.missing})}/>}
    </Flex>;
}

export async function confirmLibraryImport(path: string): Promise<boolean> {
    const preview = await previewLibrary(path);
    const confirmed = await MessageBox.confirm({
        zIndex: 1300, width: 520,
        title: t('libraryImport.preview'),
        content: <Flex vertical gap={12}>
            <ProfileCounts preview={preview}/>
            <Typography.Text type="secondary">{t('libraryImport.scope')}</Typography.Text>
            {preview.replace && <Alert showIcon type="warning" title={t('libraryImport.replaceWarning', {count: preview.existing})}/>}
        </Flex>,
        okText: t(preview.replace ? 'libraryImport.replace' : 'Import Config'),
        okButtonProps: {danger: preview.replace},
        autoFocusButton: preview.replace ? 'cancel' : 'ok',
        cancelText: t('Cancel'),
    });
    if (!confirmed) return false;
    const result = await applyLibraryImport(path, preview);
    Modal.success({zIndex: 1300, width: 520, title: t('libraryImport.complete'), content: <ProfileCounts preview={result}/>});
    return true;
}
