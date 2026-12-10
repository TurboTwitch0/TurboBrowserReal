import { useEffect, useState } from 'react';

export const HOME_URL = 'about:blank';
export const DEFAULT_SETTINGS = { searchEngine: 'google', accent: '#a48bfa', homepage: '' };
export const DEFAULT_SHORTCUTS = [
  { name: 'YouTube', url: 'https://www.youtube.com/', icon: 'youtube' },
  { name: 'GitHub', url: 'https://github.com/', icon: 'github' },
  { name: 'ChatGPT', url: 'https://chatgpt.com/', icon: 'chatgpt' },
  { name: 'Gmail', url: 'https://mail.google.com/', icon: 'gmail' },
];

export const SEARCH_ENGINES = {
  google: { name: 'Google', query: 'https://www.google.com/search?q=' },
  duckduckgo: { name: 'DuckDuckGo', query: 'https://duckduckgo.com/?q=' },
};

export const ACCENTS = [
  { name: 'Violet', value: '#a48bfa' },
  { name: 'Blue', value: '#7ea8ff' },
  { name: 'Mint', value: '#62d9bf' },
  { name: 'Rose', value: '#f28cb9' },
];

export function useStoredState(name, fallback, normalize = (value) => value) {
  const key = `orbit.v1.${name}`;
  const [value, setValue] = useState(() => {
    try {
      const stored = localStorage.getItem(key);
      return stored === null ? fallback : normalize(JSON.parse(stored));
    } catch {
      return fallback;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // The current session remains usable if browser storage is unavailable.
    }
  }, [key, value]);

  return [value, setValue];
}

export function webUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
      ? url.href : null;
  } catch {
    return null;
  }
}

export function parseAddress(value, searchEngine) {
  const text = value.trim();
  if (!text) return null;
  if (text === HOME_URL) return HOME_URL;

  const host = /^(?:localhost|\[[\da-f:]+\]|(?:[\p{L}\d-]+\.)+[\p{L}\d-]+)(?::\d+)?(?:[/?#][^\s]*)?$/iu;
  const scheme = /^[a-z][a-z\d+.-]*:/i;
  if (host.test(text) || text.startsWith('//')) return webUrl(`https://${text.replace(/^\/\//, '')}`);
  if (scheme.test(text)) return webUrl(text);
  return `${SEARCH_ENGINES[searchEngine]?.query || SEARCH_ENGINES.google.query}${encodeURIComponent(text)}`;
}

export function addressLabel(url) {
  if (!url || url === HOME_URL) return '';
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

export function normalizeSettings(value) {
  return {
    searchEngine: Object.hasOwn(SEARCH_ENGINES, value?.searchEngine) ? value.searchEngine : DEFAULT_SETTINGS.searchEngine,
    accent: ACCENTS.some(({ value: color }) => color === value?.accent) ? value.accent : DEFAULT_SETTINGS.accent,
    homepage: webUrl(value?.homepage) || '',
  };
}

export function normalizeEntries(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry) => {
    const url = webUrl(entry?.url);
    if (!url) return [];
    const { name, title, icon, time } = entry;
    return [{
      url,
      name: typeof name === 'string' ? name : undefined,
      title: typeof title === 'string' ? title : undefined,
      icon: typeof icon === 'string' ? icon : undefined,
      time: Number.isFinite(time) ? time : undefined,
    }];
  });
}

export function moveTab(order, from, to) {
  if (from === to) return order;
  const targetIndex = order.indexOf(to);
  if (targetIndex < 0 || !order.includes(from)) return order;
  const next = order.filter((id) => id !== from);
  next.splice(targetIndex, 0, from);
  return next;
}

export function visitHistory(previous, visits) {
  let history = previous;
  for (const { url, title } of visits) {
    if (history[0]?.url === url && history[0]?.title === title) continue;
    history = [{ url, title, time: Date.now() }, ...history.filter((item) => item.url !== url)].slice(0, 150);
  }
  return history;
}
