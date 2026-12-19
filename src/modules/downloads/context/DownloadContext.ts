import { createContext } from 'react';

import type { SignedMediaSource } from '@/shared/types';

/**
 * Used by the chat, code-editor, file-tree, and project-workspace modules plus
 * shared viewers to submit a `(source, name)` download request; the downloads
 * module owns the context and DownloadHost provides its implementation.
 */
export const DownloadContext = createContext<((source: SignedMediaSource, name: string) => void) | null>(null);
