import enUS from 'antd/locale/en_US';
import zhCN from 'antd/locale/zh_CN';
import type { ReactElement } from 'react';
import { getSharedRuntime } from './index';
import { getUiLanguage, tr } from './language';
import { getUiTheme, getUiThemeConfig } from './react-view';

export interface ConfirmDialogDetail {
  label: string;
  value: string;
}

export interface ConfirmDialogCheckbox {
  label: string;
  hint?: string;
  defaultChecked?: boolean;
}

export interface ConfirmDialogOptions {
  title: string;
  description: string;
  details?: ConfirmDialogDetail[];
  content?: ReactElement;
  checkbox?: ConfirmDialogCheckbox;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
  signal?: AbortSignal;
}

export interface ConfirmDialogResult {
  confirmed: boolean;
  checked: boolean;
}

export function openConfirmDialog(options: ConfirmDialogOptions): Promise<ConfirmDialogResult> {
  if (options.signal?.aborted) return Promise.resolve({ confirmed: false, checked: false });
  const { React, ReactDOMClient, Antd } = getSharedRuntime();
  const h = React.createElement;
  const host = document.createElement('div');
  host.className = 'mc-confirm-host';
  document.body.append(host);
  const renderer = ReactDOMClient.createRoot(host);

  return new Promise<ConfirmDialogResult>(resolve => {
    let settled = false;
    let disposed = false;

    const cleanup = (): void => {
      if (disposed) return;
      disposed = true;
      options.signal?.removeEventListener('abort', onAbort);
      host.hidden = true;
      queueMicrotask(() => {
        renderer.unmount();
        host.remove();
      });
    };

    const finish = (confirmed: boolean, checked: boolean): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ confirmed, checked });
    };

    const onAbort = (): void => finish(false, false);
    options.signal?.addEventListener('abort', onAbort, { once: true });

    function DialogBody(): ReactElement {
      const [checked, setChecked] = React.useState(options.checkbox?.defaultChecked === true);
      const [themeName, setThemeName] = React.useState(getUiTheme);
      React.useEffect(() => {
        const update = (): void => setThemeName(getUiTheme());
        window.addEventListener('mintcat-ui-theme', update);
        return () => window.removeEventListener('mintcat-ui-theme', update);
      }, []);

      const details = (options.details ?? []).filter(item => item.value.trim().length > 0);
      return h(Antd.ConfigProvider, {
        theme: getUiThemeConfig(themeName),
        locale: getUiLanguage() === 'en-US' ? enUS : zhCN,
        button: { autoInsertSpace: false },
      },
      h(Antd.Modal, {
        open: !settled,
        centered: true,
        width: 440,
        getContainer: host,
        mask: { closable: false },
        keyboard: true,
        rootClassName: 'mc-confirm-dialog',
        title: options.title,
        cancelText: options.cancelText ?? tr('取消', 'Cancel'),
        okText: options.confirmText ?? tr('确认', 'Confirm'),
        okButtonProps: options.danger
          ? { danger: true }
          : { className: 'glass-primary-action' },
        onCancel: () => finish(false, false),
        onOk: () => finish(true, checked),
      },
      h('div', { className: 'mc-confirm-body' },
        h('p', { className: 'mc-confirm-desc' }, options.description),
        details.length ? h('dl', { className: 'mc-confirm-details' },
          ...details.map(item => h('div', { key: item.label, className: 'mc-confirm-detail-row' },
            h('dt', null, item.label),
            h('dd', { title: item.value }, item.value)))) : null,
        options.content,
        options.checkbox ? h('div', { className: 'mc-confirm-checkbox' },
          h(Antd.Checkbox, {
            checked,
            onChange: (event: { target: { checked: boolean } }) => setChecked(event.target.checked),
          }, options.checkbox.label),
          options.checkbox.hint ? h('p', { className: 'mc-confirm-checkbox-hint' }, options.checkbox.hint) : null) : null)));
    }

    renderer.render(h(DialogBody));
  });
}
