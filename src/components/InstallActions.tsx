import {t} from 'i18next';
import {submitInstall, type InstallPrompts} from '@/services/InstallService';
import {MessageBox} from './MessageBox';
import {ForeignPaksConfirmContent} from './ForeignPaksConfirmContent';

const prompts: InstallPrompts = {
    foreignPaks: fileNames => MessageBox.confirm({
        title: t('install.foreignPaksTitle'),
        content: <ForeignPaksConfirmContent message={t('install.foreignPaksMessage')} fileNames={fileNames}/>,
        okText: t('Install anyway'), cancelText: t('Cancel'),
    }),
    oldInstallation: () => MessageBox.confirm({
        title: t('Installation Warning'), content: t('migrate.confirmUninstallOldMint'),
    }),
};

export function installCurrentProfile(launch = false) {
    return submitInstall(prompts, launch);
}
