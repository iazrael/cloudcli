import { useEffect, useState } from 'react';

import { api } from '@/shared/api';

/** Workspace navigation follows the server switch, including settings saves. */
export function useExecutionEnabled() {
  // Hide the entry until the server confirms that orchestration is enabled.
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    const changed = () => {
      void load();
    };
    let version = 0;
    async function load() {
      const request = ++version;
      try {
        const response = await api.executions.settings();
        if (!response.ok) throw new Error(String(response.status));
        const settings = await response.json();
        if (request === version) setEnabled(settings.enabled === true);
      } catch (error) {
        console.warn('[Execution] Settings unavailable', error);
        if (request === version) setEnabled(false);
      }
    }
    void load();
    window.addEventListener('executionSettingsChanged', changed);
    return () => {
      version++;
      window.removeEventListener('executionSettingsChanged', changed);
    };
  }, []);
  return enabled;
}
