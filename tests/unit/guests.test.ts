import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import publicWorker from '../../worker/multiUserEntry';
import { adminRoute, observedAiCost } from '../../worker/multiUser/admin';
import { unitsHoldUsd } from '../../worker/multiUser/aiAdmission';
import { authRoute, bindGoogleAccount } from '../../worker/multiUser/auth';
import { guestShares, hash, seconds, settings, stamp, type Member } from '../../worker/multiUser/common';
import { quote, reserve } from '../../worker/multiUser/credits';
import { guestsAmong, isGuest } from '../../worker/multiUser/guests';
import {
  allowanceMessage,
  memberAiAccess,
  memberAiActionAccess,
  reserveMemberAiAllowance,
} from '../../worker/multiUser/memberAccess';
import { CHANGES_PER_DAY, countChange } from '../../worker/multiUser/requestLimits';
import { meteredBucket } from '../../worker/multiUser/storage';
import { billingMonth } from '../../src/lib/usage/billingPeriod';
import { befriendOwner } from './support/befriendOwner';
import { realD1 } from './support/realD1';

// Anyone with a Google account can join. A member who isn't the owner's friend is a guest: these are the things guests
// can use up, and that they never take them from the owner's friends.

let database: ReturnType<typeof realD1>;
const person = (id: string): Member => ({
  id,
  email: `${id}@example.com`,
  display_name: id,
  role: id === 'owner' ? 'owner' : 'member',
  status: 'active',
});
const APP = 'https://wine.example';
const env = () => ({ DB: database.db, AUTH_SECRET: 'a'.repeat(48), APP_URL: APP, OWNER_GOOGLE_SUB: 'the-owner' });

/** One request to the whole app, as a phone or a script sends it. */
const send = (path: string, init: RequestInit, extra: object = {}) =>
  publicWorker.fetch(
    new Request(`${APP}${path}`, init),
    { ...env(), WINE_IMAGES: {}, RESEARCH_QUEUE: {}, ...extra } as never,
    { waitUntil: () => {} } as unknown as ExecutionContext,
  );
async function signIn(who: string) {
  database.sql.prepare('INSERT INTO auth_sessions VALUES(?,?,?)').run(await hash(who), who, seconds() + 3600);
  return { Cookie: `__Host-winelog=${who}`, Origin: APP };
}

function choose(patch: Record<string, unknown>) {
  for (const [key, value] of Object.entries(patch))
    database.sql
      .prepare('UPDATE pilot_settings SET value_json=json_set(value_json,?,json(?)) WHERE id=1')
      .run(`$.${key}`, JSON.stringify(value));
}
function scan(headers: Record<string, string> = {}, photos = 1) {
  const part = (name: string) =>
    `--scan\r\nContent-Disposition: form-data; name="images"; filename="${name}.jpg"\r\nContent-Type: image/jpeg\r\n\r\n${name}\r\n`;
  const body = `${Array.from({ length: photos }, (_, index) => part(`label-${index}`)).join('')}--scan--\r\n`;
  return new Request(`${APP}/api/recognition`, {
    method: 'POST',
    headers: { 'Content-Type': 'multipart/form-data; boundary=scan', Origin: APP, ...headers },
    body,
  });
}
/** Starts a scan and leaves it running, or finishes it. */
async function startScan(who: string, observed?: { usd: number; guestUsd: number }, photos = 1) {
  const q = await quote(scan({}, photos), env(), person(who));
  const headers = { 'X-WineLog-Quote': q.id, 'Idempotency-Key': crypto.randomUUID() };
  return (await reserve(scan(headers, photos), env(), person(who), observed)).operation;
}
const finishAll = () => database.sql.exec("UPDATE credit_operations SET status='complete'");

