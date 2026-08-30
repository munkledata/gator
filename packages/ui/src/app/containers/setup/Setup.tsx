import React from 'react';
import {
    Box,
    Flex,
    Text
} from '@mantine/core';
import { WalkthroughLayout } from '../../layouts/walkthrough/WalkthroughLayout';
import logo from '../../../images/logo/icon-64.png';
import '../navigation/styles.css';


export const Setup = (): React.JSX.Element => {
    const focusMainContent = (event: React.MouseEvent<HTMLAnchorElement>): void => {
        event.preventDefault();
        document.getElementById('setup-main-content')?.focus();
    };

    return (
        <Box mih="100vh">
            <a className="skip-link" href="#setup-main-content" onClick={focusMainContent}>
                Skip to setup content
            </a>
            <NavBar />
            <Box
                component="main"
                id="setup-main-content"
                tabIndex={-1}
                aria-label="Setup content"
                p="md"
            >
                <WalkthroughLayout />
            </Box>
        </Box>
    );
};

const NavBar = (): React.JSX.Element => {
    return (
        <Flex
            component="header"
            h={64}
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
                <img src={logo} className="logo" alt="" height={48} />
                <Text fz="xl" fw={700} ml={8}>Gator</Text>
            </Flex>
        </Flex>
    );
};
