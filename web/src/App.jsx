import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowDownToLine, ArrowLeft, ArrowRight, ArrowUpRight, Clock3, GitFork, Globe2, House,
  LayoutGrid, LockKeyhole, Mail, Orbit, PanelRight, Play, Plus, RotateCw, Search, Settings2,
  Sparkles, Star, TriangleAlert, WifiOff, X,
} from 'lucide-react';
import { RemoteView, useRemoteSession } from './RemoteView.jsx';
import {
  ACCENTS, DEFAULT_SETTINGS, DEFAULT_SHORTCUTS, HOME_URL, SEARCH_ENGINES, addressLabel,
  moveTab, normalizeEntries, normalizeSettings, parseAddress, useStoredState, visitHistory, webUrl,
} from './state.js';

const PANES = [
  { value: 'bookmarks', name: 'Bookmarks', Icon: Star },
  { value: 'history', name: 'History', Icon: Clock3 },
  { value: 'downloads', name: 'Downloads', Icon: ArrowDownToLine },
  { value: 'tabs', name: 'Session tabs', Icon: LayoutGrid },
  { value: 'settings', name: 'Settings', Icon: Settings2 },
];

const SHORTCUT_ICONS = { youtube: Play, github: GitFork, chatgpt: Sparkles, gmail: Mail };
const EMPTY_TEXT = {
  bookmarks: 'Star a page to save it here.',
  history: 'Pages you visit appear here.',
  downloads: 'Files you download during this session appear here.',
  tabs: 'Your open tabs appear here.',
};

function IconButton({ Icon, label, pressed, className = '', ...props }) {
  return (
    <button type="button" className={`icon-button ${className}`} title={label} aria-label={label}
      aria-pressed={pressed} {...props}>
      <Icon aria-hidden="true" size={17} strokeWidth={1.8} />
    </button>
  );
}

function Favicon({ tab }) {
  if (/^data:image\/(?:png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon);base64,[\w+/=]+$/.test(tab?.icon || '')) {
    return <img src={tab.icon} alt="" />;
  }
  return tab?.url && tab.url !== HOME_URL ? <Globe2 size={15} /> : <Orbit size={15} />;
}

