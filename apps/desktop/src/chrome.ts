import { getSharedRuntime, getUiTheme, mountReactView, navigateUi, setUiTheme, tr } from '@mintcat/sdk-ui';
import { PageHelp } from './page-help';
import type { Disposable, UiNavigationIcon, UiSelection } from '@mintcat/sdk-ui';
import type { ReactElement } from 'react';
import type { AgentIndicatorStatus } from '../../../modules/feature-agent/ui';
import release from '../../../package.json';
import { NotificationsButton } from './chrome-notifications';
import { AvatarButton } from './chrome-avatar';
import { THEME_OPTIONS } from './settings-overview';

const { version, channel, 'sub-version': subVersion } = release;
const desktopVersion = channel === 'stable' ? version : `${version}-${channel}.${subVersion}`;

export interface ChromeContributions { icons: UiNavigationIcon[]; games: Array<{ gameId: string; displayName: string }> }
interface ActivePageDetail {
  route: string;
  title: string;
  placement: 'sidebar' | 'titlebar' | 'settings' | 'onboarding';
}

export function BrandEmblem({ size, className = 'brand-icon-shell' }: { size: number; className?: string }): ReactElement {
  const h = getSharedRuntime().React.createElement;
  return h('span', { className, 'aria-hidden': true }, h('img', { width: size, height: size, alt: '', src: new URL('./assets/icon.ico', import.meta.url).href }));
}

