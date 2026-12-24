import { ApiError, type Member } from './common';

/**
 * Limits on how often the app can be called, now that anyone can join. They are far above what a person does, and are
 * there for scripts: Cloudflare bills for requests and for rows written, and a full database would stop everyone.
 */

/** Cloudflare's rate limiting binding (wrangler.jsonc). Absent in unit tests. */
type RateLimiter = { limit: (options: { key: string }) => Promise<{ success: boolean }> };
export type RequestLimitEnv = { SIGN_IN_LIMIT?: RateLimiter; MEMBER_LIMIT?: RateLimiter };

/** Changes one member can make in a day (UTC). */
export const CHANGES_PER_DAY = 2000;

/** A limiter that can't answer never stands in anyone's way. */
async function within(limiter: RateLimiter | undefined, key: string | null) {
  if (!limiter || !key) return true;
  return limiter.limit({ key }).then(
    (result) => result.success,
    () => true,
  );
}

/** Who is asking, before anyone signs in. An IPv6 connection has a whole /64 of addresses, so only that half counts. */
function visitor(request: Request) {
  const address = request.headers.get('CF-Connecting-IP');
  return address?.includes(':') ? address.split(':').slice(0, 4).join(':') : address;
}

/** Anyone can start a sign-in, and each start is kept in the database for ten minutes. */
export const signInAllowed = (request: Request, env: RequestLimitEnv) => within(env.SIGN_IN_LIMIT, visitor(request));

/** Every request of a member, photos included, and every change they make. The owner is never held back. */
export async function withinLimits(request: Request, env: RequestLimitEnv & { DB: D1Database }, member: Member) {
  if (member.role === 'owner') return;
  if (!(await within(env.MEMBER_LIMIT, member.id)))
    throw new ApiError(429, 'That was a lot at once. Wait a minute, then try again.');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) await countChange(env.DB, member.id);
}

/** Counts one change by a member, and refuses it once they have made a day's worth. */
export async function countChange(db: D1Database, userId: string, now = new Date()) {
  const row = await db
    .prepare(
      `INSERT INTO member_changes(user_id,day,changes) VALUES(?,?,1)
       ON CONFLICT(user_id) DO UPDATE SET changes=CASE WHEN day=excluded.day THEN changes+1 ELSE 1 END,day=excluded.day
       RETURNING changes`,
    )
    .bind(userId, now.toISOString().slice(0, 10))
    .first<{ changes: number }>();
  if (Number(row?.changes) > CHANGES_PER_DAY)
    throw new ApiError(429, 'You’ve made more changes today than WineLog takes in one day. Please continue tomorrow.');
}
