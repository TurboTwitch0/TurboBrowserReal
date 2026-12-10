import { randomUUID } from 'node:crypto';

const HUB = 'about:blank#orbit';
const MAX_TABS = 15;
const MAX_TEXT = 64 * 1024;
const NAVIGATION_OPTIONS = { waitUntil: 'domcontentloaded', timeout: 30_000 };
const BUTTONS = new Set(['left', 'middle', 'right']);
const MODIFIERS = { Alt: 'alt', Control: 'control', Meta: 'meta', Shift: 'shift' };
const NON_PRINTING_KEYS = /^(?:Backspace|Tab|Enter|Escape|Insert|Delete|Home|End|PageUp|PageDown|Arrow(?:Left|Right|Up|Down)|F(?:[1-9]|1[0-2])|Control|Shift|Meta|Alt|CapsLock|NumLock|ScrollLock|Pause|PrintScreen|ContextMenu)$/;
const ICON_DATA = /^data:image\/(?:png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=]+$/i;

function webUrl(value) {
  if (typeof value !== 'string' || value.length > 8_192 || /[\r\n\u0000]/.test(value)) {
    return null;
  }
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function finiteBetween(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, Math.min(max, value))
    : null;
}

async function within(operation, milliseconds) {
  let timeout;
  try {
    return await Promise.race([
      operation,
      new Promise((resolve) => { timeout = setTimeout(() => resolve(null), milliseconds); }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function navigationError(reason) {
  const code = String(reason).match(/net::(ERR_[A-Z0-9_]+)/)?.[1];
  if (code === 'ERR_NAME_NOT_RESOLVED') return 'This site’s address could not be found.';
  if (code === 'ERR_TUNNEL_CONNECTION_FAILED' || code === 'ERR_PROXY_CONNECTION_FAILED') {
    return 'The browser could not reach this address through its network proxy.';
  }
  if (code?.startsWith('ERR_CERT_') || code === 'ERR_SSL_PROTOCOL_ERROR') {
    return 'This site could not establish a trusted HTTPS connection.';
  }
  if (String(reason).includes('Timeout')) return 'This site took too long to respond.';
  return code ? `This site could not be reached (${code}).` : 'This site could not be reached.';
}

function isProxyFailure(response) {
  return response?.url().startsWith('http:') && Boolean(response.headers()['x-orbit-proxy-error']);
}

async function readFavicon(page) {
  const icon = await page.evaluate(async () => {
    const maxBytes = 24 * 1024;
    const link = document.querySelector('link[rel~="icon"]');
    const url = new URL(link?.href || '/favicon.ico', location.href);
    if (url.protocol === 'data:') return url.href;
    if (url.origin !== location.origin) return '';
    const response = await fetch(url, { signal: AbortSignal.timeout(2500), redirect: 'error' });
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() || '';
    if (!response.ok || !/^image\/(png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon)$/.test(mime)) {
      await response.body?.cancel();
      return '';
    }
    if (!response.body || Number(response.headers.get('content-length')) > maxBytes) {
      await response.body?.cancel();
      return '';
    }
    const reader = response.body.getReader();
    let bytes = '';
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) return `data:${mime};base64,${btoa(bytes)}`;
        if (bytes.length + chunk.value.length > maxBytes) return '';
        bytes += String.fromCharCode(...chunk.value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }).catch(() => '');
  return typeof icon === 'string' && icon.length < 33_000 && ICON_DATA.test(icon) ? icon : '';
}

async function readSelection(frame, cut) {
  return frame.evaluate((cut) => {
    if (!document.hasFocus()) return null;
    const target = document.activeElement;
    if (target?.matches('iframe,frame')) return null;
    if (target instanceof HTMLInputElement && target.type === 'password') return null;
    if (typeof target?.selectionStart === 'number') {
      const text = target.value.slice(target.selectionStart, target.selectionEnd);
      return { text, editable: cut && !target.readOnly && !target.disabled };
    }
    return { text: String(getSelection() || ''), editable: cut && Boolean(target?.isContentEditable) };
  }, cut).catch(() => null);
}

async function pasteEvent(frame, text) {
  return frame.evaluate((text) => {
    const target = document.activeElement;
    if (!document.hasFocus() || !target || target.matches('iframe,frame')) return null;
    const data = new DataTransfer();
    data.setData('text/plain', text);
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: data });
    return target.dispatchEvent(event);
  }, text).catch(() => null);
}

export async function createBrowserSession({ browser, send, browserProxy, onDownload }) {
  let viewport = { width: 1280, height: 720 };
  const context = await browser.newContext({
    viewport,
    ...(browserProxy ? { proxy: browserProxy } : {}),
    acceptDownloads: true,
  });
  const tabs = new Map();
  let activeTabId = '';
  let streamTab = null;
  let closed = false;
  let commands = Promise.resolve();
  let captureQueue = Promise.resolve();
  let lastState = '';
  let pendingPopups = 0;
  let pendingCommands = 0;
  let inactiveMetadataIndex = 0;

  function publish() {
    if (closed) return;
    const state = {
      type: 'tabs',
      activeTabId,
      tabs: Array.from(tabs.values(), (tab) => ({
        id: tab.id,
        url: tab.pending ?? tab.url,
        title: tab.title,
        icon: tab.icon,
        loading: tab.loading,
        canGoBack: tab.canGoBack,
        canGoForward: tab.canGoForward,
        error: tab.error,
      })),
    };
    const serialized = JSON.stringify(state);
    if (serialized === lastState) return;
    lastState = serialized;
    send(state);
  }

  function notice(message) {
    if (!closed) send({ type: 'error', message });
  }

  function sendFrame(tab, bytes) {
    if (closed || tab.id !== activeTabId || !tab.url || tab.error) return;
    tab.frameNumber++;
    send(Buffer.concat([tab.framePrefix, bytes]));
  }

  async function stillFrame(tab) {
    if (tab.screenshotPending || tab.id !== activeTabId || closed || !tab.url || tab.error) return;
    tab.screenshotPending = true;
    const previousFrame = tab.frameNumber;
    try {
      const image = await tab.page.screenshot({ type: 'jpeg', quality: 76, timeout: 4_000 });
      if (previousFrame === tab.frameNumber) sendFrame(tab, image);
    } catch {
      // A navigation or tab close can interrupt a capture. The next frame will replace it.
    } finally {
      tab.screenshotPending = false;
    }
  }

  function syncCapture(snapshot = false) {
    captureQueue = captureQueue.then(async () => {
      const active = tabs.get(activeTabId);
      const target = active?.url && !active.error && !closed ? active : null;
      if (target !== streamTab) {
        if (streamTab?.screencast) {
          const oldStream = streamTab;
          oldStream.screencast = false;
          await oldStream.client.send('Page.stopScreencast').catch(() => {});
        }
        streamTab = target;
        if (target) {
          try {
            await target.client.send('Page.startScreencast', { format: 'jpeg', quality: 76, everyNthFrame: 1 });
            target.screencast = true;
          } catch {
            // Fall back to viewport screenshots when this Chromium build lacks screencast.
          }
          void stillFrame(target);
        }
      } else if (snapshot && target) {
        void stillFrame(target);
      }
    });
    return captureQueue;
  }

  function updateFavicon(tab) {
    const location = tab.url;
    if (!location || tab.faviconFor === location || tab.page.isClosed()) return;
    tab.faviconFor = location;
    void readFavicon(tab.page).then((data) => {
      if (tab.url !== location || !tabs.has(tab.id)) return;
      tab.icon = data;
      publish();
    });
  }

  async function readMetadata(tab) {
    if (tab.metadataPending || tab.page.isClosed() || !tabs.has(tab.id)) return;
    tab.metadataPending = true;
    const url = tab.url;
    try {
      const [title, history] = await Promise.all([
        url ? tab.page.title().catch(() => '') : '',
        tab.client.send('Page.getNavigationHistory').catch(() => null),
      ]);
      if (tab.url === url && tabs.has(tab.id)) {
        if (url && title.trim()) tab.title = title.trim().slice(0, 512);
        if (history && history.currentIndex >= 0) {
          tab.canGoBack = history.currentIndex > 0;
          tab.canGoForward = history.currentIndex + 1 < history.entries.length;
        }
        publish();
      }
    } finally {
      tab.metadataPending = false;
    }
  }

  function failNavigation(tab, reason) {
    if (!tabs.has(tab.id) || tab.page.isClosed()) return;
    tab.loading = false;
    tab.error = reason;
    publish();
    void readMetadata(tab);
    void syncCapture();
  }

  function onCommitted(tab, location) {
    if (location !== HUB && !webUrl(location)) return;
    const url = location === HUB ? '' : location;
    if (url !== tab.url) {
      tab.icon = '';
      tab.faviconFor = '';
      tab.title = url ? new URL(url).hostname : 'New Tab';
    }
    tab.url = url;
    tab.pending = null;
    tab.error = '';
    publish();
    void readMetadata(tab);
    void syncCapture(true);
  }

  async function releaseInput(tab) {
    if (!tab || tab.page.isClosed()) return;
    const keys = new Set([...Array.from(tab.keys.values()).reverse(), ...tab.syntheticModifiers]);
    const buttons = Array.from(tab.buttons);
    tab.keys.clear();
    tab.syntheticModifiers.clear();
    tab.buttons.clear();
    for (const key of keys) await tab.page.keyboard.up(key).catch(() => {});
    for (const button of buttons) await tab.page.mouse.up({ button }).catch(() => {});
  }

  async function activate(tab) {
    if (!tab || tab.page.isClosed()) return;
    const previous = tabs.get(activeTabId);
    activeTabId = tab.id;
    publish();
    await releaseInput(previous === tab ? null : previous);
    if (tab.width !== viewport.width || tab.height !== viewport.height) {
      await tab.page.setViewportSize(viewport);
      Object.assign(tab, viewport);
    }
    await tab.page.bringToFront().catch(() => {});
    void readMetadata(tab);
    void syncCapture(true);
  }

  async function remove(tab) {
    if (!tabs.delete(tab.id) || closed) return;
    if (tab.id === activeTabId) {
      const next = Array.from(tabs.values()).at(-1);
      if (next) {
        await activate(next);
      } else {
        activeTabId = '';
        await openTab();
      }
    } else {
      publish();
    }
  }

  async function attach(page) {
    const id = randomUUID();
    const client = await context.newCDPSession(page);
    const location = page.url();
    const url = webUrl(location) || '';
    const tab = {
      id, page, client, url, pending: null,
      title: url ? new URL(url).hostname : 'New Tab',
      icon: '', error: '', loading: Boolean(url), canGoBack: false, canGoForward: false,
      revision: 0, frameNumber: 0, faviconFor: '',
      screenshotPending: false, screencast: false, metadataPending: false,
      framePrefix: Buffer.from(`${id}\0`),
      ...(page.viewportSize() ?? { width: 0, height: 0 }),
      keys: new Map(), buttons: new Set(), syntheticModifiers: new Set(),
    };
    tabs.set(id, tab);
    client.on('Page.screencastFrame', ({ data, sessionId }) => {
      void client.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
      if (tab.screencast) sendFrame(tab, Buffer.from(data, 'base64'));
    });
    page.on('popup', (popup) => {
      if (closed || tabs.size + pendingPopups >= MAX_TABS) {
        void popup.close().catch(() => {});
        return;
      }
      pendingPopups++;
      commands = commands.then(async () => {
        if (closed || tabs.size >= MAX_TABS) return popup.close();
        const popupTab = await attach(popup);
        await activate(popupTab);
        if (popupTab.url) {
          void popup.waitForLoadState('domcontentloaded', { timeout: 30_000 }).then(() => {
            popupTab.loading = false;
            publish();
            updateFavicon(popupTab);
          }).catch(() => {});
        }
      }).catch(() => {
        void popup.close().catch(() => {});
        notice('The new window could not open.');
      }).finally(() => { pendingPopups--; });
    });
    page.on('request', (request) => {
      if (!request.isNavigationRequest()) return;
      try {
        if (request.frame() !== page.mainFrame()) return;
      } catch {
        return;
      }
      const requested = webUrl(request.url());
      if (!requested) return;
      tab.request = request;
      tab.pending = requested;
      tab.loading = true;
      tab.error = '';
      publish();
    });
    page.on('requestfailed', (request) => {
      if (tab.request !== request) return;
      const error = request.failure()?.errorText || '';
      if (!error.includes('ERR_ABORTED')) failNavigation(tab, navigationError(error));
    });
    page.on('response', (response) => {
      if (tab.request !== response.request()) return;
      if (isProxyFailure(response)) {
        tab.proxyFailure = response.url();
      }
    });
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return;
      onCommitted(tab, frame.url());
      if (tab.proxyFailure === frame.url()) {
        tab.proxyFailure = '';
        failNavigation(tab, 'The browser could not reach this address through its network proxy.');
      }
    });
    page.on('domcontentloaded', () => {
      tab.loading = false;
      publish();
      void readMetadata(tab);
      updateFavicon(tab);
    });
    page.on('close', () => {
      commands = commands.then(() => remove(tab)).catch(() => notice('The browser could not restore a tab.'));
    });
    page.on('crash', () => failNavigation(tab, 'This Chromium tab stopped responding. Close it and try again.'));
    page.on('dialog', (dialog) => {
      void dialog.dismiss().catch(() => {});
      notice('A webpage dialog was dismissed.');
    });
    page.on('download', (download) => {
      tab.loading = false;
      tab.pending = null;
      publish();
      if (!onDownload) {
        void download.cancel().catch(() => {});
        return;
      }
      void Promise.resolve(onDownload(download, id)).then((result) => {
        if (!closed && result) send({ type: 'download', download: result });
      }).catch(() => notice('This download could not be saved.'));
    });
    return tab;
  }

  async function openTab(url) {
    if (closed) return;
    if (tabs.size >= MAX_TABS) return notice(`You can open up to ${MAX_TABS} tabs.`);
    const page = await context.newPage();
    try {
      await page.goto(HUB, NAVIGATION_OPTIONS);
      const tab = await attach(page);
      await activate(tab);
      if (url) {
        issueNavigation(tab, () => page.goto(url, NAVIGATION_OPTIONS), url);
      }
    } catch (error) {
      await page.close().catch(() => {});
      throw error;
    }
  }

  function issueNavigation(tab, navigate, requestedUrl) {
    const revision = ++tab.revision;
    tab.loading = true;
    tab.error = '';
    tab.pending = requestedUrl;
    tab.proxyFailure = '';
    publish();
    void navigate().then((response) => {
      if (revision !== tab.revision || tab.page.isClosed()) return;
      if (isProxyFailure(response)) {
        failNavigation(tab, 'The browser could not reach this address through its network proxy.');
        return;
      }
      tab.pending = null;
      tab.loading = false;
      publish();
      void readMetadata(tab);
      updateFavicon(tab);
      void syncCapture(true);
    }).catch((error) => {
      if (revision !== tab.revision || tab.page.isClosed()) return;
      if (String(error).includes('ERR_ABORTED') || String(error).includes('interrupted by another navigation')) {
        tab.pending = null;
        tab.loading = false;
        publish();
        return;
      }
      if (String(error).includes('Timeout') && tab.pending === null && tab.url) {
        tab.loading = false;
        publish();
        return;
      }
      failNavigation(tab, navigationError(error));
    });
  }

  async function syncModifiers(tab, desired, handledKey) {
    if (!desired || typeof desired !== 'object') return;
    for (const [key, field] of Object.entries(MODIFIERS)) {
      if (key === handledKey || typeof desired[field] !== 'boolean') continue;
      const synthetic = tab.syntheticModifiers.has(key);
      if (!desired[field] && synthetic) {
        await tab.page.keyboard.up(key);
        tab.syntheticModifiers.delete(key);
      } else if (desired[field] && !synthetic && !Array.from(tab.keys.values()).includes(key)) {
        await tab.page.keyboard.down(key);
        tab.syntheticModifiers.add(key);
      }
    }
  }

  async function mouse(tab, message) {
    if (!['move', 'down', 'up'].includes(message.action)) return;
    const x = finiteBetween(message.x, 0, viewport.width - 1);
    const y = finiteBetween(message.y, 0, viewport.height - 1);
    if (x === null || y === null) return;
    await syncModifiers(tab, message.modifiers);
    await tab.page.mouse.move(x, y);
    if (message.action === 'move') return;
    if (message.button === 'back' || message.button === 'forward') {
      if (message.action === 'up') {
        const action = message.button === 'back' ? 'goBack' : 'goForward';
        issueNavigation(tab, () => tab.page[action](NAVIGATION_OPTIONS));
      }
      return;
    }
    const button = BUTTONS.has(message.button) ? message.button : 'left';
    const clickCount = Math.trunc(finiteBetween(message.clickCount, 1, 3) ?? 1);
    if (message.action === 'down') {
      await tab.page.mouse.down({ button, clickCount });
      tab.buttons.add(button);
    } else {
      await tab.page.mouse.up({ button, clickCount });
      tab.buttons.delete(button);
    }
  }

  async function wheel(tab, message) {
    await syncModifiers(tab, message.modifiers);
    const x = finiteBetween(message.x, 0, viewport.width - 1);
    const y = finiteBetween(message.y, 0, viewport.height - 1);
    if (x !== null && y !== null) await tab.page.mouse.move(x, y);
    const deltaX = finiteBetween(message.deltaX, -4_000, 4_000) ?? 0;
    const deltaY = finiteBetween(message.deltaY, -4_000, 4_000) ?? 0;
    if (deltaX || deltaY) await tab.page.mouse.wheel(deltaX, deltaY);
  }

  async function key(tab, message) {
    const name = typeof message.key === 'string' ? message.key : '';
    const code = typeof message.code === 'string' && message.code.length <= 40 ? message.code : name;
    if (message.action !== 'up' && message.action !== 'down') return;
    await syncModifiers(tab, message.modifiers, name);
    if (message.action === 'up') {
      const downKey = tab.keys.get(code);
      if (downKey) {
        await tab.page.keyboard.up(downKey);
        tab.keys.delete(code);
      } else if (tab.syntheticModifiers.delete(name)) {
        await tab.page.keyboard.up(name);
      }
      return;
    }
    if (!name || name.length > 24) return;
    const knownKey = name === ' ' ? 'Space' : /^[!-~]$/.test(name) || NON_PRINTING_KEYS.test(name) ? name : null;
    if (!knownKey) {
      if (Array.from(name).length === 1 && !Array.from(tab.keys.values()).some((value) => ['Control', 'Meta', 'Alt'].includes(value))) {
        await tab.page.keyboard.insertText(name);
      }
      return;
    }
    if (!tab.syntheticModifiers.delete(knownKey)) await tab.page.keyboard.down(knownKey);
    tab.keys.set(code, knownKey);
  }

  async function clipboard(tab, message) {
    const frames = tab.page.frames().reverse();
    const deadline = Date.now() + 750;
    if (message.action === 'paste' && typeof message.text === 'string' && message.text.length <= MAX_TEXT) {
      for (const frame of frames) {
        const budget = deadline - Date.now();
        if (budget <= 0) break;
        const proceed = await within(pasteEvent(frame, message.text), Math.min(150, budget));
        if (proceed === false) return;
        if (proceed === true) break;
      }
      await tab.page.keyboard.insertText(message.text);
    }
    if (message.action === 'copy' || message.action === 'cut') {
      for (const frame of frames) {
        const budget = deadline - Date.now();
        if (budget <= 0) break;
        const selection = await within(readSelection(frame, message.action === 'cut'), Math.min(150, budget));
        if (!selection?.text) continue;
        send({ type: 'clipboard', text: selection.text.slice(0, MAX_TEXT) });
        if (selection.editable) await tab.page.keyboard.press('Backspace');
        break;
      }
    }
  }

  async function perform(message) {
    if (closed || !message || typeof message.type !== 'string') return;
    if (message.type === 'newTab') {
      if (message.url && !webUrl(message.url)) return notice('Enter an HTTP or HTTPS address.');
      return openTab(webUrl(message.url));
    }
    if (message.type === 'reorderTabs') {
      const ids = message.tabIds;
      if (!Array.isArray(ids) || ids.length !== tabs.size || new Set(ids).size !== tabs.size || !ids.every((id) => tabs.has(id))) return;
      const ordered = ids.map((id) => [id, tabs.get(id)]);
      tabs.clear();
      for (const [id, tab] of ordered) tabs.set(id, tab);
      publish();
      return;
    }
    const tab = tabs.get(message.tabId ?? activeTabId);
    if (!tab || tab.page.isClosed()) return;
    const page = tab.page;
    switch (message.type) {
      case 'activateTab':
        return activate(tab);
      case 'closeTab':
        await page.close();
        return remove(tab);
      case 'navigate': {
        const url = webUrl(message.url);
        if (!url) return notice('Enter an HTTP or HTTPS address.');
        return issueNavigation(tab, () => page.goto(url, NAVIGATION_OPTIONS), url);
      }
      case 'home':
        return issueNavigation(tab, () => page.goto(HUB, NAVIGATION_OPTIONS), '');
      case 'back':
        return issueNavigation(tab, () => page.goBack(NAVIGATION_OPTIONS));
      case 'forward':
        return issueNavigation(tab, () => page.goForward(NAVIGATION_OPTIONS));
      case 'reload': {
        const retryUrl = tab.error && tab.pending;
        return retryUrl
          ? issueNavigation(tab, () => page.goto(retryUrl, NAVIGATION_OPTIONS), retryUrl)
          : issueNavigation(tab, () => page.reload(NAVIGATION_OPTIONS));
      }
      case 'stop':
        tab.revision++;
        await tab.client.send('Page.stopLoading').catch(() => {});
        tab.pending = null;
        tab.loading = false;
        publish();
        return;
      case 'resize': {
        const width = finiteBetween(message.width, 320, 1920);
        const height = finiteBetween(message.height, 200, 1200);
        if (width === null || height === null || tab.id !== activeTabId) return;
        const size = { width: Math.round(width), height: Math.round(height) };
        if (size.width === viewport.width && size.height === viewport.height) return;
        viewport = size;
        await page.setViewportSize(viewport);
        Object.assign(tab, viewport);
        void syncCapture(true);
        return;
      }
      default:
        break;
    }
    if (tab.id !== activeTabId || !tab.url || tab.error) return;
    switch (message.type) {
      case 'mouse': return mouse(tab, message);
      case 'wheel': return wheel(tab, message);
      case 'key': return key(tab, message);
      case 'releaseInput': return releaseInput(tab);
      case 'text':
        if (typeof message.text === 'string' && message.text.length <= MAX_TEXT) {
          return page.keyboard.insertText(message.text);
        }
        return;
      case 'clipboard': return clipboard(tab, message);
      default: return;
    }
  }

  try {
    await openTab();
  } catch (error) {
    closed = true;
    await context.close().catch(() => {});
    throw error;
  }

  const ticker = setInterval(() => {
    const tab = tabs.get(activeTabId);
    if (!tab) return;
    void readMetadata(tab);
    if (!tab.screencast) void stillFrame(tab);
    const inactive = Array.from(tabs.values()).filter((other) => other !== tab && other.url);
    if (inactive.length) void readMetadata(inactive[inactiveMetadataIndex++ % inactive.length]);
  }, 650);
  ticker.unref?.();

  return {
    handle(message) {
      if (pendingCommands >= 96) return commands;
      pendingCommands++;
      commands = commands.then(() => perform(message)).catch(() => {
        if (!closed) notice('The browser could not complete that action.');
      }).finally(() => { pendingCommands--; });
      return commands;
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(ticker);
      await context.close().catch(() => {});
      tabs.clear();
    },
  };
}
