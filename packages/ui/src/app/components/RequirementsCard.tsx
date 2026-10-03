import React from 'react';
import {
    ActionIcon,
    Box,
    Group,
    List,
    Popover,
    Text
} from '@mantine/core';
import { AiOutlineInfoCircle, BiRefresh } from 'app/components/UiIcon';

interface RuntimeCardFrameProps {
    title: string;
    headingLevel: 2 | 3;
    maxWidth: string;
    busy: boolean;
    error: string | null;
    actions: React.ReactNode;
    children: React.ReactNode;
    notice?: React.ReactNode;
    dark?: boolean;
    focusRef?: React.Ref<HTMLDivElement>;
}

export const RuntimeCardFrame = ({
    title,
    headingLevel,
    maxWidth,
    busy,
    error,
    actions,
    children,
    notice,
    dark = false,
    focusRef
}: RuntimeCardFrameProps): React.JSX.Element => {
    const headingId = React.useId();
    const headingComponent = headingLevel === 2 ? 'h2' : 'h3';

    return (
        <Box
            ref={focusRef}
            role='region'
            aria-labelledby={headingId}
            aria-busy={busy}
            tabIndex={focusRef ? -1 : undefined}
            style={{
                border: dark
                    ? '1px solid var(--mantine-color-dark-4)'
                    : '1px solid var(--mantine-color-default-border)',
                borderRadius: dark
                    ? 'var(--mantine-radius-lg)'
                    : 'var(--mantine-radius-md)'
            }}
            p={12}
            w='100%'
            maw={maxWidth}
        >
            <Group align='center'>
                <Text component={headingComponent} id={headingId} fz='lg' fw='bold'>{title}</Text>
                {actions}
            </Group>
            {error ? <Text role='alert' c='red' fz='sm' mt={8}>{error}</Text> : null}
            {notice}
            <List mt={8} ml={32}>{children}</List>
        </Box>
    );
};

interface CardValueProps {
    label: string;
    value: React.ReactNode;
    color?: 'green' | 'red';
}

export const CardValue = ({ label, value, color }: CardValueProps): React.JSX.Element => (
    <Text fz='md'><strong>{label}</strong>:&nbsp;
        <Box component='span' c={color}>{value}</Box>
    </Text>
);

interface RequirementsCardItem {
    name: string;
    pass: boolean;
    solution?: string;
}

interface RequirementsCardProps {
    title: string;
    headingLevel: 2 | 3;
    maxWidth: string;
    items: RequirementsCardItem[];
    busy: boolean;
    refreshing: boolean;
    error: string | null;
    refreshLabel: string;
    onRefresh: () => void;
    solutionFallback?: string;
    iconFocusable?: 'false';
    renderAction?: (item: RequirementsCardItem) => React.ReactNode;
    notice?: React.ReactNode;
}

export const RequirementsCard = ({
    title,
    headingLevel,
    maxWidth,
    items,
    busy,
    refreshing,
    error,
    refreshLabel,
    onRefresh,
    solutionFallback,
    iconFocusable,
    renderAction,
    notice
}: RequirementsCardProps): React.JSX.Element => {
    const regionRef = React.useRef<HTMLDivElement | null>(null);
    const refresh = (): void => {
        regionRef.current?.focus({ preventScroll: true });
        onRefresh();
    };

    return <RuntimeCardFrame
        title={title}
        headingLevel={headingLevel}
        maxWidth={maxWidth}
        busy={busy}
        error={error}
        focusRef={regionRef}
        notice={notice}
        actions={(
            <ActionIcon
                type='button'
                variant='subtle'
                aria-label={refreshLabel}
                loading={refreshing}
                onClick={refresh}
            >
                <BiRefresh aria-hidden={true} focusable={iconFocusable} />
            </ActionIcon>
        )}
    >
        {items.map(item => (
            <List.Item key={item.name}>
                <Group align='center'>
                    <CardValue
                        label={item.name}
                        value={item.pass ? 'Pass' : 'Fail'}
                        color={item.pass ? 'green' : 'red'}
                    />
                    {!item.pass ? (
                        <>
                            <Popover withArrow>
                                <Popover.Target>
                                    <ActionIcon
                                        type='button'
                                        ml={8}
                                        variant='subtle'
                                        aria-label={`How to fix ${item.name}`}
                                    >
                                        <AiOutlineInfoCircle aria-hidden={true} focusable={iconFocusable} />
                                    </ActionIcon>
                                </Popover.Target>
                                <Popover.Dropdown>
                                    <Text fw={600} mb='xs'>How to Fix</Text>
                                    <Box>
                                        <Text>{item.solution ?? solutionFallback}</Text>
                                    </Box>
                                </Popover.Dropdown>
                            </Popover>
                            {renderAction?.(item)}
                        </>
                    ) : null}
                </Group>
            </List.Item>
        ))}
    </RuntimeCardFrame>;
};
