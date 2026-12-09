import type { Plugin } from '@/shared/types';

function providerMatches(patterns: string[] | undefined, provider: string): boolean {
  if (!patterns || patterns.length === 0) return true;
  const normalized = provider.trim().toLowerCase();
  return patterns.some((pattern) => pattern === '*' || pattern.toLowerCase() === normalized);
}

/**
 * Returns enabled `permission-card` plugins that handle pending tool approval
 * cards for the given provider.
 */
export function findPermissionCardPlugins(plugins: Plugin[], provider: string): Plugin[] {
  return plugins.filter(
    (plugin) =>
      plugin.enabled
      && plugin.slot === 'permission-card'
      && providerMatches(plugin.permissionCardProviders, provider),
  );
}
