import {taskQueueAPI, TaskStatus, type CreateTaskParams, type TaskData} from 'tauri-plugin-task-queue';

// The queue can finish before addTask's IPC response arrives. Only keep terminal
// events during that short window; unrelated tasks cannot resolve this request.
export async function runTask(params: CreateTaskParams): Promise<TaskData> {
    let id: string | undefined;
    let resolve!: (task: TaskData) => void;
    const result = new Promise<TaskData>(done => { resolve = done; });
    const early = new Map<string, TaskData>();
    const stop = await taskQueueAPI.onTaskUpdated(task => {
        if (task.status === TaskStatus.Pending || task.status === TaskStatus.Processing) return;
        if (id === undefined) early.set(task.id, task);
        else if (task.id === id) resolve(task);
    });
    try {
        id = await taskQueueAPI.addTask(params);
        return early.get(id) ?? await result;
    } finally {
        stop();
    }
}
