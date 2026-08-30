import React from 'react';
import {
    Box,
    Text,
} from '@mantine/core';
import { AutoStartMethodField } from '../../../components/fields/AutoStartMethodField';
import { AutoCaffeinateField } from '../../../components/fields/AutoCaffeinateField';
import { OpenFindMyOnStartupField } from 'app/components/fields/OpenFindMyOnStartupField';
import { PageTitle, SectionTitle } from '../../../components/PageHeading';


export const ConfigurationsWalkthrough = (): React.JSX.Element => {
    return (
        <Box>
            <Box px={20}>
                <PageTitle>Setup Complete!</PageTitle>
                <Text fz='md' mt={20}>
                    Congratulations, you have completed the Gator Server setup! Here are some useful features that
                    you may want to check out to customize your Gator experience!
                </Text>
                <SectionTitle mt={20}>Features</SectionTitle>
                <Box my={12} />
                <OpenFindMyOnStartupField />
                <Box my={12} />
                <AutoStartMethodField />
                <Box my={12} />
                <AutoCaffeinateField />
            </Box>
        </Box>
    );
};
