import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
    act,
    cleanup,
    renderWithProviders,
    screen,
    userEvent,
    waitFor,
    within
} from "../../../test/testUtils";

vi.mock("../../layouts/home/HomeLayout", () => ({ HomeLayout: () => null }));
vi.mock("../../layouts/settings/SettingsLayout", () => ({ SettingsLayout: () => null }));
vi.mock("../../layouts/logs/LogsLayout", () => {
    throw new Error("Simulated route chunk download failure");
});
vi.mock("../../layouts/walkthrough/WalkthroughLayout", () => ({ WalkthroughLayout: () => null }));

import { daemonConnected, daemonDisconnected } from "lib/daemonConnection";
import { Navigation, RouteLoadingFallback } from "./Navigation";
import { Setup } from "../setup/Setup";

const navigationIconExpectations = [
    {
        routeIcon: "home",
        label: "Home",
        symbolId: "nav-icon-home",
        viewBox: "0 0 24 24",
        family: "feather",
        children: [
            {
                tag: "path",
                attributes: { d: "M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" }
            },
            {
                tag: "polyline",
                attributes: { points: "9 22 9 12 15 12 15 22" }
            }
        ]
    },
    {
        routeIcon: "contacts",
        label: "Contacts",
        symbolId: "nav-icon-contacts",
        viewBox: "0 0 16 16",
        family: "bootstrap",
        children: [
            {
                tag: "path",
                attributes: { d: "M11 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0z" }
            },
            {
                tag: "path",
                attributes: {
                    "fill-rule": "evenodd",
                    d: "M0 8a8 8 0 1 1 16 0A8 8 0 0 1 0 8zm8-7a7 7 0 0 0-5.468 11.37C3.242 11.226 4.805 10 8 10s4.757 1.225 5.468 2.37A7 7 0 0 0 8 1z"
                }
            }
        ]
    },
    {
        routeIcon: "devices",
        label: "Android Devices",
        symbolId: "nav-icon-devices",
        viewBox: "0 0 16 16",
        family: "bootstrap",
        children: [
            {
                tag: "path",
                attributes: { d: "M11 1a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h6zM5 0a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2V2a2 2 0 0 0-2-2H5z" }
            },
            {
                tag: "path",
                attributes: { d: "M8 14a1 1 0 1 0 0-2 1 1 0 0 0 0 2z" }
            }
        ]
    },
    {
        routeIcon: "rcs",
        label: "Google Messages (RCS)",
        symbolId: "nav-icon-rcs",
        viewBox: "0 0 16 16",
        family: "bootstrap",
        children: [
            {
                tag: "path",
                attributes: { d: "M5 8a1 1 0 1 1-2 0 1 1 0 0 1 2 0zm4 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0zm3 1a1 1 0 1 0 0-2 1 1 0 0 0 0 2z" }
            },
            {
                tag: "path",
                attributes: { d: "m2.165 15.803.02-.004c1.83-.363 2.948-.842 3.468-1.105A9.06 9.06 0 0 0 8 15c4.418 0 8-3.134 8-7s-3.582-7-8-7-8 3.134-8 7c0 1.76.743 3.37 1.97 4.6a10.437 10.437 0 0 1-.524 2.318l-.003.011a10.722 10.722 0 0 1-.244.637c-.079.186.074.394.273.362a21.673 21.673 0 0 0 .693-.125zm.8-3.108a1 1 0 0 0-.287-.801C1.618 10.83 1 9.468 1 8c0-3.192 3.004-6 7-6s7 2.808 7 6c0 3.193-3.004 6-7 6a8.06 8.06 0 0 1-2.088-.272 1 1 0 0 0-.711.074c-.387.196-1.24.57-2.634.893a10.97 10.97 0 0 0 .398-2z" }
            }
        ]
    },
    {
        routeIcon: "alerts",
        label: "Alerts",
        symbolId: "nav-icon-alerts",
        viewBox: "0 0 24 24",
        family: "feather",
        children: [
            {
                tag: "path",
                attributes: { d: "M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" }
            },
            {
                tag: "path",
                attributes: { d: "M13.73 21a2 2 0 0 1-3.46 0" }
            }
        ]
    },
    {
        routeIcon: "scheduledMessages",
        label: "Scheduled Messages",
        symbolId: "nav-icon-scheduledMessages",
        viewBox: "0 0 16 16",
        family: "bootstrap",
        children: [
            {
                tag: "path",
                attributes: { d: "M4 .5a.5.5 0 0 0-1 0V1H2a2 2 0 0 0-2 2v1h16V3a2 2 0 0 0-2-2h-1V.5a.5.5 0 0 0-1 0V1H4V.5zM16 14V5H0v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2zm-5.146-5.146-3 3a.5.5 0 0 1-.708 0l-1.5-1.5a.5.5 0 0 1 .708-.708L7.5 10.793l2.646-2.647a.5.5 0 0 1 .708.708z" }
            }
        ]
    },
    {
        routeIcon: "webhooks",
        label: "API & Webhooks",
        symbolId: "nav-icon-webhooks",
        viewBox: "0 0 1024 1024",
        family: "ant",
        children: [
            {
                tag: "path",
                attributes: { d: "M917.7 148.8l-42.4-42.4c-1.6-1.6-3.6-2.3-5.7-2.3s-4.1.8-5.7 2.3l-76.1 76.1a199.27 199.27 0 0 0-112.1-34.3c-51.2 0-102.4 19.5-141.5 58.6L432.3 308.7a8.03 8.03 0 0 0 0 11.3L704 591.7c1.6 1.6 3.6 2.3 5.7 2.3 2 0 4.1-.8 5.7-2.3l101.9-101.9c68.9-69 77-175.7 24.3-253.5l76.1-76.1c3.1-3.2 3.1-8.3 0-11.4zM769.1 441.7l-59.4 59.4-186.8-186.8 59.4-59.4c24.9-24.9 58.1-38.7 93.4-38.7 35.3 0 68.4 13.7 93.4 38.7 24.9 24.9 38.7 58.1 38.7 93.4 0 35.3-13.8 68.4-38.7 93.4zm-190.2 105a8.03 8.03 0 0 0-11.3 0L501 613.3 410.7 523l66.7-66.7c3.1-3.1 3.1-8.2 0-11.3L441 408.6a8.03 8.03 0 0 0-11.3 0L363 475.3l-43-43a7.85 7.85 0 0 0-5.7-2.3c-2 0-4.1.8-5.7 2.3L206.8 534.2c-68.9 69-77 175.7-24.3 253.5l-76.1 76.1a8.03 8.03 0 0 0 0 11.3l42.4 42.4c1.6 1.6 3.6 2.3 5.7 2.3s4.1-.8 5.7-2.3l76.1-76.1c33.7 22.9 72.9 34.3 112.1 34.3 51.2 0 102.4-19.5 141.5-58.6l101.9-101.9c3.1-3.1 3.1-8.2 0-11.3l-43-43 66.7-66.7c3.1-3.1 3.1-8.2 0-11.3l-36.6-36.2zM441.7 769.1a131.32 131.32 0 0 1-93.4 38.7c-35.3 0-68.4-13.7-93.4-38.7a131.32 131.32 0 0 1-38.7-93.4c0-35.3 13.7-68.4 38.7-93.4l59.4-59.4 186.8 186.8-59.4 59.4z" }
            }
        ]
    },
    {
        routeIcon: "logs",
        label: "Debug & Logs",
        symbolId: "nav-icon-logs",
        viewBox: "0 0 1024 1024",
        family: "ant",
        children: [
            {
                tag: "path",
                attributes: { d: "M304 280h56c4.4 0 8-3.6 8-8 0-28.3 5.9-53.2 17.1-73.5 10.6-19.4 26-34.8 45.4-45.4C450.9 142 475.7 136 504 136h16c28.3 0 53.2 5.9 73.5 17.1 19.4 10.6 34.8 26 45.4 45.4C650 218.9 656 243.7 656 272c0 4.4 3.6 8 8 8h56c4.4 0 8-3.6 8-8 0-40-8.8-76.7-25.9-108.1-17.2-31.5-42.5-56.8-74-74C596.7 72.8 560 64 520 64h-16c-40 0-76.7 8.8-108.1 25.9-31.5 17.2-56.8 42.5-74 74C304.8 195.3 296 232 296 272c0 4.4 3.6 8 8 8z" }
            },
            {
                tag: "path",
                attributes: { d: "M940 512H792V412c76.8 0 139-62.2 139-139 0-4.4-3.6-8-8-8h-60c-4.4 0-8 3.6-8 8 0 34.8-28.2 63-63 63H232c-34.8 0-63-28.2-63-63 0-4.4-3.6-8-8-8h-60c-4.4 0-8 3.6-8 8 0 76.8 62.2 139 139 139v100H84c-4.4 0-8 3.6-8 8v56c0 4.4 3.6 8 8 8h148v96c0 6.5.2 13 .7 19.3C164.1 728.6 116 796.7 116 876c0 4.4 3.6 8 8 8h56c4.4 0 8-3.6 8-8 0-44.2 23.9-82.9 59.6-103.7 6 17.2 13.6 33.6 22.7 49 24.3 41.5 59 76.2 100.5 100.5S460.5 960 512 960s99.8-13.9 141.3-38.2c41.5-24.3 76.2-59 100.5-100.5 9.1-15.5 16.7-31.9 22.7-49C812.1 793.1 836 831.8 836 876c0 4.4 3.6 8 8 8h56c4.4 0 8-3.6 8-8 0-79.3-48.1-147.4-116.7-176.7.4-6.4.7-12.8.7-19.3v-96h148c4.4 0 8-3.6 8-8v-56c0-4.4-3.6-8-8-8zM716 680c0 36.8-9.7 72-27.8 102.9-17.7 30.3-43 55.6-73.3 73.3C584 874.3 548.8 884 512 884s-72-9.7-102.9-27.8c-30.3-17.7-55.6-43-73.3-73.3C317.7 752 308 716.8 308 680V412h408v268z" }
            }
        ]
    },
    {
        routeIcon: "guides",
        label: "Guides & Links",
        symbolId: "nav-icon-guides",
        viewBox: "0 0 16 16",
        family: "bootstrap",
        children: [
            {
                tag: "path",
                attributes: { d: "M1 2.828c.885-.37 2.154-.769 3.388-.893 1.33-.134 2.458.063 3.112.752v9.746c-.935-.53-2.12-.603-3.213-.493-1.18.12-2.37.461-3.287.811V2.828zm7.5-.141c.654-.689 1.782-.886 3.112-.752 1.234.124 2.503.523 3.388.893v9.923c-.918-.35-2.107-.692-3.287-.81-1.094-.111-2.278-.039-3.213.492V2.687zM8 1.783C7.015.936 5.587.81 4.287.94c-1.514.153-3.042.672-3.994 1.105A.5.5 0 0 0 0 2.5v11a.5.5 0 0 0 .707.455c.882-.4 2.303-.881 3.68-1.02 1.409-.142 2.59.087 3.223.877a.5.5 0 0 0 .78 0c.633-.79 1.814-1.019 3.222-.877 1.378.139 2.8.62 3.681 1.02A.5.5 0 0 0 16 13.5v-11a.5.5 0 0 0-.293-.455c-.952-.433-2.48-.952-3.994-1.105C10.413.809 8.985.936 8 1.783z" }
            }
        ]
    },
    {
        routeIcon: "settings",
        label: "Settings",
        symbolId: "nav-icon-settings",
        viewBox: "0 0 24 24",
        family: "feather",
        children: [
            {
                tag: "circle",
                attributes: { cx: "12", cy: "12", r: "3" }
            },
            {
                tag: "path",
                attributes: { d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" }
            }
        ]
    }
] as const;

const allNavigationLabels = [
    "Home",
    "Contacts",
    "Android Devices",
    "Google Messages (RCS)",
    "Notifications",
    "Alerts",
    "Scheduled Messages",
    "API & Webhooks",
    "Debug & Logs",
    "Guides & Links",
    "Settings"
] as const;

const elementAttributes = (element: Element): Record<string, string> => Object.fromEntries(
    element.getAttributeNames().map(name => [name, element.getAttribute(name) ?? ""])
);

const expectNavigationIcons = (navigation: HTMLElement): void => {
    expect(within(navigation).getAllByRole("link").map(link => link.textContent?.trim()))
        .toEqual(allNavigationLabels);
    for (const expected of navigationIconExpectations) {
        const link = within(navigation).getByRole("link", { name: expected.label });
        const use = link.querySelector(`use[href="#${expected.symbolId}"]`);
        expect(use).not.toBeNull();
        const icon = use?.closest("svg");
        expect(icon).toHaveAttribute("width", "18");
        expect(icon).toHaveAttribute("height", "18");
        expect(icon).toHaveAttribute("viewBox", expected.viewBox);
        expect(icon).toHaveAttribute("aria-hidden", "true");
        expect(icon).toHaveAttribute("focusable", "false");
        expect(icon).toHaveAttribute("stroke", "currentColor");
        expect(icon).toHaveAttribute("fill", expected.family === "feather" ? "none" : "currentColor");
        expect(icon).toHaveAttribute("stroke-width", expected.family === "feather" ? "2" : "0");
        if (expected.family === "feather") {
            expect(icon).toHaveAttribute("stroke-linecap", "round");
            expect(icon).toHaveAttribute("stroke-linejoin", "round");
        }
    }
};

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
});

