import { test } from "node:test";
import assert from "node:assert/strict";
import { MalformedMultipartError, multipartClientError } from "../src/api/multipartUpload";

test("multipartClientError turns each limit code into a closed 413 that keeps the limit message", () => {
    for (const code of [
        "BBD_MULTIPART_LIMIT",
        "FST_PARTS_LIMIT",
        "FST_FILES_LIMIT",
        "FST_FIELDS_LIMIT",
        "FST_REQ_FILE_TOO_LARGE"
    ]) {
        const error = Object.assign(new Error("multipart upload exceeds the files limit"), { code });
        assert.deepEqual(
            multipartClientError(error),
            {
                statusCode: 413,
                closeConnection: true,
                body: {
                    status: 413,
                    message: "Payload Too Large",
                    error: {
                        type: "multipart_limit",
                        retryable: false,
                        message: "multipart upload exceeds the files limit"
                    }
                }
            },
            code
        );
    }
});

test("multipartClientError turns a bad multipart body into one closed 400 with a fixed message", () => {
    const badBodies: Error[] = [
        ...["FST_PROTO_VIOLATION", "FST_INVALID_MULTIPART_CONTENT_TYPE", "FST_INVALID_JSON_FIELD_ERROR"].map(code =>
            Object.assign(new Error("parser detail that is never sent"), { code })
        ),
        // Errors without a code are recognized by their message: one example for each alternative
        // in the regex, including MalformedMultipartError and the routes' "Premature close while ..."
        // errors. If one of these texts stops matching, the upload routes answer 500 instead of 400.
        new MalformedMultipartError(),
        new Error("Unexpected end of form"),
        new Error("Unexpected end of multipart data"),
        new Error("Part terminated early due to unexpected end of multipart data"),
        new Error("Premature close while parsing multipart file"),
        new Error("Premature close while staging multipart file"),
        new Error("Malformed part header"),
        new Error("Multipart: Boundary not found")
    ];
    for (const error of badBodies) {
        assert.deepEqual(
            multipartClientError(error),
            {
                statusCode: 400,
                closeConnection: true,
                body: {
                    status: 400,
                    message: "Bad Request",
                    error: {
                        type: "malformed_multipart",
                        retryable: false,
                        message: "malformed multipart/form-data body"
                    }
                }
            },
            error.message
        );
    }
});

test("multipartClientError leaves every other error to the route", () => {
    for (const error of [
        new Error("disk full"),
        Object.assign(new Error("permission denied"), { code: "EACCES" }),
        Object.assign(new Error("files limit"), { code: 413 }),
        "not an Error"
    ]) {
        assert.equal(multipartClientError(error), undefined, String(error));
    }
});
