import { useEffect, useRef, useState } from 'react';
import { Keyboard } from 'lucide-react';
import { getWsTicket, websocketURL } from './api.js';

const decoder = new TextDecoder();
const buttonNames = ['left', 'middle', 'right', 'back', 'forward'];
const pingInterval = 4000;
const pingTimeout = 16_000;
const frameAckInterval = 45;

function webpFrame(data) {
  const bytes = new Uint8Array(data);
  const offset = bytes.subarray(0, 96).indexOf(0) + 1;
  if (offset < 2 || bytes.length < offset + 12) return null;
  const view = new DataView(data);
  if (view.getUint32(offset) !== 0x52494646 || view.getUint32(offset + 8) !== 0x57454250) return null;
  return {
    tabId: decoder.decode(bytes.subarray(0, offset - 1)),
    image: new Blob([bytes.subarray(offset)], { type: 'image/webp' }),
  };
}

export function useRemoteSession({ onMessage, enabled = true, authToken = null, onAuthExpired }) {
  const [status, setStatus] = useState('idle');
  const [latency, setLatency] = useState(null);
  const [fps, setFps] = useState(0);
  const [connection, setConnection] = useState(0);
  const socketRef = useRef(null);
  const callbacks = useRef({ onMessage, onAuthExpired });
  const frameRef = useRef({ listener: null, packet: null, drawn: 0 });
  callbacks.current = { onMessage, onAuthExpired };

  useEffect(() => {
    const frames = frameRef.current;
    frames.packet = null;
    frames.drawn = 0;
    setLatency(null);
    setFps(0);
    setStatus(enabled ? 'connecting' : 'idle');
    if (!enabled) return undefined;
    if (!websocketURL) {
      setStatus('disconnected');
      return undefined;
    }

    let active = true;
    let paused = false;
    let attempt = 0;
    let attemptTimer;
    let retryTimer;
    let metricsTimer;
    let pendingRequest;
    let socket;
    let feedback;
    let ping = null;
    let pingId = 0;
    let lastSample = performance.now();

    function clearAttempt() {
      clearTimeout(attemptTimer);
      clearInterval(metricsTimer);
      clearTimeout(feedback?.timer);
      feedback = null;
      pendingRequest?.abort();
      pendingRequest = null;
      if (socket) {
        socket.onopen = null;
        socket.onclose = null;
        socket.onmessage = null;
        if (socketRef.current === socket) socketRef.current = null;
        socket.close();
        socket = null;
      }
      ping = null;
      frames.packet = null;
      frames.drawn = 0;
      setLatency(null);
      setFps(0);
    }

    function expired() {
      paused = true;
      clearAttempt();
      clearTimeout(retryTimer);
      setStatus('idle');
      callbacks.current.onAuthExpired?.();
    }

    function retry() {
      if (!active || paused) return;
      clearAttempt();
      clearTimeout(retryTimer);
      setStatus(navigator.onLine ? 'reconnecting' : 'disconnected');
      if (!navigator.onLine) return;
      const wait = Math.min(15_000, 500 * 2 ** Math.min(attempt++, 5));
      retryTimer = setTimeout(connect, wait * (0.75 + Math.random() * 0.5));
    }

    function sample() {
      if (socket?.readyState !== WebSocket.OPEN) return;
      const now = performance.now();
      const elapsed = now - lastSample;
      if (elapsed >= 1000) {
        setFps(Math.round(frames.drawn * 1000 / elapsed));
        lastSample = now;
        frames.drawn = 0;
      }
      if (document.visibilityState === 'hidden') {
        ping = null;
        return;
      }
      if (ping && now - ping.sent > pingTimeout) return retry();
      if (ping || socket.bufferedAmount > 16 * 1024) return;
      ping = { id: ++pingId, sent: now };
      socket.send(JSON.stringify({ type: 'ping', id: ping.id }));
    }

    function flushFrameAck() {
      if (!feedback) return;
      clearTimeout(feedback.timer);
      feedback.timer = null;
      if (socket?.readyState !== WebSocket.OPEN || !feedback.enabled) return;
      const { received, displayed, reportedReceived, reportedDisplayed } = feedback;
      if (received === reportedReceived && displayed === reportedDisplayed) return;
      socket.send(JSON.stringify({ type: 'frameAck', received, displayed }));
      feedback.reportedReceived = received;
      feedback.reportedDisplayed = displayed;
    }

    function scheduleFrameAck() {
      if (feedback?.enabled && feedback.timer === null) {
        feedback.timer = setTimeout(flushFrameAck, frameAckInterval);
      }
    }

    function visibilityChanged() {
      ping = null;
      flushFrameAck();
    }

    async function connect() {
      if (!active) return;
      if (!navigator.onLine) {
        setStatus('disconnected');
        return;
      }
      const controller = new AbortController();
      pendingRequest = controller;
      attemptTimer = setTimeout(retry, 12_000);
      try {
        const protocols = authToken
          ? ['orbit.v1', 'ticket.' + (await getWsTicket(authToken, { signal: controller.signal })).ticket]
          : undefined;
        if (!active || controller.signal.aborted) return;
        socket = new WebSocket(websocketURL, protocols);
      } catch (error) {
        if (!active || controller.signal.aborted) return;
        if (error.status === 401 && authToken) expired();
        else retry();
        return;
      }

      socket.binaryType = 'arraybuffer';
      socketRef.current = socket;
      const counts = { enabled: false, received: 0, displayed: 0, reportedReceived: 0, reportedDisplayed: 0, timer: null };
      feedback = counts;
      socket.onclose = (event) => {
        if (!active) return;
        if (event.code === 4001) expired();
        else if (event.code === 4000 || event.code === 1008) {
          paused = true;
          clearAttempt();
          setStatus('disconnected');
        }
        else retry();
      };
      socket.onopen = () => {
        lastSample = performance.now();
        socket.send(JSON.stringify({ type: 'frameFlow', version: 1 }));
        sample();
        metricsTimer = setInterval(sample, pingInterval);
      };
      socket.onmessage = (event) => {
        if (typeof event.data === 'string') {
          let message;
          try { message = JSON.parse(event.data); } catch { return; }
          if (message.type === 'frameFlow' && message.version === 1) {
            counts.enabled = true;
            flushFrameAck();
            return;
          }
          if (message.type === 'pong') {
            if (ping?.id === message.id) {
              setLatency(Math.round(performance.now() - ping.sent));
              ping = null;
            }
            return;
          }
          if (message.type === 'tabs') {
            clearTimeout(attemptTimer);
            attempt = 0;
            setStatus('connected');
          }
          callbacks.current.onMessage?.(message);
          return;
        }
        // Every binary message advances delivery, even if decoding skips its frame.
        const sequence = ++counts.received;
        scheduleFrameAck();
        const packet = webpFrame(event.data);
        if (!packet) return;
        packet.onPaint = () => {
          if (feedback !== counts || sequence <= counts.displayed) return;
          counts.displayed = sequence;
          scheduleFrameAck();
        };
        frames.packet = packet;
        frames.listener?.(packet);
      };
    }

    function online() {
      if (paused || socket?.readyState === WebSocket.OPEN) return;
      clearAttempt();
      clearTimeout(retryTimer);
      attempt = 0;
      setStatus('reconnecting');
      void connect();
    }

    window.addEventListener('online', online);
    window.addEventListener('offline', retry);
    document.addEventListener('visibilitychange', visibilityChanged);
    void connect();
    return () => {
      active = false;
      window.removeEventListener('online', online);
      window.removeEventListener('offline', retry);
      document.removeEventListener('visibilitychange', visibilityChanged);
      clearTimeout(retryTimer);
      clearAttempt();
    };
  }, [authToken, enabled, connection]);

  const send = useRef((message) => {
    const socket = socketRef.current;
    if (socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > 128 * 1024) return false;
    socket.send(JSON.stringify(message));
    return true;
  }).current;
  const reconnect = useRef(() => setConnection((value) => value + 1)).current;

  return { status, send, frameRef, reconnect, latency, fps };
}

