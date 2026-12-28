import {invoke} from "@tauri-apps/api/core";
import {Alert, Button, Checkbox, Divider, Flex, message, Modal, Typography} from "antd";
import {t} from "i18next";
import {useState} from "react";
import {ModUpdateService} from "@/services/ModUpdateService";
import {formatBytes} from "@/utils/formatBytes";

interface Total {
    count: number;
    bytes: number;
}

interface Report {
    directory: string;
    fingerprint: string;
    images: Total;
    temporary: Total;
    online: Total;
    deleted: Total;
    skipped: number;
}

function describe({count, bytes}: Total) {
    return t("cache.total", {files: count, size: formatBytes(bytes)});
}

function failure(error: unknown) {
    switch (String(error)) {
        case 'downloads_active': return t('cache.downloadsActive');
        case 'stale_cache': return t('cache.changed');
        case 'unsafe_cache': return t('cache.unsafe');
        default: return `${t('cache.failed')}: ${String(error)}`;
    }
}

export function CacheCleanup() {
    const [preview, setPreview] = useState<Report>();
    const [busy, setBusy] = useState(false);
    const [includeOnline, setIncludeOnline] = useState(false);

    const scan = async () => {
        setBusy(true);
        setIncludeOnline(false);
        try {
            setPreview(await invoke<Report>('clean_cache', {fingerprint: null, includeOnline: false}));
        } catch (error) {
            message.error(failure(error));
        } finally {
            setBusy(false);
        }
    };

    const clean = async () => {
        if (!preview || busy) return;
        if (ModUpdateService.hasPendingDownloads()) {
            message.warning(t('cache.downloadsActive'));
            return;
        }
        setBusy(true);
        try {
            const {deleted, skipped} = await invoke<Report>('clean_cache', {
                fingerprint: preview.fingerprint, includeOnline,
            });
            const result = t('cache.done', {total: describe(deleted)});
            if (skipped) message.warning(`${result} ${t('cache.skipped', {files: skipped})}`);
            else message.success(result);
            setPreview(undefined);
        } catch (error) {
            message.error(failure(error));
            if (String(error) !== 'downloads_active') setPreview(undefined);
        } finally {
            setBusy(false);
        }
    };

    const selected = preview && {
        count: preview.images.count + preview.temporary.count + (includeOnline ? preview.online.count : 0),
        bytes: preview.images.bytes + preview.temporary.bytes + (includeOnline ? preview.online.bytes : 0),
    };
    return <>
        <Button block loading={busy && !preview} onClick={scan}>{t('cache.scan')}</Button>
        {preview && <Modal open title={t('cache.cleanup')} onCancel={() => setPreview(undefined)}
                           closable={!busy} mask={{closable: !busy}} keyboard={!busy}
                           cancelText={t('Cancel')} cancelButtonProps={{disabled: busy}}
                           onOk={clean} okText={t('Clean')} confirmLoading={busy}
                           okButtonProps={{danger: true, disabled: !selected.count}}>
            <Flex vertical gap="middle">
                <Typography.Text type="secondary" style={{overflowWrap: 'anywhere'}}>{preview.directory}</Typography.Text>
                <Flex justify="space-between">{t('cache.images')}<span>{describe(preview.images)}</span></Flex>
                <Flex justify="space-between">{t('cache.temporary')}<span>{describe(preview.temporary)}</span></Flex>
                <Flex justify="space-between" align="center" gap="small">
                    <Checkbox disabled={busy || !preview.online.count} checked={includeOnline}
                              onChange={e => setIncludeOnline(e.target.checked)}>{t('cache.online')}</Checkbox>
                    <span>{describe(preview.online)}</span>
                </Flex>
                {includeOnline && <Alert type="warning" showIcon title={t('cache.redownload')}/>}
                <Typography.Text type="secondary">{t('cache.protected')}</Typography.Text>
                <Divider style={{margin: 0}}/>
                <Typography.Text strong>{!preview.online.count && !selected.count ? t('cache.empty') :
                    t('cache.selected', {total: describe(selected)})}</Typography.Text>
            </Flex>
        </Modal>}
    </>;
}