export function mountChrome(header: HTMLElement, footer: HTMLElement, brandRoot: HTMLElement, openRescue: () => void, native: boolean, getDataDir?: () => string | undefined): Disposable {
  const { React, Antd, Icons } = getSharedRuntime();
  const h = React.createElement;
  const shell = header.closest('.app');
  function useConnection(): boolean | undefined {
    const [connected, setConnected] = React.useState<boolean>();
    React.useEffect(() => {
      const update = (event: Event): void => setConnected((event as CustomEvent<boolean>).detail);
      window.addEventListener('mintcat-connection', update);
      return () => window.removeEventListener('mintcat-connection', update);
    }, []);
    return connected;
  }
  function Brand(): ReactElement {
    const [collapsed, setCollapsed] = React.useState(() => {
      try { return window.localStorage.getItem('mintcat.sidebar.collapsed') === 'true'; }
      catch { return false; }
    });
    const label = collapsed ? tr('展开侧栏', 'Expand sidebar') : tr('收起侧栏', 'Collapse sidebar');
    return h('div', { className: 'sidebar-brand', 'data-tauri-drag-region': true },
      h('div', { className: 'brand-lockup' },
        h(BrandEmblem, { size: 36 }),
        h('div', { className: 'brand-meta' },
          h('h1', { title: 'v' + desktopVersion }, 'MintCat'))),
      h('button', {
        type: 'button', className: 'sidebar-toggle',
        'aria-label': label, title: label,
        'aria-expanded': !collapsed, 'aria-controls': 'mc-sidebar-navigation',
        onClick: () => {
          setCollapsed(!collapsed);
          try { window.localStorage.setItem('mintcat.sidebar.collapsed', String(!collapsed)); }
          catch { /* The rail still toggles when preferences cannot be saved. */ }
        },
      }, h('svg', { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinejoin: 'round', strokeLinecap: 'round', 'aria-hidden': true },
        h('rect', { x: 2.5, y: 4.5, width: 19, height: 15, rx: 3 }),
        h('path', { d: 'M9 5v14' }),
        h('path', { d: collapsed ? 'm14 9.5 2.5 2.5-2.5 2.5' : 'm16.5 9.5-2.5 2.5 2.5 2.5' }))));
  }
  function TitleBar(): ReactElement {
    const [contributions, updateContributions] = React.useState<ChromeContributions>({ icons: [], games: [] });
    const [selection, updateSelection] = React.useState<UiSelection>();
    const [activePage, updateActivePage] = React.useState<ActivePageDetail>();
    const [agent, updateAgent] = React.useState<AgentIndicatorStatus>({ open: false, waiting: false, unread: false });
    const connected = useConnection();
    const [panel, setPanel] = React.useState<'help' | 'theme' | 'inbox' | 'account'>();
    const helpTrigger = React.useRef<HTMLButtonElement>(null);
    const dismiss = (): void => setPanel(undefined);
    const toggle = (name: NonNullable<typeof panel>) => (open: boolean): void => {
      setPanel(active => open ? name : active === name ? undefined : active);
    };
    React.useEffect(() => {
      const onKeyboard = (event: KeyboardEvent): void => {
        if (event.key === 'Escape' && panel) {
          event.preventDefault(); event.stopPropagation();
          header.querySelector<HTMLButtonElement>('.chrome-utilities button[aria-expanded="true"]')?.focus();
          dismiss();
        } else if (event.key === 'F1') {
          event.preventDefault();
          if (document.querySelector('.ant-modal-wrap:not([style*="display: none"]), .ant-drawer-open')) return;
          helpTrigger.current?.focus();
          toggle('help')(panel !== 'help');
        }
      };
      window.addEventListener('keydown', onKeyboard, true);
      window.addEventListener('mintcat-open-rescue', dismiss);
      return () => {
        window.removeEventListener('keydown', onKeyboard, true);
        window.removeEventListener('mintcat-open-rescue', dismiss);
      };
    }, [panel]);
    React.useEffect(() => {
      const changed = (event: Event): void => updateContributions((event as CustomEvent<ChromeContributions>).detail);
      const selected = (event: Event): void => updateSelection((event as CustomEvent<UiSelection>).detail);
      const paged = (event: Event): void => {
        const detail = (event as CustomEvent<ActivePageDetail>).detail;
        dismiss();
        if (detail.placement === 'onboarding') shell?.setAttribute('data-onboarding', 'true');
        else shell?.removeAttribute('data-onboarding');
        updateActivePage(detail);
      };
      const agentChanged = (event: Event): void => updateAgent((event as CustomEvent<AgentIndicatorStatus>).detail);
      window.addEventListener('mintcat-agent-indicator', agentChanged);
      window.addEventListener('mintcat-ui-contributions', changed);
      window.addEventListener('mintcat-ui-selection', selected);
      window.addEventListener('mintcat-ui-active-page', paged);
      const onGlobalSearchKey = (event: KeyboardEvent): void => {
        if (event.defaultPrevented || document.querySelector('.ant-modal-wrap:not([style*="display: none"]), .ant-drawer-open')) return;
        if (shell?.getAttribute('data-onboarding') === 'true' || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return;
        const pageSearch = document.querySelector<HTMLInputElement>('.library-search input, .mintcat-search-box input:not(:disabled)');
        if (pageSearch) {
          event.preventDefault();
          pageSearch.focus();
          pageSearch.select();
          return;
        }
        event.preventDefault();
        navigateUi('search');
      };
      window.addEventListener('keydown', onGlobalSearchKey);
      return () => {
        window.removeEventListener('mintcat-ui-contributions', changed);
        window.removeEventListener('mintcat-ui-selection', selected);
        window.removeEventListener('mintcat-ui-active-page', paged);
        window.removeEventListener('mintcat-agent-indicator', agentChanged);
        window.removeEventListener('keydown', onGlobalSearchKey);
      };
    }, []);
    const available = (icon: UiNavigationIcon): boolean => contributions.icons.includes(icon);
    const isOnboarding = activePage?.placement === 'onboarding';
    const helpLabel = tr('帮助文档', 'Help');
    const theme = getUiTheme();
    const agentLabel = `${tr('Agent 助手', 'Agent assistant')}${agent.waiting ? tr('，等待回复', ', waiting for a reply') : ''}${agent.unread ? tr('，有未读回复', ', unread reply') : ''}`;
    return h('div', { className: 'title-bar' },
      h('div', { className: 'window-drag-strip', 'data-tauri-drag-region': true }),
      h('div', { className: 'toolbar-region' }, h('div', { id: 'mc-page-toolbar', className: 'page-toolbar' }),
        isOnboarding
          ? h('div', { className: 'chrome-fallback-toolbar chrome-onboarding-toolbar' },
            h(BrandEmblem, { size: 23 }),
            h('span', { className: 'chrome-context-root' }, activePage.title),
            h('span', { className: 'chrome-context-spacer', 'data-tauri-drag-region': true }))
          : h('span', { className: 'chrome-context-spacer', 'data-tauri-drag-region': true })),
      h('div', { id: 'mc-page-actions', className: 'page-actions' }),
      h('div', { className: 'chrome-utilities', role: 'group', 'aria-label': isOnboarding ? tr('引导工具', 'Setup tools') : tr('工作台工具', 'Workbench tools') },
        !isOnboarding && h(Antd.Button, { type: 'text', className: `chrome-agent-btn${agent.unread ? ' chrome-agent-btn--unread' : ''}`, 'aria-label': agentLabel, title: agentLabel,
          'aria-expanded': agent.open, 'aria-controls': agent.open ? 'mintcat-agent-drawer' : undefined,
          'aria-busy': agent.waiting, disabled: !available('robot'), onClick: () => { dismiss(); navigateUi('robot'); },
          icon: h('svg', { className: 'chrome-agent-glyph', width: 21, height: 21, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', 'aria-hidden': true },
            h('path', { d: 'M12 6V3m-1.5 0h3M2.5 12v3m19-3v3' }),
            h('rect', { x: 5, y: 6.5, width: 14, height: 13, rx: 3.5 }),
            h('path', { d: 'M10.5 16h3' }),
            h('circle', { className: 'agent-eye', cx: 9, cy: 11.5, r: 1.55 }),
            h('circle', { className: 'agent-eye agent-eye-right', cx: 15, cy: 11.5, r: 1.55 })) }, tr('助手', 'Assistant')),
        h(Antd.Popover, { trigger: 'click', placement: 'bottomRight', arrow: false, destroyOnHidden: true,
          open: panel === 'help', onOpenChange: toggle('help'), title: activePage?.title || helpLabel,
          content: h(PageHelp, { route: activePage?.route ?? '', selection, connected: connected === true, close: dismiss }),
        }, h(Antd.Button, { ref: helpTrigger, type: 'text', 'aria-label': helpLabel, title: helpLabel + ' (F1)',
          'aria-keyshortcuts': 'F1', 'aria-expanded': panel === 'help', icon: h(Icons.QuestionCircleOutlined) })),
        h('span', { className: 'chrome-separator' }),
        h(Antd.Popover, { trigger: 'click', placement: 'bottomRight', open: panel === 'theme', onOpenChange: toggle('theme'), arrow: false,
          title: tr('界面主题', 'Theme'), content: h('div', { className: 'chrome-skin-options' }, ...THEME_OPTIONS.map(option =>
            h('button', { key: option.id, type: 'button', 'aria-pressed': theme === option.id,
              style: { backgroundColor: option.windowBg, color: option.text, borderColor: theme === option.id ? option.accent : undefined },
              onClick: () => {
                dismiss();
                if (theme === option.id) return;
                if (document.startViewTransition && window.matchMedia('(prefers-reduced-motion: no-preference)').matches) {
                  document.startViewTransition(() => setUiTheme(option.id));
                } else setUiTheme(option.id);
              } },
            h('span', { className: 'chrome-skin-swatch', style: { backgroundColor: option.accent, color: option.swatchFg } },
              theme === option.id ? h(Icons.CheckOutlined) : null), option.name))) },
          h(Antd.Button, { type: 'text', icon: h(Icons.SkinOutlined), title: tr('主题', 'Theme'), 'aria-label': tr('主题', 'Theme'), 'aria-expanded': panel === 'theme' })),
        isOnboarding
          ? h(Antd.Button, { type: 'text', className: 'chrome-onboarding-skip',
            onClick: () => window.dispatchEvent(new Event('mintcat-finish-setup')) }, tr('跳过引导', 'Skip setup'))
          : h(React.Fragment, null,
            h(Antd.Button, { type: 'text', title: tr('云端快照同步', 'Cloud snapshot sync'), 'aria-label': tr('云端快照同步', 'Cloud snapshot sync'), icon: h(Icons.CloudSyncOutlined), disabled: !available('cloud'),
              onClick: () => { dismiss(); window.dispatchEvent(new Event('mintcat-open-cloud-sync')); } }),
            h(NotificationsButton, { open: panel === 'inbox', setOpen: toggle('inbox') })),
        h(AvatarButton, {
          open: panel === 'account', setOpen: toggle('account'), hideTrigger: isOnboarding,
          canInstall: available('install'), canManageSources: available('proxy'), getDataDir: native ? getDataDir : undefined,
        })));
  }
  function StatusBar(): ReactElement {
    const connected = useConnection();
    const text = connected ? tr('后台已连接', 'Connected') : !native ? tr('浏览器预览 · 未连接后台', 'Preview · offline')
      : connected === false ? tr('后台已断开', 'Disconnected') : tr('正在连接后台…', 'Connecting…');
    return h('div', { className: 'status-bar' },
      h('div', { className: 'status-left' },
        h('span', { role: 'status', className: 'status-pill', title: text + ' · MintCat v' + desktopVersion },
          h('span', { className: 'status-dot' + (connected ? ' status-dot--connected' : ' status-dot--idle') }), text),
        h('span', { id: 'mc-profile-status' }),
      ),
      h(Antd.Tooltip, { title: tr('后台状态、日志与恢复', 'Background service status, logs, and recovery') },
        h(Antd.Button, { type: 'text', size: 'small', className: 'status-rescue-btn', icon: h(Icons.ToolOutlined), onClick: openRescue, 'aria-label': tr('后台状态、日志与恢复', 'Background service status, logs, and recovery') }, tr('诊断与恢复', 'Diagnostics & recovery'))));
  }
  const title = mountReactView(header, h(TitleBar)); const status = mountReactView(footer, h(StatusBar)); const brand = mountReactView(brandRoot, h(Brand));
  return { dispose() { shell?.removeAttribute('data-onboarding'); title.dispose(); status.dispose(); brand.dispose(); } };
}
