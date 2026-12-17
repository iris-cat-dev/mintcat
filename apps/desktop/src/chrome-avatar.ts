import type { ReactElement } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { MintcatRpcError, type SupporterStatusResult } from '@mintcat/sdk-ts';
import { getSharedRuntime, navigateUi, openExternalUrl, tr } from '@mintcat/sdk-ui';
import { callDaemon, confirmSupporterLink } from './daemon';
import './chrome-avatar.css';

const SUPPORTER_PORTAL = 'https://vip.mintcat.work/';

function AccountPortrait({ size, active }: { size: number; active: boolean }): ReactElement {
  const { React, Icons } = getSharedRuntime();
  return React.createElement(active ? Icons.CrownOutlined : Icons.UserOutlined,
    { className: 'mc-account-icon', style: { width: size, height: size, fontSize: size * 0.55 } });
}

function accountLabel(result?: SupporterStatusResult): string {
  switch (result?.status) {
    case 'active': return tr('MintCat 支持者', 'MintCat supporter');
    case 'expired': return tr('支持已过期', 'Support expired');
    case 'non-supporter': return tr('MintCat 已关联 · 非支持者', 'MintCat linked · Not a supporter');
    case 'invalid': return tr('授权已失效，请重新登录', 'Authorization expired. Sign in again.');
    default: return tr('本机访客', 'Local guest');
  }
}

function supporterError(error: unknown): string {
  if (error === 'SUPPORTER_LINK_COPY_MISMATCH' || error === 'SUPPORTER_LINK_CLIPBOARD') {
    return tr('剪贴板内容与本次授权不一致。请回到支持者网站复制这次显示的密钥，再点确认。',
      'The clipboard does not match this authorization. Copy the key shown on the supporter portal for this request and confirm again.');
  }
  if (error === 'SUPPORTER_LINK_EXPIRED') {
    return tr('授权链接已失效。请在支持者网站重新点「关联 MintCat 客户端」。',
      'This authorization link expired. Select “Link to MintCat Client” on the supporter portal again.');
  }
  switch (error instanceof MintcatRpcError ? error.appError.code : undefined) {
    case 'INVALID_ARGUMENT':
    case 'SUPPORTER_INVALID':
      return tr('授权密钥无效。请从支持者网站重新获取并粘贴完整密钥。', 'Invalid access key. Get a new key from the supporter portal and paste it in full.');
    case 'SUPPORTER_STORAGE':
      return tr('无法访问本机系统凭据库或账户记录。请检查系统凭据库后重试。', 'Could not access the system credential store or account record. Check the credential store and try again.');
    case 'SUPPORTER_UNAVAILABLE':
      return tr('暂时无法连接 MintCat 验证服务。请检查网络后重试。', 'MintCat verification is unavailable. Check your connection and try again.');
    case 'RESOURCE_BUSY':
    case 'RECOVERY_REQUIRED':
      return tr('后台正在维护，暂时不能更改登录状态。', 'The background service is in maintenance. Account changes are temporarily unavailable.');
    default:
      return tr('无法读取或更新登录状态。请检查 MintCat 后台连接后重试。', 'Could not read or change sign-in status. Check the MintCat background connection and try again.');
  }
}

