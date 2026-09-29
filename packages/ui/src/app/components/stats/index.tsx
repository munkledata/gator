import React, { useCallback, useEffect, useRef } from 'react';
import type { StatsRangeV1, StatsSnapshotV1 } from '@bluebubbles/protocol';
import { AdminContractViolationError } from '@bluebubbles/admin-contract';
import { Badge, Box, Skeleton, Text } from '@mantine/core';
import { ApiError } from 'lib/apiClient';
import { adminContractClient } from 'lib/adminContractClient';
import { formatNumber } from 'app/utils/NumberUtils';
import { useInterval } from 'app/hooks/UseInterval';
import { useAppDispatch, useAppSelector } from '../../hooks';
import {
    failStatsRequest,
    receiveStatsSnapshot,
    startStatsRequest
} from '../../slices/StatsSlice';
import { TotalMessagesStatBox } from './TotalMessagesStatBox';
import { TopGroupStatBox } from './TopGroupStatBox';
import { BestFriendStatBox } from './BestFriendStatBox';
import { TotalPicturesStatBox } from './TotalPicturesStatBox';
import { TotalVideosStatBox } from './TotalVideosStatBox';

const STATS_REFRESH_INTERVAL_MS = 60_000;
const STATS_FALLBACK_ERROR = 'Check Full Disk Access, then try again.';
const STATS_CONTRACT_ERROR = 'The server returned statistics that could not be verified. Try again.';
const pendingSnapshotRequests = new Map<StatsRangeV1, Promise<StatsSnapshotV1>>();

/** Share an in-flight range request so React's development StrictMode cannot double-fetch it. */
function fetchStatsSnapshot(range: StatsRangeV1): Promise<StatsSnapshotV1> {
    const pending = pendingSnapshotRequests.get(range);
    if (pending) return pending;
    const request = adminContractClient.getStatisticsSnapshot(range);
    pendingSnapshotRequests.set(range, request);
    void request.then(
        () => pendingSnapshotRequests.delete(range),
        () => pendingSnapshotRequests.delete(range)
    );
    return request;
}

/**
 * Fetch one typed snapshot when the selected range changes, then refresh it with one shared poll.
 * No card calculates dates or owns its own timer or request lifecycle.
 */
export const StatsSnapshotCards = ({ range }: { range: StatsRangeV1 }): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const state = useAppSelector(current => current.statistics);
    const requestSequence = useRef(0);
    const inFlightRange = useRef<StatsRangeV1 | null>(null);

    const requestSnapshot = useCallback((clearPrevious: boolean): void => {
        // A slow request must not be multiplied by the next interval tick. A different range is
        // allowed immediately; its newer sequence number makes the old response harmless.
        if (inFlightRange.current === range) return;
        const sequence = ++requestSequence.current;
        inFlightRange.current = range;
        if (clearPrevious) dispatch(startStatsRequest(range));

        void fetchStatsSnapshot(range)
            .then(snapshot => {
                if (sequence === requestSequence.current) {
                    dispatch(receiveStatsSnapshot(snapshot));
                }
            })
            .catch(error => {
                if (sequence !== requestSequence.current) return;
                dispatch(
                    failStatsRequest({
                        range,
                        message: error instanceof ApiError
                            ? error.message
                            : error instanceof AdminContractViolationError
                                ? STATS_CONTRACT_ERROR
                                : STATS_FALLBACK_ERROR
                    })
                );
            })
            .finally(() => {
                if (sequence === requestSequence.current) inFlightRange.current = null;
            });
    }, [dispatch, range]);

    useEffect(() => {
        requestSnapshot(true);
        return () => {
            // Ignore any response belonging to the old range or an unmounted dashboard.
            requestSequence.current += 1;
            if (inFlightRange.current === range) inFlightRange.current = null;
        };
    }, [range, requestSnapshot]);

    useInterval(() => requestSnapshot(false), STATS_REFRESH_INTERVAL_MS);

    // Never show values from a previous selection during the range-change render/effect gap.
    const snapshot = state.snapshot?.range === range ? state.snapshot : null;
    const error = state.requestedRange === range ? state.error : null;

    return (
        <>
            {error ? (
                <Box role="alert" style={{ gridColumn: '1 / -1' }}>
                    <Text c="red.4">Could not load iMessage statistics: {error}</Text>
                </Box>
            ) : null}
            <TotalMessagesStatBox value={snapshot?.messageCount ?? null} />
            <TopGroupStatBox value={snapshot?.topGroup ?? null} />
            <BestFriendStatBox value={snapshot?.bestFriend ?? null} />
            <TotalPicturesStatBox value={snapshot?.imageCount ?? null} />
            <TotalVideosStatBox value={snapshot?.videoCount ?? null} />
            <StatBox title="Chats" text={snapshot?.chatCount ?? null} color="blue" />
            <StatBox title="iMessage Numbers" text={snapshot?.handleCount ?? null} color="cyan" />
            <StatBox title="Attachments" text={snapshot?.attachmentCount ?? null} color="indigo" />
            <StatBox title="Locations" text={snapshot?.locationCount ?? null} color="violet" />
        </>
    );
};

export const StatBox = ({
    title,
    text,
    color
}: {
    title: string;
    text: string | number | null;
    color: string;
}): React.JSX.Element => (
    <Box
        p="md"
        style={{
            border: '1px solid var(--mantine-color-default-border)',
            borderRadius: 'var(--mantine-radius-md)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            minHeight: 110
        }}
    >
        <Badge color={color} variant="light" style={{ alignSelf: 'flex-start' }}>
            {title}
        </Badge>
        {text === null ? (
            <Skeleton height={28} mt={4} radius="sm" />
        ) : (
            <Text c="gray.3" fw={600} fz={28} lh={1.1} style={{ wordBreak: 'break-word' }}>
                {typeof text === 'number' ? formatNumber(text) : text}
            </Text>
        )}
    </Box>
);

export {
    TopGroupStatBox,
    TotalMessagesStatBox,
    BestFriendStatBox,
    TotalPicturesStatBox,
    TotalVideosStatBox
};
