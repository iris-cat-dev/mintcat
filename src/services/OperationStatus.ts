import {emitEvent} from '@/events';

/** Native and secondary-window messages share this channel. A missing listener
 * must never turn a committed operation into a failure. */
export function operationStatus(message: string, level: 'info' | 'success' | 'warning' | 'error' = 'info') {
    return emitEvent('status-bar-log', {message, level}).catch(console.error);
}
