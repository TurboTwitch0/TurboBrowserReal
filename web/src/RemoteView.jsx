import { useEffect, useRef, useState } from 'react';

const decoder = new TextDecoder();
const buttonNames = ['left', 'middle', 'right', 'back', 'forward'];

export function useRemoteSession({ onMessage }) {
  const [status, setStatus] = useState('connecting');
  const [connection, setConnection] = useState(0);
  const socketRef = useRef(null);
  const messageRef = useRef(onMessage);
  const frameRef = useRef({ listener: null, packet: null });
  messageRef.current = onMessage;

  useEffect(() => {
    setStatus('connecting');
    frameRef.current.packet = null;
    const address = new URL('/ws', window.location.href);
    address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(address);
    socket.binaryType = 'arraybuffer';
    socketRef.current = socket;

    socket.onopen = () => setStatus('connected');
    socket.onclose = () => setStatus('disconnected');
    socket.onmessage = (event) => {
      if (typeof event.data === 'string') {
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        messageRef.current?.(message);
        return;
      }
      const bytes = new Uint8Array(event.data);
      const separator = bytes.subarray(0, 96).indexOf(0);
      if (separator <= 0 || bytes[separator + 1] !== 0xff || bytes[separator + 2] !== 0xd8) return;
      const packet = {
        tabId: decoder.decode(bytes.subarray(0, separator)),
        image: new Blob([bytes.subarray(separator + 1)], { type: 'image/jpeg' }),
      };
      frameRef.current.packet = packet;
      frameRef.current.listener?.(packet);
    };

    return () => {
      socket.onopen = null;
      socket.onclose = null;
      socket.onmessage = null;
      socketRef.current = null;
      socket.close();
    };
  }, [connection]);

  const send = useRef((message) => {
    const socket = socketRef.current;
    if (socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > 256 * 1024) return false;
    socket.send(JSON.stringify(message));
    return true;
  }).current;
  const reconnect = useRef(() => setConnection((value) => value + 1)).current;

  return { status, send, frameRef, reconnect };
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
  const [rendered, setRendered] = useState(false);
  const emit = (message) => send({ ...message, tabId });

  useEffect(() => {
    const frames = frameRef.current;
    const context = canvas.current.getContext('2d', { alpha: false });
    let next = null;
    let drawing = false;
    let mounted = true;
    let shown = false;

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
          if (!shown) {
            setRendered(true);
            shown = true;
          }
        }
        image.close();
      }
      drawing = false;
    }

    frames.listener = receive;
    void receive(frames.packet);
    const observer = new ResizeObserver(([entry]) => {
      const width = Math.round(entry.contentRect.width);
      const height = Math.round(entry.contentRect.height);
      if (width > 0 && height > 0) send({ type: 'resize', tabId, width, height });
    });
    observer.observe(surface.current);
    return () => {
      mounted = false;
      observer.disconnect();
      if (frames.listener === receive) frames.listener = null;
      cancelAnimationFrame(move.current.id);
    };
  }, [tabId, frameRef, send]);

  function position(event) {
    const element = canvas.current;
    const box = element.getBoundingClientRect();
    const scale = Math.min(box.width / element.width, box.height / element.height);
    const left = box.left + (box.width - element.width * scale) / 2;
    const top = box.top + (box.height - element.height * scale) / 2;
    return {
      x: Math.min(element.width - 1, Math.max(0, Math.round((event.clientX - left) / scale))),
      y: Math.min(element.height - 1, Math.max(0, Math.round((event.clientY - top) / scale))),
    };
  }

  useEffect(() => {
    const element = canvas.current;
    const wheel = (event) => {
      event.preventDefault();
      const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
      send({
        type: 'wheel', tabId, ...position(event),
        modifiers: modifiers(event),
        deltaX: event.deltaX * factor, deltaY: event.deltaY * factor,
      });
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [send, tabId]);

  function pointer(event, action) {
    if (!rendered) return;
    const element = canvas.current;
    const at = position(event);
    if (action === 'down') {
      input.current.focus({ preventScroll: true });
      element.setPointerCapture(event.pointerId);
    }
    if (event.pointerType === 'touch') {
      if (action === 'down') {
        touch.current = { x: event.clientX, y: event.clientY, moved: false };
      } else if (action === 'move' && touch.current) {
        const dx = touch.current.x - event.clientX;
        const dy = touch.current.y - event.clientY;
        if (touch.current.moved || Math.hypot(dx, dy) >= 5) {
          emit({ type: 'wheel', ...at, deltaX: dx, deltaY: dy });
          touch.current = { x: event.clientX, y: event.clientY, moved: true };
        }
      } else if (action === 'up') {
        if (touch.current && !touch.current.moved) {
          emit({ type: 'mouse', action: 'down', button: 'left', clickCount: 1, ...at });
          emit({ type: 'mouse', action: 'up', button: 'left', clickCount: 1, ...at });
        }
        touch.current = null;
      }
      return;
    }
    const message = {
      type: 'mouse', action, ...at, button: buttonNames[event.button] || 'left',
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
        onPointerCancel={(event) => {
          if (event.pointerType === 'touch') touch.current = null;
          else pointer(event, 'up');
        }}
        style={{ touchAction: 'none' }}
      />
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
