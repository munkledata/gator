import React, { type ReactNode } from 'react';
import { Box } from '@mantine/core';

interface TableScrollRegionProps {
    label: string;
    children: ReactNode;
}

/** Keeps wide tables inside a named, keyboard-scrollable region on narrow viewports. */
export const TableScrollRegion = ({ label, children }: TableScrollRegionProps): React.JSX.Element => (
    <Box
        role='region'
        aria-label={label}
        tabIndex={0}
        w='100%'
        style={{ overflowX: 'auto', overscrollBehaviorX: 'contain' }}
    >
        {children}
    </Box>
);
