/**
 * Sign-up is open to anyone with a Google account, so a member is either one of the owner's friends in WineLog, or
 * somebody the owner doesn't know: a guest. Guests have their own weekly runs and share their own part of the AI
 * budget and the photo storage, so that strangers can never use up what the owner's friends need.
 *
 * Nothing is stored for it: becoming friends with the owner, or no longer being friends, counts from the next request.
 */

/** Every guest's id, for use inside a larger statement. */
export const GUEST_IDS_SQL = `SELECT g.id FROM app_users g WHERE g.role='member' AND NOT EXISTS(
  SELECT 1 FROM friendships gf JOIN app_users go ON go.id=gf.user_id AND go.role='owner' WHERE gf.friend_id=g.id)`;

export async function isGuest(db: D1Database, userId: string) {
  return Boolean(await db.prepare(`SELECT 1 WHERE ? IN (${GUEST_IDS_SQL})`).bind(userId).first());
}

export async function guestsAmong(db: D1Database, userIds: string[]) {
  const rows = await db
    .prepare(`SELECT value AS id FROM json_each(?) WHERE value IN (${GUEST_IDS_SQL})`)
    .bind(JSON.stringify(userIds))
    .all<{ id: string }>();
  return new Set(rows.results.map((row) => row.id));
}
