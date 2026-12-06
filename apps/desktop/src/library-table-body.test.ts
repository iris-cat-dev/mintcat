// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import './ui-runtime';
import { getSharedRuntime, mountReactView } from '@mintcat/sdk-ui';
import type { Disposable } from '@mintcat/sdk-ui';
import { LibraryTableBody } from '../../../modules/library/ui/library-table-body';

const { React, flushSync } = getSharedRuntime();
let view: Disposable | undefined;
afterEach(() => {
  view?.dispose();
  view = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('reveals and focuses a distant mod while retaining its logical row number', () => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('library-mod-scroll') ? 430 : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.tagName === 'TBODY') return new DOMRect(0, -(this.closest('.library-mod-scroll')?.scrollTop ?? 0), 0, 0);
    return new DOMRect(0, 0, 780, 430);
  });
  const rows = Array.from({ length: 180 }, (_, i) => ({ key: `mod:${i + 1}`, kind: 'mod' as const, id: `${i + 1}` }));
  const bodyRef = React.createRef<HTMLTableSectionElement>();
  const revealModRef = React.createRef<(id: string) => void>();
  const root = document.createElement('section');
  document.body.append(root);
  const h = React.createElement;
  view = mountReactView(root, h('div', { className: 'library-mod-scroll' }, h('table', null,
    h(LibraryTableBody<(typeof rows)[number]>, { rows, columnCount: 1, bodyRef, revealModRef,
      renderRow: (row, rowIndex) => h('tr', { key: row.key, tabIndex: 0, 'data-mod-id': row.id, 'aria-rowindex': rowIndex },
        h('td', null, `Mod ${row.id}`)) }))));
  expect(root.querySelector('[data-mod-id="1"]')?.textContent).toBe('Mod 1');
  expect(root.querySelector('[data-mod-id="170"]')).toBeNull();

  flushSync(() => revealModRef.current!('170'));

  expect(document.activeElement?.textContent).toBe('Mod 170');
  expect(document.activeElement?.getAttribute('aria-rowindex')).toBe('171');
  expect(root.querySelector('[data-mod-id="1"]')).toBeNull();
});
