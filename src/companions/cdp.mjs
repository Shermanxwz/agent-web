// One sequential CDP session, closed on failure or when the caller finishes.
export async function withPage(socket, signal, fn) {
  let seq = 0;
  const pending = new Map();
  const abort = () => {
    for (const reject of pending.values()) reject(new Error('REVIEW_DISCONNECTED'));
    pending.clear();
  };
  socket.onerror = socket.onclose = abort;
  signal.addEventListener('abort', abort, { once: true });
  try {
    await new Promise((resolve, reject) => {
      pending.set(0, reject);
      socket.onopen = () => { pending.delete(0); resolve(); };
      if (signal.aborted) abort();
    });
    async function call(method, params = {}) {
      signal.throwIfAborted();
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, reject);
        socket.onmessage = ({ data }) => {
          try {
            const msg = JSON.parse(data);
            if (msg.id !== id) return;
            pending.delete(id);
            if (msg.error || msg.result?.exceptionDetails) reject(new Error('REVIEW_UNAVAILABLE'));
            else resolve(msg.result);
          } catch { abort(); }
        };
        socket.send(JSON.stringify({ id, method, params }));
      });
    }
    return await fn(call);
  } finally {
    signal.removeEventListener('abort', abort);
    socket.close();
  }
}
