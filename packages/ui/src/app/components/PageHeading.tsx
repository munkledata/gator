import React from 'react';
import { Title, type TitleProps } from '@mantine/core';

type HeadingProps = Omit<TitleProps, 'aria-level' | 'component' | 'order' | 'role'>;

export const PageTitle = ({ children, size = 'h2', ...props }: HeadingProps): React.JSX.Element => (
    <Title {...props} component="h1" order={1} size={size} role={undefined} aria-level={undefined}>
        {children}
    </Title>
);

export const SectionTitle = ({ children, size = 'h3', ...props }: HeadingProps): React.JSX.Element => (
    <Title {...props} component="h2" order={2} size={size} role={undefined} aria-level={undefined}>
        {children}
    </Title>
);
