import { notifications } from '@mantine/notifications';

export type ToastId = string;

export type ToastStatus = 'info' | 'warning' | 'success' | 'error';

export type ToastParams = {
    id?: ToastId,
    title?: string,
    description: string,
    status?: ToastStatus,
    duration?: number,
    isClosable?: boolean
    onCloseComplete?: () => void
};

const STATUS_COLOR: Record<ToastStatus, string> = {
    info: 'blue',
    warning: 'yellow',
    success: 'green',
    error: 'red'
};

let nextToastId = 0;

export const showSuccessToast = ({
    id, title = 'Success', description, status = 'success', duration, isClosable, onCloseComplete
}: ToastParams): void => {
    showToast({ id, title, description, status, duration, isClosable, onCloseComplete });
};

export const showErrorToast = ({
    id, title = 'Error', description, status = 'error', duration, isClosable, onCloseComplete
}: ToastParams): void => {
    showToast({ id, title, description, status, duration, isClosable, onCloseComplete });
};

export const showToast = ({
    id = 'global',
    title,
    description,
    status = 'info',
    duration = 3000,
    isClosable = true,
    onCloseComplete
}: ToastParams): void => {
    notifications.show({
        id: `${id}-${String(nextToastId++)}`,
        title,
        message: description,
        color: STATUS_COLOR[status],
        autoClose: duration,
        withCloseButton: isClosable,
        closeButtonProps: { 'aria-label': 'Dismiss notification' },
        styles: {
            description: { color: 'var(--mantine-color-dark-1)' }
        },
        onClose: onCloseComplete
    });
};
