import { StrictMode, useCallback, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { api, get } from './api';
import { useApi } from './hooks';
import { Link, Router, navigate, useLocation } from './router';
import type { User } from './types';
import { SessionContext } from './session';
import { Setup, Login } from './pages/Auth';
import { Overview } from './pages/Overview';
import { Records } from './pages/Records';
import { Conflicts } from './pages/Conflicts';
import { Problems } from './pages/Problems';
import { Simulator } from './pages/Simulator';
import { Settings } from './pages/Settings';
import './styles.css';

function App() {
  const [user, setUser] = useState<User | null>(null);
  const [phase, setPhase] = useState<'loading' | 'setup' | 'login' | 'ready'>('loading');
  const { path } = useLocation();

  const refresh = useCallback(async () => {
    try {
      const status = await get<{ needsOwner: boolean }>('/setup/status');
      if (status.needsOwner) {
        setUser(null);
        setPhase('setup');
        return;
      }
      setUser(await get<User>('/me'));
      setPhase('ready');
    } catch {
      setUser(null);
      setPhase('login');
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onSignedOut = () => {
      setUser(null);
      setPhase('login');
    };
    window.addEventListener('as:signed-out', onSignedOut);
    return () => window.removeEventListener('as:signed-out', onSignedOut);
  }, [refresh]);

  if (phase === 'loading') return <div className="boot" aria-busy="true" />;
  if (phase === 'setup') return <Setup onDone={refresh} />;
  if (phase === 'login' || !user) return <Login onDone={refresh} />;

  let page: ReactNode;
  if (path === '/records') page = <Records />;
  else if (path === '/conflicts') page = <Conflicts />;
  else if (path === '/problems') page = <Problems />;
  else if (path === '/hubspot') page = <Simulator />;
  else if (path === '/settings') page = <Settings />;
  else page = <Overview />;

  return (
    <SessionContext.Provider value={{ user, refresh }}>
      <Shell user={user}>{page}</Shell>
    </SessionContext.Provider>
  );
}

function Shell({ user, children }: { user: User; children: ReactNode }) {
  const { path } = useLocation();
  // The HubSpot page only exists in the demo, where HubSpot is simulated.
  const status = useApi<{ simulated: boolean }>('/status');
  const signOut = async () => {
    await api('POST', '/logout').catch(() => {});
    window.dispatchEvent(new Event('as:signed-out'));
    navigate('/', { replace: true });
  };
  return (
    <div className="shell">
      <a className="skip" href="#main">Skip to content</a>
      <header className="topbar">
        <Link href="/" className="brand" aria-label="Alliesense home">
          <img src="/favicon.svg" alt="" width={24} height={24} />
          <span>Alliesense</span>
        </Link>
        <nav aria-label="Main">
          {[['/', 'Overview'], ['/records', 'Records'], ['/conflicts', 'Conflicts'], ['/problems', 'Problems'], ...(status.data?.simulated ? [['/hubspot', 'HubSpot (demo)']] : []), ['/settings', 'Settings']].map(([href, label]) => (
            <Link key={href} href={href!} aria-current={path === href ? 'page' : undefined}>{label}</Link>
          ))}
        </nav>
        <div className="who">
          <span title={user.email}>{user.name}</span>
          <button className="link" onClick={signOut}>Sign out</button>
        </div>
      </header>
      <main id="main">{children}</main>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Router>
      <App />
    </Router>
  </StrictMode>,
);
