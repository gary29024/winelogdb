import { useState } from 'react';
import { Link } from 'react-router-dom';
import { apiJson } from '../../lib/auth/api';
import { useLoad } from '../../lib/query/client';
import { showToast } from '../../components/toast';

type DeletedWine = {
  id: string;
  producer: string;
  wineName: string;
  vintage: number | null;
  deletedAt: string;
  daysLeft: number;
};
type DeletedList = { items: DeletedWine[]; days: number };

const loadDeleted = () => apiJson<DeletedList>('/api/deleted-wines');

const label = (wine: DeletedWine) => `${wine.producer} ${wine.wineName}${wine.vintage ? ` ${wine.vintage}` : ''}`;

const daysLeft = (days: number) => (days <= 1 ? 'Last day to restore' : `${days} days left to restore`);

/**
 * Wines deleted in the last 30 days, each with a Restore button. Shows nothing
 * when there are none, so the Account page stays as it was for most people.
 */
export function RecentlyDeleted() {
  const { data } = useLoad(['wines', 'deleted'], loadDeleted);
  const [busy, setBusy] = useState(''),
    [error, setError] = useState(''),
    [restored, setRestored] = useState<Record<string, DeletedWine>>({});
  const items = (data?.items ?? []).filter((item) => !restored[item.id]);
  if (!items.length && !Object.keys(restored).length) return null;
  const restore = async (wine: DeletedWine) => {
    setBusy(wine.id);
    setError('');
    try {
      await apiJson(`/api/deleted-wines/${encodeURIComponent(wine.id)}/restore`, 'POST', {});
      setRestored((previous) => ({ ...previous, [wine.id]: wine }));
      showToast('Wine restored to your journal');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not restore this wine.');
    } finally {
      setBusy('');
    }
  };
  return (
    <div className="settings-card">
      <div className="settings-card-head">
        <h2>Recently deleted</h2>
        <small>
          Wines you deleted stay here for {data?.days ?? 30} days, with their photos and notes, in case you want them
          back.
        </small>
      </div>
      {error && <p role="alert">{error}</p>}
      <ul className="settings-people">
        {Object.values(restored).map((wine) => (
          <li key={wine.id}>
            <span className="settings-person">
              <strong>{label(wine)}</strong>
              <span>Back in your journal</span>
            </span>
            <Link className="button" to={`/wines/${encodeURIComponent(wine.id)}`}>
              Open
            </Link>
          </li>
        ))}
        {items.map((wine) => (
          <li key={wine.id}>
            <span className="settings-person">
              <strong>{label(wine)}</strong>
              <span>{daysLeft(wine.daysLeft)}</span>
            </span>
            <button
              type="button"
              disabled={Boolean(busy)}
              aria-label={`Restore ${wine.producer} ${wine.wineName}`}
              onClick={() => void restore(wine)}
            >
              {busy === wine.id ? 'Restoring…' : 'Restore'}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
