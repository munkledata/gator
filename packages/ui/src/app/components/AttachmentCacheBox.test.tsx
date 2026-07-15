import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, waitFor, cleanup } from "../../test/testUtils";

// AttachmentCacheBox reads cache info over IPC on mount, and refresh/clear are driven
// by two clickable icons. Mock the exact specifiers the source imports.
vi.mock("../utils/IpcUtils", () => ({
    getAttachmentCacheInfo: vi.fn(),
    clearAttachmentCache: vi.fn()
}));
vi.mock("app/utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { getAttachmentCacheInfo, clearAttachmentCache } from "../utils/IpcUtils";
import { showSuccessToast, showErrorToast } from "app/utils/ToastUtils";
import { AttachmentCacheBox } from "./AttachmentCacheBox";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAttachmentCacheInfo).mockResolvedValue({ count: 0, size: 0 } as never);
    vi.mocked(clearAttachmentCache).mockResolvedValue(undefined as never);
});

describe("AttachmentCacheBox", () => {
    test("shows cache count and size (MB) once info loads on mount", async () => {
        // 2 MiB expressed in bytes -> "2.00" after the /1024/1024 conversion.
        vi.mocked(getAttachmentCacheInfo).mockResolvedValue({ count: 5, size: 2097152 } as never);
        renderWithProviders(<AttachmentCacheBox />);

        expect(await screen.findByText("5")).toBeInTheDocument();
        expect(screen.getByText("2.00")).toBeInTheDocument();
        expect(getAttachmentCacheInfo).toHaveBeenCalledTimes(1);
    });

    test("shows N/A for both fields when info is null", async () => {
        vi.mocked(getAttachmentCacheInfo).mockResolvedValue(null as never);
        renderWithProviders(<AttachmentCacheBox />);

        await waitFor(() => expect(getAttachmentCacheInfo).toHaveBeenCalled());
        // count ?? 'N/A' and size===0/null -> 'N/A'; there are two such placeholders.
        expect(screen.getAllByText("N/A")).toHaveLength(2);
    });

    test("shows N/A for size when size is zero", async () => {
        vi.mocked(getAttachmentCacheInfo).mockResolvedValue({ count: 3, size: 0 } as never);
        renderWithProviders(<AttachmentCacheBox />);

        expect(await screen.findByText("3")).toBeInTheDocument();
        expect(screen.getByText("N/A")).toBeInTheDocument();
    });

    test("clicking the refresh icon re-fetches the cache info", async () => {
        const { container } = renderWithProviders(<AttachmentCacheBox />);
        await waitFor(() => expect(getAttachmentCacheInfo).toHaveBeenCalledTimes(1));

        // Icon order in the header: [0] refresh (BiRefresh), [1] trash (BiTrash).
        const icons = container.querySelectorAll("svg");
        icons[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));

        await waitFor(() => expect(getAttachmentCacheInfo).toHaveBeenCalledTimes(2));
    });

    test("clicking the trash icon clears the cache, toasts success, and refreshes", async () => {
        const { container } = renderWithProviders(<AttachmentCacheBox />);
        await waitFor(() => expect(getAttachmentCacheInfo).toHaveBeenCalledTimes(1));

        const icons = container.querySelectorAll("svg");
        icons[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));

        await waitFor(() => expect(clearAttachmentCache).toHaveBeenCalledTimes(1));
        await waitFor(() =>
            expect(showSuccessToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: "Successfully cleared attachment caches!" })
            )
        );
        // clearCache also calls refreshInfo(), so a second info fetch fires.
        await waitFor(() => expect(getAttachmentCacheInfo).toHaveBeenCalledTimes(2));
    });

    test("a failed clear toasts an error", async () => {
        vi.mocked(clearAttachmentCache).mockRejectedValue(new Error("nope"));
        const { container } = renderWithProviders(<AttachmentCacheBox />);
        await waitFor(() => expect(getAttachmentCacheInfo).toHaveBeenCalledTimes(1));

        const icons = container.querySelectorAll("svg");
        icons[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: "Failed to clear attachment caches!" })
            )
        );
    });
});
