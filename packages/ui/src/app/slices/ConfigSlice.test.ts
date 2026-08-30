import { describe, it, expect } from "vitest";
import ConfigReducer, {
    clearWriteOnlyConfig,
    restoreConfigAfterFailure,
    setConfig,
    setConfigBulk
} from "./ConfigSlice";

describe("ConfigSlice", () => {
    it("updates one value without performing side effects in the reducer", () => {
        expect(ConfigReducer({}, setConfig({ name: "server_address", value: "bar" })))
            .toEqual({ server_address: "bar" });
    });

    it("leaves an unchanged state object intact", () => {
        const previous = { server_address: "bar" };
        expect(ConfigReducer(previous, setConfig({ name: "server_address", value: "bar" }))).toBe(previous);
    });

    it("applies bulk server and local values as pure state changes", () => {
        const next = ConfigReducer(
            {},
            setConfigBulk([
                { name: "socket_port", value: 1234 },
                { name: "auto_caffeinate", value: true, saveToDb: false }
            ])
        );
        expect(next).toEqual({ socket_port: 1234, auto_caffeinate: true });
    });

    it("restores existing keys and removes keys introduced by failed writes", () => {
        const next = ConfigReducer(
            { server_address: "optimistic", auto_caffeinate: true },
            restoreConfigAfterFailure([
                { name: "server_address", value: "previous", existed: true },
                { name: "auto_caffeinate", value: undefined, existed: false }
            ])
        );
        expect(next).toEqual({ server_address: "previous" });
    });

    it("rejects invalid runtime payloads and non-persisting secret injection", () => {
        const invalidPort = ConfigReducer(
            {},
            setConfig({ name: "socket_port", value: "1234", saveToDb: true } as never)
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
                { name: "socket_port", value: "not-a-number" },
                { name: "auto_caffeinate", value: true }
            ]
        } as never;

        expect(() => ConfigReducer({}, malformedAction)).not.toThrow();
        expect(ConfigReducer({}, malformedAction)).toEqual({ auto_caffeinate: true });
        expect(ConfigReducer({}, { type: setConfigBulk.type, payload: null } as never)).toEqual({});
        expect(ConfigReducer({}, { type: setConfig.type, payload: null } as never)).toEqual({});
    });

    it("forgets only reviewed write-only values after a confirmed save", () => {
        const next = ConfigReducer(
            { password: "staged", server_address: "https://example.test" },
            clearWriteOnlyConfig(["password", "server_address"])
        );

        expect(next).toEqual({ server_address: "https://example.test" });
    });
});
