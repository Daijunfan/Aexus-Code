// Run only in the relay's dedicated tab. Use the document pane's normal export.
(() => {
  const sizeLimit = 20 * 1024 * 1024;
  const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
  const visible = element => element.getBoundingClientRect().width > 0 && !element.closest('[hidden],[aria-hidden="true"]');

  function waitFor(read, ms) {
    const existing = read();
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const finish = (value, error) => {
        observer.disconnect();
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      };
      const observer = new MutationObserver(() => {
        try {
          const value = read();
          if (value) finish(value);
        } catch (error) { finish(null, error); }
      });
      const timer = setTimeout(() => {
        try { finish(read()); } catch (error) { finish(null, error); }
      }, ms);
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
    });
  }

  function matchingDocument(name, prompt, selections) {
    const expected = normalize(prompt);
    const skillPrefix = selections.map(value => `${value} skill `).join('');
    let previousMatches = false;
    const candidates = [];
    for (const row of document.querySelectorAll('[data-testid="user-message"],[data-testid="assistant-message"]')) {
      if (row.dataset.testid === 'user-message') {
        const bubble = row.querySelector('[data-bubble-text]');
        const author = normalize(row.querySelector('h2[data-no-copy="true"]')?.textContent);
        const rendered = normalize(bubble ? bubble.innerText || bubble.textContent : row.innerText || row.textContent);
        // Legacy imports could include the hidden sender heading before the stored prompt.
        previousMatches = Boolean(rendered) && (rendered === expected || rendered === skillPrefix + expected ||
          Boolean(author) && (expected === author + rendered || expected === `${author} ${rendered}`));
        continue;
      }
      const matchesPrompt = previousMatches;
      previousMatches = false;
      if (!matchesPrompt) continue;
      for (const button of row.querySelectorAll('button[data-artifact-card]')) {
        const label = button.getAttribute('aria-label') || '';
        if (['Open ', 'Hide ', '打开 ', '隐藏 '].some(prefix => label === prefix + name) && visible(button)) candidates.push(button);
      }
    }
    if (candidates.length > 1) throw Error('Grok 网页中有多个同名文档，无法确认这个回复的文件。');
    return candidates[0];
  }

  function readDocumentBlob(blob) {
    if (!blob.size || blob.size > sizeLimit) throw Error('Grok 文档为空或超过 20 MB。');
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',', 2)[1]);
      reader.onerror = () => reject(Error('无法读取 Grok 下载的文档。'));
      reader.readAsDataURL(blob);
    });
  }

  globalThis.aexusGrokReplyDocument = async ({ url, name, prompt, selections = [] }) => {
    const expected = new URL(url);
    const checkThread = () => {
      if (expected.origin !== 'https://grok.com' || location.origin !== expected.origin ||
          location.pathname.replace(/\/$/, '') !== expected.pathname.replace(/\/$/, '') ||
          !/^\/c\/[\w-]+\/?$/.test(expected.pathname)) throw Error('Grok 已切换会话。');
    };
    checkThread();
    const card = await waitFor(() => {
      checkThread();
      return matchingDocument(name, prompt, selections);
    }, 6500);
    if (!card) throw Error('Grok 原回复未显示此文档。');
    if (!/^(?:Hide|隐藏) /.test(card.getAttribute('aria-label') || '')) card.click();
    const download = await waitFor(() => {
      checkThread();
      const selected = matchingDocument(name, prompt, selections);
      if (!/^(?:Hide|隐藏) /.test(selected?.getAttribute('aria-label') || '')) return null;
      const controls = [...document.querySelectorAll('[role="toolbar"][aria-label="Pane"] button[aria-label="Download"]')]
        .filter(button => visible(button) && !button.disabled && button.getAttribute('aria-disabled') !== 'true');
      return controls.length === 1 ? controls[0] : null;
    }, 5000);
    if (!download) throw Error('Grok 文档预览未提供下载按钮。');

    // Electron saves the verified page's download in the dedicated partition.
    if (globalThis.__AEXUS_EMBEDDED_CHATS__) {
      checkThread();
      download.click();
      return;
    }

    // Keep a reference to the native export while its page creates and revokes the download URL.
    // Match the anchor and use the Blob directly so the page's network policy stays in effect.
    const prototype = HTMLAnchorElement.prototype;
    const clickAnchor = prototype.click;
    const createUrl = URL.createObjectURL;
    const exports = new Map();
    const captureUrl = function (blob) {
      const url = createUrl.call(this, blob);
      if (blob instanceof Blob) exports.set(url, blob);
      return url;
    };
    let captureClick, timer;
    const restore = () => {
      if (prototype.click === captureClick) prototype.click = clickAnchor;
      if (URL.createObjectURL === captureUrl) URL.createObjectURL = createUrl;
    };
    try {
      return await new Promise((resolve, reject) => {
        if (!download.isConnected) return reject(Error('Grok 已关闭文档预览。'));
        captureClick = function (...args) {
          if (this.download !== name || !this.href.startsWith(`blob:${expected.origin}/`)) return clickAnchor.apply(this, args);
          try {
            checkThread();
            const blob = exports.get(this.href);
            restore();
            if (!blob) throw Error('Grok 未返回当前文档的导出内容。');
            readDocumentBlob(blob).then(dataBase64 => resolve({ name, dataBase64 }), reject);
          } catch (error) { reject(error); }
        };
        prototype.click = captureClick;
        URL.createObjectURL = captureUrl;
        timer = setTimeout(() => reject(Error('Grok 未返回可保存的文档。')), 8500);
        download.click();
      });
    } finally {
      clearTimeout(timer);
      restore();
    }
  };
})();
