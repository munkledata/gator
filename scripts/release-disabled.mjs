console.error(
    [
        "Local release commands intentionally cannot sign, notarize, or publish.",
        "Production candidates are created only by the protected-tag GitHub workflow and remain draft releases.",
        "Use `npm run build` for a local ad-hoc package or `npm run package:smoke` for package verification.",
    ].join("\n"),
);

process.exitCode = 1;
