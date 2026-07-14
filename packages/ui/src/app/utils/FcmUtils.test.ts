import { describe, it, expect } from "vitest";
import { isValidServiceAccount } from "./FcmUtils";

// isValidServiceAccount parses the string as JSON and requires the three keys
// present on a Firebase service-account file: project_id, client_email, private_key.
describe("isValidServiceAccount", () => {
    const validObj = {
        project_id: "my-project",
        client_email: "svc@my-project.iam.gserviceaccount.com",
        private_key: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n"
    };

    it("returns true when all three required keys are present", () => {
        expect(isValidServiceAccount(JSON.stringify(validObj))).toBe(true);
    });

    it("ignores extra keys as long as the required three exist", () => {
        expect(isValidServiceAccount(JSON.stringify({ ...validObj, type: "service_account", extra: 1 }))).toBe(true);
    });

    it("returns false for a non-JSON string", () => {
        expect(isValidServiceAccount("not json {")).toBe(false);
    });

    it("returns false for an empty string", () => {
        expect(isValidServiceAccount("")).toBe(false);
    });

    it("returns false when project_id is missing", () => {
        const { project_id, ...rest } = validObj;
        void project_id;
        expect(isValidServiceAccount(JSON.stringify(rest))).toBe(false);
    });

    it("returns false when client_email is missing", () => {
        const { client_email, ...rest } = validObj;
        void client_email;
        expect(isValidServiceAccount(JSON.stringify(rest))).toBe(false);
    });

    it("returns false when private_key is missing", () => {
        const { private_key, ...rest } = validObj;
        void private_key;
        expect(isValidServiceAccount(JSON.stringify(rest))).toBe(false);
    });

    it("returns false for a valid-JSON but empty object", () => {
        expect(isValidServiceAccount("{}")).toBe(false);
    });
});
