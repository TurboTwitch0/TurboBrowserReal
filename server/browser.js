import { randomUUID } from 'node:crypto';
import sharp from 'sharp';

const HUB = 'about:blank#orbit';
const CHROMIUM_ERROR_DOCUMENT = 'chrome-error://chromewebdata/';
const BLOCKED_NAVIGATION = 'Orbit opens HTTP and HTTPS pages. This address was blocked.';
const MAX_TABS = 15;
const MAX_TEXT = 64 * 1024;
const MAX_FRAME_BYTES = 6 * 1024 * 1024;
const MAX_PIXELS = 1920 * 1200;
const SNAPSHOT_DELAY_MS = 175;
const STREAM_DEFAULTS = { fps: 24, quality: 70, drop: false };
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
    return isWebAddress(url) ? url.href : null;
  } catch {
    return null;
  }
}

function isWebAddress(url) {
  return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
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

function isWebp(data) {
  if (typeof data !== 'string' || data.length < 16 || !data.startsWith('UklGR')) return false;
  const header = Buffer.from(data.slice(0, 16), 'base64');
  return header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP';
}

async function readFavicon(page, previousKey) {
  const result = await page.evaluate(async (previous) => {
    const maxBytes = 24 * 1024;
    const link = document.querySelector('link[rel~="icon"]');
    const url = new URL(link?.href || '/favicon.ico', location.href);
    if (url.protocol === 'data:') return { key: '', icon: url.href.slice(0, 33_000) };
    if (url.origin !== location.origin || url.href.length > 8_192) return { key: '', icon: '' };
    const key = `${performance.timeOrigin}\0${url.href}`;
    if (key === previous) return { key };
    const icon = await (async () => {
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
    })().catch(() => '');
    return { key, icon };
  }, previousKey).catch(() => null);
  if (!result || result.icon === undefined) return result;
  return { key: result.key, icon: result.icon.length < 33_000 && ICON_DATA.test(result.icon) ? result.icon : '' };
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

export async function createBrowserSession({ browser, send, browserProxy, onDownload, getStreamBudget, onActivity }) {
  let viewport = { width: 1280, height: 720 };
  const context = await browser.newContext({
    viewport,
    ...(browserProxy ? { proxy: browserProxy } : {}),
    acceptDownloads: true,
    serviceWorkers: 'block',
  });
  const tabs = new Map();
  const tabsByPage = new WeakMap();
  let activeTabId = '';
  let streamTab = null;
  let closed = false;
  let commands = Promise.resolve();
  let captureQueue = Promise.resolve();
  let lastState = '';
  let pendingPopups = 0;
  let pendingCommands = 0;
  let inactiveMetadataIndex = 0;
  let streamEpoch = 0;
  let pendingFrame = null;
  let encoding = false;
  let encodeTimer = null;
  let snapshotTimer = null;
  let lastEncodedAt = -Infinity;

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

  function activity() {
    if (!closed) onActivity?.();
  }

  function streamBudget() {
    const budget = getStreamBudget?.() ?? STREAM_DEFAULTS;
    return {
      fps: finiteBetween(budget.fps, 1, 30) ?? STREAM_DEFAULTS.fps,
      quality: Math.round(finiteBetween(budget.quality, 25, 90) ?? STREAM_DEFAULTS.quality),
      drop: budget.drop === true,
    };
  }

  function canCapture(tab) {
    return !closed && tab.id === activeTabId && !tab.page.isClosed() && tab.url && !tab.error
      && webUrl(tab.page.url());
  }

  function resetFrames() {
    streamEpoch++;
    pendingFrame = null;
    lastEncodedAt = -Infinity;
    clearTimeout(encodeTimer);
    encodeTimer = null;
    clearTimeout(snapshotTimer);
    snapshotTimer = null;
  }

  function pumpFrames() {
    if (encoding || encodeTimer || !pendingFrame || closed) return;
    const budget = streamBudget();
    const now = performance.now();
    const delay = lastEncodedAt + 1000 / budget.fps - now;
    if (budget.drop || delay > 0) {
      encodeTimer = setTimeout(() => {
        encodeTimer = null;
        pumpFrames();
      }, budget.drop ? 100 : Math.ceil(delay));
      encodeTimer.unref?.();
      return;
    }
    const frame = pendingFrame;
    const { tab, data, webp, epoch } = frame;
    pendingFrame = null;
    if (epoch !== streamEpoch || !canCapture(tab)) return;
    encoding = true;
    lastEncodedAt = now;
    const input = typeof data === 'string' ? Buffer.from(data, 'base64') : data;
    const image = webp ? Promise.resolve(input) : sharp(input, { limitInputPixels: MAX_PIXELS })
      .timeout({ seconds: 2 })
      .webp({ quality: budget.quality, effort: 0 })
      .toBuffer();
    void image
      .then((bytes) => {
        if (epoch !== streamEpoch || !canCapture(tab)) return;
        if (!streamBudget().drop) send(Buffer.concat([tab.framePrefix, bytes]));
        else if (!pendingFrame) pendingFrame = frame;
      })
      .catch(() => {})
      .finally(() => {
        encoding = false;
        pumpFrames();
      });
  }

  function queueFrame(tab, data, webp = false) {
    if (!canCapture(tab)) return;
    const maxLength = typeof data === 'string' ? Math.ceil(MAX_FRAME_BYTES * 4 / 3) : MAX_FRAME_BYTES;
    if (!data || data.length > maxLength) return;
    tab.lastFrameEpoch = streamEpoch;
    tab.frameNumber++;
    pendingFrame = { tab, data, webp, epoch: streamEpoch };
    pumpFrames();
  }

  async function stillFrame(tab) {
    if (tab.screenshotPending || !canCapture(tab) || streamBudget().drop) return;
    tab.screenshotPending = true;
    const previousFrame = tab.frameNumber;
    const epoch = streamEpoch;
    try {
      const nativeImage = await within(tab.client.send('Page.captureScreenshot', {
        format: 'webp', quality: streamBudget().quality, optimizeForSpeed: true,
      }).catch(() => null), 2_000);
      if (epoch !== streamEpoch || previousFrame !== tab.frameNumber) return;
      if (isWebp(nativeImage?.data)) queueFrame(tab, nativeImage.data, true);
      else {
        const image = await tab.page.screenshot({ type: 'jpeg', quality: 86, timeout: 2_000 });
        if (epoch === streamEpoch && previousFrame === tab.frameNumber) queueFrame(tab, image);
      }
    } catch {
      // A navigation or tab close can interrupt a capture. The next frame will replace it.
    } finally {
      tab.screenshotPending = false;
      if (epoch !== streamEpoch) scheduleSnapshot(tab);
    }
  }

  function scheduleSnapshot(tab) {
    if (snapshotTimer || !canCapture(tab) || tab.lastFrameEpoch === streamEpoch) return;
    const epoch = streamEpoch;
    snapshotTimer = setTimeout(() => {
      snapshotTimer = null;
      if (epoch === streamEpoch && tab.lastFrameEpoch !== epoch) void stillFrame(tab);
    }, tab.screencast ? SNAPSHOT_DELAY_MS : 0);
    snapshotTimer.unref?.();
  }

  function syncCapture(snapshot = false) {
    captureQueue = captureQueue.then(async () => {
      const active = tabs.get(activeTabId);
      const target = active && canCapture(active) ? active : null;
      if (target !== streamTab) {
        if (streamTab?.screencast) {
          const oldStream = streamTab;
          oldStream.screencast = false;
          await oldStream.client.send('Page.stopScreencast').catch(() => {});
        }
        streamTab = target;
        if (target) {
          try {
            target.screencast = true;
            await target.client.send('Page.startScreencast', { format: 'jpeg', quality: 86, everyNthFrame: 1 });
          } catch {
            // Fall back to viewport screenshots when this Chromium build lacks screencast.
            target.screencast = false;
          }
          scheduleSnapshot(target);
        }
      } else if (snapshot && target) {
        scheduleSnapshot(target);
      }
    });
    return captureQueue;
  }

  function updateFavicon(tab) {
    const revision = tab.locationRevision;
    if (!tab.url || tab.error || tab.faviconFor === revision || tab.faviconPending || tab.page.isClosed()) return;
    tab.faviconFor = revision;
    tab.faviconPending = true;
    void readFavicon(tab.page, tab.faviconKey ?? '').then((result) => {
      if (!result || tab.locationRevision !== revision || !tabs.has(tab.id)) return;
      tab.faviconKey = result.key;
      if (result.icon !== undefined) tab.icon = result.icon;
      publish();
    }).finally(() => {
      tab.faviconPending = false;
      if (tab.locationRevision !== revision && !tab.loading) updateFavicon(tab);
    });
  }

  async function readMetadata(tab) {
    if (tab.metadataPending || tab.page.isClosed() || !tabs.has(tab.id)) return;
    tab.metadataPending = true;
    const url = tab.url;
    try {
      const history = await tab.client.send('Page.getNavigationHistory').catch(() => null);
      if (!history || history.currentIndex < 0 || tab.url !== url || !tabs.has(tab.id)) return;
      const current = history.entries[history.currentIndex];
      const title = current?.title?.trim();
      if (url && !tab.error && current?.url === url && title) tab.title = title.slice(0, 512);
      tab.canGoBack = history.currentIndex > 0;
      tab.canGoForward = history.currentIndex + 1 < history.entries.length;
      publish();
    } finally {
      tab.metadataPending = false;
    }
  }

  function failNavigation(tab, reason) {
    if (!tabs.has(tab.id) || tab.page.isClosed()) return;
    if (tab.id === activeTabId) resetFrames();
    tab.loading = false;
    tab.error = reason;
    publish();
    void readMetadata(tab);
    void syncCapture();
  }

  function recoverBlockedPage(tab) {
    tab.blockedRecovery = ++tab.revision;
    tab.pending = null;
    failNavigation(tab, BLOCKED_NAVIGATION);
    void tab.page.goto(HUB, NAVIGATION_OPTIONS).catch(() => {});
  }

  function onCommitted(tab, location) {
    if (location !== HUB && !webUrl(location)) {
      if (location !== CHROMIUM_ERROR_DOCUMENT && !(location === 'about:blank' && !tab.url)) {
        recoverBlockedPage(tab);
      }
      return;
    }
    if (tab.id === activeTabId) resetFrames();
    const recovering = location === HUB && tab.blockedRecovery === tab.revision;
    tab.blockedRecovery = null;
    tab.locationRevision++;
    const url = location === HUB ? '' : location;
    if (url !== tab.url) {
      if (!url || !tab.url || new URL(url).origin !== new URL(tab.url).origin) {
        tab.icon = '';
        tab.faviconKey = '';
      }
      tab.title = url ? new URL(url).hostname : 'New Tab';
    }
    tab.pointer = null;
    tab.url = url;
    tab.pending = null;
    tab.error = recovering ? BLOCKED_NAVIGATION : '';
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
    if (previous !== tab) resetFrames();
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
      resetFrames();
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
      revision: 0, locationRevision: 0, frameNumber: 0, faviconFor: -1,
      screenshotPending: false, screencast: false, metadataPending: false,
      lastFrameEpoch: -1,
      framePrefix: Buffer.from(`${id}\0`),
      ...(page.viewportSize() ?? { width: 0, height: 0 }),
      keys: new Map(), buttons: new Set(), syntheticModifiers: new Set(),
    };
    tabs.set(id, tab);
    tabsByPage.set(page, tab);
    client.on('Page.screencastFrame', ({ data, sessionId }) => {
      void client.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
      if (tab.screencast) queueFrame(tab, data);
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
    if (!url && ![HUB, 'about:blank', CHROMIUM_ERROR_DOCUMENT].includes(location)) recoverBlockedPage(tab);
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
      return tab;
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
    const button = message.button ?? 'left';
    const historyButton = button === 'back' || button === 'forward';
    if (message.action !== 'move' && !historyButton && !BUTTONS.has(button)) return;
    await syncModifiers(tab, message.modifiers);
    await movePointer(tab, x, y);
    if (message.action === 'move') return;
    if (historyButton) {
      if (message.action === 'up') {
        const action = button === 'back' ? 'goBack' : 'goForward';
        if (button === 'back' ? tab.canGoBack : tab.canGoForward) activity();
        issueNavigation(tab, () => tab.page[action](NAVIGATION_OPTIONS));
      }
      return;
    }
    const clickCount = Math.trunc(finiteBetween(message.clickCount, 1, 3) ?? 1);
    if (message.action === 'down') {
      await tab.page.mouse.down({ button, clickCount });
      tab.buttons.add(button);
      activity();
    } else {
      await tab.page.mouse.up({ button, clickCount });
      if (tab.buttons.delete(button)) activity();
    }
  }

  async function wheel(tab, message) {
    await syncModifiers(tab, message.modifiers);
    const x = finiteBetween(message.x, 0, viewport.width - 1);
    const y = finiteBetween(message.y, 0, viewport.height - 1);
    if (x !== null && y !== null) await movePointer(tab, x, y);
    const deltaX = finiteBetween(message.deltaX, -4_000, 4_000) ?? 0;
    const deltaY = finiteBetween(message.deltaY, -4_000, 4_000) ?? 0;
    if (deltaX || deltaY) {
      await tab.page.mouse.wheel(deltaX, deltaY);
      activity();
    }
  }

  async function movePointer(tab, x, y) {
    if (tab.pointer?.x === x && tab.pointer?.y === y) return;
    await tab.page.mouse.move(x, y);
    tab.pointer = { x, y };
  }

  async function key(tab, message) {
    const name = typeof message.key === 'string' ? message.key : '';
    const code = typeof message.code === 'string' && message.code.length <= 40 ? message.code : name;
    if (!name || name.length > 24 || (message.action !== 'up' && message.action !== 'down')) return;
    await syncModifiers(tab, message.modifiers, name);
    if (message.action === 'up') {
      const downKey = tab.keys.get(code);
      if (downKey) {
        await tab.page.keyboard.up(downKey);
        tab.keys.delete(code);
        activity();
      } else if (tab.syntheticModifiers.delete(name)) {
        await tab.page.keyboard.up(name);
      }
      return;
    }
    const knownKey = name === ' ' ? 'Space' : /^[!-~]$/.test(name) || NON_PRINTING_KEYS.test(name) ? name : null;
    if (!knownKey) {
      if (Array.from(name).length === 1 && !Array.from(tab.keys.values()).some((value) => ['Control', 'Meta', 'Alt'].includes(value))) {
        await tab.page.keyboard.insertText(name);
        activity();
      }
      return;
    }
    if (!tab.syntheticModifiers.delete(knownKey)) await tab.page.keyboard.down(knownKey);
    tab.keys.set(code, knownKey);
    activity();
  }

  async function clipboard(tab, message) {
    const frames = tab.page.frames().reverse();
    const deadline = Date.now() + 750;
    if (message.action === 'paste' && typeof message.text === 'string' && message.text && message.text.length <= MAX_TEXT) {
      for (const frame of frames) {
        const budget = deadline - Date.now();
        if (budget <= 0) break;
        const proceed = await within(pasteEvent(frame, message.text), Math.min(150, budget));
        if (proceed === false) {
          activity();
          return;
        }
        if (proceed === true) break;
      }
      await tab.page.keyboard.insertText(message.text);
      activity();
    }
    if (message.action === 'copy' || message.action === 'cut') {
      for (const frame of frames) {
        const budget = deadline - Date.now();
        if (budget <= 0) break;
        const selection = await within(readSelection(frame, message.action === 'cut'), Math.min(150, budget));
        if (!selection?.text) continue;
        send({ type: 'clipboard', text: selection.text.slice(0, MAX_TEXT) });
        activity();
        if (selection.editable) await tab.page.keyboard.press('Backspace');
        break;
      }
    }
  }

  async function perform(message) {
    if (closed || !message || typeof message.type !== 'string') return;
    if (message.type === 'newTab') {
      if (message.url != null && !webUrl(message.url)) return notice('Enter an HTTP or HTTPS address.');
      if (await openTab(webUrl(message.url))) activity();
      return;
    }
    if (message.type === 'reorderTabs') {
      const ids = message.tabIds;
      if (!Array.isArray(ids) || ids.length !== tabs.size || new Set(ids).size !== tabs.size || !ids.every((id) => tabs.has(id))) return;
      if (Array.from(tabs.keys()).every((id, index) => ids[index] === id)) return;
      const ordered = ids.map((id) => [id, tabs.get(id)]);
      tabs.clear();
      for (const [id, tab] of ordered) tabs.set(id, tab);
      publish();
      activity();
      return;
    }
    const tab = tabs.get(message.tabId ?? activeTabId);
    if (!tab || tab.page.isClosed()) return;
    const page = tab.page;
    switch (message.type) {
      case 'activateTab':
        if (tab.id !== activeTabId) {
          await activate(tab);
          activity();
        }
        return;
      case 'closeTab':
        await page.close();
        activity();
        return remove(tab);
      case 'navigate': {
        const url = webUrl(message.url);
        if (!url) return notice('Enter an HTTP or HTTPS address.');
        activity();
        return issueNavigation(tab, () => page.goto(url, NAVIGATION_OPTIONS), url);
      }
      case 'home':
        if (tab.url || tab.error || tab.loading) activity();
        return issueNavigation(tab, () => page.goto(HUB, NAVIGATION_OPTIONS), '');
      case 'back':
        if (tab.canGoBack) activity();
        return issueNavigation(tab, () => page.goBack(NAVIGATION_OPTIONS));
      case 'forward':
        if (tab.canGoForward) activity();
        return issueNavigation(tab, () => page.goForward(NAVIGATION_OPTIONS));
      case 'reload': {
        activity();
        const retryUrl = tab.error && tab.pending;
        return retryUrl
          ? issueNavigation(tab, () => page.goto(retryUrl, NAVIGATION_OPTIONS), retryUrl)
          : issueNavigation(tab, () => page.reload(NAVIGATION_OPTIONS));
      }
      case 'stop':
        if (tab.loading) activity();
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
        resetFrames();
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
        if (typeof message.text === 'string' && message.text && message.text.length <= MAX_TEXT) {
          await page.keyboard.insertText(message.text);
          activity();
        }
        return;
      case 'clipboard': return clipboard(tab, message);
      default: return;
    }
  }

  try {
    // Intercept unsupported navigation requests before the renderer loads them. Some
    // schemes never make a request; the commit guard also keeps them off the stream.
    await context.route((url) => url.href !== HUB && !isWebAddress(url), async (route) => {
      const request = route.request();
      let frame;
      try { frame = request.frame(); } catch { /* Initial popup requests can precede their frame. */ }
      if (!request.isNavigationRequest() || frame?.parentFrame()) {
        await route.continue().catch(() => {});
        return;
      }
      const tab = frame && tabsByPage.get(frame.page());
      if (tab) {
        tab.revision++;
        tab.pending = null;
        failNavigation(tab, BLOCKED_NAVIGATION);
      }
      await route.abort('blockedbyclient').catch(() => {});
    });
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
      resetFrames();
      clearInterval(ticker);
      await context.close().catch(() => {});
      tabs.clear();
    },
  };
}