test("route loading fallback is announced as a status", () => {
    renderWithProviders(<RouteLoadingFallback />);

    expect(screen.getByRole("status", { name: "" })).toHaveTextContent("Loading page…");
});

test("navigation hides redundant logos from the accessibility tree while retaining product text", () => {
    const { container } = renderWithProviders(<Navigation />);

    const logos = container.querySelectorAll("img.logo");
    expect(logos).toHaveLength(2);
    logos.forEach(renderedLogo => expect(renderedLogo).toHaveAttribute("alt", ""));
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getAllByText("Gator")).toHaveLength(2);
});

test("a badge beside Gator, in the sidebar and the phone-width header, shows the connection and announces changes politely", () => {
    renderWithProviders(<Navigation />);

    // Both copies are in the document; CSS shows the sidebar's on a wide window and the header's on a phone.
    const badges = [
        within(screen.getByRole("navigation", { name: "Primary navigation" })).getByRole("status"),
        within(screen.getByRole("banner")).getByRole("status")
    ];
    const expectBadges = (text: string): void => {
        for (const badge of badges) {
            expect(badge.textContent).toBe(text);
            expect(badge).toHaveAttribute("aria-live", "polite");
            expect(badge).not.toHaveAttribute("aria-hidden");
        }
    };
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // This module's connection starts as never connected.
    expectBadges("Connecting…");
    act(() => daemonConnected());
    expectBadges("Connected");
    act(() => daemonDisconnected());
    expectBadges("Reconnecting…");
    act(() => daemonConnected());
    expectBadges("Connected");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

test("navigation exposes named primary navigation and main landmarks", () => {
    renderWithProviders(<Navigation />);

    expect(screen.getByRole("navigation", { name: "Primary navigation" })).toBeInTheDocument();
    expect(screen.getByRole("main", { name: "Main content" })).toHaveAttribute("id", "main-content");
});

test("the hidden navigation icon sprite preserves the reviewed source geometry", () => {
    const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    const document = new DOMParser().parseFromString(indexHtml, "text/html");
    const sprite = document.querySelector("svg[data-navigation-icon-sprite]");

    expect(sprite).not.toBeNull();
    expect(sprite?.getAttribute("aria-hidden")).toBe("true");
    expect(sprite?.getAttribute("focusable")).toBe("false");
    expect(sprite?.getAttribute("style")).toBe("display: none");
    expect(Array.from(sprite?.querySelectorAll('symbol[id^="nav-icon-"]') ?? []).map(symbol => symbol.id))
        .toEqual(navigationIconExpectations.map(expected => expected.symbolId));

    for (const expected of navigationIconExpectations) {
        const symbol = sprite?.querySelector(`#${expected.symbolId}`);
        expect(symbol).not.toBeNull();
        const expectedSymbolAttributes = {
            id: expected.symbolId,
            viewBox: expected.viewBox,
            ...(expected.family === "feather" ? {
                fill: "none",
                stroke: "currentColor",
                "stroke-width": "2",
                "stroke-linecap": "round",
                "stroke-linejoin": "round"
            } : {}),
            ...(expected.family === "bootstrap" ? { fill: "currentColor" } : {})
        };
        expect(elementAttributes(symbol!)).toEqual(expectedSymbolAttributes);
        expect(Array.from(symbol?.children ?? []).map(child => ({
            tag: child.tagName.toLowerCase(),
            attributes: elementAttributes(child)
        }))).toEqual(expected.children);
    }
});

test("desktop navigation renders the ten static sprite icons without changing link labels", () => {
    renderWithProviders(<Navigation />);

    expectNavigationIcons(screen.getByRole("navigation", { name: "Primary navigation" }));
});

test("mobile navigation renders the ten static sprite icons without changing link labels", async () => {
    renderWithProviders(<Navigation />);

    await userEvent.click(screen.getByRole("button", { name: "Open primary navigation" }));
    const dialog = await screen.findByRole("dialog", { name: "Primary navigation" });
    expectNavigationIcons(within(dialog).getByRole("navigation", { name: "Primary navigation" }));
});

test("hash changes update the active sidebar destination", async () => {
    window.location.hash = "#/settings";
    renderWithProviders(<Navigation />);

    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Home" })).not.toHaveAttribute("aria-current");

    window.location.hash = "#/contacts?source=navigation-test";

    await waitFor(() => expect(screen.getByRole("link", { name: "Contacts" }))
        .toHaveAttribute("aria-current", "page"));
    expect(screen.getByRole("link", { name: "Settings" })).not.toHaveAttribute("aria-current");
});

test.each([
    "#/settings/",
    "#/SETTINGS",
    "#/%73ettings",
    "#settings"
])("the native hash router preserves the previous match for %s", hash => {
    window.location.hash = hash;
    renderWithProviders(<Navigation />);

    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("heading", { name: "Page not found" })).not.toBeInTheDocument();
});

test("trailing root slashes still resolve to Home", () => {
    window.location.hash = "#//";
    renderWithProviders(<Navigation />);

    expect(screen.getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("heading", { name: "Page not found" })).not.toBeInTheDocument();
});

test("the skip link is first in keyboard order and focuses main without changing the hash route", async () => {
    window.location.hash = "#/settings";
    renderWithProviders(<Navigation />);

    const skipLink = screen.getByRole("link", { name: "Skip to main content" });
    const main = screen.getByRole("main", { name: "Main content" });

    expect(skipLink).toHaveAttribute("href", "#main-content");
    expect(main).toHaveAttribute("tabindex", "-1");

    await userEvent.tab();
    expect(skipLink).toHaveFocus();
    await userEvent.keyboard("{Enter}");

    expect(main).toHaveFocus();
    expect(window.location.hash).toBe("#/settings");
});

test("the mobile navigation exposes its state, traps focus, and Escape restores the burger without navigating", async () => {
    window.location.hash = "#/settings";
    renderWithProviders(<Navigation />);

    const burger = screen.getByRole("button", { name: "Open primary navigation" });
    expect(burger).toHaveAttribute("aria-expanded", "false");
    expect(burger).toHaveAttribute("aria-controls", "mobile-primary-navigation");

    await userEvent.click(burger);

    expect(burger).toHaveAttribute("aria-expanded", "true");
    const dialog = await screen.findByRole("dialog", { name: "Primary navigation" });
    const mobileNavigation = within(dialog).getByRole("navigation", { name: "Primary navigation" });
    const closeButton = within(dialog).getByRole("button", { name: "Close primary navigation" });
    const settingsLink = within(mobileNavigation).getByRole("link", { name: "Settings" });
    expect(settingsLink).toHaveAttribute("aria-current", "page");
    await waitFor(() => expect(closeButton).toHaveFocus());

    settingsLink.focus();
    await userEvent.tab();
    expect(closeButton).toHaveFocus();

    closeButton.focus();
    await userEvent.tab({ shift: true });
    expect(settingsLink).toHaveFocus();

    await userEvent.keyboard("{Escape}");

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Primary navigation" }))
        .not.toBeInTheDocument());
    await waitFor(() => expect(burger).toHaveFocus());
    expect(burger).toHaveAttribute("aria-expanded", "false");
    expect(window.location.hash).toBe("#/settings");
});

