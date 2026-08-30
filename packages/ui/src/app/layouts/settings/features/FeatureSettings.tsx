import React from 'react';
import {
    Divider,
    Stack,
    Box
} from '@mantine/core';
import { AutoStartMethodField } from '../../../components/fields/AutoStartMethodField';
import { AutoCaffeinateField } from '../../../components/fields/AutoCaffeinateField';
import { HideDockIconField } from '../../../components/fields/HideDockIconField';
import { StartMinimizedField } from '../../../components/fields/StartMinimizedField';
import { OpenFindMyOnStartupField } from 'app/components/fields/OpenFindMyOnStartupField';
import { FindMyKeysField } from 'app/components/fields/FindMyKeysField';
import { AutoLockMacField } from 'app/components/fields/AutoLockMacField';
import { MessageBackupField } from 'app/components/fields/MessageBackupField';
import { SectionTitle } from '../../../components/PageHeading';


export const FeatureSettings = (): React.JSX.Element => {
    return (
        <section>
            <Stack p={20}>
                <SectionTitle>Features</SectionTitle>
                <Divider orientation='horizontal' />
                <Box style={{ flex: 1 }} />
                <OpenFindMyOnStartupField />
                <Box style={{ flex: 1 }} />
                <FindMyKeysField />
                <Box style={{ flex: 1 }} />
                <AutoCaffeinateField />
                <Box style={{ flex: 1 }} />
                <AutoStartMethodField />
                <Box style={{ flex: 1 }} />
                <StartMinimizedField />
                <Box style={{ flex: 1 }} />
                <AutoLockMacField />
                <Box style={{ flex: 1 }} />
                <HideDockIconField />
                <Box style={{ flex: 1 }} />
                <MessageBackupField />
            </Stack>
        </section>
    );
};
