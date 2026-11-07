import { describe, it, expect } from "vitest";
import ConfigReducer, {
    clearWriteOnlyConfig,
    restoreConfigAfterFailure,
    setConfig,
    setConfigBulk
} from "./ConfigSlice";

describe("ConfigSlice", () => {
    it("updates one value without performing side effects in the reducer", () => {
        expect(ConfigReducer({}, setConfig({ name: "serverAddress", value: "bar" })))
            .toEqual({ serverAddress: "bar" });
    });

    it("leaves an unchanged state object intact", () => {
        const previous = { serverAddress: "bar" };
        expect(ConfigReducer(previous, setConfig({ name: "serverAddress", value: "bar" }))).toBe(previous);
    });

    it("applies bulk server and local values as pure state changes", () => {
        const next = ConfigReducer(
            {},
            setConfigBulk([
                { name: "socketPort", value: 1234 },
                { name: "autoCaffeinate", value: true, saveToDb: false }
            ])
        );
        expect(next).toEqual({ socketPort: 1234, autoCaffeinate: true });
    });

    it("restores existing keys and removes keys introduced by failed writes", () => {
        const next = ConfigReducer(
            { serverAddress: "optimistic", autoCaffeinate: true },
            restoreConfigAfterFailure([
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

    it("ignores malformed bulk arrays without throwing or discarding valid items", () => {
        const malformedAction = {
            type: setConfigBulk.type,
            payload: [
                null,
                { name: "removed_plugin_setting", value: true },
                { name: "socketPort", value: "not-a-number" },
                { name: "autoCaffeinate", value: true }
            ]
        } as never;

        expect(() => ConfigReducer({}, malformedAction)).not.toThrow();
        expect(ConfigReducer({}, malformedAction)).toEqual({ autoCaffeinate: true });
        expect(ConfigReducer({}, { type: setConfigBulk.type, payload: null } as never)).toEqual({});
        expect(ConfigReducer({}, { type: setConfig.type, payload: null } as never)).toEqual({});
    });

    it("forgets only reviewed write-only values after a confirmed save", () => {
        const next = ConfigReducer(
            { password: "staged", serverAddress: "https://example.test" },
            clearWriteOnlyConfig(["password", "serverAddress"])
        );

        expect(next).toEqual({ serverAddress: "https://example.test" });
    });
});
