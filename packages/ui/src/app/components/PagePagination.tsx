import React from 'react';
import { Button, Group, Text } from '@mantine/core';
import { usePagination } from '@mantine/hooks';

interface PagePaginationProps {
    total: number;
    value: number;
    onChange: (page: number) => void;
    justify?: 'flex-start' | 'center' | 'flex-end';
}

/** Small controlled paginator that keeps the dashboard's native button and ARIA contract. */
export const PagePagination = ({
    total,
    value,
    onChange,
    justify = 'flex-start'
}: PagePaginationProps): React.JSX.Element | null => {
    const pagination = usePagination({ total, page: value, onChange });
    if (total <= 1) return null;

    return (
        <Group component='nav' aria-label='Pagination' gap='xs' justify={justify} pt={2} w='100%'>
            <Button
                type='button'
                variant='default'
                size='compact-sm'
                aria-label='Previous page'
                disabled={value <= 1}
                onClick={pagination.previous}
            >
                <span aria-hidden='true'>‹</span>
            </Button>
            {pagination.range.map((item, index) => item === 'dots' ? (
                <Text
                    key={`dots-${String(pagination.range[index - 1] ?? 'start')}-${String(pagination.range[index + 1] ?? 'end')}`}
                    component='span'
                    aria-hidden='true'
                    px='xs'
                >
                    …
                </Text>
            ) : (
                <Button
                    key={item}
                    type='button'
                    variant={item === value ? 'filled' : 'default'}
                    size='compact-sm'
                    aria-current={item === value ? 'page' : undefined}
                    onClick={() => pagination.setPage(item)}
                >
                    {item}
                </Button>
            ))}
            <Button
                type='button'
                variant='default'
                size='compact-sm'
                aria-label='Next page'
                disabled={value >= total}
                onClick={pagination.next}
            >
                <span aria-hidden='true'>›</span>
            </Button>
        </Group>
    );
};
