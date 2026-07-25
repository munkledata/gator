import { describe, test, expect, vi, afterEach } from "vitest";
import { renderWithProviders, screen, cleanup } from "../../../test/testUtils";

// The stat boxes call `invoke` from lib/apiClient on mount (useEffect -> updateStat).
// testUtils itself also transitively loads lib/apiClient (via the slice -> IpcUtils
// chain), so mock it up front. Each test sets invoke's resolved value explicitly.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn(),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

import { invoke } from "lib/apiClient";
import {
    StatBox,
    UpdatableStatBox,
    TotalMessagesStatBox,
    DailyMessagesStatBox,
    TopGroupStatBox,
    BestFriendStatBox,
    TotalPicturesStatBox,
    TotalVideosStatBox
} from "./index";

const invokeMock = vi.mocked(invoke);

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
// Reset the invoke mock between tests so channel/args assertions stay isolated.
afterEach(() => {
    cleanup();
    invokeMock.mockReset();
});

describe("StatBox (presentational)", () => {
    test("renders the title badge and a small number verbatim", () => {
        renderWithProviders(<StatBox title="Total Messages" text={500} color="teal" />);
        expect(screen.getByText("Total Messages")).toBeInTheDocument();
        expect(screen.getByText("500")).toBeInTheDocument();
    });

    test("formats numbers over 1000 with the abbreviated NumberUtils path (1500 -> 1.5k)", () => {
        renderWithProviders(<StatBox title="Total Messages" text={1500} color="teal" />);
        expect(screen.getByText("1.5k")).toBeInTheDocument();
    });

    test("renders a string value as-is (no numeric formatting)", () => {
        renderWithProviders(<StatBox title="Best Friend" text="Tim Apple" color="purple" />);
        expect(screen.getByText("Tim Apple")).toBeInTheDocument();
    });

    test("null value shows the loading placeholder instead of a number", () => {
        const { container } = renderWithProviders(
            <StatBox title="Daily Messages" text={null} color="yellow" />
        );
        // The title still renders...
        expect(screen.getByText("Daily Messages")).toBeInTheDocument();
        // ...and the value is the Skeleton loading placeholder, not a Text node.
        expect(container.querySelector(".mantine-Skeleton-root")).toBeInTheDocument();
        // No numeric value text is rendered under the loading branch.
        expect(screen.queryByText("0")).not.toBeInTheDocument();
    });
});

describe("UpdatableStatBox (fetch + dispatch)", () => {
    test("fetches via the ipc channel on mount and displays the dispatched value", async () => {
        invokeMock.mockResolvedValue(42);
        renderWithProviders(
            <UpdatableStatBox
                title="Total Messages"
                statName="test_total"
                ipcEvent="get-message-count"
                color="teal"
                autoUpdate={false}
                delay={100000}
            />
        );

        expect(await screen.findByText("42")).toBeInTheDocument();
        expect(invokeMock).toHaveBeenCalledWith("get-message-count", null);
    });

    test("applies the transform to the raw value before dispatching", async () => {
        // Sum media_count, matching the Total Pictures/Videos transform shape.
        invokeMock.mockResolvedValue([{ media_count: 3 }, { media_count: 4 }]);
        renderWithProviders(
            <UpdatableStatBox
                title="Total Pictures"
                statName="test_transform"
                ipcEvent="get-chat-image-count"
                color="orange"
                transform={(v: any) => v.reduce((a: number, i: any) => a + (i.media_count ?? 0), 0)}
                autoUpdate={false}
                delay={100000}
            />
        );

        expect(await screen.findByText("7")).toBeInTheDocument();
    });

    test("pastDays injects an `after` Date into the ipc args alongside any custom args", async () => {
        invokeMock.mockResolvedValue(5);
        renderWithProviders(
            <UpdatableStatBox
                title="Daily Messages"
                statName="test_pastdays"
                ipcEvent="get-message-count"
                color="yellow"
                args={() => ({ foo: "bar" })}
                pastDays={2}
                autoUpdate={false}
                delay={100000}
            />
        );

        expect(await screen.findByText("5")).toBeInTheDocument();
        const passedArgs = invokeMock.mock.calls[0][1] as any;
        expect(passedArgs.foo).toBe("bar");
        expect(passedArgs.after).toBeInstanceOf(Date);
    });

    test("condition returning false suppresses the dispatch (value never shown)", async () => {
        invokeMock.mockResolvedValue(99);
        renderWithProviders(
            <UpdatableStatBox
                title="Gated Stat"
                statName="test_condition"
                ipcEvent="get-message-count"
                color="teal"
                condition={() => false}
                autoUpdate={false}
                delay={100000}
            />
        );

        // Title renders immediately; wait for the fetch to have resolved, then confirm
        // the value was NOT committed to the store (condition gated it out).
        await vi.waitFor(() => expect(invokeMock).toHaveBeenCalled());
        await Promise.resolve();
        await Promise.resolve();
        expect(screen.getByText("Gated Stat")).toBeInTheDocument();
        expect(screen.queryByText("99")).not.toBeInTheDocument();
    });

    test("dispatchOverride receives the value instead of the default store dispatch", async () => {
        const override = vi.fn();
        invokeMock.mockResolvedValue(7);
        renderWithProviders(
            <UpdatableStatBox
                title="Overridden"
                statName="test_override"
                ipcEvent="get-message-count"
                color="teal"
                dispatchOverride={override}
                autoUpdate={false}
                delay={100000}
            />
        );

        await vi.waitFor(() => expect(override).toHaveBeenCalledWith(7));
    });
});

