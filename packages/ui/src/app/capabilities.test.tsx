import { afterEach, expect, test, vi } from "vitest";
import { ADMIN_CAPABILITY_MATRIX_FIXTURE } from "@bluebubbles/admin-contract";

const { getCapabilityMatrix } = vi.hoisted(() => ({ getCapabilityMatrix: vi.fn() }));
vi.mock("lib/adminContractClient", () => ({ adminContractClient: { getCapabilityMatrix } }));
vi.mock("lib/apiClient", () => ({ onEvent: vi.fn(), offEvent: vi.fn() }));

import { daemonConnected, daemonDisconnected } from "lib/daemonConnection";
import { act, cleanup, render, screen } from "../test/testUtils";
import { CapabilityMatrixProvider, useCapabilityMatrix } from "./capabilities";

afterEach(cleanup);

const Probe = () => {
    const { status, matrix } = useCapabilityMatrix();
    return <p>{`${status}: ${matrix?.runtime.deploymentMode ?? "none"}`}</p>;
};

const reconnect = (): void => act(() => {
    daemonDisconnected();
    daemonConnected();
});

test("the capability matrix is read again after a reconnect, and not after the provider unmounts", async () => {
    // The first connect; the reconnects below come after it.
    daemonConnected();
    getCapabilityMatrix
        .mockResolvedValueOnce(ADMIN_CAPABILITY_MATRIX_FIXTURE)
        .mockResolvedValueOnce({
            ...ADMIN_CAPABILITY_MATRIX_FIXTURE,
            runtime: { ...ADMIN_CAPABILITY_MATRIX_FIXTURE.runtime, deploymentMode: "electron_development" }
        });
    const { unmount } = render(<CapabilityMatrixProvider><Probe /></CapabilityMatrixProvider>);
    expect(await screen.findByText("ready: packaged")).toBeInTheDocument();

    reconnect();
    expect(await screen.findByText("ready: electron_development")).toBeInTheDocument();
    expect(getCapabilityMatrix).toHaveBeenCalledTimes(2);

    unmount();
    reconnect();
    expect(getCapabilityMatrix).toHaveBeenCalledTimes(2);
});