beforeEach(() => {
  database = realD1();
  for (const id of ['friend', 'stranger', 'other']) {
    database.sql
      .prepare("INSERT INTO app_users(id,email,display_name,role) VALUES(?,?,?,'member')")
      .run(id, `${id}@example.com`, id);
    database.sql.prepare('INSERT INTO credit_wallets(user_id) VALUES(?)').run(id);
  }
  befriendOwner(database.sql, 'friend');
  // Friends of each other, not of the owner.
  database.sql.exec("INSERT INTO friendships(user_id,friend_id) VALUES('stranger','other'),('other','stranger')");
  choose({ memberLimit: 25, cloudflareObservedMonth: stamp().slice(0, 7), cloudflareObservedUsd: 0 });
});
afterEach(() => {
  database.close();
  vi.restoreAllMocks();
});

describe('who is a guest', () => {
  it('is a member who is not the owner’s friend, from the moment that changes', async () => {
    expect(await isGuest(database.db, 'stranger')).toBe(true);
    expect(await isGuest(database.db, 'friend')).toBe(false);
    expect(await isGuest(database.db, 'owner')).toBe(false);
    expect([...(await guestsAmong(database.db, ['owner', 'friend', 'stranger', 'other']))].sort()).toEqual([
      'other',
      'stranger',
    ]);

    befriendOwner(database.sql, 'stranger');
    expect(await isGuest(database.db, 'stranger')).toBe(false);
    database.sql.exec("DELETE FROM friendships WHERE user_id='friend' OR friend_id='friend'");
    expect(await isGuest(database.db, 'friend')).toBe(true);
  });
});

describe('runs a week', () => {
  it('gives guests a number for every feature, also the ones friends use without a limit', async () => {
    const [guest, friend] = await Promise.all(['stranger', 'friend'].map((id) => memberAiAccess(database.db, id)));
    expect(guest.every((item) => item.accessMode === 'allowance')).toBe(true);
    expect(Object.fromEntries(guest.map((item) => [item.action, item.limit]))).toEqual({
      scan_single: 20,
      scan_group: 5,
      scan_batch: 2,
      scan_sheet: 5,
      champagne_extraction: 5,
      wine_deep_search: 1,
      producer_research: 1,
      producer_batch_research: 0,
      vintage_window: 2,
    });
    expect(friend.find((item) => item.action === 'scan_single')).toMatchObject({
      accessMode: 'included',
      remaining: null,
    });
    expect(friend.find((item) => item.action === 'wine_deep_search')).toMatchObject({ limit: 2, remaining: 2 });
  });

  it('refuses the scan after the last one, says when there are more, and lifts it for a friend', async () => {
    database.sql.exec("UPDATE member_ai_action_policies SET guest_weekly_limit=2 WHERE action='scan_single'");
    for (let run = 0; run < 2; run++) {
      const { id } = await startScan('stranger');
      expect(await reserveMemberAiAllowance(database.db, 'stranger', id, 'scan_single')).toMatchObject({
        allowed: true,
        claimed: true,
      });
      finishAll();
    }
    const third = await startScan('stranger');
    expect((await reserveMemberAiAllowance(database.db, 'stranger', third.id, 'scan_single')).allowed).toBe(false);

    const phone = await signIn('stranger');
    const ask = async () => {
      const photo = scan();
      const headers = { ...phone, 'Content-Type': photo.headers.get('Content-Type')! };
      const body = await photo.arrayBuffer();
      return send('/api/credits/quotes?path=/api/recognition', { method: 'POST', headers, body });
    };
    const refused = await ask();
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({
      error:
        'Single wine scan: you’ve used all 2 runs for this week. You get more on Monday. You can still add wines by hand.',
    });
    befriendOwner(database.sql, 'stranger');
    expect((await ask()).status).toBe(200);
  });

  it('refuses a batch before any photo is uploaded, when no run is left for it', async () => {
    database.sql.exec("UPDATE member_ai_action_policies SET guest_weekly_limit=0 WHERE action='scan_batch'");
    const start = async (who: string) => {
      const headers = { ...(await signIn(who)), 'Content-Type': 'application/json' };
      return send('/api/batch-recognition/sessions', { method: 'POST', headers, body: '{"expectedItems":2}' });
    };
    const refused = await start('stranger');
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({
      error: 'Batch scan isn’t part of your account. You can still add wines by hand.',
    });
    expect((await start('friend')).status).toBe(201);
    expect(database.sql.prepare('SELECT owner_id FROM batch_recognition_sessions').all()).toEqual([
      { owner_id: 'friend' },
    ]);
  });

  it('says plainly when a feature has no runs for guests at all', async () => {
    const access = await memberAiActionAccess(database.db, 'stranger', 'producer_batch_research');
    expect(access).toMatchObject({ limit: 0, remaining: 0 });
    expect(allowanceMessage(access)).toBe('Batch producer research isn’t part of your account.');
    expect(allowanceMessage(await memberAiActionAccess(database.db, 'stranger', 'wine_deep_search'))).toBe(
      'Wine Deep Search: you’ve used your run for this week. You get more on Monday.',
    );
  });
});

