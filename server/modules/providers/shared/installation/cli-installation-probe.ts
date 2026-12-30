/**
 * Negative engine-path lookups expire so a newly installed provider becomes
 * available without restarting CloudCLI. Retain the existing constant path.
 */
export const DEFAULT_NEGATIVE_PROBE_TTL_MS = 120_000;