function modifiers(event) {
  return { alt: event.altKey, control: event.ctrlKey, meta: event.metaKey, shift: event.shiftKey };
}

export function RemoteView({ tabId, frameRef, send }) {
  const surface = useRef(null);
  const canvas = useRef(null);
  const input = useRef(null);
  const pressed = useRef(new Map());
  const move = useRef({ id: 0, message: null });
  const composition = useRef(false);
  const touch = useRef(null);
  const scroll = useRef({ id: 0, x: 0, y: 0, at: null });
  const rendered = useRef(false);
  const emit = (message) => send({ ...message, tabId });

  useEffect(() => {
    const frames = frameRef.current;
    const context = canvas.current.getContext('2d', { alpha: false });
    let next = null;
    let drawing = false;
    let mounted = true;
    rendered.current = false;

    async function receive(packet) {
      if (!packet || packet.tabId !== tabId) return;
      next = packet;
      if (drawing) return;
      drawing = true;
      while (next && mounted) {
        const current = next;
        next = null;
        const image = await createImageBitmap(current.image).catch(() => null);
        if (!image) continue;
        if (mounted) {
          if (context.canvas.width !== image.width) context.canvas.width = image.width;
          if (context.canvas.height !== image.height) context.canvas.height = image.height;
          context.drawImage(image, 0, 0);
          frames.drawn += 1;
          current.onPaint?.();
          rendered.current = true;
        }
        image.close();
      }
      drawing = false;
    }

    frames.listener = receive;
    void receive(frames.packet);
    return () => {
      mounted = false;
      if (frames.listener === receive) frames.listener = null;
      cancelAnimationFrame(move.current.id);
      cancelAnimationFrame(scroll.current.id);
    };
  }, [tabId, frameRef]);

  function coordinates(event) {
    const element = canvas.current;
    const box = element.getBoundingClientRect();
    const scale = Math.min(box.width / element.width, box.height / element.height);
    const left = box.left + (box.width - element.width * scale) / 2;
    const top = box.top + (box.height - element.height * scale) / 2;
    if (!Number.isFinite(scale) || scale <= 0) return null;
    const x = (event.clientX - left) / scale;
    const y = (event.clientY - top) / scale;
    return {
      point: {
        x: Math.min(element.width - 1, Math.max(0, Math.round(x))),
        y: Math.min(element.height - 1, Math.max(0, Math.round(y))),
      },
      inside: x >= 0 && x < element.width && y >= 0 && y < element.height,
      scale,
    };
  }

  useEffect(() => {
    const element = canvas.current;
    const wheel = (event) => {
      event.preventDefault();
      const at = coordinates(event);
      if (!at?.inside) return;
      const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
      send({
        type: 'wheel', tabId, ...at.point,
        modifiers: modifiers(event),
        deltaX: event.deltaX * factor / at.scale, deltaY: event.deltaY * factor / at.scale,
      });
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [send, tabId]);

  function flushTouchScroll() {
    const pending = scroll.current;
    cancelAnimationFrame(pending.id);
    if (pending.at && (pending.x || pending.y)) {
      emit({ type: 'wheel', ...pending.at, deltaX: pending.x, deltaY: pending.y });
    }
    scroll.current = { id: 0, x: 0, y: 0, at: null };
  }

  function touchPointer(event, action, at) {
    const current = touch.current;
    if (action === 'down') {
      if (current) {
        current.cancelled = true;
        return;
      }
      if (!at.inside) return;
      event.preventDefault();
      canvas.current.setPointerCapture(event.pointerId);
      touch.current = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false, cancelled: false };
      return;
    }
    if (!current || current.id !== event.pointerId) return;
    if (action === 'move' && !current.cancelled) {
      const dx = current.x - event.clientX;
      const dy = current.y - event.clientY;
      if (!current.moved && Math.hypot(dx, dy) < 8) return;
      const pending = scroll.current;
      pending.x += dx / at.scale;
      pending.y += dy / at.scale;
      pending.at = at.point;
      if (!pending.id) pending.id = requestAnimationFrame(flushTouchScroll);
      current.x = event.clientX;
      current.y = event.clientY;
      current.moved = true;
      return;
    }
    if (action === 'up' || action === 'cancel') {
      flushTouchScroll();
      touch.current = null;
      if (action === 'up' && !current.moved && !current.cancelled && at.inside &&
          Math.hypot(current.x - event.clientX, current.y - event.clientY) < 8) {
        const tap = { type: 'mouse', button: 'left', clickCount: 1, ...at.point };
        emit({ ...tap, action: 'down' });
        emit({ ...tap, action: 'up' });
      }
    }
  }

  function pointer(event, action) {
    if (!rendered.current) return;
    const element = canvas.current;
    const at = coordinates(event);
    if (!at) return;
    if (event.pointerType === 'touch') return touchPointer(event, action, at);
    if (action === 'down') {
      if (!at.inside) return;
      event.preventDefault();
      input.current.focus({ preventScroll: true });
      element.setPointerCapture(event.pointerId);
    }
    if (action === 'cancel') {
      cancelAnimationFrame(move.current.id);
      move.current.id = 0;
      emit({ type: 'releaseInput' });
      return;
    }
    if (!at.inside && !element.hasPointerCapture(event.pointerId)) return;
    const message = {
      type: 'mouse', action, ...at.point, button: buttonNames[event.button] || 'left',
      clickCount: event.detail || 1, modifiers: modifiers(event),
    };
    if (action === 'move') {
      const pending = move.current;
      pending.message = message;
      if (pending.id) return;
      pending.id = requestAnimationFrame(() => {
        pending.id = 0;
        emit(pending.message);
      });
      return;
    }
    if (move.current.id) {
      cancelAnimationFrame(move.current.id);
      move.current.id = 0;
    }
    emit(message);
  }

  function key(event, action) {
    if (event.defaultPrevented || composition.current || event.isComposing || event.nativeEvent.isComposing || event.key === 'Process') return;
    const lower = event.key.toLowerCase();
    const shortcut = (event.ctrlKey || event.metaKey) && !event.altKey;
    if (shortcut && !event.shiftKey && ['t', 'w', 'l', 'r'].includes(lower)) return;
    if (shortcut && lower === 'v') return;
    if (shortcut && ['c', 'x'].includes(lower)) {
      event.preventDefault();
      if (action === 'down') emit({ type: 'clipboard', action: lower === 'c' ? 'copy' : 'cut' });
      return;
    }
    event.preventDefault();
    const payload = { type: 'key', action, key: event.key, code: event.code, modifiers: modifiers(event) };
    if (action === 'down') pressed.current.set(event.code, payload);
    else if (!pressed.current.delete(event.code)) return;
    emit(payload);
  }

  return (
    <div
      ref={surface}
      className="remote-view"
      tabIndex={0}
      aria-label="Remote Chromium viewport"
      onFocus={(event) => {
        if (event.target === surface.current) input.current.focus({ preventScroll: true });
      }}
    >
      <canvas
        ref={canvas}
        className="remote-view__canvas"
        width="1280"
        height="720"
        aria-label="Streamed browser page"
        onContextMenu={(event) => event.preventDefault()}
        onPointerDown={(event) => pointer(event, 'down')}
        onPointerMove={(event) => pointer(event, 'move')}
        onPointerUp={(event) => pointer(event, 'up')}
        onPointerCancel={(event) => pointer(event, 'cancel')}
        style={{ touchAction: 'none' }}
      />
      <button
        type="button"
        className="remote-view__keyboard"
        aria-label="Open remote keyboard"
        title="Open remote keyboard"
        onClick={() => input.current.focus({ preventScroll: true })}
      >
        <Keyboard size={18} aria-hidden="true" />
      </button>
      <textarea
        ref={input}
        className="remote-view__input"
        aria-label="Type on the remote page"
        autoCapitalize="off"
        autoComplete="off"
        spellCheck={false}
        tabIndex={-1}
        onKeyDown={(event) => key(event, 'down')}
        onKeyUp={(event) => key(event, 'up')}
        onBlur={() => {
          pressed.current.clear();
          emit({ type: 'releaseInput' });
        }}
        onPaste={(event) => {
          event.preventDefault();
          const text = event.clipboardData.getData('text/plain');
          if (text) emit({ type: 'clipboard', action: 'paste', text: text.slice(0, 12_000) });
        }}
        onCompositionStart={() => { composition.current = true; }}
        onCompositionEnd={(event) => {
          composition.current = false;
          if (event.data) emit({ type: 'text', text: event.data });
          event.currentTarget.value = '';
        }}
        onChange={(event) => {
          if (composition.current) return;
          if (event.target.value) emit({ type: 'text', text: event.target.value });
          event.target.value = '';
        }}
      />
    </div>
  );
}
