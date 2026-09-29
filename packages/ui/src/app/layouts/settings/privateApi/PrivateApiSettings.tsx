import React from 'react';
import {
    Divider,
    Stack,
    Box
} from '@mantine/core';
import { PrivateApiField } from '../../../components/fields/PrivateApiField';
import { SectionTitle } from '../../../components/PageHeading';


export const PrivateApiSettings = (): React.JSX.Element => {
    return (
        <section>
            <Stack p={20}>
                <SectionTitle>Legacy Private API</SectionTitle>
                <Divider orientation='horizontal' />
                <Box style={{ flex: 1 }} />
                <PrivateApiField />
            </Stack>
        </section>
    );
};
