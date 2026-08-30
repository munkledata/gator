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
    { id: "0", message: "fatal process failure", type: "fatal", timestamp: new Date("2023-12-31T00:00:00Z") },
    { id: "1", message: "boom something failed", type: "error", timestamp: new Date("2024-01-01T00:00:00Z") },
    { id: "2", message: "heads up warning", type: "warn", timestamp: new Date("2024-01-02T00:00:00Z") },
    { id: "3", message: "just some info", type: "info", timestamp: new Date("2024-01-03T00:00:00Z") },
    { id: "4", message: "verbose debug detail", type: "debug", timestamp: new Date("2024-01-04T00:00:00Z") },
    { id: "5", message: "fine-grained trace", type: "trace", timestamp: new Date("2024-01-05T00:00:00Z") }
];

describe("LogsTable", () => {
    test("renders a row per log message across all styled types", () => {
        renderWithProviders(<LogsTable logs={makeLogs()} />);

        expect(screen.getByRole("region", { name: "Logs table" }))
            .toHaveAttribute("tabindex", "0");
        // Each message lives directly inside its own <td>, so getByText returns that cell.
        // Assert the per-type color/weight getLogRow computes, not just that the text renders,
        // so swapping/dropping a type's styling would fail this test.
        const fatalCell = screen.getByText("fatal process failure");
        expect(fatalCell).toHaveStyle({ color: "#ff8787", fontWeight: "600" });

        const errorCell = screen.getByText("boom something failed");
        expect(errorCell).toHaveStyle({ color: "#ff8787", fontWeight: "600" });

        const warnCell = screen.getByText("heads up warning");
        expect(warnCell).toHaveStyle({ color: "#ffa94d", fontWeight: "500" });

        const infoCell = screen.getByText("just some info");
        expect(infoCell).toHaveStyle({ fontWeight: "normal" });
        expect(infoCell).not.toHaveStyle({ color: "#ff8787" });
        expect(infoCell).not.toHaveStyle({ color: "#ffa94d" });
        expect(infoCell).not.toHaveStyle({ color: "#a6bfda" });

        const debugCell = screen.getByText("verbose debug detail");
        expect(debugCell).toHaveStyle({ color: "#a6bfda", fontWeight: "normal" });
        const traceCell = screen.getByText("fine-grained trace");
        expect(traceCell).toHaveStyle({ color: "#a6bfda", fontWeight: "normal" });
        expect(screen.getAllByRole("columnheader").map(header => header.textContent)).toEqual([
            "Level", "Log", "Timestamp"
        ]);
        for (const level of ["Fatal", "Error", "Warning", "Info", "Debug", "Trace"]) {
            expect(screen.getByText(level)).toBeInTheDocument();
        }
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
