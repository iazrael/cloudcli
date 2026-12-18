import { createContext, useContext } from 'react';

/** Keep the workspace and tab bar independent of transfer progress updates. */
export const DownloadPluginContext = createContext(false);

/** Workspace tabs read the device-local plugin installation state. */
export function useDownloadPlugin() {
  return useContext(DownloadPluginContext);
}
