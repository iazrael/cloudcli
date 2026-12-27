import { userDb } from '@/modules/database/index.js';

/** Used by user and voice to check the first active account for appliance settings. */
export function isFirstActiveUser(userId: number | string | null | undefined): boolean {
  const ownerId = userDb.getFirstUser()?.id;
  return ownerId != null && userId != null && String(ownerId) === String(userId);
}