describe('sharing the AI', () => {
  const refusal = (who: string, observed?: { usd: number; guestUsd: number }, photos?: number) =>
    startScan(who, observed, photos).then(
      () => 'admitted',
      (error: { status: number; message: string }) => `${error.status} ${error.message}`,
    );

  it('keeps guests and friends from waiting for each other', async () => {
    choose({ aiConcurrency: 1, guestAiConcurrency: 2 });
    await startScan('stranger');
    // One guest gets at most half of what guests share.
    expect(await refusal('stranger')).toContain('You already have AI work in progress');
    await startScan('other');
    choose({ guestAiConcurrency: 2 });
    expect(await refusal('friend')).toBe('admitted');
    expect(await refusal('friend')).toContain('simultaneous AI action limit');
  });

  it('counts the guests’ actions at once together', async () => {
    choose({ guestAiConcurrency: 1 });
    await startScan('stranger');
    expect(await refusal('other')).toContain('Others are using WineLog’s AI right now');
    finishAll();
    expect(await refusal('other')).toBe('admitted');
  });

  it('has a number of actions a day for guests, which takes nothing from friends', async () => {
    choose({ aiDailyOperations: 1, guestAiDailyOperations: 3 });
    for (const who of ['stranger', 'stranger']) {
      await startScan(who);
      finishAll();
    }
    expect(await refusal('stranger')).toContain('You’ve used a lot of AI today');
    await startScan('other');
    finishAll();
    expect(await refusal('other')).toContain('reached its limit for today');
    expect(await refusal('friend')).toBe('admitted');
    finishAll();
    expect(await refusal('friend')).toContain('daily AI operation limit');
  });

  it('stops guests at their part of the month’s budget, with friends unaffected', async () => {
    choose({ aiMonthlyBudgetUsd: 25, guestAiMonthlyBudgetUsd: 5 });
    expect(await refusal('stranger', { usd: 6, guestUsd: 5 })).toContain('reached its limit for this month');
    expect(await refusal('friend', { usd: 6, guestUsd: 5 })).toBe('admitted');
    expect(await refusal('stranger', { usd: 6, guestUsd: 4 })).toBe('admitted');
    // The whole budget still holds for everyone.
    expect(await refusal('stranger', { usd: 25, guestUsd: 0 })).toContain('reached its limit for this month');
    expect(await refusal('friend', { usd: 25, guestUsd: 0 })).toContain('monthly AI budget');
  });

  it('can be closed to guests altogether, with any of the three at 0', async () => {
    for (const key of ['guestAiConcurrency', 'guestAiDailyOperations', 'guestAiMonthlyBudgetUsd']) {
      const { [key]: before } = { ...(await settings(database.db)) } as Record<string, unknown>;
      choose({ [key]: 0 });
      expect(await refusal('stranger')).toBe(
        '403 WineLog’s AI isn’t open to your account yet. You can still add wines by hand.',
      );
      choose({ [key]: before });
    }
    expect(await refusal('stranger')).toBe('admitted');
    expect(await refusal('friend')).toBe('admitted');
  });

  it('counts what guests used at list price, free searches included', async () => {
    const add = database.sql.prepare(
      "INSERT INTO ai_usage_monthly(owner_id,month,kind,model,tier,requests,search_queries,prompt_tokens,output_tokens,units,updated_at) VALUES(?,?,'wine_research','gemini-3.8-flash','standard',1,?,0,0,0,'now')",
    );
    add.run('stranger', billingMonth(), 100);
    add.run('friend', billingMonth(), 50);
    add.run('owner', billingMonth(), 25);
    const cost = await observedAiCost(database.db, {});
    // 100 searches at US$14 per 1,000; the bill is still 0, inside the month's free searches.
    expect(cost).toEqual({ usd: 0, guestUsd: expect.closeTo(1.4, 6) });
  });

  it('holds ten cents for a photo, not the amount a producer’s whole range needs', async () => {
    const config = { aiUnitBudgetUsd: 1 };
    const units = (action: string, count: number) => Array.from({ length: count }, () => ({ action }));
    expect(unitsHoldUsd(units('scan_batch', 30), config)).toBeCloseTo(3);
    expect(unitsHoldUsd(units('wine_terroir', 4), config)).toBe(4);
    expect(unitsHoldUsd(units('scan_single', 1), { aiUnitBudgetUsd: 0.02 })).toBeCloseTo(0.02);
    expect(unitsHoldUsd(units('scan_single', 1), null)).toBe(0);
    // Twelve photos used to hold US$12 of a US$10 share.
    choose({ aiMonthlyBudgetUsd: 25, guestAiMonthlyBudgetUsd: 10 });
    expect(await refusal('stranger', { usd: 0, guestUsd: 0 }, 12)).toBe('admitted');
    expect(
      database.sql.prepare("SELECT budget_hold_usd FROM credit_operations WHERE user_id='stranger'").get(),
    ).toMatchObject({ budget_hold_usd: expect.closeTo(1.2, 6) });
  });
});

