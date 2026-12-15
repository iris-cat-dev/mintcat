import { isTauri } from '@tauri-apps/api/core';
import { getSharedRuntime, getUiLanguage, presentUiError, saveUiLanguage, tr, UiErrorNotice, type UiErrorPresentation, type UiLanguage } from '@mintcat/sdk-ui';
import { getClipboardMonitorEnabled, setClipboardMonitorEnabled } from './clipboard-monitor';
import { getWindowGlassEnabled, setWindowGlassEnabled } from './window-surface';
import { getAnimeBackdropEnabled, setAnimeBackdropEnabled } from './anime-backdrop';

function usePreferenceFailure() {
  const { React } = getSharedRuntime();
  const [error, setError] = React.useState<UiErrorPresentation>();
  const save = (operation: string, apply: () => void) => {
    try { apply(); setError(undefined); return true; }
    catch (cause) {
      const failure = presentUiError(cause, 'host', { operation });
      setError({ ...failure, title: tr(`未能保存「${operation}」`, `Could not save “${operation}”`),
        description: tr('无法写入本机偏好。请检查应用数据目录的权限和可用空间，再保存一次。', 'Check write access and free space for the app data folder, then save again.'),
        action: 'storage', actionLabel: tr('查看存储空间', 'Open Storage') });
      return false;
    }
  };
  return { save, problem: error && React.createElement(UiErrorNotice, { error, onClose: () => setError(undefined) }) };
}

export function LanguagePreference() {
  const { React, Antd } = getSharedRuntime();
  const h = React.createElement;
  const current = getUiLanguage();
  const [language, setLanguage] = React.useState(current);
  const { save, problem } = usePreferenceFailure();
  const label = tr('界面语言', 'Interface language');
  return h('div', { className: 'settings-flat-row' },
    h('div', { className: 'settings-flat-row-info' },
      h('div', { className: 'settings-flat-row-title' }, label),
      h('div', { className: 'settings-flat-row-desc' }, tr('应用后重新加载当前页面，并记住所选语言。', 'Apply to reload this page in the selected language. Your choice is saved.')), problem),
    h(Antd.Space, { wrap: true },
      h(Antd.Select<UiLanguage>, {
        'aria-label': label, value: language, onChange: setLanguage,
        options: [{ value: 'zh-CN', label: '简体中文' }, { value: 'en-US', label: 'English' }],
      }),
      h(Antd.Button, { disabled: language === current, onClick: () => {
        if (save(label, () => saveUiLanguage(language))) window.location.reload();
      } }, tr('应用语言', 'Apply language'))));
}

export function WindowGlassPreference() {
  const { React, Antd } = getSharedRuntime();
  const h = React.createElement;
  const [enabled, setEnabled] = React.useState(getWindowGlassEnabled);
  const { save, problem } = usePreferenceFailure();
  const label = tr('原生窗口毛玻璃材质', 'Native window blur');
  const descriptionId = React.useId();
  const supported = isTauri() && document.documentElement.dataset.windowPlatform !== 'linux';
  return h('div', { className: 'settings-flat-row' },
    h('div', { className: 'settings-flat-row-info' },
      h('div', { className: 'settings-flat-row-title' }, label),
      h('div', { id: descriptionId, className: 'settings-flat-row-desc' }, supported
        ? tr('开启时跟随系统「减弱透明度」设置。关闭开关或系统不支持毛玻璃时，使用纯色背景。', 'When on, follows the system’s Reduce Transparency setting. Uses a solid background when off or when native blur is unsupported.')
        : tr('原生毛玻璃仅在受支持的桌面环境中可用。', 'Native blur is only available in supported desktop environments.')), problem),
    h(Antd.Switch, { ...{ 'aria-label': label, 'aria-describedby': descriptionId },
      checked: supported && enabled, disabled: !supported, onChange: checked => {
        if (save(label, () => setWindowGlassEnabled(checked))) setEnabled(checked);
      } }));
}

export function AnimeBackdropPreference() {
  const { React, Antd } = getSharedRuntime();
  const h = React.createElement;
  const [enabled, setEnabled] = React.useState(getAnimeBackdropEnabled);
  const { save, problem } = usePreferenceFailure();
  const label = tr('二次元背景', 'Anime background');
  const descriptionId = React.useId();
  return h('div', { className: 'settings-flat-row' },
    h('div', { className: 'settings-flat-row-info' },
      h('div', { className: 'settings-flat-row-title' }, label),
      h('div', { id: descriptionId, className: 'settings-flat-row-desc' },
        tr('开启后在窗口叠加随机二次元背景图（需联网加载）。', 'Overlay a random anime illustration on the window background (requires internet access).')), problem),
    h(Antd.Switch, { ...{ 'aria-label': label, 'aria-describedby': descriptionId },
      checked: enabled, onChange: checked => {
        if (save(label, () => setAnimeBackdropEnabled(checked))) setEnabled(checked);
      } }));
}

export function ClipboardMonitorPreference() {
  const { React, Antd } = getSharedRuntime();
  const h = React.createElement;
  const [enabled, setEnabled] = React.useState(getClipboardMonitorEnabled);
  const { save, problem } = usePreferenceFailure();
  const descriptionId = React.useId();
  if (!isTauri()) return null;
  const label = tr('复制链接时弹出添加窗口', 'Open Add mods on copy');
  return h('div', { className: 'settings-flat-row' },
    h('div', { className: 'settings-flat-row-info' },
      h('div', { className: 'settings-flat-row-title' }, label),
      h('div', { id: descriptionId, className: 'settings-flat-row-desc' },
        tr('复制 mod.io 模组链接时打开添加窗口，确认后才会添加和下载。', 'Open Add mods when you copy mod.io links. Nothing is added or downloaded until you confirm.')), problem),
    h(Antd.Switch, { ...{ 'aria-label': label, 'aria-describedby': descriptionId },
      checked: enabled, onChange: checked => {
        if (save(label, () => setClipboardMonitorEnabled(checked))) setEnabled(checked);
      } }));
}
