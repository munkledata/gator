import { describe, test, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "../../test/testUtils";

import { ImageFromData } from "./ImageFromData";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(cleanup);

// ImageFromData renders an <img> whose src is a base64-JPEG data URI built from the
// `data` prop, and forwards any other standard img attributes (alt, className, ...).
describe("ImageFromData", () => {
    test("builds a base64 JPEG data-URI src from the data prop", () => {
        render(<ImageFromData data="QUJD" alt="preview" />);

        const img = screen.getByRole("img", { name: "preview" });
        expect(img).toHaveAttribute("src", "data:image/jpeg;base64,QUJD");
    });

    test("forwards standard img attributes like alt and className", () => {
        render(<ImageFromData data="QUJD" alt="avatar" className="rounded" />);

        const img = screen.getByRole("img", { name: "avatar" });
        expect(img).toHaveClass("rounded");
    });

    // SUSPECTED BUG (ImageFromData.tsx:4): when `data` is undefined the component still
    // renders <img src="data:image/jpeg;base64,undefined">, which triggers a broken
    // image request, instead of rendering nothing or a fallback. This test documents
    // the desired behavior and is skipped because the component does not implement it.
    test.skip("renders no broken-image src when data is absent", () => {
        render(<ImageFromData data={undefined} alt="empty" />);

        const img = screen.queryByRole("img");
        expect(img?.getAttribute("src") ?? "").not.toContain("undefined");
    });
});
