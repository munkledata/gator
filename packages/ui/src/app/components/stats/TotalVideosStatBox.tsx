import React from 'react';
import { StatBox } from './index';
import type { StatValue } from './types';

export const TotalVideosStatBox = ({ value = null }: { value?: StatValue }): React.JSX.Element => (
    <StatBox title="Total Videos" text={value} color="green" />
);
