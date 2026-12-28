import { t } from 'i18next';
import { discoverTasks, initTaskRegistry, taskQueueAPI, TaskPriority } from 'tauri-plugin-task-queue';

let initialization: Promise<void> | undefined;

export function initializeTaskSystem(): Promise<void> {
    return initialization ??= registerTasks().catch(error => {
        initialization = undefined;
        throw error;
    });
}

async function registerTasks(): Promise<void> {
    // @Task 通过定时器注册；先收集任务，再统一等待处理器绑定，避免启动任务抢跑。
    const modules = import.meta.glob('./**/*Task.ts');
    await discoverTasks(() => modules);
    const registry = await initTaskRegistry();
    // discoverTasks 只记录导入错误。每个 *Task.ts 应注册一个任务。
    if (registry.getTypes().length < Object.keys(modules).length) {
        throw new Error(t('error.taskModuleLoadFailed'));
    }
    await registry.registerAll();

    await taskQueueAPI.onTaskStart((task) => {
        console.log('[TaskSystem] Task started:', task.id, task.type);
    });
}

export async function submitStartupUpdateCheckTask(): Promise<void> {
    await taskQueueAPI.addTask({
        taskType: 'startup_update_check',
        params: {},
        priority: TaskPriority.Low,
    });
}
