import { describe, it, expect } from "vitest";
import ConfigReducer, {
    clearWriteOnlyConfig,
    configSnapshotApplied,
    setConfig,
    showConfigValues
} from "./ConfigSlice";

const AUTHORITY = { generation: "11111111-1111-4111-8111-111111111111", revision: 2 };

describe("ConfigSlice", () => {
    it("updates one value without performing side effects in the reducer", () => {
        expect(ConfigReducer({}, setConfig({ name: "serverAddress", value: "bar" })))
            .toEqual({ serverAddress: "bar" });
    });

    it("leaves an unchanged state object intact", () => {
        const previous = { serverAddress: "bar" };
        expect(ConfigReducer(previous, setConfig({ name: "serverAddress", value: "bar" }))).toBe(previous);
    });

    it("shows a server snapshot, keeping pending choices and staged secrets", () => {
        const next = ConfigReducer(
            { socketPort: 1, serverAddress: "typed", startMinimized: true, password: "staged" },
            configSnapshotApplied({
                authority: AUTHORITY,
                readSeq: null,
                values: { socketPort: 1234, serverAddress: "https://server.example", autoCaffeinate: true },
                keep: ["serverAddress"],
                diagnostics: []
            })
        );
        // startMinimized is not in the snapshot, so it goes; the pending serverAddress keeps its choice.
        expect(next).toEqual({ socketPort: 1234, serverAddress: "typed", autoCaffeinate: true, password: "staged" });
    });

    it("shows given values and removes settings that do not exist", () => {
        const next = ConfigReducer(
            { serverAddress: "optimistic", autoCaffeinate: true },
            showConfigValues([
                { name: "serverAddress", value: "previous", existed: true },
                { name: "autoCaffeinate", value: undefined, existed: false }
            ])
        );
        expect(next).toEqual({ serverAddress: "previous" });
    });

    it("rejects invalid runtime payloads and non-persisting secret injection", () => {
        const invalidPort = ConfigReducer(
            {},
            setConfig({ name: "socketPort", value: "1234", saveToDb: true } as never)
        );
        const unknownKey = ConfigReducer(
            invalidPort,
            setConfig({ name: "removed_plugin_setting", value: true, saveToDb: true } as never)
        );
        const injectedSecret = ConfigReducer(
            unknownKey,
            setConfig({ name: "password", value: "not-from-a-server", saveToDb: false })
        );

        expect(injectedSecret).toEqual({});
    });

    it("ignores malformed actions without throwing", () => {
        expect(ConfigReducer({}, { type: setConfig.type, payload: null } as never)).toEqual({});
        expect(ConfigReducer({}, { type: showConfigValues.type, payload: null } as never)).toEqual({});
        expect(
            ConfigReducer({}, showConfigValues([{ name: "socketPort", value: "not-a-number", existed: true } as never]))
        ).toEqual({});
    });

    it("forgets only reviewed write-only values after a confirmed save", () => {
        const next = ConfigReducer(
            { password: "staged", serverAddress: "https://example.test" },
            clearWriteOnlyConfig(["password", "serverAddress"])
        );

        expect(next).toEqual({ serverAddress: "https://example.test" });
    });
});
