import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import type { NavigateFunction, NavigateOptions, To } from 'react-router-dom';

import { getIsPWA } from '@/shared/hooks/useDeviceSettings';

/**
 * Wraps React Router's `useNavigate` so in-app route transitions inside an installed
 * standalone PWA replace the current history entry instead of pushing a back-stack
 * entry that would arm iOS WebKit's native screen-edge back swipe.
 */
export function useStandaloneReplaceNavigate(): NavigateFunction {
  const rawNavigate = useNavigate();

  return useMemo<NavigateFunction>(() => {
    function navigate(to: To, options?: NavigateOptions): void;
    function navigate(delta: number): void;
    function navigate(toOrDelta: To | number, options?: NavigateOptions): void {
      if (typeof toOrDelta === 'number') {
        rawNavigate(toOrDelta);
        return;
      }
      const shouldReplace = Boolean(options?.replace) || getIsPWA();
      if (shouldReplace) {
        rawNavigate(toOrDelta, { ...options, replace: true });
        return;
      }
      if (options !== undefined) {
        rawNavigate(toOrDelta, options);
        return;
      }
      rawNavigate(toOrDelta);
    }

    return navigate;
  }, [rawNavigate]);
}
