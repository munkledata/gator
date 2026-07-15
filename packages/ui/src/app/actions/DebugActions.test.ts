import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../utils/ToastUtils", () => ({ showSuccessToast: vi.fn() }));
vi.mock("../utils/IpcUtils", () => ({ clearEventCache: vi.fn() }));

import { showSuccessToast } from "../utils/ToastUtils";
import { clearEventCache as clearECache } from "../utils/IpcUtils";
import { clearEventCache } from "./DebugActions";

beforeEach(() => {
    vi.clearAllMocks();
});

describe("clearEventCache", () => {
    it("calls the IpcUtils clearEventCache and shows a success toast", () => {
        clearEventCache();
        expect(vi.mocked(clearECache)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(showSuccessToast)).toHaveBeenCalledWith({
            id: "logs",
            description: "Successfully cleared Event Cache!"
        });
    });
});
