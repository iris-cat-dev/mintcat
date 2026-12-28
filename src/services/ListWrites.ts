// 页面卸载不取消已经提交的操作。短写入按提交顺序执行，版本下载不阻塞其他行或配置切换。
let writes = Promise.resolve();
const versions = new Map<Promise<void>, number>();

export function enqueueListWrite(change: () => Promise<void>): Promise<void> {
    const result = writes.then(change);

    // 错误交给提交方处理，失败不能中断后续写入。
    writes = result.catch(() => {});
    return result;
}

export async function runVersionWrite(profileId: number, change: () => Promise<void>): Promise<void> {
    const result = change();
    versions.set(result, profileId);
    try {
        await result;
    } finally {
        versions.delete(result);
    }
}

export function waitForTreeWrites(): Promise<void> {
    return writes;
}

export async function waitForListWrites(profileId?: number): Promise<void> {
    await writes;
    if (!versions.size) return;
    const downloads: Promise<void>[] = [];
    for (const [task, id] of versions) {
        if (profileId === undefined || profileId === id) downloads.push(task);
    }
    await Promise.allSettled(downloads);
}
