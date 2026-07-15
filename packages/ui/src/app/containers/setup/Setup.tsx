import React from 'react';
import {
    Box,
    Flex,
    Text
} from '@mantine/core';
import { WalkthroughLayout } from '../../layouts/walkthrough/WalkthroughLayout';
import logo from '../../../images/logo/icon-64.png';


export const Setup = (): JSX.Element => {
    return (
        <Box h="100%">
            <NavBar />
            <Box p="2">
                <WalkthroughLayout />
            </Box>
        </Box>
    );
};

const NavBar = (): JSX.Element => {
    return (
        <Flex
            h="20"
            align="center"
            justify="space-between"
            p={16}
            pl={24}
            style={{
                borderBottom: '1px solid var(--mantine-color-dark-4)'
            }}
        >
            {/* Logo/title only — the external-link icons were dropped here to match the
                main screen, whose top bar shed them and was later removed entirely. */}
            <Flex align="center" justify="flex-start">
                <img src={logo} className="logo" alt="logo" height={48} />
                <Text fz="1xl" ml={8}>Gator</Text>
            </Flex>
        </Flex>
    );
};
