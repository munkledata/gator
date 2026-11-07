import { useCallback, useEffect, useRef } from 'react';

/**
 * A control that is disabled while its setting saves loses keyboard focus to the page. Call the
 * returned function when the save starts. When `saving` ends and focus is still on the page (nothing
 * else took it meanwhile), focus goes back to the element that had it.
 */
export const useSaveFocusReturn = (saving: boolean): (() => void) => {
    const rememberedRef = useRef<HTMLElement | null>(null);

    useEffect(() => {
        if (saving) return;
        const remembered = rememberedRef.current;
        rememberedRef.current = null;
        const active = document.activeElement;
        if (remembered?.isConnected && (active === null || active === document.body)) {
            remembered.focus({ preventScroll: true });
        }
    }, [saving]);

    return useCallback(() => {
        const active = document.activeElement;
        rememberedRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
    }, []);
};
