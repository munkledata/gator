import { z } from "zod";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import { exactUrl } from "./exactUrl";
import {
    URL_PREVIEW_MAX_DESCRIPTION_CODE_POINTS,
    URL_PREVIEW_MAX_IMAGE_BYTES,
    URL_PREVIEW_MAX_IMAGE_DATA_URL_LENGTH,
    URL_PREVIEW_MAX_SITE_NAME_CODE_POINTS,
    URL_PREVIEW_MAX_TITLE_CODE_POINTS,
    URL_PREVIEW_MAX_URL_LENGTH,
    urlPreviewFailureContract,
    type UrlPreviewFailureType,
    type UrlPreviewProxy
} from "../../networking/urlPreviewProxy";

const boundedCodePoints = (max: number) =>
    z.string().refine(value => [...value].length <= max, { message: `must contain at most ${max} code points` });

function isStandardHttpUrl(value: string): boolean {
    try {
        const url = new URL(value);
        return (
            (url.protocol === "http:" || url.protocol === "https:") &&
            url.username === "" &&
            url.password === "" &&
            url.port === ""
        );
    } catch {
        return false;
    }
}

const PreviewUrlSchema = z
    .string()
    .min(1)
    .max(URL_PREVIEW_MAX_URL_LENGTH)
    .check(exactUrl())
    .refine(value => value.trim() === value, { message: "must not contain surrounding whitespace" })
    .refine(isStandardHttpUrl, { message: "must use HTTP(S), no credentials, and the scheme's standard port" });

export const UrlPreviewInputSchema = z
    .object({
        url: PreviewUrlSchema
    })
    .strict();

const IMAGE_DATA_URL_PATTERN = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);

function isCanonicalBoundedImageDataUrl(value: string): boolean {
    const match = IMAGE_DATA_URL_PATTERN.exec(value);
    const mime = match?.[1];
    const encoded = match?.[2];
    if (!mime || !encoded || encoded.length % 4 !== 0) return false;

    const decoded = Buffer.from(encoded, "base64");
    if (
        decoded.length < JPEG_SIGNATURE.length ||
        decoded.length > URL_PREVIEW_MAX_IMAGE_BYTES ||
        decoded.toString("base64") !== encoded
    ) {
        return false;
    }
    if (mime === "jpeg") return decoded.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE);
    return decoded.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

const ImageDataUrlSchema = z
    .string()
    .max(URL_PREVIEW_MAX_IMAGE_DATA_URL_LENGTH)
    .regex(IMAGE_DATA_URL_PATTERN)
    .refine(isCanonicalBoundedImageDataUrl, {
        message: "must contain canonical bounded JPEG or PNG bytes matching the declared MIME type"
    });

export const UrlPreviewResultSchema = z
    .object({
        url: PreviewUrlSchema,
        title: boundedCodePoints(URL_PREVIEW_MAX_TITLE_CODE_POINTS).nullable(),
        description: boundedCodePoints(URL_PREVIEW_MAX_DESCRIPTION_CODE_POINTS).nullable(),
        siteName: boundedCodePoints(URL_PREVIEW_MAX_SITE_NAME_CODE_POINTS).nullable(),
        imageDataUrl: ImageDataUrlSchema.nullable()
    })
    .strict();

function errorContract(type: UrlPreviewFailureType, description: string): OperationErrorContract {
    const failure = urlPreviewFailureContract(type);
    return {
        status: failure.status,
        description,
        type,
        retryable: failure.retryable,
        exampleMessage: failure.message,
        fallbackMessage: failure.message
    };
}

const URL_PREVIEW_ERRORS = [
    errorContract("url_preview_blocked", "The requested page failed URL, address, redirect, or content policy."),
    errorContract("url_preview_too_large", "The remote HTML or image exceeded a fixed byte or structure bound."),
    errorContract("url_preview_unavailable", "The bounded preview worker could not complete the remote request.")
];

export interface UrlPreviewOperationDeps {
    proxy: Pick<UrlPreviewProxy, "preview">;
}

export function buildUrlPreviewOperations(deps: UrlPreviewOperationDeps): Operation[] {
    return [
        defineContractOperation({
            name: "url-preview",
            method: "POST",
            path: "/api/v1/url-preview",
            restOnly: true,
            auth: true,
            deviceScopes: ["messages:read"],
            input: UrlPreviewInputSchema,
            outputSchema: UrlPreviewResultSchema,
            errors: URL_PREVIEW_ERRORS,
            examples: [
                {
                    name: "text-preview",
                    input: { url: "https://example.com/article" },
                    output: {
                        url: "https://example.com/article",
                        title: "Example article",
                        description: "A bounded link preview.",
                        siteName: "Example",
                        imageDataUrl: null
                    }
                }
            ],
            summary: "Fetch bounded link metadata and embed a validated preview image",
            handler: (ctx, input) => deps.proxy.preview(input.url, ctx.rateLimitKey)
        })
    ];
}