function TabBar({ tabs, activeId, ready, status, reconnect, send, reorder }) {
  const [draggedId, setDraggedId] = useState(null);
  const [dropId, setDropId] = useState(null);

  function finishDrag() {
    setDraggedId(null);
    setDropId(null);
  }

  function onTabKey(event, index) {
    let nextIndex;
    if (event.key === 'ArrowLeft') nextIndex = (index + tabs.length - 1) % tabs.length;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = tabs.length - 1;
    if (event.key === 'Delete') {
      event.preventDefault();
      send({ type: 'closeTab', tabId: tabs[index].id });
      return;
    }
    if (nextIndex === undefined) return;

    event.preventDefault();
    const nextId = tabs[nextIndex].id;
    send({ type: 'activateTab', tabId: nextId });
    document.getElementById(`orbit-tab-${nextId}`)?.focus();
  }

  const connectionLabel = { connecting: 'Connecting', connected: 'Connected', disconnected: 'Disconnected' }[status];

  return (
    <div className="tab-strip">
      <div className="brand-tab">
        <span className="brand-mark"><Orbit aria-hidden="true" size={19} /></span>
        <span className="brand-name">Orbit</span>
      </div>
      <div className="tabs" role="tablist" aria-label="Browser tabs">
        {tabs.map((tab, index) => {
          const active = tab.id === activeId;
          const label = tab.title || addressLabel(tab.url) || 'New Tab';
          return (
            <div className="tab" key={tab.id} data-active={active} data-drop={dropId === tab.id}
              draggable={ready} onDragStart={(event) => {
                setDraggedId(tab.id);
                event.dataTransfer.setData('text/plain', tab.id);
                event.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={(event) => {
                if (!draggedId || draggedId === tab.id) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                setDropId(tab.id);
              }}
              onDragLeave={(event) => {
                const destination = event.relatedTarget;
                if (!(destination instanceof Node) || !event.currentTarget.contains(destination)) setDropId(null);
              }}
              onDrop={(event) => {
                event.preventDefault();
                if (draggedId) reorder(draggedId, tab.id);
                finishDrag();
              }} onDragEnd={finishDrag}>
              <button type="button" className="tab-select" role="tab" id={`orbit-tab-${tab.id}`}
                aria-selected={active} aria-controls={active ? 'orbit-surface' : undefined}
                tabIndex={active ? 0 : -1} disabled={!ready} title={label}
                onKeyDown={(event) => onTabKey(event, index)}
                onClick={() => send({ type: 'activateTab', tabId: tab.id })}>
                <span className="tab-favicon" aria-hidden="true"><Favicon tab={tab} /></span>
                <span className="tab-title">{label}</span>
              </button>
              <button type="button" className="tab-close" aria-label={`Close ${label}`} title="Close tab"
                tabIndex={active ? 0 : -1} disabled={!ready}
                onClick={() => send({ type: 'closeTab', tabId: tab.id })}>
                <X aria-hidden="true" size={13} />
              </button>
            </div>
          );
        })}
      </div>
      <IconButton Icon={Plus} label="New tab" className="new-tab" disabled={!ready}
        onClick={() => send({ type: 'newTab' })} />
      {status === 'disconnected' ? (
        <button type="button" className="connection" data-status={status} title="Reconnect" onClick={reconnect}>
          {connectionLabel}
        </button>
      ) : (
        <span className="connection" data-status={status} role="status">{connectionLabel}</span>
      )}
    </div>
  );
}

function Omnibox({ addressRef, active, history, ready, navigate, notify }) {
  const [value, setValue] = useState(addressLabel(active?.url) ? active.url : '');
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(-1);
  const focused = useRef(false);
  const previousTab = useRef(active?.id);

  const currentURL = addressLabel(active?.url) ? active.url : '';
  useEffect(() => {
    if (!focused.current || previousTab.current !== active?.id) setValue(currentURL);
    previousTab.current = active?.id;
    setOpen(false);
    setSelected(-1);
  }, [active?.id, currentURL]);

  const query = value.trim().toLowerCase();
  const matches = query ? history.filter((item) =>
    item.url.toLowerCase().includes(query) || item.title?.toLowerCase().includes(query)).slice(0, 6) : [];
  const visible = open && matches.length > 0;
  const Icon = currentURL.startsWith('https:') && !active?.error ? LockKeyhole : Search;

  function submit(input) {
    if (!navigate(input)) return;
    setOpen(false);
    setSelected(-1);
    addressRef.current?.blur();
  }

  function handleKey(event) {
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      setOpen(false);
      setSelected(-1);
      return;
    }
    if (!visible || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'ArrowDown') setSelected((selected + 1) % matches.length);
    if (event.key === 'ArrowUp') setSelected(selected < 1 ? matches.length - 1 : selected - 1);
  }

  return (
    <form className="address-form" onSubmit={(event) => {
      event.preventDefault();
      if (value.trim()) submit(visible && selected >= 0 ? matches[selected].url : value);
    }}>
      <div className="omnibox">
        <span className="address-security" title={Icon === LockKeyhole ? 'HTTPS address' : 'Search or enter a URL'}>
          <Icon aria-hidden="true" size={15} strokeWidth={1.8} />
        </span>
        <input id="orbit-omnibox" className="address-input" ref={addressRef} type="text" role="combobox"
          aria-label="Address and search" aria-autocomplete="list" aria-expanded={visible}
          aria-controls={visible ? 'orbit-suggestions' : undefined}
          aria-activedescendant={visible && selected >= 0 ? `orbit-suggestion-${selected}` : undefined}
          autoComplete="off" autoCapitalize="off" spellCheck={false} placeholder="Search or enter a URL"
          value={value} disabled={!ready}
          onFocus={() => { focused.current = true; }}
          onBlur={() => {
            focused.current = false;
            setOpen(false);
            setSelected(-1);
            setValue(currentURL);
          }}
          onChange={(event) => {
            setValue(event.target.value);
            setOpen(true);
            setSelected(-1);
          }}
          onKeyDown={handleKey}
          onPaste={(event) => {
            if (event.clipboardData.getData('text/plain').length > 8192) {
              event.preventDefault();
              notify('This address is too long.');
            }
          }} maxLength={8192} />
        <kbd className="address-kbd" aria-hidden="true">{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ L' : 'Ctrl L'}</kbd>
      </div>
      {visible && (
        <ul id="orbit-suggestions" className="omnibox-suggestions" role="listbox" aria-label="Browsing history suggestions">
          {matches.map((item, index) => (
            <li key={item.url} id={`orbit-suggestion-${index}`} role="option" aria-selected={selected === index}
              className="suggestion" onMouseDown={(event) => event.preventDefault()} onClick={() => submit(item.url)}>
              <Clock3 size={15} aria-hidden="true" />
              <span><strong>{item.title || addressLabel(item.url)}</strong><small>{item.url}</small></span>
            </li>
          ))}
        </ul>
      )}
    </form>
  );
}

function Hub({ shortcuts, ready, navigate, engine, openSettings }) {
  const [query, setQuery] = useState('');
  const [time, setTime] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setTime(new Date()), 5000);
    return () => clearInterval(timer);
  }, []);
  const hours = time.getHours();
  const greeting = hours < 12 ? 'Good morning' : hours < 18 ? 'Good afternoon' : 'Good evening';
  const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: 'numeric' }).format(time);
  const date = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' }).format(time);

  return (
    <section className="hub" aria-labelledby="hub-title">
      <div className="hub-scene" aria-hidden="true"><i /><i /><i /></div>
      <div className="hub-content">
        <div className="hub-emblem" aria-hidden="true"><Orbit size={27} strokeWidth={1.6} /></div>
        <div className="hub-time"><time dateTime={time.toISOString()}>{clock}</time></div>
        <div className="hub-date">{date}</div>
        <h1 className="hub-title" id="hub-title">Orbit Hub</h1>
        <p className="hub-greeting">{greeting}</p>
        <form className="hub-search" onSubmit={(event) => {
          event.preventDefault();
          if (query.trim() && navigate(query)) setQuery('');
        }}>
          <Search size={20} aria-hidden="true" />
          <input aria-label="Search the web" type="text" autoComplete="off" spellCheck={false} maxLength={8192}
            placeholder={`Search with ${SEARCH_ENGINES[engine].name} or enter a URL`}
            value={query} onChange={(event) => setQuery(event.target.value)} disabled={!ready} />
          <button type="submit" title="Go" aria-label="Go" disabled={!ready || !query.trim()}>
            <ArrowUpRight size={18} aria-hidden="true" />
          </button>
        </form>
        <nav className="hub-shortcuts" aria-label="Pinned sites">
          {shortcuts.map(({ url, name, icon }) => {
            const ShortcutIcon = SHORTCUT_ICONS[icon] || Globe2;
            return (
              <button className="shortcut" type="button" key={url} disabled={!ready} onClick={() => navigate(url)}>
                <span className="shortcut-icon" data-icon={icon}><ShortcutIcon size={21} aria-hidden="true" /></span>
                <span className="shortcut-label">{name || addressLabel(url)}</span>
              </button>
            );
          })}
          <button className="shortcut shortcut-add" type="button" onClick={openSettings}>
            <span className="shortcut-icon"><Plus size={21} aria-hidden="true" /></span>
            <span className="shortcut-label">Add shortcut</span>
          </button>
        </nav>
      </div>
    </section>
  );
}

