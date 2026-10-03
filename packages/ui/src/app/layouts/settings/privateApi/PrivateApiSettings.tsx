import React from 'react';
import {
    Divider,
    Stack,
    Box
} from '@mantine/core';
import { PrivateApiField } from '../../../components/fields/PrivateApiField';
import { SectionTitle } from '../../../components/PageHeading';
import { MessagesHelperStatus } from '../../../components/MessagesHelperStatus';


export const PrivateApiSettings = (): React.JSX.Element => {
    return (
        <section>
            <Stack p={20}>
                <MessagesHelperStatus />
                <Divider orientation='horizontal' />
                <SectionTitle>Legacy Private API</SectionTitle>
                <Divider orientation='horizontal' />
                <Box style={{ flex: 1 }} />
                <PrivateApiField />
            </Stack>
        </section>
    );
};
