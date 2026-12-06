import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';

const preferenceKey = 'mintcat.clipboard-monitor';
const preferenceChanged = 'mintcat-clipboard-monitor-changed';
const linksCopied = 'mintcat-mod-links-copied';

export function getClipboardMonitorEnabled(): boolean {
  return localStorage.getItem(preferenceKey) !== 'off';
}

export function setClipboardMonitorEnabled(enabled: boolean): void {
  localStorage.setItem(preferenceKey, enabled ? 'on' : 'off');
  window.dispatchEvent(new Event(preferenceChanged));
}

function modioLinks(text: string): string {
  const links = new Set<string>();
  for (const line of text.split('\n')) {
    const link = line.trim();
    if (!link) continue;
    if (!/^https:\/\//i.test(link) || /\s/.test(link) || link.length > 4096) return '';
    let url: URL;
    try { url = new URL(link); } catch { return ''; }
    if (!['mod.io', 'www.mod.io'].includes(url.host) || url.username || url.password
      || !/^\/g\/[^/]+\/m\/[^/]+\/?$/.test(url.pathname)) return '';
    links.add(link);
  }
  return [...links].join('\n');
}

export function monitorModLinks(openImport: (text: string) => Promise<boolean>): () => void {
  if (!isTauri()) return () => {};
  let stop: (() => void) | undefined;
  const start = (): (() => void) => {
    let active = true;
    let timer: number | undefined;
    let previous: string | undefined;
    let copiedInApp: string | undefined;
    const onCopy = (event: Event): void => {
      copiedInApp = modioLinks((event as CustomEvent<string>).detail);
    };
    const poll = async (): Promise<void> => {
      try {
        // Non-text (including an empty clipboard) is reported as an error by the plugin.
        const text = await invoke<string>('plugin:clipboard-manager|read_text').catch(() => null);
        if (!active) return;
        if (text === null) { previous ??= ''; return; }
        const links = modioLinks(text);
        const shouldOpen = previous !== undefined && links && links !== previous && links !== copiedInApp;
        if (links !== previous) copiedInApp = undefined;
        previous = links;
        if (shouldOpen && await openImport(links) && active) {
          const host = getCurrentWindow();
          if (await host.isMinimized()) await host.unminimize();
          if (active) await host.setFocus();
        }
      } finally {
        if (active) timer = window.setTimeout(tick, 1000);
      }
    };
    const tick = (): void => { void poll().catch(() => { /* The window may be closing. */ }); };
    window.addEventListener(linksCopied, onCopy);
    tick();
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.removeEventListener(linksCopied, onCopy);
    };
  };
  const applyPreference = (): void => {
    if (getClipboardMonitorEnabled()) stop ??= start();
    else { stop?.(); stop = undefined; }
  };
  window.addEventListener(preferenceChanged, applyPreference);
  applyPreference();
  return () => { stop?.(); window.removeEventListener(preferenceChanged, applyPreference); };
}
