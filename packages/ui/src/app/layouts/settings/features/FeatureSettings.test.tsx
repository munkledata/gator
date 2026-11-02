import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, renderWithProviders, screen } from "../../../../test/testUtils";

vi.mock("../../../components/fields/AutoStartMethodField", () => ({
    AutoStartMethodField: () => <div>Auto Start Method field</div>
}));
vi.mock("../../../components/fields/AutoCaffeinateField", () => ({
    AutoCaffeinateField: () => <div>Keep Awake field</div>
}));
vi.mock("../../../components/fields/HideDockIconField", () => ({
    HideDockIconField: () => <div>Dock Icon field</div>
}));
vi.mock("../../../components/fields/StartMinimizedField", () => ({
    StartMinimizedField: () => <div>Start Minimized field</div>
}));
vi.mock("app/components/fields/OpenFindMyOnStartupField", () => ({
    OpenFindMyOnStartupField: () => <div>Open Find My field</div>
}));
vi.mock("app/components/fields/FindMyKeysField", () => ({
    FindMyKeysField: () => <div>Find My Keys field</div>
}));
vi.mock("app/components/fields/MessageBackupField", () => ({
    MessageBackupField: () => <div>Message Backup field</div>
}));
vi.mock("app/components/fields/IMessageRestoredFeaturesField", () => ({
    IMessageRestoredFeaturesField: () => <div>Restored iMessage features field</div>
}));
vi.mock("app/components/fields/AppleScreeningField", () => ({
    AppleScreeningField: () => <div>Apple spam screening field</div>
}));

import { FeatureSettings } from "./FeatureSettings";

afterEach(cleanup);

describe("FeatureSettings", () => {
    test("does not expose the unsupported Always Start via Terminal or Lock Mac preferences", () => {
        renderWithProviders(<FeatureSettings />);

        expect(screen.getByRole("heading", { name: "Features" })).toBeInTheDocument();
        for (const field of [
            "Open Find My field",
            "Find My Keys field",
            "Keep Awake field",
            "Auto Start Method field",
            "Start Minimized field",
            "Dock Icon field",
            "Message Backup field",
            "Restored iMessage features field",
            "Apple spam screening field"
        ]) {
            expect(screen.getByText(field)).toBeInTheDocument();
        }
        expect(screen.queryByRole("checkbox", { name: "Always Start via Terminal" })).not.toBeInTheDocument();
        expect(screen.queryByText(/Lock Mac When Gator Starts/)).not.toBeInTheDocument();
        expect(screen.queryByText("Advanced Feature Settings")).not.toBeInTheDocument();
    });
});
