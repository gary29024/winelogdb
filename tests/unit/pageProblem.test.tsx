// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../../src/App';
import { bootstrapAccount, clearSession } from '../../src/lib/auth/client';

const frame = vi.hoisted(() => ({ broken: false }));
vi.mock('../../src/features/cellar/CellarPage', () => ({
  default: () => {
    throw new TypeError('bottles is undefined');
  },
}));
// What a phone sees when the app was updated since it was opened: the page's file is gone.
vi.mock('../../src/features/vintages/VintagesPage', () => Promise.reject(new TypeError('Importing a module failed')));
vi.mock('../../src/features/wines/LibraryPage', () => ({ LibraryPage: () => <h1>Journal</h1> }));
vi.mock('../../src/features/tastings/LiveTastingStrip', () => ({
  LiveTastingStrip: () => {
    if (frame.broken) throw new Error('the frame itself');
    return null;
  },
}));

function open(address: string) {
  window.history.pushState({}, '', address);
  render(<App />);
}
const menu = () => within(screen.getByRole('navigation', { name: 'Main navigation' }));

beforeEach(async () => {
  frame.broken = false;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const user = { id: 'alice', email: 'a@example.com', display_name: 'Alice', role: 'member', status: 'active' };
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ user, items: [] })),
  );
  await bootstrapAccount();
});
afterEach(() => {
  cleanup();
  clearSession();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('shows a message in place of a broken page, with the menu still working', async () => {
  open('/journal?scope=cellar');
  const message = await screen.findByRole('alert');
  expect(message.textContent).toContain('This page hit a problem');
  expect(message.textContent).toContain('Everything you saved is safe');
  expect(message.textContent).toContain('bottles is undefined');

  // The Journal and the cellar share an address and differ only after the "?".
  fireEvent.click(menu().getByRole('link', { name: 'Journal' }));
  expect(await screen.findByRole('heading', { name: 'Journal' })).toBeTruthy();
  expect(screen.queryByText('This page hit a problem')).toBeNull();
});

it('catches a page whose file is gone after an update, and tries again with a full reload', async () => {
  open('/journal');
  fireEvent.click(await menu().findByRole('link', { name: 'Vintages' }));
  const retry = await within(await screen.findByRole('alert')).findByRole('button', { name: 'Try again' });

  const reload = vi.fn();
  vi.stubGlobal('location', { reload });
  fireEvent.click(retry);
  expect(reload).toHaveBeenCalledOnce();
});

it('still shows the message when the frame around the pages is what broke', async () => {
  frame.broken = true;
  open('/journal');
  expect((await screen.findByRole('alert')).closest('main')).toBeTruthy();
  expect(screen.queryByRole('navigation')).toBeNull();
});

it('says so when an address has no page, and offers the way home', async () => {
  open('/wine/typed-wrongly');
  expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Go to your Passport' }).getAttribute('href')).toBe('/');
  expect(menu().getByRole('link', { name: 'Journal' })).toBeTruthy();
});
