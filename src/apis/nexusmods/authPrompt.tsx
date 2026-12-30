import {Button, message} from 'antd';
import {t} from 'i18next';
import {emitVoidEvent} from '@/events';

export function showNexusModsApiKeyRequiredMessage(): void {
    const key = 'nexusmods-api-key-required';
    message.warning({
        key,
        content: (
            <span>
                {t('nexusmods.apiKeyRequired')}{' '}
                <Button type="link" size="small" style={{padding: 0, height: 'auto'}} onClick={() => {
                    message.destroy(key);
                    void emitVoidEvent('user-setting-dialog-open');
                }}>
                    {t('Open User Management')}
                </Button>
            </span>
        ),
        duration: 6,
    });
}
