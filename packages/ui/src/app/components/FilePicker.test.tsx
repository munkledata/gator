import { describe, test, expect, vi, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../test/testUtils";

import FilePicker from "./FilePicker";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(cleanup);

// FilePicker is a class component: a hidden <input type=file> driven by a read-only
// Mantine TextInput, plus an optional Clear button. Selecting files fills the text
// input with the joined file names and fires onFileChange; Clear empties it and fires
// onClear. No IPC/store, so plain Mantine wiring is all that's needed.
describe("FilePicker", () => {
    const noop = () => undefined;

    test("renders a visible input label and named choose and clear buttons", () => {
        renderWithProviders(
            <FilePicker placeholder="Pick a file" onFileChange={noop} onClear={noop} />
        );

        expect(screen.getByLabelText("Pick a file")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Choose file" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Clear" })).toBeInTheDocument();
    });

    test("hides the Clear button when hideClearButton is set", () => {
        renderWithProviders(
            <FilePicker placeholder="Pick a file" hideClearButton onFileChange={noop} onClear={noop} />
        );

        expect(screen.queryByRole("button", { name: "Clear" })).not.toBeInTheDocument();
    });

    test("uses a custom clear button label", () => {
        renderWithProviders(
            <FilePicker
                placeholder="Pick a file"
                clearButtonLabel="Reset"
                onFileChange={noop}
                onClear={noop}
            />
        );

        expect(screen.getByRole("button", { name: "Reset" })).toBeInTheDocument();
    });

    test("selecting a file fills the input and calls onFileChange with the file list", async () => {
        const onFileChange = vi.fn();
        renderWithProviders(
            <FilePicker placeholder="Pick a file" onFileChange={onFileChange} onClear={noop} />
        );

        const fileInput = screen.getByTestId("Pick a file");
        const file = new File(["hello"], "config.json", { type: "application/json" });
        await userEvent.upload(fileInput, file);

        expect(onFileChange).toHaveBeenCalledTimes(1);
        expect(onFileChange.mock.calls[0][0]).toHaveLength(1);
        expect(onFileChange.mock.calls[0][0][0].name).toBe("config.json");
        expect(screen.getByPlaceholderText("Pick a file")).toHaveValue("config.json");
    });

    test("selecting multiple files joins their names in the input", async () => {
        const onFileChange = vi.fn();
        renderWithProviders(
            <FilePicker placeholder="Pick a file" multipleFiles onFileChange={onFileChange} onClear={noop} />
        );

        const fileInput = screen.getByTestId("Pick a file");
        const a = new File(["a"], "a.txt", { type: "text/plain" });
        const b = new File(["b"], "b.txt", { type: "text/plain" });
        await userEvent.upload(fileInput, [a, b]);

        expect(screen.getByPlaceholderText("Pick a file")).toHaveValue("a.txt, b.txt");
        expect(onFileChange.mock.calls[0][0]).toHaveLength(2);
    });

    test("Clear works from the keyboard, empties the input, and calls onClear", async () => {
        const onClear = vi.fn();
        renderWithProviders(
            <FilePicker placeholder="Pick a file" onFileChange={noop} onClear={onClear} />
        );

        const fileInput = screen.getByTestId("Pick a file");
        await userEvent.upload(fileInput, new File(["x"], "x.txt", { type: "text/plain" }));
        expect(screen.getByPlaceholderText("Pick a file")).toHaveValue("x.txt");

        const clearButton = screen.getByRole("button", { name: "Clear" });
        clearButton.focus();
        await userEvent.keyboard("{Enter}");

        expect(onClear).toHaveBeenCalledTimes(1);
        expect(screen.getByPlaceholderText("Pick a file")).toHaveValue("");
    });

    test("the read-only filename input does not act as a second pointer-only trigger", async () => {
        renderWithProviders(
            <FilePicker placeholder="Pick a file" onFileChange={noop} onClear={noop} />
        );

        const fileInput = screen.getByTestId("Pick a file") as HTMLInputElement;
        const clickSpy = vi.spyOn(fileInput, "click");

        await userEvent.click(screen.getByPlaceholderText("Pick a file"));

        expect(clickSpy).not.toHaveBeenCalled();
    });

    test("the named choose button opens the hidden file picker from the keyboard", async () => {
        renderWithProviders(
            <FilePicker placeholder="Pick a file" onFileChange={noop} onClear={noop} />
        );

        const fileInput = screen.getByTestId("Pick a file") as HTMLInputElement;
        const clickSpy = vi.spyOn(fileInput, "click");
        const chooseButton = screen.getByRole("button", { name: "Choose file" });
        chooseButton.focus();

        await userEvent.keyboard("{Enter}");

        expect(clickSpy).toHaveBeenCalledTimes(1);
    });
});