test("selecting a mobile navigation link closes the drawer and changes routes", async () => {
    window.location.hash = "#/does-not-exist";
    renderWithProviders(<Navigation />);

    const burger = screen.getByRole("button", { name: "Open primary navigation" });
    await userEvent.click(burger);
    const dialog = await screen.findByRole("dialog", { name: "Primary navigation" });
    const mobileNavigation = within(dialog).getByRole("navigation", { name: "Primary navigation" });

    await userEvent.click(within(mobileNavigation).getByRole("link", { name: "Settings" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Primary navigation" }))
        .not.toBeInTheDocument());
    expect(window.location.hash).toBe("#/settings");
    expect(burger).toHaveAttribute("aria-expanded", "false");
});

test("crossing the desktop breakpoint closes an open mobile drawer", async () => {
    let breakpointListener: ((event: MediaQueryListEvent) => void) | undefined;
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn((eventName: string, listener: EventListenerOrEventListenerObject) => {
            if (query === "(min-width: 48em)" && eventName === "change" && typeof listener === "function") {
                breakpointListener = listener as (event: MediaQueryListEvent) => void;
            }
        }),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn()
    }));

    renderWithProviders(<Navigation />);
    const burger = screen.getByRole("button", { name: "Open primary navigation" });
    await userEvent.click(burger);
    expect(await screen.findByRole("dialog", { name: "Primary navigation" })).toBeInTheDocument();
    expect(breakpointListener).toBeTypeOf("function");

    act(() => breakpointListener?.({ matches: true } as MediaQueryListEvent));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Primary navigation" }))
        .not.toBeInTheDocument());
    expect(burger).toHaveAttribute("aria-expanded", "false");
});

