const ABBREVIATIONS = [
    { divisor: 1_000_000_000_000, suffix: 't' },
    { divisor: 1_000_000_000, suffix: 'b' },
    { divisor: 1_000_000, suffix: 'm' },
    { divisor: 1_000, suffix: 'k' },
] as const;

export const formatNumber = (value: number): string => {
    if (!Number.isFinite(value) || value <= 1000) {
        return String(value);
    }

    let unitIndex = ABBREVIATIONS.findIndex(({ divisor }) => value >= divisor);
    let unit = ABBREVIATIONS[unitIndex];
    let tenths = Math.round(value / (unit.divisor / 10));

    if (tenths >= 10_000 && unitIndex > 0) {
        unitIndex -= 1;
        unit = ABBREVIATIONS[unitIndex];
        tenths = Math.round(value / (unit.divisor / 10));
    }

    return `${(tenths / 10).toFixed(1)}${unit.suffix}`;
};
