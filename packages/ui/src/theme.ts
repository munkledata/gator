import {
    Anchor,
    createTheme,
    Menu,
    Popover,
    Tooltip,
    type CSSVariablesResolver,
    type MantineColorsTuple
} from '@mantine/core';
import './theme.css';

// Gator green — the primary brand color, pulled from the gator in the app icon.
export const GATOR_COLORS: MantineColorsTuple = [
    '#e9faec',
    '#d3f2da',
    '#a7e4b5',
    '#78d68d',
    '#52ca6c',
    '#3ac358',
    '#2bbf4c', // index 6 — primary
    '#1da93d',
    '#0f9632',
    '#008226'
];

// The chat-bubble blue, kept as a secondary accent (e.g. links, stat badges).
const brand: MantineColorsTuple = [
    '#e8f3ff',
    '#d3e4fd',
    '#a6c8fa',
    '#76aaf6',
    '#4f91f3',
    '#3a83f1',
    '#4a96e6',
    '#2a6fd0',
    '#1f63bb',
    '#0a52a6'
];

// Deep navy — the badge background. Overrides Mantine's default dark scale so every
// surface (body, cards, borders) takes on the icon's navy tone instead of neutral gray.
// Index 7 is the body background, 6 is cards/hover, 4 is borders, 0-2 is text.
export const NAVY_COLORS: MantineColorsTuple = [
    '#c9d9ec',
    '#a6bfda',
    '#7f9dc0',
    '#6b8daf',
    '#6081a5',
    '#2f445f',
    '#213650',
    '#15273d',
    '#0e1f31',
    '#081625'
];

export const DARK_SEMANTIC_COLORS = {
    error: '#ff8787',
    secondaryText: NAVY_COLORS[1]
} as const;

// Mantine's default dark error, placeholder, and dimmed tokens do not all meet normal-text
// contrast on Gator's navy card/input surface. Override only those dark semantic roles while
// leaving Mantine's complete default variable set intact.
export const gatorCssVariablesResolver: CSSVariablesResolver = () => ({
    variables: {},
    light: {},
    dark: {
        '--mantine-color-error': DARK_SEMANTIC_COLORS.error,
        '--mantine-color-placeholder': DARK_SEMANTIC_COLORS.secondaryText,
        '--mantine-color-dimmed': DARK_SEMANTIC_COLORS.secondaryText
    }
});

export const theme = createTheme({
    primaryColor: 'gator',
    primaryShade: { light: 6, dark: 6 },
    autoContrast: true,
    // Black and white have equal contrast at approximately this relative luminance.
    luminanceThreshold: 0.179,
    colors: { gator: GATOR_COLORS, brand, dark: NAVY_COLORS },
    components: {
        Anchor: Anchor.extend({
            defaultProps: {
                underline: 'always'
            }
        }),
        Menu: Menu.extend({
            classNames: {
                item: 'gator-menu-item'
            }
        }),
        Popover: Popover.extend({
            defaultProps: {
                trapFocus: true,
                returnFocus: true
            }
        }),
        Tooltip: Tooltip.extend({
            defaultProps: {
                events: { hover: true, focus: true, touch: true }
            }
        })
    }
});

export const LOG_LEVEL_COLORS = {
    error: DARK_SEMANTIC_COLORS.error,
    warning: '#ffa94d',
    debug: NAVY_COLORS[1]
} as const;