describe('photo storage', () => {
  const bucket = { put: vi.fn(async () => ({})) } as unknown as R2Bucket;
  const add = (who: string, key: string, bytes: number, owner = false) =>
    meteredBucket(bucket, database.db, who, { skipMemberLimit: owner }).put(key, new Uint8Array(bytes));

  it('leaves room for the owner and friends when guests have filled their part', async () => {
    choose({ memberStorageBytes: 0, totalStorageBytes: 1000, guestStorageBytes: 300 });
    await add('stranger', 'a', 200);
    await expect(add('other', 'b', 101)).rejects.toMatchObject({
      status: 413,
      message: 'There’s no room for more photos. Save without photos, or delete some first.',
    });
    await add('other', 'b', 100);
    // Replacing a photo counts only the difference.
    await add('other', 'b', 90);
    await add('friend', 'c', 400);
    await add('owner', 'd', 300, true);
    await expect(add('friend', 'e', 11)).rejects.toMatchObject({ status: 413 });
  });

  it('has no limit of its own for guests at 0, like the other storage settings', async () => {
    choose({ memberStorageBytes: 0, totalStorageBytes: 1000, guestStorageBytes: 0 });
    await add('stranger', 'a', 900);
    await expect(add('stranger', 'b', 200)).rejects.toMatchObject({ status: 413 });
  });
});

describe('places', () => {
  it('does not count a suspended member as taking a place', async () => {
    choose({ memberLimit: 3 });
    const join = () => bindGoogleAccount(env(), { sub: 'new-sub', email: 'new@example.com', name: 'New' });
    await expect(join()).rejects.toMatchObject({ code: 'full' });
    database.sql.exec("UPDATE app_users SET status='suspended' WHERE id='stranger'");
    expect(await join()).toMatchObject({ role: 'member' });
  });
});

