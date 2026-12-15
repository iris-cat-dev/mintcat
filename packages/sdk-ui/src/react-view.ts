import type { ReactNode } from 'react';
import type { ThemeConfig } from 'antd';
import enUS from 'antd/locale/en_US';
import zhCN from 'antd/locale/zh_CN';
import type { Disposable } from './index';
import { getSharedRuntime } from './index';
import { nightCityConfig } from './night-city';
import { getUiLanguage, tr } from './language';
import { presentUiError } from './error-presentation';
import { UiErrorDetails } from './error-notice';

export type UiThemeName = 'Dark' | 'Pink' | 'Blue' | 'NightCity';
export type UiNavigationIcon = 'home' | 'search' | 'settings' | 'robot' | 'cloud' | 'install' | 'proxy' | 'local' | 'downloads' | 'storage' | 'diagnostics';
export interface UiSelection { gameId: string; gameName: string; profileId?: string }
const themes: readonly UiThemeName[] = ['Dark', 'Pink', 'Blue', 'NightCity'];

export function isDarkUiTheme(name: UiThemeName): boolean {
  return name === 'Dark' || name === 'NightCity';
}

export function getUiTheme(): UiThemeName {
  const current = document.documentElement.dataset.uiTheme;
  if (themes.includes(current as UiThemeName)) return current as UiThemeName;
  try { const name = localStorage.getItem('theme'); if (themes.includes(name as UiThemeName)) return name as UiThemeName; } catch { /* UI preferences are optional, not business authority. */ }
  return 'Pink';
}
export function setUiTheme(name: UiThemeName): void {
  if (!themes.includes(name)) throw new Error('Unknown UI theme');
  try { localStorage.setItem('theme', name); } catch { /* Theme remains usable without persistence. */ }
  const root = document.documentElement;
  root.dataset.themeSwitching = 'true';
  root.dataset.uiTheme = name;
  const dark = isDarkUiTheme(name);
  root.style.colorScheme = dark ? 'dark' : 'light';
  root.classList.toggle('dark-theme', dark);
  document.body.classList.toggle('dark-theme', dark);
  document.querySelector('#theme-style')?.remove();
  window.dispatchEvent(new CustomEvent('mintcat-ui-theme', { detail: name }));
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => { delete root.dataset.themeSwitching; });
  } else {
    delete root.dataset.themeSwitching;
  }
}
export function getUiThemeConfig(name: UiThemeName): ThemeConfig {
  const { Antd } = getSharedRuntime();
  if (name === 'NightCity') return { ...nightCityConfig, algorithm: Antd.theme.darkAlgorithm };
  const dark = name === 'Dark';
  const accent = { Dark: '#ffb76e', Pink: '#b82d63', Blue: '#346883' }[name];
  const text = { Dark: '#f2f2f4', Pink: '#2c2630', Blue: '#24333e' }[name];
  const muted = { Dark: '#a5a9b9', Pink: '#716673', Blue: '#516573' }[name];
  const surface = { Dark: '#272a32', Pink: '#fff', Blue: '#fbfcfd' }[name];
  const accentSoft = `${accent}22`;
  const accentHover = `${accent}12`;
  return {
    cssVar: { key: `mintcat-${name}` },
    ...(dark ? { algorithm: Antd.theme.darkAlgorithm } : {}),
    token: {
      colorPrimary: accent,
      colorInfo: dark ? '#92bfff' : '#376d90',
      colorSuccess: dark ? '#6bd5ac' : '#187454',
      colorWarning: dark ? '#ffd097' : '#946207',
      colorError: dark ? '#ff969d' : '#b73142',
      colorWarningBg: dark ? '#3b3025' : '#fff8e9',
      colorWarningBorder: dark ? '#735734' : '#f2dcaf',
      colorErrorBg: dark ? '#41282f' : '#fff3f4',
      colorErrorBorder: dark ? '#74404b' : '#f2cbd1',
      colorInfoBg: dark ? '#222f42' : '#f0f7fc',
      colorInfoBorder: dark ? '#3f5978' : '#cce1f0',
      colorSuccessBg: dark ? '#203830' : '#eff9f4',
      colorSuccessBorder: dark ? '#3e6b58' : '#c4e7d7',
      colorText: text,
      colorTextSecondary: muted,
      colorTextTertiary: muted,
      colorBgContainer: surface,
      colorBgElevated: surface,
      colorBgLayout: 'transparent',
      colorBorder: `${text}38`,
      colorBorderSecondary: `${text}24`,
      borderRadius: 6,
      borderRadiusSM: 4,
      borderRadiusLG: 9,
      controlHeight: 36,
      controlHeightSM: 28,
      fontSize: 13,
      fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif',
    },
    components: {
      Layout: { bodyBg: 'transparent', footerBg: 'transparent', headerBg: 'transparent', siderBg: 'transparent' },
      Menu: {
        itemBg: 'transparent',
        itemColor: muted,
        itemHoverBg: accentHover,
        itemHoverColor: text,
        itemSelectedBg: accentSoft,
        itemSelectedColor: accent,
        itemBorderRadius: 6,
      },
      Table: {
        colorBgContainer: 'transparent',
        headerBg: `${text}09`,
        headerColor: muted,
        headerSplitColor: 'transparent',
        rowHoverBg: accentHover,
        rowSelectedBg: accentSoft,
        rowSelectedHoverBg: `${accent}30`,
        cellPaddingBlock: 8,
        cellPaddingInline: 12,
      },
      Card: {
        colorBgContainer: surface,
        headerBg: 'transparent',
        paddingLG: 16,
      },
      Collapse: {
        headerBg: `${text}08`,
        contentBg: 'transparent',
      },
      Button: {
        defaultBg: surface,
        defaultBorderColor: `${text}38`,
        defaultShadow: 'none',
        primaryShadow: 'none',
        primaryColor: dark ? '#241d17' : '#fff',
        fontWeight: 500,
      },
      Select: {
        selectorBg: surface,
        optionSelectedBg: accentSoft,
      },
      Input: {
        colorBgContainer: surface,
        activeShadow: `0 0 0 2px ${accent}24`,
      },
      Modal: {
        contentBg: surface,
        headerBg: 'transparent',
      },
      Drawer: {
        colorBgElevated: surface,
      },
      Switch: { handleBg: '#fff' },
    },
  };
}
export function mountReactView(root: HTMLElement, node: ReactNode): Disposable {
  const { React, ReactDOMClient, flushSync, Antd } = getSharedRuntime();
  const renderer = ReactDOMClient.createRoot(root);
  let closed = false, failure: Error | undefined;
  class ViewBoundary extends React.Component<{ children?: ReactNode }, { error?: Error }> {
    state: { error?: Error } = {};
    static getDerivedStateFromError(cause: unknown): { error: Error } { return { error: cause instanceof Error ? cause : new Error(String(cause)) }; }
    componentDidCatch(cause: Error): void {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      failure = error;
      queueMicrotask(() => { if (!closed) window.dispatchEvent(new CustomEvent('mintcat-ui-render-error', { detail: { root, error } })); });
    }
    render(): ReactNode {
      if (!this.state.error) return this.props.children;
      const failure = presentUiError(this.state.error);
      return React.createElement(
        Antd.Result,
        {
          status: 'error',
          title: tr('页面加载失败', 'Page failed to load'),
          subTitle: tr('请重新加载页面。若仍无法显示，请复制技术详情反馈。', 'Reload the page. If it still cannot be displayed, copy technical details for support.'),
          extra: React.createElement(Antd.Button, { onClick: () => window.location.reload() }, tr('重新加载页面', 'Reload page')),
        },
        React.createElement(UiErrorDetails, { error: failure }),
      );
    }
  }
  const render = (): void => {
    if (!closed) renderer.render(React.createElement(Antd.ConfigProvider, {
      theme: getUiThemeConfig(getUiTheme()), locale: getUiLanguage() === 'en-US' ? enUS : zhCN,
      button: { autoInsertSpace: false },
    }, React.createElement(Antd.App, { className: 'mintcat-ui-view' }, React.createElement(ViewBoundary, null, node))));
  };
  // Distinct palette keys prevent another root's cached light variables from
  // overriding a dark portal. Commit before observers see the new DOM theme.
  const themeChanged = (): void => { flushSync(render); };
  const dispose = (): void => { if (closed) return; closed = true; window.removeEventListener('mintcat-ui-theme', themeChanged); renderer.unmount(); };
  window.addEventListener('mintcat-ui-theme', themeChanged);
  try {
    // Report initial render failures synchronously to the page owner.
    flushSync(render);
    if (failure) throw failure;
  } catch (error) { dispose(); throw error; }
  return { dispose };
}
let lastSelection: UiSelection | undefined;

export function getLastUiSelection(): UiSelection | undefined {
  return lastSelection ? { ...lastSelection } : undefined;
}
export function subscribeUiSelection(listener: (selection: UiSelection) => void): () => void {
  const handler = (event: Event): void => {
    const detail = (event as CustomEvent<UiSelection>).detail;
    if (detail) listener({ ...detail });
  };
  window.addEventListener('mintcat-ui-selection', handler);
  return () => window.removeEventListener('mintcat-ui-selection', handler);
}
export function publishUiSelection(selection: UiSelection): void {
  lastSelection = { ...selection };
  window.dispatchEvent(new CustomEvent<UiSelection>('mintcat-ui-selection', { detail: selection }));
}
export function navigateUi(icon: UiNavigationIcon, volume?: string): void {
  window.dispatchEvent(new CustomEvent('mintcat-ui-navigate', { detail: { icon, volume } }));
}
export function getSearchShortcutLabel(): string {
  const platform = document.documentElement.dataset.windowPlatform ?? navigator.platform;
  return /^mac/i.test(platform) ? '⌘K' : 'Ctrl+K';
}
