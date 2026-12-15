import type { ReactElement } from 'react';
import { getSharedRuntime, navigateUi, tr } from '@mintcat/sdk-ui';
import './chrome-avatar.css';

function GuestPortrait({ size }: { size: number }): ReactElement {
  const { React, Icons } = getSharedRuntime();
  return React.createElement(Icons.UserOutlined, { className: 'mc-account-icon', style: { width: size, height: size, fontSize: size * 0.55 } });
}

export function AvatarButton({ open, setOpen, canInstall, canManageSources }: {
  open: boolean; setOpen: (value: boolean) => void; canInstall: boolean; canManageSources: boolean;
}): ReactElement {
  const { React, Antd, Icons } = getSharedRuntime();
  const h = React.createElement;
  const label = tr('用户菜单', 'User menu');
  const identity = h('div', { className: 'chrome-avatar-identity' }, h(GuestPortrait, { size: 36 }),
    h('div', null, h('strong', null, tr('本机访客', 'Local guest')), h('small', null, tr('模组源凭据独立管理', 'Mod source credentials are managed separately'))));

  return h(Antd.Dropdown, {
    trigger: ['click'], placement: 'bottomRight', open, onOpenChange: setOpen, autoFocus: true,
    menu: {
      items: [{ type: 'group', key: 'local-identity', label: identity, children: [
        { key: 'sources', label: tr('模组源凭据', 'Mod source credentials'), icon: h(Icons.KeyOutlined), disabled: !canManageSources },
        { key: 'install', label: tr('安装与打包', 'Install & package'), icon: h(Icons.DeploymentUnitOutlined), disabled: !canInstall },
        { key: 'setup', label: tr('使用引导与旧版导入', 'Setup and legacy import'), icon: h(Icons.RocketOutlined) },
      ] }],
      onClick: ({ key }) => {
        setOpen(false);
        if (key === 'sources') navigateUi('proxy');
        if (key === 'install') navigateUi('install');
        if (key === 'setup') window.dispatchEvent(new Event('mintcat-open-setup'));
      },
    },
  }, h(Antd.Button, {
    type: 'text', className: 'chrome-avatar-button', icon: h(GuestPortrait, { size: 32 }),
    title: label, 'aria-label': label, 'aria-haspopup': 'menu', 'aria-expanded': open,
  }));
}