export function AvatarButton({ open, setOpen, hideTrigger, canInstall, canManageSources, getDataDir }: {
  open: boolean; setOpen: (value: boolean) => void; canInstall: boolean; canManageSources: boolean;
  hideTrigger: boolean;
  getDataDir?: () => string | undefined;
}): ReactElement {
  const { React, Antd, Icons } = getSharedRuntime();
  const h = React.createElement;
  const label = tr('用户菜单', 'User menu');
  const supporterLabel = tr('MintCat 支持者', 'MintCat supporter');
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [account, setAccount] = React.useState<SupporterStatusResult>();
  const [secret, setSecret] = React.useState('');
  const [linkPending, setLinkPending] = React.useState(false);
  const [busy, setBusy] = React.useState<'sign-in' | 'sign-out' | 'link'>();
  const [checking, setChecking] = React.useState(false);
  const [checkFailed, setCheckFailed] = React.useState(false);
  const [feedback, setFeedback] = React.useState('');
  const [revision, refresh] = React.useReducer((n: number) => n + 1, 0);
  const dataDir = getDataDir?.();
  const observing = open || dialogOpen;

  React.useEffect(() => {
    if (!getDataDir) return;
    let current = true;
    let unlisten: (() => void) | undefined;
    const showLink = (): void => {
      if (!current) return;
      setLinkPending(true);
      setDialogOpen(true);
      setFeedback('');
    };
    void listen('mintcat-supporter-link-ready', showLink).then(stop => {
      if (!current) { stop(); return; }
      unlisten = stop;
      // A link can launch the app before the renderer subscribes.
      return invoke<boolean>('supporter_link_pending').then(pending => { if (pending) showLink(); });
    }).catch(() => { /* The manual flow remains available if native events aren't available. */ });
    return () => { current = false; unlisten?.(); };
  }, [getDataDir]);
  React.useEffect(() => {
    if (!observing || !dataDir) return;
    let current = true;
    setChecking(true);
    setCheckFailed(false);
    setFeedback('');
    void callDaemon(dataDir, 'supporter.status', {}).then(result => {
      if (current) setAccount(result);
    }).catch(error => {
      if (!current) return;
      setAccount(undefined);
      setCheckFailed(true);
      setFeedback(supporterError(error));
    }).finally(() => { if (current) setChecking(false); });
    return () => { current = false; };
  }, [observing, dataDir, revision]);

  const discardLink = (): void => {
    setLinkPending(false);
    if (getDataDir) void invoke('supporter_link_discard').catch(() => {});
  };

  const changeAccount = async (action: NonNullable<typeof busy>): Promise<void> => {
    if (!dataDir || checking || busy || (action === 'sign-in' && !secret.trim())) return;
    setBusy(action);
    setFeedback('');
    try {
      if (action === 'link') {
        setAccount(await confirmSupporterLink(dataDir));
        setLinkPending(false);
      } else {
        const key = crypto.randomUUID();
        setAccount(action === 'sign-in'
          ? await callDaemon(dataDir, 'supporter.signIn', { secret }, key)
          : await callDaemon(dataDir, 'supporter.signOut', {}, key));
        discardLink();
      }
      setSecret('');
      setCheckFailed(false);
    } catch (error) {
      setFeedback(supporterError(error));
      if (action === 'link' && error !== 'SUPPORTER_LINK_COPY_MISMATCH' && error !== 'SUPPORTER_LINK_CLIPBOARD') {
        setLinkPending(await invoke<boolean>('supporter_link_pending').catch(() => false));
      }
    } finally {
      setBusy(undefined);
    }
  };

  const active = account?.status === 'active';
  const identity = h('div', { className: 'chrome-avatar-identity' }, h(AccountPortrait, { size: 36, active }),
    h('strong', { className: active ? 'chrome-avatar-supporter' : undefined },
      active ? tr('支持者', 'Supporter') : accountLabel(account)));
  const date = account?.expiresAt ? new Date(account.expiresAt) : undefined;
  const expiry = date && Number.isFinite(date.getTime()) && (active || account?.status === 'expired')
    ? h('span', null, tr('到期日期：', 'Expiry: '), date.toLocaleDateString())
    : null;

  return h(React.Fragment, null, !hideTrigger && h(Antd.Dropdown, {
    trigger: ['click'], placement: 'bottomRight', open, onOpenChange: setOpen, autoFocus: true,
    menu: {
      items: [{ type: 'group', key: 'local-identity', label: identity, children: [
        { key: 'supporter', label: active ? tr('管理 MintCat 账号', 'Manage MintCat account') : supporterLabel, icon: h(Icons.CrownOutlined) },
        { key: 'sources', label: tr('模组源凭据', 'Mod source credentials'), icon: h(Icons.KeyOutlined), disabled: !canManageSources },
        { key: 'install', label: tr('安装与打包', 'Install & package'), icon: h(Icons.DeploymentUnitOutlined), disabled: !canInstall },
        { key: 'setup', label: tr('使用引导与旧版导入', 'Setup and legacy import'), icon: h(Icons.RocketOutlined) },
      ] }],
      onClick: ({ key }) => {
        setOpen(false);
        if (key === 'supporter') setDialogOpen(true);
        if (key === 'sources') navigateUi('proxy');
        if (key === 'install') navigateUi('install');
        if (key === 'setup') window.dispatchEvent(new Event('mintcat-open-setup'));
      },
    },
  }, h(Antd.Button, {
    type: 'text', className: 'chrome-avatar-button', icon: h(AccountPortrait, { size: 32, active }),
    title: label, 'aria-label': label, 'aria-haspopup': 'menu', 'aria-expanded': open,
  })), h(Antd.Modal, {
    title: supporterLabel,
    open: dialogOpen,
    centered: true,
    footer: null,
    destroyOnHidden: true,
    closable: !busy,
    keyboard: !busy,
    mask: { closable: false },
    onCancel: () => {
      if (busy) return;
      setDialogOpen(false);
      setSecret('');
      if (linkPending) discardLink();
    },
  }, h(Antd.Flex, { vertical: true, gap: 12 },
    h('div', { role: 'status', className: 'chrome-supporter-status' },
      h('strong', null, dataDir
        ? checking ? tr('正在检查登录状态…', 'Checking sign-in status…')
          : checkFailed ? tr('无法确认登录状态', 'Sign-in status unavailable') : accountLabel(account)
        : tr('请在桌面客户端完成登录', 'Sign in from the desktop app')),
      expiry),
    h(Antd.Button, { icon: h(Icons.ExportOutlined), onClick: () => {
      void openExternalUrl(SUPPORTER_PORTAL).catch(() => setFeedback(tr(
        '无法打开浏览器。请在浏览器中访问 vip.mintcat.work。',
        'Could not open the browser. Visit vip.mintcat.work in your browser.')));
    } }, tr('打开支持者网站', 'Open supporter portal')),
    linkPending ? h(Antd.Alert, {
      type: 'info', showIcon: true,
      title: tr('已收到网页授权链接', 'Authorization link received'),
      description: tr('请回到官网复制本次显示的授权密钥，再点「确认并登录」。客户端会核对两处密钥。',
        'Copy the key shown on the official portal for this request, then select “Confirm and sign in”. MintCat checks that the two keys match.'),
    }) : h('div', null, tr(
      '在网站登录后点「关联 MintCat 客户端」，允许浏览器打开 MintCat。也可以直接复制网页上的授权密钥，手动粘贴到下方。',
      'Sign in on the website, select “Link to MintCat Client”, and allow your browser to open MintCat. You can also copy the access key from the website and paste it below.')),
    h(Antd.Input.Password, {
      value: secret,
      'aria-label': tr('MintCat 授权密钥', 'MintCat access key'),
      placeholder: tr('粘贴 MintCat 授权密钥', 'Paste MintCat access key'),
      autoComplete: 'off',
      spellCheck: false,
      visibilityToggle: false,
      disabled: !dataDir || Boolean(busy),
      onChange: (event: { target: { value: string } }) => setSecret(event.target.value),
      onPressEnter: () => { void changeAccount('sign-in'); },
    }),
    feedback && h(Antd.Alert, { type: 'error', title: feedback, showIcon: true }),
    h(Antd.Flex, { gap: 8, wrap: 'wrap' },
      linkPending && h(Antd.Button, {
        type: 'primary', loading: busy === 'link', disabled: !dataDir || checking || Boolean(busy),
        onClick: () => { void changeAccount('link'); },
      }, tr('确认并登录', 'Confirm and sign in')),
      h(Antd.Button, {
        type: linkPending ? 'default' : 'primary', loading: busy === 'sign-in', disabled: !dataDir || checking || Boolean(busy) || !secret.trim(),
        onClick: () => { void changeAccount('sign-in'); },
      }, tr('验证并登录', 'Verify and sign in')),
      (checkFailed || (account && account.status !== 'signed-out')) && h(Antd.Button, {
        loading: busy === 'sign-out', disabled: !dataDir || checking || Boolean(busy),
        onClick: () => { void changeAccount('sign-out'); },
      }, tr('退出本机登录', 'Sign out on this device')),
      checkFailed && h(Antd.Button, { disabled: Boolean(busy), onClick: refresh }, tr('重新检查', 'Check again'))),
    h('small', null, tr('密钥仅保存到系统凭据库，不影响模组源凭据。', 'The key is saved only in the system credential store and does not affect mod source credentials.')))));
}
