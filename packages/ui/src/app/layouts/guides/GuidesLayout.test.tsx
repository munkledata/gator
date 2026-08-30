import { afterEach, describe, expect, test } from "vitest";
import { cleanup, renderWithProviders, screen } from "../../../test/testUtils";

import { GuidesLayout } from "./GuidesLayout";

afterEach(cleanup);

const GUIDE_MATRIX = [
    {
        title: "Installation Guide",
        url: "https://bluebubbles.app/install",
        body: "The BlueBubbles installation guide shows the original server-and-client setup flow. Use this Gator walkthrough for server setup because its screens and connection options differ."
    },
    {
        title: "Documentation & User Guide",
        url: "https://docs.bluebubbles.app",
        body: "Browse the BlueBubbles documentation for compatible client features and general concepts. Use Gator's in-app guidance for server-specific settings."
    },
    {
        title: "FAQ",
        url: "https://bluebubbles.app/faq",
        body: "Check the BlueBubbles FAQ for common client and ecosystem questions. Some server answers describe features or setup options that differ in Gator."
    },
    {
        title: "BlueBubbles Web",
        url: "https://bluebubbles.app/web",
        body: "Open the compatible BlueBubbles web client in a browser and connect it to this Gator server after setup. Keep Gator running on the server Mac."
    }
] as const;

describe("GuidesLayout", () => {
    test("preserves the complete ordered guide-card matrix and presentation", () => {
        renderWithProviders(<GuidesLayout />);

        expect(screen.getByRole("heading", { level: 1, name: "Help Guides & FAQ" })).toBeInTheDocument();
        expect(screen.getByText(
            "These BlueBubbles resources cover compatible clients and the original BlueBubbles Server. " +
            "Gator's setup screens and supported server options may differ.",
            { exact: true }
        )).toBeInTheDocument();

        const links = screen.getAllByRole("link");
        expect(links).toHaveLength(GUIDE_MATRIX.length);
        expect(links.map(link => link.textContent)).toEqual(GUIDE_MATRIX.map(guide => guide.title));
        for (const guide of GUIDE_MATRIX) {
            const link = screen.getByRole("link", { name: guide.title });
            expect(link).toHaveAttribute("href", guide.url);
            expect(link).toHaveAttribute("target", "_blank");
            expect(screen.getByText(guide.url, { exact: true })).toHaveStyle({
                color: "var(--mantine-color-dimmed)"
            });
            expect(screen.getByText(guide.body, { exact: true })).toBeInTheDocument();
        }

        const grid = links[0].parentElement?.parentElement;
        expect(grid).not.toBeNull();
        expect(grid).toHaveStyle({ marginTop: "calc(0.5rem * var(--mantine-scale))" });

        expect(screen.queryByRole("link", { name: "Gator Web" })).not.toBeInTheDocument();
        expect(screen.queryByRole("link", { name: "Source Code" })).not.toBeInTheDocument();
        expect(screen.queryByText("https://docs.bluebubbles.app/private-api")).not.toBeInTheDocument();
        expect(screen.queryByRole("link", { name: /donate|sponsor/i })).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent("Gator is open source");
        expect(document.body).not.toHaveTextContent("github.com/munkledata/gator");
        expect(document.body).not.toHaveTextContent("how to setup the Private API features");
        expect(document.body).not.toHaveTextContent("If you want to have the ability");
    });
});
