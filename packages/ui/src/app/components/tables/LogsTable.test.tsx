import { describe, test, expect, vi, afterEach } from "vitest";
import { renderWithProviders, screen, cleanup } from "../../../test/testUtils";

// testUtils transitively loads lib/apiClient (slice -> IpcUtils). Mock it so importing
// never touches the network/socket at module load.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn(() => new Promise(() => {})),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

import { LogsTable } from "./LogsTable";
import type { LogItem } from "../../slices/LogsSlice";

afterEach(cleanup);

// One log of each styled type so the getLogRow color/weight branches all execute.
const makeLogs = (): LogItem[] => [
    { id: "1", message: "boom something failed", type: "error", timestamp: new Date("2024-01-01T00:00:00Z") },
    { id: "2", message: "heads up warning", type: "warn", timestamp: new Date("2024-01-02T00:00:00Z") },
    { id: "3", message: "just some info", type: "info", timestamp: new Date("2024-01-03T00:00:00Z") },
    { id: "4", message: "verbose debug detail", type: "debug", timestamp: new Date("2024-01-04T00:00:00Z") }
];

describe("LogsTable", () => {
    test("renders a row per log message across all styled types", () => {
        renderWithProviders(<LogsTable logs={makeLogs()} />);

        // Each message lives directly inside its own <td>, so getByText returns that cell.
        // Assert the per-type color/weight getLogRow computes, not just that the text renders,
        // so swapping/dropping a type's styling would fail this test.
        const errorCell = screen.getByText("boom something failed");
        expect(errorCell).toHaveStyle({ color: "#F56565", fontWeight: "600" });

        const warnCell = screen.getByText("heads up warning");
        expect(warnCell).toHaveStyle({ color: "#ED8936", fontWeight: "500" });

        const infoCell = screen.getByText("just some info");
        expect(infoCell).toHaveStyle({ fontWeight: "normal" });
        expect(infoCell).not.toHaveStyle({ color: "#F56565" });
        expect(infoCell).not.toHaveStyle({ color: "#ED8936" });
        expect(infoCell).not.toHaveStyle({ color: "#4A5568" });

        const debugCell = screen.getByText("verbose debug detail");
        expect(debugCell).toHaveStyle({ color: "#4A5568", fontWeight: "normal" });
    });

    test("shows the default caption when none is provided", () => {
        renderWithProviders(<LogsTable logs={makeLogs()} />);
        expect(screen.getByText("Logs will stream in as they come in")).toBeInTheDocument();
    });

    test("shows a custom caption when the caption prop is passed", () => {
        renderWithProviders(<LogsTable logs={makeLogs()} caption="Custom caption here" />);
        expect(screen.getByText("Custom caption here")).toBeInTheDocument();
        expect(screen.queryByText("Logs will stream in as they come in")).not.toBeInTheDocument();
    });
});
