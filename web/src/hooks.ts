import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, get } from './api';

type State<T> = { data: T | null; error: string | null; loading: boolean };

/**
 * Loads a GET endpoint, keeps the last good data while reloading, and optionally polls.
 * Polling pauses while the tab is hidden so idle tabs cost nothing.
 */
export function useApi<T>(path: string | null, opts: { pollMs?: number | false } = {}) {
  const [state, setState] = useState<State<T>>({ data: null, error: null, loading: Boolean(path) });
  const latest = useRef(0);

  const load = useCallback(async () => {
    if (!path) return;
    const ticket = ++latest.current;
    setState((s) => ({ ...s, loading: true }));
    try {
      const data = await get<T>(path);
      if (ticket === latest.current) setState({ data, error: null, loading: false });
    } catch (e) {
      if (ticket === latest.current) setState((s) => ({ ...s, error: e instanceof ApiError ? e.message : 'Something went wrong', loading: false }));
    }
  }, [path]);

  useEffect(() => {
    setState({ data: null, error: null, loading: Boolean(path) });
    void load();
  }, [load, path]);

  useEffect(() => {
    if (!opts.pollMs) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, opts.pollMs);
    return () => window.clearInterval(id);
  }, [load, opts.pollMs]);

  return { ...state, reload: load, setData: (data: T) => setState({ data, error: null, loading: false }) };
}

export const money = (cents: number | null | undefined, currency = 'USD') =>
  cents == null ? '' : new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);

export const shortDate = (iso: string | null | undefined) => {
  if (!iso) return '';
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00` : iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};

export const timeAgo = (iso: string) => {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return shortDate(iso);
};

/** "2026-12-04" → "Fri, Dec 4, 2026": the same reading for everyone, whatever their date format. */
export const longDate = (iso: string) => {
  const d = new Date(`${iso}T00:00:00`);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
};
