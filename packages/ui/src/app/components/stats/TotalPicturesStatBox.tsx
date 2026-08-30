import React from 'react';
import { StatBox } from './index';
import type { StatValue } from './types';

export const TotalPicturesStatBox = ({ value = null }: { value?: StatValue }): React.JSX.Element => (
    <StatBox title="Total Pictures" text={value} color="orange" />
);
