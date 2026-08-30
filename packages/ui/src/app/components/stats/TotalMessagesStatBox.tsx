import React from 'react';
import { StatBox } from './index';
import type { StatValue } from './types';

export const TotalMessagesStatBox = ({ value = null }: { value?: StatValue }): React.JSX.Element => (
    <StatBox title="Total Messages" text={value} color="teal" />
);