test("a rejected lazy route import announces an actionable fallback without removing shell landmarks", async () => {
    const retry = vi.fn();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    window.location.hash = "#/logs";

    renderWithProviders(<Navigation onRouteRetry={retry} />);

    const fallback = await screen.findByRole("alert");
    expect(fallback).toHaveTextContent("Page failed to load");
    expect(screen.getByRole("navigation", { name: "Primary navigation" })).toBeInTheDocument();
    expect(screen.getByRole("main", { name: "Main content" })).toContainElement(fallback);

    await userEvent.click(screen.getByRole("button", { name: "Reload page" }));
    expect(retry).toHaveBeenCalledTimes(1);
});

test("an unknown route renders a headed recovery view instead of an empty main region", () => {
    window.location.hash = "#/does-not-exist";
    renderWithProviders(<Navigation />);

    expect(screen.getByRole("heading", { level: 1, name: "Page not found" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Return to Home" })).toHaveAttribute("href", "#/");
});

test("setup hides its redundant logo from the accessibility tree while retaining product text", () => {
    const { container } = renderWithProviders(<Setup />);

    const logo = container.querySelector("img.logo");
    expect(logo).toHaveAttribute("alt", "");
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByText("Gator")).toBeInTheDocument();
});

test("setup exposes a skip link and named main landmark", async () => {
    renderWithProviders(<Setup />);

    const skipLink = screen.getByRole("link", { name: "Skip to setup content" });
    const main = screen.getByRole("main", { name: "Setup content" });
    expect(skipLink).toHaveAttribute("href", "#setup-main-content");
    expect(main).toHaveAttribute("tabindex", "-1");

    await userEvent.tab();
    expect(skipLink).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(main).toHaveFocus();
});
