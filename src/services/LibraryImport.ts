import {invoke} from '@tauri-apps/api/core';
import {t} from 'i18next';
import {taskQueueAPI, TaskStatus} from 'tauri-plugin-task-queue';
import {emitVoidEvent} from '@/events';
import {waitForTreeWrites} from './ListWrites';
import {ModUpdateService} from './ModUpdateService';

export interface LibraryPreview {
    profiles: Array<{ game: 'drg' | 'rc'; name: string; enabled: number; total: number }>;
    mods: number;
    existing: number;
    missing: number;
    replace: boolean;
    fingerprint: string;
}

export function previewLibrary(path: string) {
    return invoke<LibraryPreview>('import_library', {path, replace: false});
}

export async function applyLibraryImport(path: string, preview: LibraryPreview) {
    await waitForTreeWrites();
    const tasks = await taskQueueAPI.getAllTasks();
    if (ModUpdateService.hasPendingDownloads() || tasks.some(task => task.type !== 'startup_update_check' &&
        (task.status === TaskStatus.Pending || task.status === TaskStatus.Processing))) {
        throw new Error(t('libraryImport.busy'));
    }
    const result = await invoke<LibraryPreview>('import_library', {
        path, fingerprint: preview.fingerprint, replace: preview.replace,
    });
    await emitVoidEvent('config-imported');
    return result;
}
