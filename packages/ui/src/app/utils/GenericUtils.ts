import { webhookEventOptions } from '../constants';
import { showErrorToast, showSuccessToast } from './ToastUtils';

export const readFile = async (file: Blob): Promise<string> => {
    return await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();

        reader.onabort = () => {
            reject(new Error('File reading was aborted'));
        };
        reader.onerror = () => {
            reject(new Error(`File reading failed: ${reader?.error?.message}`));
        };

        reader.onload = () => {
            const result = reader.result;
            if (typeof result !== 'string') {
                reject(new Error('File reading failed'));
                return;
            }
            resolve(result);
        };

        reader.readAsText(file);
    });
};

export const getRandomInt = (max: number, min = 0): number => {
    return Math.floor(Math.random() * (max - min)) + min;
};

export const buildQrData = (password: string, address: string): string => {
    return JSON.stringify([password, address ?? '']);
};

export const CLIPBOARD_WRITE_TIMEOUT_MS = 4_000;
const CLIPBOARD_WRITE_TIMEOUT = Symbol('clipboard-write-timeout');

export const copyToClipboard = async (data: string): Promise<void> => {
    let observedWrite: Promise<'succeeded' | 'failed'>;
    try {
        // Start the browser operation synchronously so the click's transient user activation is retained,
        // then observe both outcomes even if the visible wait ends first.
        observedWrite = navigator.clipboard.writeText(data).then(
            () => 'succeeded',
            () => 'failed'
        );
    } catch {
        showErrorToast({
            description: 'Failed to copy to clipboard.'
        });
        return;
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof CLIPBOARD_WRITE_TIMEOUT>(resolve => {
        timeoutId = setTimeout(() => resolve(CLIPBOARD_WRITE_TIMEOUT), CLIPBOARD_WRITE_TIMEOUT_MS);
    });
    let outcome: Awaited<typeof observedWrite> | typeof CLIPBOARD_WRITE_TIMEOUT;
    try {
        outcome = await Promise.race([observedWrite, timeout]);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }

    if (outcome === CLIPBOARD_WRITE_TIMEOUT) {
        showErrorToast({
            description: 'The browser did not confirm the clipboard copy.'
        });
        return;
    }
    if (outcome === 'failed') {
        showErrorToast({
            description: 'Failed to copy to clipboard.'
        });
        return;
    }
    showSuccessToast({
        description: 'Copied to clipboard!'
    });
};

/**
 * The menu label for a saved webhook event. The menu offers every event that reaches a webhook,
 * so any other saved value is shown by name, marked as never sent to webhooks.
 */
export const webhookEventValueToLabel = (value: string): string =>
    webhookEventOptions.find(option => option.value === value)?.label ?? `${value} (never sent to webhooks)`;
