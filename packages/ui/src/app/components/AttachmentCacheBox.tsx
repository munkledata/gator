import React, { useEffect, useRef, useState } from 'react';
import {
    ActionIcon,
    Group,
    List
} from '@mantine/core';
import { useReducedMotion } from '@mantine/hooks';
import { BiRefresh, BiTrash } from 'app/components/UiIcon';
import { clearAttachmentCache, getAttachmentCacheInfo, type AttachmentCacheInfo } from '../utils/IpcUtils';
import { showSuccessToast } from 'app/utils/ToastUtils';
import { CardValue, RuntimeCardFrame } from './RequirementsCard';

const ATTACHMENT_CACHE_INFO_VISIBLE_TIMEOUT_MS = 4_000;

/** Release the visible wait without claiming that the underlying read was cancelled. */
const readAttachmentCacheInfoWithVisibleTimeout = async (): Promise<AttachmentCacheInfo | null> => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const physicalRequest = Promise.resolve().then(() => getAttachmentCacheInfo());
    try {
        return await Promise.race([
            physicalRequest,
            new Promise<never>((_resolve, reject) => {
                timeoutId = setTimeout(() => reject(new Error()), ATTACHMENT_CACHE_INFO_VISIBLE_TIMEOUT_MS);
            })
        ]);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
};

export const AttachmentCacheBox = (): React.JSX.Element => {
    const [refreshing, setRefreshing] = useState(true);
    const [clearing, setClearing] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);
    const [meta, setMeta] = useState((): AttachmentCacheInfo | null => {
        return null;
    });
    const operationInFlight = useRef(false);
    const mountedRef = useRef(false);
    const cardRef = useRef<HTMLDivElement>(null);
    const cardBusy = refreshing || clearing;
    const reducedMotion = useReducedMotion(undefined, { getInitialValueInEffect: false });

    const refreshInfo = async (focusCard = false): Promise<void> => {
        if (operationInFlight.current) return;
        if (focusCard) cardRef.current?.focus();
        operationInFlight.current = true;
        setRefreshing(true);
        setActionError(null);
        try {
            const info = await readAttachmentCacheInfoWithVisibleTimeout();
            if (!mountedRef.current) return;
            setMeta(info);
        } catch {
            if (!mountedRef.current) return;
            setActionError('Unable to load the RCS attachment cache information.');
        } finally {
            operationInFlight.current = false;
            if (mountedRef.current) setRefreshing(false);
        }
    };

    const clearCache = async (): Promise<void> => {
        if (operationInFlight.current) return;
        cardRef.current?.focus();
        operationInFlight.current = true;
        setClearing(true);
        setActionError(null);
        try {
            const result = await clearAttachmentCache();
            setMeta(result.remaining);
            showSuccessToast({ description: `Cleared ${result.removed} cached RCS attachment(s).` });
        } catch {
            setActionError('Unable to clear the RCS attachment cache.');
        } finally {
            operationInFlight.current = false;
            setClearing(false);
        }
    };

    useEffect(() => {
        mountedRef.current = true;
        void refreshInfo();
        return () => {
            mountedRef.current = false;
        };
    }, []);

    return (
        <RuntimeCardFrame
            title='RCS Attachment Cache'
            headingLevel={3}
            maxWidth='300px'
            busy={cardBusy}
            error={actionError}
            focusRef={cardRef}
            dark={true}
            actions={(
                <>
                    <ActionIcon
                        type='button'
                        variant='subtle'
                        aria-label='Refresh attachment cache information'
                        loading={refreshing && !reducedMotion}
                        disabled={cardBusy}
                        onClick={() => void refreshInfo(true)}
                    >
                        <BiRefresh aria-hidden={true} />
                    </ActionIcon>
                    <ActionIcon
                        type='button'
                        variant='subtle'
                        color='red'
                        aria-label='Clear attachment cache'
                        loading={clearing}
                        disabled={cardBusy}
                        onClick={() => void clearCache()}
                    >
                        <BiTrash aria-hidden={true} />
                    </ActionIcon>
                </>
            )}
        >
            <List.Item>
                <Group align='center'>
                    <CardValue label='Attachment Count' value={meta?.count ?? 'N/A'} />
                </Group>
            </List.Item>
            <List.Item>
                <Group align='center'>
                    <CardValue
                        label='Cache Size (MiB)'
                        value={meta?.size == null
                            ? 'N/A'
                            : (meta?.size / 1024 / 1024).toFixed(2)}
                    />
                </Group>
            </List.Item>
        </RuntimeCardFrame>
    );
};
