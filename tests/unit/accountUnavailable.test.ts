// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bootstrapAccount, clearSession, getAccount } from '../../src/lib/auth/client';
import { setSavedReadsOwner } from '../../src/lib/offline/savedReads';

// setSavedReadsOwner(null) deletes the copies of screens saved on this phone.
vi.mock('../../src/lib/offline/savedReads', () => ({ setSavedReadsOwner: vi.fn() }));

const mei = { id: 'mei', email: 'mei@example.com', display_name: 'Mei', role: 'member', status: 'active' };
const answer = (reply: () => Promise<Response>) => vi.stubGlobal('fetch', vi.fn(reply));
const signedIn = async () => {
  answer(async () => Response.json({ user: mei }));
  await bootstrapAccount();
  vi.mocked(setSavedReadsOwner).mockClear();
};

afterEach(() => {
  clearSession();
  vi.unstubAllGlobals();
});

describe('opening the app when it cannot be told who is signed in', () => {
  it.each([
    ['there is no signal', () => Promise.reject(new TypeError('Failed to fetch'))],
    [
      'the server has a problem',
      async () => Response.json({ error: 'Request could not be completed' }, { status: 500 }),
    ],
    ['the server is asked too often', async () => Response.json({ error: 'Wait a minute' }, { status: 429 })],
  ])('stays signed in, with the saved copies, when %s', async (_, reply) => {
    await signedIn();
    answer(reply as () => Promise<Response>);
    expect(await bootstrapAccount()).toMatchObject({ id: 'mei' });
    expect(getAccount()).toMatchObject({ id: 'mei' });
    expect(vi.mocked(setSavedReadsOwner).mock.calls).toEqual([['mei']]);
  });

  it('signs out when the server says so', async () => {
    await signedIn();
    answer(async () => Response.json({ error: 'Session expired' }, { status: 401 }));
    expect(await bootstrapAccount()).toBeNull();
    expect(vi.mocked(setSavedReadsOwner).mock.calls).toEqual([[null]]);
    // Nobody to remember any more: a problem now shows the sign-in page.
    answer(async () => new Response('', { status: 503 }));
    expect(await bootstrapAccount()).toBeNull();
  });
});
