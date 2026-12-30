import {getCurrentWebview} from '@tauri-apps/api/webview';
import {t} from 'i18next';
import type {ProfileTreeMove} from '@/models/profile/types';
import type {TreeViewProps} from './TreeView';
import type {MoveSelection} from './ModListStore';

const rowAt = (element: Element | null) => element?.closest<HTMLElement>('[role=treeitem][data-node-key]');

/** WebView2 的原生文件拖放和浏览器 HTML5 拖放互斥。内部排序只使用指针，不传文件路径。 */
export function bindTreeDrag(root: HTMLElement, props: () => TreeViewProps) {
    const listeners = new AbortController();
    const {signal} = listeners;
    const hit = (x: number, y: number) => {
        const element = document.elementFromPoint(x, y);
        return root.contains(element) ? element : null;
    };

    let hasFiles = false;
    const registration = getCurrentWebview().onDragDropEvent(({payload}) => {
        if (signal.aborted) return;
        if (payload.type === 'leave') {
            hasFiles = false;
            delete root.dataset.fileDrop;
            return;
        }
        if (payload.type !== 'over') hasFiles = payload.paths.length > 0;
        if (!hasFiles) {
            delete root.dataset.fileDrop;
            return;
        }
        // Wry 的 WKWebView 和 GTK 传逻辑坐标，WebView2 传设备像素。
        const scale = /Win/i.test(navigator.platform) ? window.devicePixelRatio : 1;
        const element = hit(payload.position.x / scale, payload.position.y / scale);
        const folder = element && props().list.importFolder(rowAt(element)?.dataset.nodeKey);
        if (payload.type === 'drop') {
            hasFiles = false;
            delete root.dataset.fileDrop;
            if (element) props().onDropFiles(payload.paths, folder?.id);
        } else if (folder) {
            const caption = t('modImport.dropInGroup', {group: folder.name});
            if (root.dataset.fileDrop !== caption) root.dataset.fileDrop = caption;
        } else {
            delete root.dataset.fileDrop;
        }
    }).catch(error => console.error('[TreeView] File drop registration failed', error));

    let start: PointerEvent | undefined;
    let source: string | undefined;
    let dragTree: TreeViewProps['treeData'];
    let selection: MoveSelection | undefined;
    let marked: HTMLElement | undefined;
    let frame: number | undefined;
    let suppressClick = false;
    const clearMarker = () => {
        if (marked) delete marked.dataset.dropPosition;
        marked = undefined;
    };
    const cancel = () => {
        if (frame != null) cancelAnimationFrame(frame);
        frame = undefined;
        clearMarker();
        if (start && root.hasPointerCapture(start.pointerId)) root.releasePointerCapture(start.pointerId);
        delete root.dataset.dragging;
        start = undefined;
        source = undefined;
        dragTree = undefined;
        selection = undefined;
    };
    const resolve = (x: number, y: number): ProfileTreeMove | undefined => {
        const row = rowAt(hit(x, y));
        const target = row?.dataset.nodeKey;
        if (!source || !row || !target || target === source) return;
        const {list, treeData} = props();
        if (treeData !== dragTree) return;
        const isFolder = target.startsWith('folder-');
        const destination = isFolder ? list.folders.get(target) : list.entries.get(Number(target.slice(4)))?.item;
        if (!destination) return;
        if (selection) {
            // 多选与搜索只能改变归属。落在某一行时用它的父分组，不推算完整列表中的插入位置。
            const folderId = isFolder ? destination.id : destination.parentFolderId ?? null;
            if (folderId === undefined || folderId === selection.commonFolderId) return;
            marked = row;
            row.dataset.dropPosition = 'inside';
            return {profileModIds: selection.profileModIds, folderId};
        }
        const rect = row.getBoundingClientRect();
        const ratio = (y - rect.top) / rect.height;
        const position = isFolder && ratio >= 0.25 && ratio <= 0.75
            ? 'inside' : ratio < 0.5 ? 'before' : 'after';
        if (source.startsWith('folder-')) {
            let parent = destination.parentFolderId;
            while (parent) {
                const key = `folder-${parent}`;
                if (key === source) return;
                parent = list.folders.get(key)?.parentFolderId;
            }
        }
        marked = row;
        row.dataset.dropPosition = position;
        return {source, target, position};
    };
    // 虚拟滚动会卸载起点和复用落点。只保留源键，每次滚动及松开时重新命中。
    const preview = (x: number, y: number) => {
        clearMarker();
        resolve(x, y);
        const holder = root.querySelector<HTMLElement>('.ant-tree-list-holder');
        if (!holder) return;
        const {top, bottom, left, right} = holder.getBoundingClientRect();
        if (x < left || x > right || y < top || y > bottom) return;
        const step = y < top + 28 ? -12 : y > bottom - 28 ? 12 : 0;
        if (!step) return;
        const before = holder.scrollTop;
        holder.scrollTop += step;
        if (holder.scrollTop !== before) frame = requestAnimationFrame(() => preview(x, y));
    };
    root.addEventListener('dragstart', event => event.preventDefault(), {signal});
    root.addEventListener('pointerdown', event => {
        if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
        cancel();
        suppressClick = false;
        if (event.target.closest('button, input, label, .ant-tree-switcher, .ant-tree-checkbox, .ant-select, [role=checkbox], [role=switch]')) return;
        source = rowAt(event.target)?.dataset.nodeKey;
        if (!source || (props().filtering && source.startsWith('folder-'))) return;
        dragTree = props().treeData;
        start = event;
    }, {signal, capture: true});
    window.addEventListener('pointermove', event => {
        if (!start || event.pointerId !== start.pointerId) return;
        if (!(event.buttons & 1)) return cancel();
        if (!root.dataset.dragging) {
            if (Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < 6) return;
            const {list, treeData, filtering, checkedKeys} = props();
            if (treeData !== dragTree || !source) return cancel();
            if (filtering || (checkedKeys.length > 1 && checkedKeys.includes(source))) {
                selection = list.moveSelection(checkedKeys, source);
            }
            root.setPointerCapture(event.pointerId);
            root.dataset.dragging = source;
        }
        if (frame != null) cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => preview(event.clientX, event.clientY));
    }, {signal});
    window.addEventListener('pointerup', event => {
        if (!start || event.pointerId !== start.pointerId) return;
        suppressClick = !!root.dataset.dragging;
        clearMarker();
        const move = suppressClick && resolve(event.clientX, event.clientY);
        cancel();
        if (move) props().onMoveNode(move);
    }, {signal});
    root.addEventListener('click', event => {
        if (!suppressClick || !event.detail) return;
        suppressClick = false;
        event.preventDefault();
        event.stopPropagation();
    }, {signal, capture: true});
    window.addEventListener('pointercancel', event => {
        if (event.pointerId === start?.pointerId) cancel();
    }, {signal});
    window.addEventListener('keydown', event => {
        if (event.key === 'Escape') cancel();
    }, {signal});
    window.addEventListener('blur', cancel, {signal});
    return () => {
        listeners.abort();
        cancel();
        void registration.then(unlisten => { if (unlisten) unlisten(); });
    };
}
