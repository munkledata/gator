import React from 'react';
import { StatBox } from './index';
import type { StatValue } from './types';

export const TopGroupStatBox = ({ value = null }: { value?: StatValue }): React.JSX.Element => (
    <StatBox title="Top Group" text={value} color="pink" />
);
