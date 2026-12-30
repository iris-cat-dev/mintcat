import {NexusModsApi, type NexusModsParsedUrl} from '@/apis/nexusmods';

export function splitModLinks(text: string): string[] {
    return [...new Set(text.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
}

type ModLink = {source: 'modio' | 'modcat'; id: string} | {source: 'nexusmods'; target: NexusModsParsedUrl};

/** Clipboard input accepts public mod pages only. nxm: credentials belong to the protocol handler. */
export function parseModLink(link: string): ModLink | undefined {
    if (link.length > 4096 || !/^https:\/\//i.test(link) || /[\s\\]/.test(link)) return;
    let url: URL;
    try {
        url = new URL(link);
    } catch {
        return;
    }
    if (url.username || url.password) return;

    if (url.host === 'mod.io' || url.host === 'www.mod.io') {
        const match = /^\/g\/drg\/m\/([a-zA-Z0-9_-]+)\/?$/.exec(url.pathname);
        if (match) return {source: 'modio', id: match[1]};
    }
    if (url.host === 'modcat.top' || url.host === 'www.modcat.top') {
        const match = /^#\/modDetail\?(.+)$/.exec(url.hash);
        if (url.pathname !== '/' || !match) return;
        const id = new URLSearchParams(match[1]).get('ModId');
        if (id && /^[a-zA-Z0-9-]+$/.test(id)) return {source: 'modcat', id};
    }
    const target = NexusModsApi.parseModLinks(link);
    if (target && !url.searchParams.has('key') && !url.searchParams.has('expires')) {
        return {source: 'nexusmods', target};
    }
}
