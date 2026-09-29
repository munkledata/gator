import React from 'react';
import { NativeSelect, Flex, Box } from '@mantine/core';
import { STATS_RANGES, type StatsRangeV1 } from '@bluebubbles/protocol';

export interface TimeframeDropdownFieldProps {
    selectedRange: StatsRangeV1;
    onChange?: (range: StatsRangeV1) => void;
}

const LABELS: Record<StatsRangeV1, string> = {
    'all-time': 'All Time',
    today: 'Today',
    '7-days': 'Last 7 Calendar Days',
    '30-days': 'Last 30 Calendar Days',
    '180-days': 'Last 180 Calendar Days',
    '365-days': 'Last 365 Calendar Days'
};

const isStatsRange = (value: string): value is StatsRangeV1 =>
    STATS_RANGES.some(range => range === value);

export const TimeframeDropdownField = ({
    selectedRange = '30-days',
    onChange
}: TimeframeDropdownFieldProps): React.JSX.Element => (
    <Box w="fit-content">
        <Flex direction="row" justify="flex-start" align="center">
            <NativeSelect
                aria-label="Statistics timeframe"
                maw="20em"
                mr={12}
                value={selectedRange}
                onChange={event => {
                    const value = event.currentTarget.value;
                    if (isStatsRange(value)) onChange?.(value);
                }}
            >
                {STATS_RANGES.map(range => (
                    <option key={range} value={range}>
                        {LABELS[range]}
                    </option>
                ))}
            </NativeSelect>
        </Flex>
    </Box>
);
