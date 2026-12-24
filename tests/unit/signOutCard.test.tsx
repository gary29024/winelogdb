// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignOutCard } from '../../src/features/auth/SignOutCard';
import { bootstrapAccount, clearSession, getAccount } from '../../src/lib/auth/client';

const assign = vi.fn();
let asked: string[] = [];
let answer: () => Promise<Response>;

beforeEach(async () => {
  asked = [];
  answer = async () => Response.json({ ok: true });
  vi.stubGlobal('location', { assign, origin: 'https://wine.example', reload: vi.fn() });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/me') return Response.json({ user: { id: 'alice', email: 'alice@example.com' } });
      asked.push(`${init?.method} ${path}`);
      return answer();
    }),
  );
  await bootstrapAccount();
  render(<SignOutCard />);
});

afterEach(() => {
  cleanup();
  clearSession();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  assign.mockReset();
  localStorage.clear();
  sessionStorage.clear();
});

const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

describe('signing out', () => {
  it('signs out here, and leaves for the sign-in page', async () => {
    press('Sign out');
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/login'));
    expect(asked).toEqual(['POST /api/auth/logout']);
    expect(getAccount()).toBeNull();
  });

  it('signs out everywhere, for a lost phone, once confirmed', async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    press('Sign out everywhere');
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Every phone and computer is signed out'));
    expect(asked).toEqual([]);

    confirm.mockReturnValue(true);
    press('Sign out everywhere');
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/login'));
    expect(asked).toEqual(['POST /api/auth/logout-all']);
    expect(getAccount()).toBeNull();
  });

  it.each([
    ['no connection', () => Promise.reject(new TypeError('Failed to fetch')), /your devices may still be signed in/],
    ['a server problem', async () => new Response('', { status: 503 }), /your devices may still be signed in/],
    [
      'the sign-in here had ended',
      async () => new Response('', { status: 401 }),
      /Your sign-in here has ended, but other/,
    ],
  ])('says so beside the button when it does not get through: %s', async (_why, given, words) => {
    vi.stubGlobal('confirm', () => true);
    answer = given;
    press('Sign out everywhere');
    expect((await screen.findByRole('alert')).textContent).toMatch(words);
    expect(getAccount()?.id).toBe('alice');
    expect(assign).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign out everywhere' }).disabled).toBe(false);
  });

  it('stays signed in, and says so, when signing out here does not get through', async () => {
    answer = () => Promise.reject(new TypeError('Failed to fetch'));
    press('Sign out');
    expect((await screen.findByRole('alert')).textContent).toMatch(/so you may still be signed in/);
    expect(getAccount()?.id).toBe('alice');
  });
});
