import { Table } from "@mantine/core";
import { expect, test } from "vitest";
import { renderWithProviders, screen } from "../../test/testUtils";

import { TableScrollRegion } from "./TableScrollRegion";

test("provides a named, keyboard-focusable horizontal scroll boundary for a table", () => {
    renderWithProviders(
        <TableScrollRegion label='Example records table'>
            <Table>
                <Table.Caption>Example records</Table.Caption>
                <Table.Tbody>
                    <Table.Tr><Table.Td>Example</Table.Td></Table.Tr>
                </Table.Tbody>
            </Table>
        </TableScrollRegion>
    );

    const region = screen.getByRole("region", { name: "Example records table" });
    expect(region).toHaveAttribute("tabindex", "0");
    expect(region).toHaveStyle({ overflowX: "auto", overscrollBehaviorX: "contain" });
    expect(screen.getByRole("table", { name: "Example records" })).toBeInTheDocument();
});