function Settings({ settings, updateSettings, shortcuts, setShortcuts, notify }) {
  const [homepage, setHomepage] = useState(settings.homepage);
  const [shortcutName, setShortcutName] = useState('');
  const [shortcutURL, setShortcutURL] = useState('');

  function saveHomepage(event) {
    event.preventDefault();
    const input = homepage.trim();
    const url = input ? webUrl(/^https?:\/\//i.test(input) ? input : `https://${input}`) : '';
    if (input && !url) {
      notify('Enter a valid HTTP or HTTPS homepage.');
      return;
    }
    updateSettings({ ...settings, homepage: url });
    setHomepage(url);
    notify('Homepage saved.');
  }

  function addShortcut(event) {
    event.preventDefault();
    const input = shortcutURL.trim();
    const url = input ? webUrl(/^https?:\/\//i.test(input) ? input : `https://${input}`) : null;
    if (!url) {
      notify('Enter a valid HTTP or HTTPS shortcut.');
      return;
    }
    if (shortcuts.some((shortcut) => shortcut.url === url)) {
      notify('That site is already pinned.');
      return;
    }
    setShortcuts([...shortcuts, { url, name: shortcutName.trim() || addressLabel(url) }]);
    setShortcutName('');
    setShortcutURL('');
  }

  return (
    <>
      <div className="setting-group">
        <label htmlFor="orbit-engine">Search engine</label>
        <select id="orbit-engine" value={settings.searchEngine}
          onChange={(event) => updateSettings({ ...settings, searchEngine: event.target.value })}>
          {Object.entries(SEARCH_ENGINES).map(([key, engine]) => <option key={key} value={key}>{engine.name}</option>)}
        </select>
      </div>
      <fieldset className="setting-group">
        <legend>Accent color</legend>
        <div className="accent-options">
          {ACCENTS.map(({ name, value }) => (
            <button key={value} type="button" className="accent-option" aria-label={name} title={name}
              style={{ '--swatch': value }} aria-pressed={settings.accent === value}
              onClick={() => updateSettings({ ...settings, accent: value })}>
              <span />
            </button>
          ))}
        </div>
      </fieldset>
      <form className="setting-group" onSubmit={saveHomepage}>
        <label htmlFor="orbit-homepage">Homepage</label>
        <input id="orbit-homepage" value={homepage} onChange={(event) => setHomepage(event.target.value)}
          maxLength={8192} placeholder="Orbit Hub" />
        <button className="action-button" type="submit">Save homepage</button>
      </form>
      <form className="setting-group" onSubmit={addShortcut}>
        <h3>Pinned shortcuts</h3>
        {shortcuts.length > 0 && (
          <ul className="drawer-list">
            {shortcuts.map((shortcut) => (
              <li className="drawer-row" key={shortcut.url}>
                <span className="drawer-item">{shortcut.name}</span>
                <IconButton Icon={X} label={`Unpin ${shortcut.name}`}
                  onClick={() => setShortcuts(shortcuts.filter((entry) => entry.url !== shortcut.url))} />
              </li>
            ))}
          </ul>
        )}
        {shortcuts.length < 8 && <>
          <input aria-label="Shortcut name" placeholder="Name" value={shortcutName} maxLength={45}
            onChange={(event) => setShortcutName(event.target.value)} />
          <input aria-label="Shortcut address" placeholder="Website address" value={shortcutURL} maxLength={8192}
            onChange={(event) => setShortcutURL(event.target.value)} required />
          <button className="action-button" type="submit">Add shortcut</button>
        </>}
      </form>
    </>
  );
}

function sameOriginDownload(value) {
  try {
    const url = new URL(value, location.origin);
    return url.origin === location.origin && /^https?:$/.test(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function Drawer({ pane, setPane, bookmarks, setBookmarks, history, setHistory, downloads,
  tabs, ready, send, navigate, settingsProps, notice }) {
  const header = PANES.find(({ value }) => value === pane).name;
  const items = { bookmarks, history, downloads, tabs }[pane];
  const remove = pane === 'bookmarks' ? setBookmarks : pane === 'history' ? setHistory : null;

  return (
    <aside className="drawer" aria-label="Quick tools">
      <div className="drawer-header">
        <h2>{header}</h2>
        <IconButton Icon={X} label="Close quick tools" onClick={() => setPane(null)} />
      </div>
      <nav className="drawer-tabs" aria-label="Quick tools sections">
        {PANES.map(({ value, name, Icon }) => (
          <IconButton key={value} Icon={Icon} label={name} pressed={pane === value}
            onClick={() => setPane(value)} />
        ))}
      </nav>
      <div className="drawer-body">
        {pane === 'settings' ? <Settings {...settingsProps} /> : items.length ? (
          <ul className="drawer-list">
            {items.map((item) => {
              const label = item.title || item.name || addressLabel(item.url) || 'New Tab';
              return (
                <li className="drawer-row" key={item.id || item.url}>
                  {pane === 'downloads' ? (
                    <a className="drawer-item" href={sameOriginDownload(item.url)} download={item.name}
                      title={label}>
                      <ArrowDownToLine size={16} aria-hidden="true" /><span>{label}</span>
                    </a>
                  ) : (
                    <button className="drawer-item" type="button" title={label} disabled={!ready}
                      onClick={() => pane === 'tabs'
                        ? send({ type: 'activateTab', tabId: item.id }) : navigate(item.url)}>
                      <Favicon tab={item} />
                      <span><strong>{label}</strong><small>{addressLabel(item.url)}</small></span>
                    </button>
                  )}
                  {remove && (
                    <IconButton Icon={X} label={`Remove ${label}`}
                      onClick={() => remove((entries) => entries.filter(({ url }) => item.url !== url))} />
                  )}
                </li>
              );
            })}
          </ul>
        ) : <p className="drawer-empty">{EMPTY_TEXT[pane]}</p>}
      </div>
      {notice && <div className="toast" role="status">{notice}</div>}
    </aside>
  );
}

function PageState({ Icon, title, detail, label, onAction }) {
  return (
    <section className="page-state" role="status">
      <span className="page-state-icon"><Icon aria-hidden="true" size={23} /></span>
      <h1 className="page-state-title">{title}</h1>
      <p className="page-state-copy">{detail}</p>
      {onAction && <button className="action-button" type="button" onClick={onAction}>{label}</button>}
    </section>
  );
}

function ClipboardDialog({ text, onClose, notify }) {
  const dialog = useRef(null);
  const selection = useRef(null);
  const [feedback, setFeedback] = useState('');

  useEffect(() => {
    if (!dialog.current.open) dialog.current.showModal();
    selection.current.focus();
    selection.current.select();
  }, []);

  function copySelection() {
    selection.current.focus();
    selection.current.select();
    const copyManually = () => setFeedback('The text is selected. Use your device’s Copy command.');
    if (!navigator.clipboard?.writeText) {
      copyManually();
      return;
    }
    navigator.clipboard.writeText(text).then(() => {
      notify('Copied to clipboard.');
      dialog.current?.close();
    }).catch(copyManually);
  }

  return (
    <dialog ref={dialog} className="clipboard-dialog" aria-labelledby="orbit-clipboard-title" onClose={onClose}>
      <div className="clipboard-dialog-header">
        <h2 id="orbit-clipboard-title">Remote clipboard</h2>
        <IconButton Icon={X} label="Close clipboard" onClick={() => dialog.current.close()} />
      </div>
      <p>Copy this text from the remote page.</p>
      <textarea ref={selection} aria-label="Remote clipboard text" value={text} readOnly rows={5} />
      {feedback && <p className="clipboard-dialog-status" role="status">{feedback}</p>}
      <div className="clipboard-dialog-actions">
        <button type="button" className="action-button" onClick={copySelection}>Copy text</button>
        <button type="button" className="action-button" onClick={() => dialog.current.close()}>Done</button>
      </div>
    </dialog>
  );
}

export default function App() {
  const [remote, setRemote] = useState({ tabs: [], activeTabId: null });
  const [downloads, setDownloads] = useState([]);
  const [pane, setPane] = useState(null);
  const [notice, setNotice] = useState('');
  const [clipboard, setClipboard] = useState(null);
  const [bookmarks, setBookmarks] = useStoredState('bookmarks', [], normalizeEntries);
  const [history, setHistory] = useStoredState('history', [], normalizeEntries);
  const [shortcuts, setShortcuts] = useStoredState('shortcuts', DEFAULT_SHORTCUTS, normalizeEntries);
  const [settings, setSettings] = useStoredState('settings', DEFAULT_SETTINGS, normalizeSettings);
  const addressRef = useRef(null);
  const lastVisits = useRef(new Map());
  const noticeTimer = useRef(null);

  const notify = useCallback((text) => {
    setNotice(text);
    clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(''), 5000);
  }, []);

  useEffect(() => () => clearTimeout(noticeTimer.current), []);

  const onMessage = useCallback((message) => {
    if (message.type === 'tabs') {
      setRemote(message);
      const visits = [];
      const snapshot = new Map();
      for (const tab of message.tabs) {
        const previous = lastVisits.current.get(tab.id);
        if (tab.loading) {
          if (previous) snapshot.set(tab.id, previous);
          continue;
        }
        if (!webUrl(tab.url) || tab.error) continue;
        const title = tab.title || addressLabel(tab.url);
        snapshot.set(tab.id, { url: tab.url, title });
        if (previous?.url !== tab.url || previous?.title !== title) visits.push({ url: tab.url, title });
      }
      lastVisits.current = snapshot;
      if (visits.length) setHistory((items) => visitHistory(items, visits));
    }
    if (message.type === 'download' && message.download?.id) {
      setDownloads((items) => [message.download, ...items.filter(({ id }) => id !== message.download.id)]);
    }
    if (message.type === 'clipboard') {
      if (typeof message.text !== 'string') return;
      if (!navigator.clipboard?.writeText) {
        setClipboard(message.text);
        return;
      }
      navigator.clipboard.writeText(message.text).catch(() => setClipboard(message.text));
    }
    if (message.type === 'error') notify(message.message || 'The browser engine could not complete that action.');
  }, [notify, setHistory]);

  const { status, send, frameRef, reconnect } = useRemoteSession({ onMessage });
  const active = remote.tabs.find((tab) => tab.id === remote.activeTabId);
  const ready = status === 'connected' && Boolean(active);
  const activeURL = webUrl(active?.url);
  const bookmarked = Boolean(activeURL && bookmarks.some(({ url }) => url === activeURL));

  function restartSession() {
    setRemote({ tabs: [], activeTabId: null });
    setDownloads([]);
    lastVisits.current.clear();
    reconnect();
  }

  const navigate = useCallback((value) => {
    if (!ready) return false;
    const url = parseAddress(value, settings.searchEngine);
    if (!url) {
      notify('Enter a valid HTTP or HTTPS address.');
      return false;
    }
    send(url === HOME_URL ? { type: 'home' } : { type: 'navigate', url });
    return true;
  }, [notify, ready, send, settings.searchEngine]);

  const reload = useCallback(() => {
    if (activeURL) send({ type: 'reload' });
  }, [activeURL, send]);

  useEffect(() => {
    function onShortcut(event) {
      if (event.defaultPrevented || (!event.metaKey && !event.ctrlKey) || event.shiftKey || event.altKey) return;
      if (event.target instanceof Element && event.target.closest('dialog')) return;
      const key = event.key.toLowerCase();
      if (!['l', 't', 'w', 'r'].includes(key) || !ready) return;
      event.preventDefault();
      if (event.repeat) return;
      if (key === 'l') {
        addressRef.current?.focus();
        addressRef.current?.select();
      }
      if (key === 't') send({ type: 'newTab' });
      if (key === 'w') send({ type: 'closeTab', tabId: active.id });
      if (key === 'r') reload();
    }
    window.addEventListener('keydown', onShortcut, true);
    return () => window.removeEventListener('keydown', onShortcut, true);
  }, [active?.id, ready, reload, send]);

  function toggleBookmark() {
    if (!activeURL) return;
    setBookmarks((items) => bookmarked
      ? items.filter(({ url }) => url !== activeURL)
      : [{ url: activeURL, title: active.title || addressLabel(activeURL) }, ...items]);
    notify(bookmarked ? 'Bookmark removed.' : 'Bookmark saved.');
  }

  function reorder(from, to) {
    const tabIds = remote.tabs.map(({ id }) => id);
    send({ type: 'reorderTabs', tabIds: moveTab(tabIds, from, to) });
  }

  function goHome() {
    if (settings.homepage) navigate(settings.homepage);
    else send({ type: 'home' });
  }

  return (
    <div className="orbit" style={{ '--accent': settings.accent }}>
      <header className="chrome" aria-label="Browser controls">
        <TabBar tabs={remote.tabs} activeId={remote.activeTabId} ready={ready}
          status={status} reconnect={restartSession} send={send} reorder={reorder} />
        <div className="nav-bar">
          <nav className="navigation" aria-label="Page navigation">
            <IconButton Icon={ArrowLeft} label="Back" disabled={!ready || !active?.canGoBack}
              onClick={() => send({ type: 'back' })} />
            <IconButton Icon={ArrowRight} label="Forward" disabled={!ready || !active?.canGoForward}
              onClick={() => send({ type: 'forward' })} />
            <IconButton Icon={active?.loading ? X : RotateCw} label={active?.loading ? 'Stop loading' : 'Reload'}
              disabled={!ready || (!activeURL && !active?.loading)}
              onClick={() => active?.loading ? send({ type: 'stop' }) : reload()} />
            <IconButton Icon={House} label="Home" disabled={!ready} onClick={goHome} />
          </nav>
          <Omnibox addressRef={addressRef} active={active} history={history} ready={ready} navigate={navigate} notify={notify} />
          <div className="nav-tools">
            <IconButton Icon={Star} label={bookmarked ? 'Remove bookmark' : 'Bookmark this page'} pressed={bookmarked}
              className="bookmark-button" disabled={!ready || !activeURL || Boolean(active?.error)} onClick={toggleBookmark} />
            <span className="chrome-divider" aria-hidden="true" />
            <IconButton Icon={PanelRight} label={pane ? 'Close quick tools' : 'Open quick tools'}
              pressed={Boolean(pane)} onClick={() => setPane(pane ? null : 'bookmarks')} />
          </div>
        </div>
        {ready && active?.loading && <div className="chrome-progress" role="progressbar" aria-label="Page loading" />}
      </header>
      <main className="workspace">
        <div className="surface" id="orbit-surface" role={active ? 'tabpanel' : undefined}
          aria-labelledby={active ? `orbit-tab-${active.id}` : undefined}>
          {status === 'disconnected' ? (
            <PageState Icon={WifiOff} title="Disconnected from Orbit" detail="Reconnect to start a new cloud browsing session."
              label="Reconnect" onAction={restartSession} />
          ) : active?.error ? (
            <PageState Icon={TriangleAlert} title="This page could not be loaded" detail={active.error}
              label="Try again" onAction={() => send({ type: 'reload' })} />
          ) : ready && active?.url && active.url !== HOME_URL ? (
            <RemoteView key={active.id} tabId={active.id} frameRef={frameRef} send={send} />
          ) : (
            <Hub shortcuts={shortcuts} ready={ready} navigate={navigate} engine={settings.searchEngine}
              openSettings={() => setPane('settings')} />
          )}
        </div>
        {pane && (
          <Drawer pane={pane} setPane={setPane} bookmarks={bookmarks} setBookmarks={setBookmarks}
            history={history} setHistory={setHistory} downloads={downloads} tabs={remote.tabs} ready={ready}
            send={send} navigate={navigate} notice={notice} settingsProps={{ settings, updateSettings: setSettings,
              shortcuts, setShortcuts, notify }} />
        )}
        {!pane && notice && <div className="toast" role="status">{notice}</div>}
      </main>
      {clipboard !== null && <ClipboardDialog text={clipboard} onClose={() => setClipboard(null)} notify={notify} />}
    </div>
  );
}
