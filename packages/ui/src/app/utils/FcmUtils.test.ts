import { describe, it, expect } from "vitest";
import { parseFcmServiceAccountFile } from "./FcmUtils";

describe("parseFcmServiceAccountFile", () => {
    const validObj = {
        project_id: "my-project",
        client_email: "svc@my-project.iam.gserviceaccount.com",
        private_key: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n"
    };
    const canonicalCredential = {
        projectId: validObj.project_id,
        clientEmail: validObj.client_email,
        privateKey: validObj.private_key
    };

    it("projects the three Firebase file fields into canonical service-account input", () => {
        expect(parseFcmServiceAccountFile(JSON.stringify(validObj))).toEqual(canonicalCredential);
    });

    it("drops unused file fields from the privileged request projection", () => {
        expect(parseFcmServiceAccountFile(JSON.stringify({
            ...validObj,
            type: "service_account",
            private_key_id: "PRIVATE_EXTRA_FILE_FIELD",
            client_id: "PRIVATE_UNUSED_CLIENT_ID"
        }))).toEqual(canonicalCredential);
    });

    it("returns null for a non-JSON string", () => {
        expect(parseFcmServiceAccountFile("not json {")).toBeNull();
    });

    it("returns null for an empty string", () => {
        expect(parseFcmServiceAccountFile("")).toBeNull();
    });

    it("returns null when project_id is missing", () => {
        const { project_id, ...rest } = validObj;
        void project_id;
        expect(parseFcmServiceAccountFile(JSON.stringify(rest))).toBeNull();
    });

    it("returns null when client_email is missing", () => {
        const { client_email, ...rest } = validObj;
        void client_email;
        expect(parseFcmServiceAccountFile(JSON.stringify(rest))).toBeNull();
    });

    it("returns null when private_key is missing", () => {
        const { private_key, ...rest } = validObj;
        void private_key;
        expect(parseFcmServiceAccountFile(JSON.stringify(rest))).toBeNull();
    });

    it("returns null for a valid-JSON but empty object", () => {
        expect(parseFcmServiceAccountFile("{}")).toBeNull();
    });
});
