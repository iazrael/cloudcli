import { useEffect } from 'react';
import type { RefObject } from 'react';

import { isTopEscapeLayer } from '@/shared/utils';

/**
 * Dismisses a modal or overlay when Escape is pressed and `dialogRef.current`
 * is the topmost Escape-dismissible layer. Used by UnifiedImageViewer (via
 * ImageViewerModalShell) and CodeEditorMediaPreview.
 */
export function useTopEscapeLayer(
  dialogRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  onClose: () => void,
): void {
  useEffect(() => {
    if (!enabled) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && isTopEscapeLayer(dialogRef.current)) {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [dialogRef, enabled, onClose]);
}
