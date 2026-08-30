import fs from "node:fs";
import { createFatalProcessErrorHandlers } from "../../src/bootstrap/processErrors";
import { createShellFatalProcessErrorHandlers } from "../../../server/src/processErrors";

const mode = process.argv[2] ?? "";
const logFile = process.argv[3] ?? "";
const append = (message: string): void => {
    fs.appendFileSync(logFile, `${message}\n`);
};

if (mode.startsWith("bbd-")) {
    const handlers = createFatalProcessErrorHandlers({
        logger: {
            fatal(message, ...args) {
                append(`${message}; args=${args.length}`);
            }
        },
        exit: (code) => process.exit(code)
    });
    process.on("unhandledRejection", handlers.unhandledRejection);
    process.on("uncaughtException", handlers.uncaughtException);
} else if (mode.startsWith("shell-")) {
    const handlers = createShellFatalProcessErrorHandlers({
        log: append,
        exit: (code) => process.exit(code)
    });
    process.on("unhandledRejection", handlers.unhandledRejection);
    process.on("uncaughtException", handlers.uncaughtException);
} else {
    throw new Error(`unknown fixture mode: ${mode}`);
}

setImmediate(() => {
    const error = Object.assign(
        new Error(`${mode} sentinel the violet otter left at midnight password=shell-secret /Users/alice/private.txt`),
        { code: "EIO", errno: -5 }
    );
    if (mode.endsWith("rejection")) {
        void Promise.reject(error);
    } else {
        throw error;
    }
});

// Safety backstop: a handler that mistakenly continues makes the fixture visibly fail
// instead of hanging the parent test process.
setTimeout(() => process.exit(99), 2_000);
