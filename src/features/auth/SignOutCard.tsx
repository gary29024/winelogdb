import { useState } from 'react';
import { getAccount, logout } from '../../lib/auth/client';

const ASK =
  'Sign out everywhere?\n\nEvery phone and computer is signed out, this one included. Other devices keep their saved copy until WineLog is next opened there with a connection.';

/** Signing out here, or on every device for a lost phone. What goes wrong is said beside the buttons. */
export function SignOutCard() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function signOut(everywhere: boolean) {
    if (everywhere && !window.confirm(ASK)) return;
    setBusy(true);
    setError('');
    try {
      await logout(everywhere); // the sign-in page takes over from here
    } catch (reason) {
      setError((reason as Error).message);
      setBusy(false);
    }
  }

  return (
    <div className="settings-card">
      <div className="settings-split">
        <div>
          <strong>Signed in</strong>
          <span className="settings-hint">{getAccount()?.email}</span>
        </div>
        <button type="button" disabled={busy} onClick={() => void signOut(false)}>
          Sign out
        </button>
      </div>
      <div className="settings-split">
        <p className="settings-hint">
          Lost a phone? Sign out everywhere, and erase the phone too: if it’s still signed in to Google, it can sign in
          here again.
        </p>
        <button type="button" disabled={busy} onClick={() => void signOut(true)}>
          Sign out everywhere
        </button>
      </div>
      {error && (
        <p className="settings-hint" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
