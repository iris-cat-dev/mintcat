import React from 'react';
import {Button, message} from 'antd';
import {t} from 'i18next';
import {emitEvent} from '@/events';

const promptKey = 'nexusmods-api-key-required';

export function showNexusModsApiKeyRequiredMessage(): void {
    message.warning({
        key: promptKey,
        content: (
            <span>
                {t('nexusmods.apiKeyRequired')}{' '}
                <Button type="link" size="small" style={{padding: 0, height: 'auto'}} onClick={() => {
                    message.destroy(promptKey);
                    void emitEvent('user-setting-dialog-open', 'nexusmods');
                }}>
                    {t('Open User Management')}
                </Button>
            </span>
        ),
        duration: 6,
    });
}
