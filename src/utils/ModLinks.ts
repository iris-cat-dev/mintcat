export function splitModLinks(text: string): string[] {
    return [...new Set(text.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
}

/** Only recognize mod pages supported by the DRG importer, never arbitrary clipboard text. */
export function parseModLink(link: string): {source: 'modio' | 'modcat'; id: string} | undefined {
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
}
