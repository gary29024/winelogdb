// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { RecentlyDeleted } from '../../src/features/wines/RecentlyDeleted';

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('lists wines deleted in the last 30 days and puts one back', async () => {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/deleted-wines')
      return json({
        days: 30,
        items: [
          {
            id: 'w1',
            producer: 'Domaine Roulot',
            wineName: 'Meursault',
            vintage: 2019,
            deletedAt: '2026-12-01T00:00:00Z',
            daysLeft: 16,
          },
        ],
      });
    if (url === '/api/deleted-wines/w1/restore' && init?.method === 'POST') return json({ id: 'w1' });
    return json({});
  });
  vi.stubGlobal('fetch', fetch);
  render(
    <MemoryRouter>
      <RecentlyDeleted />
    </MemoryRouter>,
  );
  expect(await screen.findByText('Domaine Roulot Meursault 2019')).toBeTruthy();
  expect(screen.getByText('16 days left to restore')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Restore Domaine Roulot Meursault' }));
  expect(await screen.findByText('Back in your journal')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Open' }).getAttribute('href')).toBe('/wines/w1');
});

it('shows nothing when no wine was deleted', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => json({ days: 30, items: [] })),
  );
  const { container } = render(
    <MemoryRouter>
      <RecentlyDeleted />
    </MemoryRouter>,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(container.textContent).toBe('');
});
