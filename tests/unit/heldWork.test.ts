import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seconds, stamp } from '../../worker/multiUser/common';
import { maintainJobs } from '../../worker/multiUser/jobs';
import { memberAccessWeek, memberAiActionAccess } from '../../worker/multiUser/memberAccess';
import { realD1 } from './support/realD1';

// AI work whose outcome is unknown is held, and held work keeps a place at the AI from everyone else. It used to wait
// for the owner's Release; now it lets go by itself once nothing can arrive for it any more.

let database: ReturnType<typeof realD1>;
const queue = { send: async () => {} } as unknown as Queue<unknown>;
const maintain = () => maintainJobs(database.db, queue);
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

type Held = { path: string; action: string; minutes: number; answer?: object; runId?: string };
function hold(id: string, { path, action, minutes, answer, runId }: Held) {
  const run = (sql: string, ...values: Array<string | number | null>) => database.sql.prepare(sql).run(...values);
  run("INSERT INTO credit_quotes VALUES(?,'mei',?,'f','[]',0,1)", `q-${id}`, path);
  run(
    `INSERT INTO credit_operations(id,user_id,request_key,quote_id,path,fingerprint,units_json,reserved,status,created_at,updated_at,budget_hold_usd,response_json,response_status,run_id)
     VALUES(?,'mei',?,?,?,'f',?,0,'review',?,?,1,?,?,?)`,
    id,
    id,
    `q-${id}`,
    path,
    JSON.stringify([{ id: 'one', action, credits: 0 }]),
    ago(minutes),
    ago(minutes),
    answer ? JSON.stringify(answer) : null,
    answer ? 200 : null,
    runId ?? null,
  );
  run(
    "INSERT INTO credit_ledger(id,user_id,operation_id,kind,amount,actor_id,reason) VALUES(?,'mei',?,'reserve',0,'mei','x')",
    `${id}:reserve`,
    id,
  );
  run(
    'INSERT INTO provider_operations(id,operation_id,state,created_at,updated_at) VALUES(?,?,?,?,?)',
    `p-${id}`,
    id,
    'uncertain',
    ago(minutes),
    ago(minutes),
  );
  run(
    "INSERT INTO member_ai_action_usage(operation_id,user_id,action,week_start,status,created_at) VALUES(?,'mei',?,?,'pending',?)",
    id,
    action,
    memberAccessWeek().weekStart,
    stamp(),
  );
}
const status = (id: string) => database.sql.prepare('SELECT status FROM credit_operations WHERE id=?').get(id)!.status;
const runs = async () => {
  const { used, pending } = await memberAiActionAccess(database.db, 'mei', 'scan_single');
  return { used, pending };
};

beforeEach(() => {
  database = realD1();
  database.sql.exec(
    "INSERT INTO app_users(id,email,display_name,role) VALUES('mei','mei@example.com','Mei','member'); INSERT INTO credit_wallets(user_id) VALUES('mei')",
  );
});
afterEach(() => database.close());

describe('a scan that timed out', () => {
  const scan = { path: '/api/recognition', action: 'scan_single' };

  it('stays held while it could still be running, then gives its run back', async () => {
    hold('young', { ...scan, minutes: 5 });
    await maintain();
    expect([status('young'), await runs()]).toEqual(['review', { used: 0, pending: 1 }]);

    database.sql.prepare('UPDATE credit_operations SET created_at=?').run(ago(16));
    await maintain();
    expect([status('young'), await runs()]).toEqual(['failed', { used: 0, pending: 0 }]);
  });

  it('counts as the run it was when it answered, and only the second look timed out', async () => {
    hold('answered', { ...scan, minutes: 20, answer: { wineName: 'Les Cazetiers' } });
    hold('refused', { ...scan, minutes: 20, answer: { error: 'Could not read the label' } });
    await maintain();
    expect([status('answered'), status('refused'), await runs()]).toEqual([
      'complete',
      'failed',
      { used: 1, pending: 0 },
    ]);
  });

  it('is the same for a page of a wine list', async () => {
    hold('sheet', { path: '/api/tastings/t1/sheet/parse', action: 'scan_sheet', minutes: 20 });
    await maintain();
    expect(status('sheet')).toBe('failed');
  });
});

describe('other held work', () => {
  const research = { path: '/api/producers/p1/research', action: 'producer_research', runId: 'run-1' };
  const twoDays = 48 * 60;

  it('is let go after two days, with a reason that does not name the owner', async () => {
    hold('recent', { ...research, minutes: twoDays - 60 });
    await maintain();
    expect(status('recent')).toBe('review');

    database.sql.prepare('UPDATE credit_operations SET created_at=?').run(ago(twoDays + 1));
    await maintain();
    const closed = database.sql.prepare("SELECT status,response_json FROM credit_operations WHERE id='recent'").get()!;
    expect(closed.status).toBe('failed');
    expect(JSON.parse(String(closed.response_json))).toMatchObject({
      outcome: 'released',
      error: 'WineLog could not confirm the outcome within two days. Any saved research is kept.',
    });
    expect(await memberAiActionAccess(database.db, 'mei', 'producer_research')).toMatchObject({ used: 0, pending: 0 });
  });

  it('is not cut off while a step of it is running', async () => {
    hold('live', { ...research, minutes: twoDays + 60 });
    database.sql
      .prepare("INSERT INTO queue_outbox(id,operation_id,body_json,due_at,sent_at) VALUES('job','live','{}',?,?)")
      .run(seconds(), seconds());
    database.sql.prepare("INSERT INTO queue_deliveries(id,lease_until,done) VALUES('job',?,0)").run(seconds() + 300);
    await maintain();
    expect(status('live')).toBe('review');
    database.sql.prepare('UPDATE queue_deliveries SET done=1').run();
    await maintain();
    expect(status('live')).toBe('failed');
  });
});
