import { screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";

import { renderWithProviders } from "../../test/testUtils";
import { PageTitle, SectionTitle } from "./PageHeading";

describe("PageHeading", () => {
    test("renders a logical page and section heading hierarchy", () => {
        renderWithProviders(
            <>
                <PageTitle>Devices</PageTitle>
                <SectionTitle>Registered devices</SectionTitle>
            </>
        );

        expect(screen.getByRole("heading", { level: 1, name: "Devices" })).toBeInTheDocument();
        expect(screen.getByRole("heading", { level: 2, name: "Registered devices" })).toBeInTheDocument();
    });

    test("cannot be changed into contradictory heading levels through runtime spread props", () => {
        const hostileProps = {
            component: "p",
            order: 6,
            role: "button",
            "aria-level": 5
        } as unknown as Parameters<typeof PageTitle>[0];

        renderWithProviders(<PageTitle {...hostileProps}>Safe page title</PageTitle>);

        const heading = screen.getByRole("heading", { level: 1, name: "Safe page title" });
        expect(heading.tagName).toBe("H1");
        expect(heading).not.toHaveAttribute("aria-level");
    });
});
