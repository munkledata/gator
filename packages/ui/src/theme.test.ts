import { describe, expect, test } from "vitest";
import { DEFAULT_THEME, mergeMantineTheme } from "@mantine/core";

import {
    DARK_SEMANTIC_COLORS,
    GATOR_COLORS,
    LOG_LEVEL_COLORS,
    NAVY_COLORS,
    gatorCssVariablesResolver,
    theme
} from "./theme";

const channel = (value: number): number => {
    const normalized = value / 255;
    return normalized <= 0.04045
        ? normalized / 12.92
        : ((normalized + 0.055) / 1.055) ** 2.4;
};

const luminance = (color: string): number => {
    const match = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(color);
    if (!match) throw new Error(`unsupported test color: ${color}`);
    return (
        0.2126 * channel(Number.parseInt(match[1], 16)) +
        0.7152 * channel(Number.parseInt(match[2], 16)) +
        0.0722 * channel(Number.parseInt(match[3], 16))
    );
};

const contrast = (left: string, right: string): number => {
    const lighter = Math.max(luminance(left), luminance(right));
    const darker = Math.min(luminance(left), luminance(right));
    return (lighter + 0.05) / (darker + 0.05);
};

describe("dark theme contrast", () => {
    test("uses automatic dark text on the bright primary action color", () => {
        expect(theme.autoContrast).toBe(true);
        expect(contrast(GATOR_COLORS[6], "#000000")).toBeGreaterThanOrEqual(4.5);
    });

    test("chooses accessible black text for medium filled colors", () => {
        const mergedTheme = mergeMantineTheme(DEFAULT_THEME, theme);
        const filledRed = mergedTheme.variantColorResolver({
            color: "red",
            variant: "filled",
            theme: mergedTheme
        });

        expect(theme.luminanceThreshold).toBe(0.179);
        expect(filledRed.color).toBe("var(--mantine-color-black)");
        expect(contrast(mergedTheme.colors.red[6], "#000000")).toBeGreaterThanOrEqual(4.5);
    });

    test("keeps prose links persistently distinguishable without relying on color", () => {
        expect(theme.components?.Anchor?.defaultProps?.underline).toBe("always");
    });

    test("keeps highlighted menu text readable on its shared hover background", () => {
        expect(theme.components?.Menu?.classNames).toMatchObject({ item: "gator-menu-item" });
        expect(contrast("#000000", NAVY_COLORS[4])).toBeGreaterThanOrEqual(4.5);
        expect(contrast(NAVY_COLORS[4], NAVY_COLORS[6])).toBeGreaterThanOrEqual(3);
    });

    test("makes every tooltip available to hover, keyboard focus, and touch", () => {
        expect(theme.components?.Tooltip?.defaultProps?.events).toEqual({
            hover: true,
            focus: true,
            touch: true
        });
    });

    test("moves focus into popovers and returns it after dismissal", () => {
        expect(theme.components?.Popover?.defaultProps).toMatchObject({
            trapFocus: true,
            returnFocus: true
        });
    });

    test("keeps borders and every colored log level visible against body and card surfaces", () => {
        const body = NAVY_COLORS[7];
        const card = NAVY_COLORS[6];
        for (const surface of [body, card]) {
            expect(contrast(NAVY_COLORS[4], surface)).toBeGreaterThanOrEqual(3);
            expect(contrast(LOG_LEVEL_COLORS.debug, surface)).toBeGreaterThanOrEqual(4.5);
            expect(contrast(LOG_LEVEL_COLORS.warning, surface)).toBeGreaterThanOrEqual(4.5);
            expect(contrast(LOG_LEVEL_COLORS.error, surface)).toBeGreaterThanOrEqual(4.5);
        }
    });

    test("keeps secondary text readable against body and card surfaces", () => {
        for (const surface of [NAVY_COLORS[7], NAVY_COLORS[6]]) {
            expect(contrast(NAVY_COLORS[1], surface)).toBeGreaterThanOrEqual(4.5);
        }
    });

    test("overrides dark error, placeholder, and dimmed roles with readable semantic colors", () => {
        const variables = gatorCssVariablesResolver(mergeMantineTheme(DEFAULT_THEME, theme));

        expect(variables.variables).toEqual({});
        expect(variables.light).toEqual({});
        expect(variables.dark).toMatchObject({
            "--mantine-color-error": DARK_SEMANTIC_COLORS.error,
            "--mantine-color-placeholder": DARK_SEMANTIC_COLORS.secondaryText,
            "--mantine-color-dimmed": DARK_SEMANTIC_COLORS.secondaryText
        });

        for (const surface of [NAVY_COLORS[7], NAVY_COLORS[6]]) {
            expect(contrast(DARK_SEMANTIC_COLORS.error, surface)).toBeGreaterThanOrEqual(4.5);
            expect(contrast(DARK_SEMANTIC_COLORS.secondaryText, surface)).toBeGreaterThanOrEqual(4.5);
        }
    });
});
