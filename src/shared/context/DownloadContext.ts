import { createContext } from 'react';

import type { SignedMediaSource } from '@/shared/types';

/** Workspace download command. Standalone viewers (such as exports) retain their local save path. */
export const DownloadContext = createContext<((source: SignedMediaSource, name: string) => void) | null>(null);
