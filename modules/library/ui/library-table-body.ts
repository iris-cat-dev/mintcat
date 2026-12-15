import type { ReactElement, RefObject } from 'react';
import { getSharedRuntime } from '@mintcat/sdk-ui';
import type { ModListDensity } from './library-model';

interface LibraryRowLayout {
  key: string;
  kind: 'mod' | 'group' | 'source' | 'divider';
}

interface LibraryTableBodyProps<Row extends LibraryRowLayout> {
  rows: readonly Row[];
  columnCount: number;
  density?: ModListDensity;
  bodyRef: RefObject<HTMLTableSectionElement | null>;
  revealModRef: RefObject<((id: string) => void) | null>;
  newModId?: string;
  renderRow(row: Row, rowIndex: number): ReactElement;
}

const WINDOW_THRESHOLD = 64;
const OVERSCAN = 5;
const WINDOW_STEP = 4;
const INITIAL_WINDOW = 32;
// Defaults mirror the table CSS before the scroll container has been measured.
const DEFAULT_HEIGHTS = { mod: 56, group: 38, source: 38, divider: 36 };
const DENSITY_HEIGHTS: Record<ModListDensity, typeof DEFAULT_HEIGHTS> = {
  compact: { mod: 38, group: 30, source: 30, divider: 28 },
  detailed: { mod: 66, group: 38, source: 38, divider: 34 },
};
function rowAt(offsets: readonly number[], pixel: number): number {
  let low = 0, high = offsets.length - 1;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (offsets[middle + 1] <= pixel) low = middle + 1;
    else high = middle;
  }
  return low;
}

function visibleTableBounds(body: HTMLTableSectionElement, scroll: HTMLElement) {
  const bounds = scroll.getBoundingClientRect();
  const top = Math.max(bounds.top, body.parentElement?.querySelector('th')?.getBoundingClientRect().bottom ?? bounds.top);
  return { top, bottom: bounds.top + scroll.clientHeight };
}

export function LibraryTableBody<Row extends LibraryRowLayout>({
  rows, columnCount, density, bodyRef, revealModRef, newModId, renderRow,
}: LibraryTableBodyProps<Row>): ReactElement {
  const { React } = getSharedRuntime();
  const h = React.createElement;
  const virtual = rows.length > WINDOW_THRESHOLD;
  const fallbackHeights = density ? DENSITY_HEIGHTS[density] : DEFAULT_HEIGHTS;
  const [heights, setHeights] = React.useState(fallbackHeights);
  const offsets = React.useMemo(() => {
    const result = new Array<number>(rows.length + 1);
    result[0] = 0;
    for (let i = 0; i < rows.length; i++) result[i + 1] = result[i] + heights[rows[i].kind];
    return result;
  }, [rows, heights]);
  const [range, setRange] = React.useState({ start: 0, end: INITIAL_WINDOW });
  const requestedRange = React.useRef(range);
  const refreshRange = React.useRef<() => void>(() => {});
  const pendingFocus = React.useRef<string | undefined>(undefined);

  React.useLayoutEffect(() => {
    refreshRange.current = () => {
      const body = bodyRef.current, scroll = body?.closest<HTMLElement>('.library-mod-scroll');
      if (!virtual || !body || !scroll || !scroll.clientHeight) return;
      const bodyTop = body.getBoundingClientRect().top;
      const { top, bottom } = visibleTableBounds(body, scroll);
      const first = rowAt(offsets, top - bodyTop), last = rowAt(offsets, bottom - bodyTop);
      const start = Math.floor(Math.max(0, first - OVERSCAN) / WINDOW_STEP) * WINDOW_STEP;
      const end = Math.min(rows.length, Math.ceil((last + OVERSCAN + 1) / WINDOW_STEP) * WINDOW_STEP);
      if (requestedRange.current.start !== start || requestedRange.current.end !== end) {
        requestedRange.current = { start, end };
        setRange(requestedRange.current);
      }
    };
    refreshRange.current();
  }, [bodyRef, offsets, rows.length, virtual]);

  React.useLayoutEffect(() => {
    const body = bodyRef.current, scroll = body?.closest<HTMLElement>('.library-mod-scroll');
    if (!virtual || !body || !scroll) return;
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; refreshRange.current(); });
    };
    const resize = () => {
      const style = getComputedStyle(scroll);
      const mod = parseFloat(style.getPropertyValue('--library-mod-row-height')) || fallbackHeights.mod;
      const group = parseFloat(style.getPropertyValue('--library-group-row-height')) || fallbackHeights.group;
      const divider = parseFloat(style.getPropertyValue('--library-divider-row-height')) || fallbackHeights.divider;
      setHeights(current => current.mod === mod && current.group === group && current.divider === divider
        ? current : { mod, group, source: group, divider });
      schedule();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(scroll);
    for (const chrome of scroll.querySelectorAll('.library-scroll-tools, thead')) observer.observe(chrome);
    scroll.addEventListener('scroll', schedule, { passive: true });
    resize();
    return () => {
      scroll.removeEventListener('scroll', schedule);
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [bodyRef, virtual, density]);

  const reveal = (id: string, focus: boolean) => {
    const body = bodyRef.current, scroll = body?.closest<HTMLElement>('.library-mod-scroll');
    const index = rows.findIndex(row => row.key === `mod:${id}`);
    if (!body || !scroll || index < 0) return;
    const mounted = Array.from(body.querySelectorAll<HTMLTableRowElement>('tr[data-mod-id]')).find(row => row.dataset.modId === id);
    const bodyTop = body.getBoundingClientRect().top;
    const rect = mounted?.getBoundingClientRect();
    const top = rect?.top ?? bodyTop + offsets[index];
    const bottom = rect?.bottom ?? bodyTop + offsets[index + 1];
    const view = visibleTableBounds(body, scroll);
    if (top < view.top) scroll.scrollTop += top - view.top;
    else if (bottom > view.bottom) scroll.scrollTop += bottom - view.bottom;
    if (focus) {
      if (mounted) mounted.focus({ preventScroll: true });
      else pendingFocus.current = id;
    }
    refreshRange.current();
  };
  React.useImperativeHandle(revealModRef, () => id => reveal(id, true));
  React.useLayoutEffect(() => {
    if (newModId) reveal(newModId, false);
  }, [newModId]);
  React.useLayoutEffect(() => {
    const id = pendingFocus.current;
    if (id === undefined) return;
    const row = Array.from(bodyRef.current?.querySelectorAll<HTMLTableRowElement>('tr[data-mod-id]') ?? [])
      .find(element => element.dataset.modId === id);
    if (row) {
      pendingFocus.current = undefined;
      row.focus({ preventScroll: true });
    } else if (!rows.some(row => row.key === `mod:${id}`)) pendingFocus.current = undefined;
  });

  const start = virtual ? Math.min(range.start, Math.max(0, rows.length - INITIAL_WINDOW)) : 0;
  const end = virtual ? Math.min(rows.length, Math.max(range.end, start + 1)) : rows.length;
  const spacer = (key: string, height: number) => h('tr', { key, 'aria-hidden': true, className: 'library-row-spacer' },
    h('td', { colSpan: columnCount, style: { height } }));
  const children = [];
  if (start > 0) children.push(spacer('above', offsets[start]));
  for (let i = start; i < end; i++) children.push(renderRow(rows[i], i + 2));
  if (end < rows.length) children.push(spacer('below', offsets[rows.length] - offsets[end]));
  return h('tbody', { ref: bodyRef }, ...children);
}