describe('Owner controls', () => {
  const call = async (path: string, method = 'GET', body?: unknown) =>
    (await adminRoute(
      new Request(`${APP}/api/admin/${path}`, {
        method,
        ...(body ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}),
      }),
      env(),
      person('owner'),
    ))!;
  const saved = async () => {
    const current = await settings(database.db);
    return Object.fromEntries(
      Object.keys(guestShares(current)).map((key) => [key, current[key as keyof typeof current]]),
    );
  };

  it('starts with less than half for guests, until the owner chooses', async () => {
    choose({ aiMonthlyBudgetUsd: 25, totalStorageBytes: 8_000_000_000 });
    expect(await saved()).toEqual({
      guestAiConcurrency: 4,
      guestAiDailyOperations: 50,
      guestAiMonthlyBudgetUsd: 10,
      guestStorageBytes: 2_000_000_000,
    });
  });

  it('saves the guests’ part, keeps it when an older page leaves it out, and refuses nonsense', async () => {
    const { settings: current } = (await (await call('overview')).json()) as { settings: Record<string, unknown> };
    const chosen = {
      guestAiConcurrency: 2,
      guestAiDailyOperations: 20,
      guestAiMonthlyBudgetUsd: 2.5,
      guestStorageBytes: 5_000,
    };
    expect((await call('settings', 'PUT', { ...current, ...chosen, memberLimit: 200 })).status).toBe(200);
    expect(await saved()).toEqual(chosen);
    expect((await settings(database.db)).memberLimit).toBe(200);

    const older = Object.fromEntries(Object.entries(current).filter(([key]) => !key.startsWith('guest')));
    await call('settings', 'PUT', older);
    expect(await saved()).toEqual(chosen);
    for (const wrong of [{ guestAiConcurrency: 1.5 }, { guestAiMonthlyBudgetUsd: -1 }, { guestStorageBytes: 'x' }])
      await expect(call('settings', 'PUT', { ...current, ...wrong })).rejects.toMatchObject({ status: 400 });
    expect(await saved()).toEqual(chosen);
  });

  it('says who is a friend, and saves both weekly numbers', async () => {
    type Overview = {
      members: Array<{ id: string; guest: number }>;
      actionPolicies: Array<{ action: string; accessMode: string; weeklyLimit: number; guestWeeklyLimit: number }>;
    };
    const overview = (await (await call('overview')).json()) as Overview;
    expect(Object.fromEntries(overview.members.map((member) => [member.id, Boolean(member.guest)]))).toMatchObject({
      friend: false,
      stranger: true,
      other: true,
    });
    const policies = overview.actionPolicies.map((policy) => ({ ...policy, guestWeeklyLimit: 7 }));
    const after = (await (await call('action-policies', 'PUT', { policies })).json()) as {
      policies: Overview['actionPolicies'];
    };
    expect(after.policies.every((policy) => policy.guestWeeklyLimit === 7)).toBe(true);
    // A page opened before the update sends only the friends' numbers.
    const older = policies.map(({ action, accessMode, weeklyLimit }) => ({ action, accessMode, weeklyLimit }));
    await call('action-policies', 'PUT', { policies: older });
    expect(await memberAiActionAccess(database.db, 'stranger', 'scan_group')).toMatchObject({ limit: 7 });
  });

  it('grants a guest extra runs of a feature that friends have without a limit', async () => {
    const grant = (userId: string) =>
      call('action-grants', 'POST', { userId, action: 'scan_single', runs: 3, idempotencyKey: `grant-${userId}` });
    expect((await grant('stranger')).status).toBe(201);
    expect(await memberAiActionAccess(database.db, 'stranger', 'scan_single')).toMatchObject({ limit: 23, granted: 3 });
    await expect(grant('friend')).rejects.toMatchObject({ status: 400 });
  });
});

