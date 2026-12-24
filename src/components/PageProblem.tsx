import { Component, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

type CatcherProps = {
  children: ReactNode;
  /** The address being shown: going to another one clears the message. Left out around the whole app. */
  at?: string;
};

/**
 * Keeps one broken page from blanking the whole app.
 *
 * When a page fails while it is being drawn, or its file cannot be fetched
 * because the app was updated meanwhile, everything on screen disappears and
 * nothing is left to tap. This puts a message with a way out in its place.
 * Around the page area the menu keeps working; around the whole app it is the
 * last resort.
 */
export class ErrorCatcher extends Component<CatcherProps, { problem: string | null }> {
  state: { problem: string | null } = { problem: null };

  static getDerivedStateFromError(error: unknown) {
    return { problem: String(error) };
  }

  componentDidUpdate(before: CatcherProps) {
    if (this.state.problem !== null && before.at !== this.props.at) this.setState({ problem: null });
  }

  render() {
    if (this.state.problem === null) return this.props.children;
    const message = (
      <div className="empty" role="alert">
        <h1>This page hit a problem</h1>
        <p>Everything you saved is safe. If it keeps happening, send a picture of this screen to the WineLog owner.</p>
        {/* A full reload: a page file that failed to load once is not asked for again without it. */}
        <button type="button" className="primary" onClick={() => window.location.reload()}>
          Try again
        </button>
        <p>
          <small>{this.state.problem}</small>
        </p>
      </div>
    );
    return this.props.at === undefined ? <main>{message}</main> : message;
  }
}

/** For an address that no page has: an old link, or a mistyped one. */
export function NotFoundPage() {
  return (
    <div className="empty">
      <h1>Page not found</h1>
      <p>WineLog has no page at this address. The link may be old or mistyped.</p>
      <Link className="button primary" to="/">
        Go to your Passport
      </Link>
    </div>
  );
}