describe("stat box configs (title + channel + transform)", () => {
    const renderBox = (ui: JSX.Element) => renderWithProviders(ui);

    test("TotalMessagesStatBox fetches get-message-count and shows the count", async () => {
        invokeMock.mockResolvedValue(1200);
        renderBox(<TotalMessagesStatBox autoUpdate={false} delay={100000} />);
        expect(await screen.findByText("1.2k")).toBeInTheDocument();
        expect(screen.getByText("Total Messages")).toBeInTheDocument();
        expect(invokeMock.mock.calls[0][0]).toBe("get-message-count");
    });

    test("DailyMessagesStatBox fetches get-message-count with a pastDays `after` arg", async () => {
        invokeMock.mockResolvedValue(8);
        renderBox(<DailyMessagesStatBox autoUpdate={false} delay={100000} />);
        expect(await screen.findByText("8")).toBeInTheDocument();
        expect(screen.getByText("Daily Messages")).toBeInTheDocument();
        expect(invokeMock.mock.calls[0][0]).toBe("get-message-count");
        expect((invokeMock.mock.calls[0][1] as any).after).toBeInstanceOf(Date);
    });

    test("TopGroupStatBox picks the group with the highest message_count", async () => {
        invokeMock.mockResolvedValue([
            { group_name: "Small Chat", message_count: 3 },
            { group_name: "Big Chat", message_count: 50 }
        ]);
        renderBox(<TopGroupStatBox autoUpdate={false} delay={100000} />);
        expect(await screen.findByText("Big Chat")).toBeInTheDocument();
        expect(screen.getByText("Top Group")).toBeInTheDocument();
        expect(invokeMock.mock.calls[0][0]).toBe("get-group-message-counts");
    });

    test("BestFriendStatBox fetches get-best-friend and shows the name string", async () => {
        invokeMock.mockResolvedValue("Best Buddy");
        renderBox(<BestFriendStatBox autoUpdate={false} delay={100000} />);
        expect(await screen.findByText("Best Buddy")).toBeInTheDocument();
        expect(screen.getByText("Best Friend")).toBeInTheDocument();
        expect(invokeMock.mock.calls[0][0]).toBe("get-best-friend");
    });

    test("TotalPicturesStatBox sums media_count from get-chat-image-count", async () => {
        invokeMock.mockResolvedValue([{ media_count: 10 }, { media_count: 5 }]);
        renderBox(<TotalPicturesStatBox autoUpdate={false} delay={100000} />);
        expect(await screen.findByText("15")).toBeInTheDocument();
        expect(screen.getByText("Total Pictures")).toBeInTheDocument();
        expect(invokeMock.mock.calls[0][0]).toBe("get-chat-image-count");
    });

    test("TotalVideosStatBox sums media_count from get-chat-video-count", async () => {
        invokeMock.mockResolvedValue([{ media_count: 2 }, { media_count: 6 }]);
        renderBox(<TotalVideosStatBox autoUpdate={false} delay={100000} />);
        expect(await screen.findByText("8")).toBeInTheDocument();
        expect(screen.getByText("Total Videos")).toBeInTheDocument();
        expect(invokeMock.mock.calls[0][0]).toBe("get-chat-video-count");
    });

    test("with autoUpdate + delay 0 defaults, the delayed timer re-checks but the throttle skips a redundant refetch", async () => {
        // Exercises the useInterval branch and the shouldUpdate throttle: the mount effect
        // force-fetches once, and the delay-0 timer's follow-up updateStat(false) is throttled
        // out (within updateInterval), so invoke is still only called once.
        invokeMock.mockResolvedValue(3);
        renderWithProviders(
            <TotalMessagesStatBox delay={0} updateInterval={60000} />
        );
        expect(await screen.findByText("3")).toBeInTheDocument();
        // Let the delay-0 setTimeout fire and be throttled.
        await new Promise((r) => setTimeout(r, 5));
        expect(invokeMock).toHaveBeenCalledTimes(1);
    });
});
