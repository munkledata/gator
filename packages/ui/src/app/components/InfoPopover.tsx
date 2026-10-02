import React from 'react';
import { ActionIcon, Box, Popover, Text, type ActionIconProps } from '@mantine/core';
import { AiOutlineInfoCircle, type IconBaseProps } from './UiIcon';

interface InfoPopoverProps {
    label: string;
    children: React.ReactNode;
    title?: string;
    color?: ActionIconProps['color'];
    size?: ActionIconProps['size'];
    iconSize?: IconBaseProps['size'];
    iconFocusable?: IconBaseProps['focusable'];
    bare?: boolean;
    richContent?: boolean;
}

/** Shared presentation only; each popover retains Mantine's own focus and open/close behavior. */
export const InfoPopover = ({
    label,
    children,
    title = 'Information',
    color,
    size,
    iconSize,
    iconFocusable,
    bare = false,
    richContent = false
}: InfoPopoverProps): React.JSX.Element => {
    const content = richContent ? children : <Text>{children}</Text>;
    return (
        <Popover withArrow>
            <Popover.Target>
                <ActionIcon
                    type='button'
                    variant='subtle'
                    ml={8}
                    color={color}
                    size={size}
                    aria-label={label}
                >
                    <AiOutlineInfoCircle size={iconSize} aria-hidden={true} focusable={iconFocusable} />
                </ActionIcon>
            </Popover.Target>
            <Popover.Dropdown>
                <Text fw={600} mb='xs'>{title}</Text>
                {bare ? content : <Box>{content}</Box>}
            </Popover.Dropdown>
        </Popover>
    );
};
