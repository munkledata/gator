import React from 'react';
import { StatBox } from './index';
import type { StatValue } from './types';

export const BestFriendStatBox = ({ value = null }: { value?: StatValue }): React.JSX.Element => (
    <StatBox title="Best Friend" text={value} color="grape" />
);
