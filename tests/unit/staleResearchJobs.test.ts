import { afterEach, beforeEach, expect, it } from 'vitest';
import { realD1 } from './support/realD1';
import { maintainJobs } from '../../worker/multiUser/jobs';

let database: ReturnType<typeof realD1>;
const queue = { send: async () => undefined, sendBatch: async () => undefined } as unknown as Queue<unknown>;
const daysAgo = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();
const job = (id: string, requestId: string, updatedAt: string) =>
  database.sql
    .prepare(
      `INSERT INTO research_batch_jobs(id,owner_id,request_id,target_kind,target_id,google_batch_name,model,status,created_at,updated_at)
 VALUES(?,'owner',?,'producer','producer-1','vertex-batches/x','gemini-test','running',?,?)`,
    )
    .run(id, requestId, updatedAt, updatedAt);
const status = (id: string) =>
  (database.sql.prepare('SELECT status FROM research_batch_jobs WHERE id=?').get(id) as { status: string }).status;
const liveOperation = (runId: string) =>
  database.sql
    .prepare(
      `INSERT INTO credit_operations(id,user_id,request_key,quote_id,path,fingerprint,units_json,reserved,status,run_id,created_at,updated_at)
 VALUES(?,'owner',?,?,'/api/producers/x/research','f','[]',0,'running',?,?,?)`,
    )
    .run(`op-${runId}`, `key-${runId}`, `quote-${runId}`, runId, daysAgo(30), daysAgo(30));

beforeEach(() => {
  database = realD1();
  database.sql.exec('PRAGMA foreign_keys=OFF');
});
afterEach(() => database.close());

it('closes research jobs left "running" for weeks with nothing to finish them', async () => {
  job('abandoned', 'request-old', daysAgo(90));
  job('recent', 'request-new', daysAgo(2));
  await maintainJobs(database.db, queue);
  expect(status('abandoned')).toBe('failed');
  expect(status('recent')).toBe('running');
});

it("leaves an old job alone while its credit operation, or its campaign's, is still live", async () => {
  job('own-operation', 'request-a', daysAgo(90));
  liveOperation('request-a');
  job('campaign-item', 'request-b', daysAgo(90));
  liveOperation('campaign-1');
  database.sql
    .prepare(
      "INSERT INTO producer_research_campaigns(id,owner_id,status,requested,concurrency,created_at,updated_at) VALUES('campaign-1','owner','running',1,1,?,?)",
    )
    .run(daysAgo(30), daysAgo(30));
  database.sql
    .prepare(
      "INSERT INTO producer_research_campaign_items(campaign_id,producer_id,producer_name,status,request_id,updated_at) VALUES('campaign-1','producer-1','Producer','running','request-b',?)",
    )
    .run(daysAgo(30));
  await maintainJobs(database.db, queue);
  expect(status('own-operation')).toBe('running');
  expect(status('campaign-item')).toBe('running');
});
