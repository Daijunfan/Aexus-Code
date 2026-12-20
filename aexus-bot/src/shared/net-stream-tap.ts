/**
 * Shared injected page script that installs `window.__aexusNetStreamTapInstalled`
 * inside Electron native webviews (both preload early-hook and dynamic host fallback).
 *
 * Bounded by `MAX_TAP_BYTES` per fetch response so large binary downloads are never
 * double-buffered in full on the renderer thread, and detaches XHR listeners on every
 * terminal event (load / error / abort / timeout) as well as before reused `send()` calls.
 */
export function buildNetStreamTapBody(bindingName = '__aexusNativeNetStreamBridge'): string {
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(bindingName)) {
    throw new Error(`Invalid stream tap binding name: ${bindingName}`)
  }
  return NET_STREAM_TAP_TEMPLATE.replaceAll('__BINDING_NAME__', bindingName)
}

const NET_STREAM_TAP_TEMPLATE = String.raw`
    if (!window.__aexusNetStreamTapInstalled) {
      window.__aexusNetStreamTapInstalled = true;
      if (typeof window.__aexusNetStreamTapActive !== 'boolean') {
        window.__aexusNetStreamTapActive = false;
      }
      const MAX_TAP_BYTES = 16 * 1024 * 1024;
      const emit = (payload) => {
        try {
          if (!window.__aexusNetStreamTapActive) return;
          if (typeof window.__BINDING_NAME__ === 'function') {
            window.__BINDING_NAME__(JSON.stringify(payload));
          }
        } catch {}
      };

      const origFetch = window.fetch;
      if (typeof origFetch === 'function') {
        window.fetch = function(input, init) {
          if (!window.__aexusNetStreamTapActive) {
            return origFetch.apply(this, arguments);
          }
          let url = '';
          let method = 'GET';
          try {
            if (typeof input === 'string') url = input;
            else if (input && typeof input.url === 'string') url = input.url;
            else if (input instanceof URL) url = input.toString();
            if (init && typeof init.method === 'string') method = init.method.toUpperCase();
            else if (input && typeof input.method === 'string') method = input.method.toUpperCase();
          } catch {}
          const reqId = 'ft_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now();
          const promise = origFetch.apply(this, arguments);
          promise.then((response) => {
            try {
              if (!window.__aexusNetStreamTapActive) return;
              if (!response || !response.body || typeof response.clone !== 'function') return;
              const ct = (response.headers && response.headers.get('content-type')) || '';
              const isStreamLike = /event-stream|ndjson|json|text\/|octet-stream|connect\+|grpc-web|stream/i.test(ct) || !ct;
              if (!isStreamLike) return;
              const clRaw = response.headers && response.headers.get('content-length');
              const cl = clRaw ? Number(clRaw) : NaN;
              if (Number.isFinite(cl) && cl > MAX_TAP_BYTES) return;
              const cloned = response.clone();
              const finalUrl = response.url || url;
              const status = response.status;
              const reader = cloned.body && cloned.body.getReader ? cloned.body.getReader() : null;
              if (!reader) return;
              const decoder = new TextDecoder('utf-8', { fatal: false });
              emit({ type: 'start', requestId: reqId, url: finalUrl, method, status });
              (async () => {
                let bytesRead = 0;
                try {
                  while (true) {
                    if (!window.__aexusNetStreamTapActive) {
                      try { await reader.cancel(); } catch {}
                      break;
                    }
                    const { done, value } = await reader.read();
                    if (done) {
                      const tail = decoder.decode();
                      if (tail) emit({ type: 'chunk', requestId: reqId, url: finalUrl, method, status, chunk: tail });
                      emit({ type: 'finished', requestId: reqId, url: finalUrl, method, status });
                      break;
                    }
                    if (value && value.byteLength > 0) {
                      bytesRead += value.byteLength;
                      if (bytesRead > MAX_TAP_BYTES) {
                        try { await reader.cancel(); } catch {}
                        emit({ type: 'finished', requestId: reqId, url: finalUrl, method, status, truncated: true });
                        break;
                      }
                      const text = decoder.decode(value, { stream: true });
                      if (text) emit({ type: 'chunk', requestId: reqId, url: finalUrl, method, status, chunk: text });
                    }
                  }
                } catch (err) {
                  emit({ type: 'failed', requestId: reqId, url: finalUrl, method, status, error: String(err) });
                }
              })();
            } catch {}
          }, () => {});
          return promise;
        };
      }

      if (typeof XMLHttpRequest === 'function' && XMLHttpRequest.prototype) {
        const origOpen = XMLHttpRequest.prototype.open;
        const origSend = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.open = function(method, url) {
          try {
            this.__aexusTapMeta = {
              method: String(method || 'GET').toUpperCase(),
              url: typeof url === 'string' ? url : String(url || ''),
            };
          } catch {}
          return origOpen.apply(this, arguments);
        };
        XMLHttpRequest.prototype.send = function() {
          try {
            if (typeof this.__aexusTapCleanup === 'function') {
              this.__aexusTapCleanup();
              this.__aexusTapCleanup = null;
            }
          } catch {}
          if (!window.__aexusNetStreamTapActive) {
            return origSend.apply(this, arguments);
          }
          try {
            const xhr = this;
            const meta = xhr.__aexusTapMeta || { method: 'GET', url: '' };
            const reqId = 'xhr_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now();
            let lastOffset = 0;
            const flushChunk = () => {
              if (!window.__aexusNetStreamTapActive) return;
              try {
                if (xhr.responseType !== '' && xhr.responseType !== 'text') return;
                const full = typeof xhr.responseText === 'string' ? xhr.responseText : '';
                if (full.length > lastOffset && lastOffset < MAX_TAP_BYTES) {
                  const end = Math.min(full.length, MAX_TAP_BYTES);
                  const delta = full.slice(lastOffset, end);
                  lastOffset = end;
                  if (delta) {
                    emit({
                      type: 'chunk',
                      requestId: reqId,
                      url: xhr.responseURL || meta.url,
                      method: meta.method,
                      status: xhr.status,
                      chunk: delta,
                    });
                  }
                }
              } catch {}
            };
            const cleanup = () => {
              xhr.removeEventListener('progress', flushChunk);
              xhr.removeEventListener('load', onLoad);
              xhr.removeEventListener('error', onError);
              xhr.removeEventListener('abort', onAbort);
              xhr.removeEventListener('timeout', onTimeout);
              if (xhr.__aexusTapCleanup === cleanup) xhr.__aexusTapCleanup = null;
            };
            const onLoad = () => {
              cleanup();
              flushChunk();
              emit({
                type: 'finished',
                requestId: reqId,
                url: xhr.responseURL || meta.url,
                method: meta.method,
                status: xhr.status,
              });
            };
            const onError = () => {
              cleanup();
              emit({
                type: 'failed',
                requestId: reqId,
                url: xhr.responseURL || meta.url,
                method: meta.method,
                status: xhr.status,
                error: 'XHR network error',
              });
            };
            const onAbort = () => {
              cleanup();
              emit({
                type: 'failed',
                requestId: reqId,
                url: xhr.responseURL || meta.url,
                method: meta.method,
                status: xhr.status,
                error: 'XHR aborted',
              });
            };
            const onTimeout = () => {
              cleanup();
              emit({
                type: 'failed',
                requestId: reqId,
                url: xhr.responseURL || meta.url,
                method: meta.method,
                status: xhr.status,
                error: 'XHR timeout',
              });
            };
            xhr.__aexusTapCleanup = cleanup;
            xhr.addEventListener('progress', flushChunk);
            xhr.addEventListener('load', onLoad);
            xhr.addEventListener('error', onError);
            xhr.addEventListener('abort', onAbort);
            xhr.addEventListener('timeout', onTimeout);
          } catch {}
          return origSend.apply(this, arguments);
        };
      }
    }
`