describe('scripts', () => {
  it('counts a member’s changes for one day at a time, and stops far above what a person makes', async () => {
    const today = new Date('2026-12-24T10:00:00Z');
    for (let change = 0; change < 3; change++) await countChange(database.db, 'stranger', today);
    expect(database.sql.prepare('SELECT * FROM member_changes').all()).toEqual([
      { user_id: 'stranger', day: '2026-12-24', changes: 3 },
    ]);
    database.sql.prepare('UPDATE member_changes SET changes=?').run(CHANGES_PER_DAY);
    await expect(countChange(database.db, 'stranger', today)).rejects.toMatchObject({ status: 429 });
    await countChange(database.db, 'stranger', new Date('2026-12-25T00:00:00Z'));
    expect(database.sql.prepare('SELECT day,changes FROM member_changes').get()).toEqual({
      day: '2026-12-25',
      changes: 1,
    });
  });

  it('refuses the change itself, still shows the journal and signs out, and never counts the owner', async () => {
    const headers = await signIn('stranger'),
      owner = await signIn('owner');
    const change = (who: Record<string, string>) =>
      send('/api/friends/requests', { method: 'POST', headers: who, body: JSON.stringify({ code: '@nobody' }) });
    const rename = (who: Record<string, string>) =>
      send('/api/me', { method: 'PATCH', headers: who, body: JSON.stringify({ displayName: 'New name' }) });
    expect([(await change(headers)).status, (await rename(headers)).status]).toEqual([404, 200]);
    expect(database.sql.prepare('SELECT changes FROM member_changes').get()).toEqual({ changes: 2 });
    database.sql.prepare('UPDATE member_changes SET changes=?').run(CHANGES_PER_DAY);
    expect([(await change(headers)).status, (await rename(headers)).status]).toEqual([429, 429]);
    expect((await send('/api/friends', { headers })).status).toBe(200);
    expect((await change(owner)).status).toBe(404);
    expect(database.sql.prepare("SELECT count(*) AS n FROM member_changes WHERE user_id='owner'").get()).toEqual({
      n: 0,
    });
    expect((await send('/api/auth/logout', { method: 'POST', headers })).status).toBe(200);
  });

  it('slows down a member who asks too often, but not the owner', async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const MEMBER_LIMIT = { limit };
    const refused = await send('/api/friends', { headers: await signIn('stranger') }, { MEMBER_LIMIT });
    expect(refused.status).toBe(429);
    expect(limit).toHaveBeenCalledWith({ key: 'stranger' });
    expect((await send('/api/friends', { headers: await signIn('owner') }, { MEMBER_LIMIT })).status).toBe(200);
    // A limiter that fails never keeps anyone out.
    limit.mockRejectedValue(new Error('unavailable'));
    expect((await send('/api/friends', { headers: await signIn('friend') }, { MEMBER_LIMIT })).status).toBe(200);
  });

  it('sends too many sign-ins from one connection back to the sign-in page, and keeps nothing of them', async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const google = { GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret', SIGN_IN_LIMIT: { limit } };
    const start = (address?: string) =>
      authRoute(
        new Request(`${APP}/api/auth/google/start`, { headers: address ? { 'CF-Connecting-IP': address } : {} }),
        { ...env(), ...google },
      );
    const refused = (await start('2001:db8:1:2:aaaa::1'))!;
    expect([refused.status, refused.headers.get('Location')]).toEqual([302, `${APP}/login?error=busy`]);
    // An IPv6 connection has many addresses: they count as one.
    expect(limit).toHaveBeenLastCalledWith({ key: '2001:db8:1:2' });
    await start('192.0.2.7');
    expect(limit).toHaveBeenLastCalledWith({ key: '192.0.2.7' });
    expect(database.sql.prepare('SELECT count(*) AS n FROM auth_flows').get()).toEqual({ n: 0 });
    // Without an address there is nothing to count by, as in development.
    expect((await start())!.headers.get('Location')).toContain('accounts.google.com');
  });
});
