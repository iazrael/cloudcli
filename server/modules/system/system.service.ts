/** Legacy web clients expect a failure flag and a printable error string. */
export const SYSTEM_UPDATE_DISABLED = {
  success: false,
  error: 'Web updates are disabled. Update CloudCLI on the server.',
} as const;
