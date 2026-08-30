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

export const copyToClipboard = async (data: string): Promise<void> => {
    try {
        await navigator.clipboard.writeText(data);
    } catch {
        showErrorToast({
            description: 'Failed to copy to clipboard.'
        });
        return;
    }
    showSuccessToast({
        description: 'Copied to clipboard!'
    });
};

export const webhookEventValueToLabel = (value: string) => {
    const output = webhookEventOptions.filter(e => e.value === value).map(e => e.label);
    return output && output.length > 0 ? output[0] : 'Unknown';
};
