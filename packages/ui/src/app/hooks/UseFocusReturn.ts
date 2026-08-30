import { useCallback, useEffect, useRef } from 'react';
import type React from 'react';

/**
 * Remembers the element that opened a dialog and restores focus after it closes.
 *
 * Closed menu items are either removed or retained only for their exit transition,
 * so callers provide a persistent fallback (normally the menu's trigger button).
 */
export const useFocusReturn = <T extends HTMLElement>(
    fallbackRef: React.RefObject<T | null>
): { captureFocus: () => void; restoreFocus: () => void } => {
    const openerRef = useRef<HTMLElement | null>(null);
    const restoreTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const captureFocus = useCallback((): void => {
        if (restoreTimerRef.current !== null) {
            clearTimeout(restoreTimerRef.current);
            restoreTimerRef.current = null;
        }
        openerRef.current = document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
    }, []);

    const restoreFocus = useCallback((): void => {
        const opener = openerRef.current;
        openerRef.current = null;
        if (restoreTimerRef.current !== null) clearTimeout(restoreTimerRef.current);
        restoreTimerRef.current = setTimeout(() => {
            restoreTimerRef.current = null;
            // Mantine keeps a closed Menu.Item in the DOM during its transition,
            // but it is no longer an available focus target. Menu-launched dialogs
            // therefore always return to their persistent menu trigger.
            const openerIsAvailable = opener?.isConnected && opener.getAttribute('role') !== 'menuitem';
            const target = openerIsAvailable ? opener : fallbackRef.current;
            target?.focus({ preventScroll: true });
        }, 0);
    }, [fallbackRef]);

    useEffect(() => () => {
        if (restoreTimerRef.current !== null) clearTimeout(restoreTimerRef.current);
    }, []);

    return { captureFocus, restoreFocus };
};
