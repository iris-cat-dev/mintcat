import type { ReactNode } from 'react';
import { getSharedRuntime } from './index';
import { tr } from './language';
import { navigateUi } from './react-view';
import { createErrorDetails, type UiErrorPresentation } from './error-presentation';

interface Props { error: UiErrorPresentation }

export function UiErrorAction({ error, onNavigate }: {
  error: Pick<UiErrorPresentation, 'action' | 'actionLabel' | 'gameDirectoryHref' | 'volume'>;
  onNavigate?: () => void;
}) {
  const { React, Antd } = getSharedRuntime();
  const { action, actionLabel, gameDirectoryHref, volume } = error;
  if (gameDirectoryHref) return React.createElement(Antd.Button, { type: 'link', size: 'small', href: gameDirectoryHref, onClick: onNavigate },
    tr('重新选择目录', 'Choose another folder'));
  if (!action || !actionLabel) return null;
  return React.createElement(Antd.Button, {
    type: 'link', size: 'small', onClick: () => { onNavigate?.(); navigateUi(action, volume); },
  }, actionLabel);
}

export function UiErrorDetails({ error, children }: Props & { children?: ReactNode }) {
  const { React, createPortal } = getSharedRuntime();
  const text = error.diagnostics.join('\n');
  const details = React.useMemo(() => createErrorDetails(text), [text]);
  // Task views can refresh while the user is reading or copying the details.
  const mount = React.useCallback((host: HTMLDivElement | null) => {
    if (host) host.replaceChildren(details);
  }, [details]);
  return text || children ? React.createElement('div', { ref: mount, className: 'mc-error-technical' },
    children ? createPortal(children, details) : null) : null;
}

interface NoticeProps extends Props {
  actions?: ReactNode;
  hideAction?: boolean;
  onClose?: () => void;
  className?: string;
}

export function UiErrorNotice({ error, actions, hideAction, onClose, className }: NoticeProps) {
  const { React, Antd } = getSharedRuntime();
  const h = React.createElement;
  const navigate = !hideAction && (error.action || error.gameDirectoryHref);
  return h(Antd.Alert, {
    type: error.kind === 'approval-required' ? 'warning' : 'error', showIcon: true,
    className: `mc-error-notice ${className ?? ''}`, title: error.title,
    closable: !!onClose, onClose,
    description: h(React.Fragment, null,
      h('div', { className: 'mc-error-description' }, error.description),
      error.impact && h('div', { className: 'mc-error-impact' }, error.impact),
      (navigate || actions) && h('div', { className: 'mc-error-remedies' },
        actions, navigate && h(UiErrorAction, { error })),
      h(UiErrorDetails, { error })),
  });
}
