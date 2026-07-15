import { describe, it, expect, vi, beforeEach } from "vitest";

// ConfigActions dispatches setConfig, whose reducer fires invoke('set-config', ...)
// through lib/apiClient. Mock it so no real network/socket code runs.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

import { onCheckboxToggle, onSelectChange } from "./ConfigActions";
import { store } from "../store";
import { setConfig } from "../slices/ConfigSlice";

describe("ConfigActions", () => {
    beforeEach(() => {
        // Seed known config keys (saveToDb:false so the reducer doesn't call invoke).
        store.dispatch(setConfig({ name: "myFlag", value: false, saveToDb: false }));
        store.dispatch(setConfig({ name: "mySelect", value: "a", saveToDb: false }));
    });

    it("onCheckboxToggle updates config when the target id is a known key", () => {
        onCheckboxToggle({ target: { id: "myFlag", checked: true } } as never);
        expect(store.getState().config.myFlag).toBe(true);
    });

    it("onCheckboxToggle ignores unknown target ids (no new key added)", () => {
        onCheckboxToggle({ target: { id: "notAConfigKey", checked: true } } as never);
        expect("notAConfigKey" in store.getState().config).toBe(false);
    });

    it("onSelectChange updates config when the target id is a known key", () => {
        onSelectChange({ target: { id: "mySelect", value: "b" } } as never);
        expect(store.getState().config.mySelect).toBe("b");
    });

    it("onSelectChange ignores unknown target ids (no new key added)", () => {
        onSelectChange({ target: { id: "unknownSelect", value: "z" } } as never);
        expect("unknownSelect" in store.getState().config).toBe(false);
    });
});
