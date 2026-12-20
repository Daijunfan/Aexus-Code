// Relay only what the signed-in provider's webpage exposes in its UI.
(() => {
  if (globalThis.__AEXUS_NATIVE_BOT_RELAY__) return;
  globalThis.__AEXUS_NATIVE_BOT_RELAY__ = true;

  const normalized = (text) => String(text || '').replace(/\s+/g, ' ').trim();
  const visible = (element) => element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility !== 'hidden' && !element.closest('[hidden],[inert]');
  const labelOf = (element) => normalized(element.getAttribute('aria-label') || element.innerText);
  const allVisible = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  const navLabel = (provider) => provider === 'dots' ? /^(?:dots?|小助手)$/i : /^(?:bots?|grok bots?|机器人)$/i;
  const botRoute = (provider, pathname) => provider === 'dots'
    ? /^\/dots(?:\/|$)/.test(pathname) && !/^\/dots\/(?:home|settings|new|setup)(?:\/|$)/i.test(pathname)
    : /^(?:\/chat)?\/(?:bots?|grok-bots?)(?:\/|$)/.test(pathname);

  function sameSite(value) {
    const url = new URL(value, location.href);
    return url.origin === location.origin && url.protocol === 'https:' && !url.username && !url.password ? url : null;
  }

  function directorySections(provider) {
    const pattern = navLabel(provider);
    const named = allVisible(document, 'section[aria-label],nav[aria-label],[role="group"][aria-label],[role="tree"][aria-label]');
    const headings = allVisible(document, 'nav h2, nav h3, aside h2, aside h3, [role="navigation"] [role="heading"]');
    return [...new Set([
      ...named.filter((item) => pattern.test(labelOf(item))),
      ...headings.filter((item) => pattern.test(labelOf(item))).map((item) => item.closest('section,[role="group"]') || item.parentElement),
    ].filter(Boolean))];
  }

  function itemId(element, url) {
    return element.getAttribute('data-bot-id') || element.getAttribute('data-dot-id') ||
      element.getAttribute('data-agent-id') || (url.pathname.split('/').filter(Boolean).at(-1) || '');
  }

  function revealDirectory(provider) {
    const pattern = navLabel(provider);
    const controls = allVisible(document, 'button,[role="tab"],[role="button"]')
      .filter((button) => pattern.test(labelOf(button)) && !button.disabled &&
        button.getAttribute('aria-selected') !== 'true' && button.getAttribute('aria-expanded') !== 'true');
    if (controls.length !== 1) return false;
    controls[0].click();
    return true;
  }

  function directory(provider, revealed) {
    const pattern = navLabel(provider);
    const sections = directorySections(provider);
    const entries = new Map();
    for (const element of allVisible(document, 'a[href]')) {
      const url = sameSite(element.href);
      if (url?.hash || /^skip to content$|^跳到内容$/i.test(labelOf(element))) continue;
      if (!url || !botRoute(provider,url.pathname) && !sections.some((section) => section.contains(element))) continue;
      const count = url.pathname.split('/').filter(Boolean).length;
      if (count < 2 || /\b(?:share|settings|manage|new|setup|onboarding)\b/i.test(url.pathname)) continue;
      const id = itemId(element, url), name = labelOf(element);
      if (!id || !name || pattern.test(name) || entries.has(id)) continue;
      const isGroup = provider === 'grok' && /\b(?:group|room)\b/i.test(element.getAttribute('data-kind') || '');
      entries.set(id, { nativeId: id, messagingId: element.getAttribute('data-conversation-id') || id,
        name: name.slice(0, 120), kind: isGroup ? 'group' : 'private', url: url.href });
    }
    if (revealed && entries.size === 0 && botRoute(provider, location.pathname) &&
        location.pathname.split('/').filter(Boolean).length > 1 && composer(provider).input) {
      const title = allVisible(document, 'main h1, main header h2')[0];
      const token = location.pathname.split('/').filter(Boolean).at(-1);
      if (title && token && !pattern.test(labelOf(title))) {
        entries.set(token,{nativeId:token,messagingId:token,name:labelOf(title).slice(0,120),kind:'private',url:location.href});
      }
    }
    return [...entries.values()];
  }

  function composer(provider) {
    const scope = document.querySelector('main,[role="main"]');
    if (!scope) return {};
    const inputs = allVisible(scope, '#prompt-textarea, textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"].ProseMirror, [contenteditable="true"][data-placeholder]')
      .filter((input) => !input.closest('[role="dialog"]'));
    if (inputs.length !== 1) return {};
    const input = inputs[0];
    const label = /^(?:send(?: message| prompt)?|submit|发送(?:消息)?|提交)$/i;
    const scopeOfInput = input.closest('form,[data-composer]') || scope;
    const sendIds = ['send-button','composer-submit-button'];
    const grokSendAction = (button) => provider === 'grok' && (button.type === 'submit' || /^(?:send|submit)$/i.test(button.getAttribute('data-composer-action') || ''));
    let candidates = allVisible(scopeOfInput, 'button')
      .filter((button) => label.test(labelOf(button)) || sendIds.includes(button.getAttribute('data-testid')) || sendIds.includes(button.id) || grokSendAction(button));
    if (candidates.length > 1 && provider === 'grok') {
      const explicit = candidates.filter((button) => grokSendAction(button) || label.test(labelOf(button)));
      if (explicit.length === 1) candidates = explicit;
    }
    return { input, send: candidates.length === 1 ? candidates[0] : undefined, scope };
  }

  const messageSelector = '[data-message-author-role],[data-message-role],[data-author-role],[data-testid="user-message"],[data-testid="assistant-message"],[data-turn="user"],[data-turn="assistant"]';
  function roleOf(row) {
    const value = row.getAttribute('data-message-author-role') || row.getAttribute('data-message-role') ||
      row.getAttribute('data-author-role') || row.getAttribute('data-turn') || row.getAttribute('data-testid')?.replace(/-message$/, '');
    return value === 'assistant' || value === 'bot' ? 'assistant' : value === 'user' ? 'user' : null;
  }

  function quickHash(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }

  // Keep message media distinct from the Dot avatar, reaction emoji and navigation.
  // References stay scoped to the provider message, including when a signed image URL changes.
  const imagePrefix = 'dot-image:';
  const imageBytes = new WeakMap();
  function dotImages(row) {
    return allVisible(row, 'img').filter(image => {
      if (image.closest('[data-message-timestamp],[aria-hidden="true"],[role="toolbar"],nav,[class*="avatar" i],[data-testid*="avatar" i]')) return false;
      const box = image.getBoundingClientRect();
      return Math.min(box.width, box.height) >= 32 && Math.max(box.width, box.height) >= 64;
    });
  }
  function imageRef(image, index) {
    const alt = normalized(image.alt).replace(/[\/\\]/g, '-').replace(/\.(?:jpe?g|png|webp|gif|avif)$/i, '').slice(0, 100);
    return { id: imagePrefix + index, name: (alt || 'Dot image ' + (index + 1)) + '.webp', mimeType: 'image/webp' };
  }
  async function visibleImageBlob(image) {
    const src = image.currentSrc || image.src;
    const cached = imageBytes.get(image);
    if (cached?.src === src) return cached.blob;
    await image.decode();
    const scale = Math.min(1, 2400 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    const encode = () => new Promise((resolve, reject) => canvas.toBlob(blob =>
      blob ? resolve(blob) : reject(Error('Chrome could not encode the displayed image.')), 'image/webp', 0.94));
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    let blob;
    try { blob = await encode(); }
    catch (error) {
      if (error.name !== 'SecurityError' || !src.startsWith('https://')) throw error;
      // Only use a normal CORS-readable image response. Never request cross-site credentials.
      const response = await fetch(src, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!response.ok || !response.headers.get('Content-Type')?.startsWith('image/')) throw Error('Image is unavailable.');
      const bitmap = await createImageBitmap(await response.blob());
      canvas.width = canvas.width;
      try { ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height); } finally { bitmap.close(); }
      blob = await encode();
    }
    imageBytes.set(image, { src, blob });
    return blob;
  }
  function encodeChunk(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }

  function rows(recent) {
    const scope = document.querySelector('main,[role="main"]');
    if (!scope) return [];
    const messages = new Map();
    const dotLayout = location.pathname.startsWith('/dots/') && scope.querySelector('article[data-message-id][data-dot-message]');
    const grokBotLayout = !dotLayout && location.hostname.endsWith('grok.com') &&
      Boolean(scope.querySelector('[data-bot-transcript-row], [data-bot-entry-id], [data-testid="bot-transcript-scroller"]'));
    const grokLayout = !dotLayout && !grokBotLayout && location.hostname.endsWith('grok.com') &&
      Boolean(scope.querySelector('.message-bubble, .response-content-markdown'));
    if (grokBotLayout) {
      const seenPerRole = new Map();
      const seenContainers = new Set();
      const nodes = allVisible(scope, '[data-testid="user-message"], [data-bot-message-text], [data-streamdown-chat-markdown]');
      for (const node of nodes) {
        const container = node.closest('[data-bot-entry-id], [data-bot-transcript-row], [data-plane-row]') || node;
        if (seenContainers.has(container)) continue;
        seenContainers.add(container);
        const userEl = container.matches('[data-testid="user-message"]') ? container : container.querySelector('[data-testid="user-message"]');
        const role = userEl ? 'user' : 'assistant';
        const botTexts = container.querySelectorAll('[data-bot-message-text]');
        const mdNodes = container.querySelectorAll('[data-streamdown-chat-markdown]');
        const contentEl = role === 'user'
          ? (container.querySelector('[data-bubble-text]') || userEl || node)
          : (botTexts.length === 1 ? botTexts[0] : (mdNodes.length === 1 ? mdNodes[0] : container));
        const rawId =
          container.getAttribute('data-bot-entry-id') ||
          container.querySelector('[data-bot-entry-id]')?.getAttribute('data-bot-entry-id') ||
          container.closest('[data-bot-entry-id]')?.getAttribute('data-bot-entry-id') ||
          container.getAttribute('data-bot-scroll-entry-id') ||
          container.querySelector('[data-bot-scroll-entry-id]')?.getAttribute('data-bot-scroll-entry-id') ||
          container.closest('[data-bot-scroll-entry-id]')?.getAttribute('data-bot-scroll-entry-id');
        const textPreview = normalized(contentEl.innerText || contentEl.textContent || '').slice(0, 120);
        const dedupKey = `${role}:${quickHash(textPreview)}`;
        const occurrence = seenPerRole.get(dedupKey) || 0;
        seenPerRole.set(dedupKey, occurrence + 1);
        const id = rawId || `grok:${dedupKey}:${occurrence}`;
        if (!messages.has(id)) messages.set(id, { row: container, contentEl, role });
      }
    } else if (grokLayout) {
      const bubbles = allVisible(scope, '.message-bubble');
      const seenPerRole = new Map();
      for (let i = 0; i < bubbles.length; i++) {
        const row = bubbles[i];
        if (row.parentElement?.closest('.message-bubble')) continue;
        const isAssistant = Boolean(row.querySelector('.response-content-markdown, .markdown, [class*="response-content"]'));
        const role = isAssistant ? 'assistant' : 'user';
        const identity = row.closest('[data-message-id],[data-turn-id],[id^="response-"],[id^="message-"]');
        const rawId = identity?.getAttribute('data-message-id') || identity?.getAttribute('data-turn-id') || identity?.id;
        const textPreview = normalized(row.innerText || row.textContent || '').slice(0, 120);
        const dedupKey = `${role}:${quickHash(textPreview)}`;
        const occurrence = seenPerRole.get(dedupKey) || 0;
        seenPerRole.set(dedupKey, occurrence + 1);
        const id = rawId || `grok:${dedupKey}:${occurrence}`;
        if (!messages.has(id)) messages.set(id, { row, role });
      }
    } else {
      for (const row of allVisible(scope, dotLayout ? 'article[data-message-id]' : messageSelector)) {
        const role = dotLayout ? (row.hasAttribute('data-dot-message') ? 'assistant' : 'user') : roleOf(row);
        const identity = row.closest('[data-message-id],[data-turn-id],[id^="message-"]');
        const id = identity?.getAttribute('data-message-id') || identity?.getAttribute('data-turn-id') || identity?.id;
        if (role && id) {
          const existing = messages.get(id);
          if (!existing) messages.set(id, {row, role, mediaRows:[row]});
          else if (dotLayout) existing.mediaRows.push(row);
        }
      }
    }
    const selected = [...messages];
    return (recent ? selected.slice(-recent) : selected).map(([id, {row, contentEl, role, mediaRows}]) => {
      // Dot uses data-markdown-copy on both the footer and nested elements, such as inline code.
      const content = contentEl || (dotLayout ? row : row.querySelector('.response-content-markdown,[data-message-content],.markdown,.prose') || row);
      const files = allVisible(row, 'a[download],a[data-attachment-id]').flatMap((anchor) => {
        if (dotLayout && anchor.closest('[data-message-timestamp]')) return [];
        const url = sameSite(anchor.href);
        const name = normalized(anchor.download || labelOf(anchor));
        return url && name ? [{ id: anchor.getAttribute('data-attachment-id') || url.href, url: url.href, name }] : [];
      });
      if (dotLayout) {
        (mediaRows || [row]).flatMap(dotImages).forEach((image, index) => {
          if (!image.closest('a[download],a[data-attachment-id]')) files.push(imageRef(image, index));
        });
      }
      const contentCopy = content.cloneNode(true);
      if (dotLayout) {
        for (const metadata of contentCopy.querySelectorAll('[data-message-timestamp],[hidden],[aria-hidden="true"],.sr-only,.visually-hidden')) metadata.remove();
      }
      if (grokBotLayout) {
        for (const chrome of contentCopy.querySelectorAll('[data-testid="bot-entry-actions-slot"],[hidden],[aria-hidden="true"],.sr-only,.visually-hidden')) chrome.remove();
      }
      for (const controls of contentCopy.querySelectorAll('button,nav,[role="toolbar"],time,a[download],a[data-attachment-id]')) controls.remove();
      let text;
      if ((dotLayout || grokBotLayout || grokLayout) && role === 'assistant' && typeof globalThis.aexusRelayMarkdown === 'function') {
        text = globalThis.aexusRelayMarkdown(contentCopy);
      } else {
        for (const block of contentCopy.querySelectorAll('p,li,pre,blockquote,br')) block.after('\n');
        text = (contentCopy.textContent || '').trim();
      }
      const time = row.querySelector('time[datetime]')?.getAttribute('datetime') || (dotLayout && row.querySelector('[data-message-timestamp]')?.getAttribute('data-message-timestamp'));
      const stamp = time && /^\d{13}$/.test(time) ? Number(time) : time ? Date.parse(time) : undefined;
      return { id, role, text, files, createdAt: Number.isFinite(stamp) ? stamp : undefined };
    });
  }

  function requireBotConversation(provider, confirmedLink) {
    const route = botRoute(provider, location.pathname) && location.pathname.split('/').filter(Boolean).length > 1;
    const sameDirectoryItem = directorySections(provider).some((section) =>
      allVisible(section, 'a[href]').some((element) => element.href === location.href),
    );
    // Some official Bot links use the same route family as ordinary chats.
    // Only an administrator's explicit exact-link association can opt into such a URL.
    const explicitlyLinkedConversation = confirmedLink === true && /^\/(?:chat|c|gg)\/[a-z0-9-]{8,}\/?$/i.test(location.pathname);
    if (!route && !sameDirectoryItem && !explicitlyLinkedConversation) throw Error('Chrome could not verify that this is the selected Dot or Grok Bot conversation.');
    const { input, scope } = composer(provider);
    if (!scope || !input && !rows().length) throw Error('The official Bot conversation is not available in this Chrome profile.');
    return scope;
  }

  function inspect(provider, match) {
    const scope = composer(provider);
    const pattern = /^(?:bots?|dots?|new bot|create bot|settings|send(?: message| prompt)?|submit|stop(?: generating)?|发送(?:消息)?|提交|停止(?:生成)?|机器人|小助手)$/i;
    const route = (path) => path.split('/').map((segment) => /^[a-f0-9-]{12,}$/i.test(segment) ? ':id' : segment).join('/');
    const articles = allVisible(document, 'main article[data-message-id]');
    return {
      route: route(location.pathname),
      hasComposer: !!scope.input, hasSend: !!scope.send,
      directorySections: directorySections(provider).length,
      links: [...new Set(allVisible(document, 'a[href]').map((link) => sameSite(link.href)).filter(Boolean).map((url) => route(url.pathname)))].slice(0, 35),
      controls: allVisible(document, 'button,[role="button"],[role="tab"]').flatMap(button => {
        const label = labelOf(button);
        return pattern.test(label) ? [{label,role:button.getAttribute('role') || button.tagName.toLowerCase(),
          expanded:button.getAttribute('aria-expanded'),selected:button.getAttribute('aria-selected')}] : [];
      }).slice(0,20),
      messageRows: rows().map((row) => row.role),
      ...(match ? { matchingArticles: articles.filter(item => item.innerText.includes(match)).length,
        matchingImages: articles.filter(item => item.innerText.includes(match)).map(item => ({
          count: dotImages(item).length,
          adjacent: [item.previousElementSibling, item.nextElementSibling].filter(Boolean).map(el => ({
            tag: el.tagName, sameId: el.getAttribute('data-message-id') === item.getAttribute('data-message-id'),
            images: el.querySelectorAll('img').length,
          })),
          images: [...item.querySelectorAll('img')].map(img => ({
            width: img.naturalWidth, height: img.naturalHeight, source: img.currentSrc ? new URL(img.currentSrc).protocol : '',
          })),
        })) } : {}),
      messageLayout: articles.slice(-5).map(item => ({
        attributes: item.getAttributeNames().filter(name => name.startsWith('data-') && name !== 'data-message-id')
          .map(name => [name, /^(?:role|user|author|sender|direction|align|kind|type|turn)/i.test(name.slice(5)) && /^[a-z_-]{1,24}$/i.test(item.getAttribute(name)) ? item.getAttribute(name) : true]),
        children: [...item.children].slice(0, 4).map(child => ({
          attributes: child.getAttributeNames().filter(name => name.startsWith('data-') || name === 'role'),
          alignment: [...child.classList].filter(value => /^(?:justify-|items-|self-|m[lr]-auto|group(?:\/.*)?$)/.test(value)),
        })),
      })),
    };
  }

  async function readAttachment(id, fileId, offset, length) {
    if (location.pathname.startsWith('/dots/') && String(fileId).startsWith(imagePrefix)) {
      const rows = allVisible(document, ':is(main,[role="main"]) article[data-message-id="' + CSS.escape(id) + '"]');
      const index = Number(fileId.slice(imagePrefix.length));
      const image = Number.isSafeInteger(index) && rows.flatMap(dotImages)[index];
      if (!image || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > 262144)
        throw Error('This Dot message image is unavailable.');
      const blob = await visibleImageBlob(image);
      const bytes = new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
      return { data: encodeChunk(bytes), totalSize: blob.size, mimeType: blob.type, name: imageRef(image, index).name };
    }
    const file = rows().find((row) => row.id === id)?.files.find((item) => item.id === fileId);
    if (!file) throw Error('This attachment is not available as a download link in the official Chrome conversation.');
    const response = await fetch(file.url, { credentials: 'same-origin', redirect: 'error', headers: { Range: `bytes=${offset}-${offset+length-1}` } });
    if (![200,206].includes(response.status)) throw Error('Chrome could not read this attachment.');
    const bytes = Number(response.headers.get('Content-Length'));
    const range = /^bytes\s+(\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') || '');
    if (response.status === 206 && (!range || Number(range[1]) !== offset || Number(range[2]) >= offset + length)) throw Error('The webpage returned an unexpected attachment range.');
    if (!range && (!bytes || bytes > 20 * 1024 * 1024)) throw Error('Download this attachment from the official Chrome conversation.');
    const data = new Uint8Array(await response.arrayBuffer());
    const part = range ? data : data.slice(offset, offset + length);
    return { data: encodeChunk(part), totalSize: range ? Number(range[3]) : data.length,
      mimeType: response.headers.get('Content-Type') || undefined, name: file.name };
  }

  // The SPA can finish navigation before its conversation and historical rows mount.
  function waitForSurface(provider, expectRows) {
    const ready = () => {
      const {scope, input} = composer(provider);
      const row = scope?.querySelector('article[data-message-id], [data-message-author-role], [data-bot-entry-id], .message-bubble');
      return scope && (expectRows ? row : input || row);
    };
    if (ready()) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => { observer.disconnect(); clearTimeout(timer); resolve(); };
      const observer = new MutationObserver(() => { if (ready()) finish(); });
      const timer = setTimeout(finish, 6000);
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter:['data-message-id','contenteditable','role'] });
    });
  }

  async function run(provider, operation, args) {
    const pageUrl = location.href;
    if (operation === 'inspect') {
      if (args.match) await waitForSurface(provider, true);
      return inspect(provider, args.match);
    }
    if (operation === 'directory') return directory(provider, args.revealed === true);
    if (operation === 'revealDirectory') return revealDirectory(provider);
    if (operation === 'surface' || (operation === 'history' && !args.reuseOnly)) {
      await waitForSurface(provider, operation === 'history' && args.expectRows === true);
      if (location.href !== pageUrl) throw Error('The Bot page changed while loading.');
    }
    const scope = requireBotConversation(provider, args.confirmedLink);
    const stopButtons = () => allVisible(scope,'button').filter((button) =>
      (button.getAttribute('data-testid') === 'stop-button' ||
        button.getAttribute('data-composer-action') === 'stop' ||
        /^(?:stop(?: generating| response| streaming)?|cancel|停止(?:生成|回答)?|取消)$/i.test(labelOf(button))) &&
      !button.disabled && button.getAttribute('aria-disabled') !== 'true');
    if (operation === 'surface') return { ready:true, canStop:stopButtons().length === 1 };
    if (operation === 'history') return args.withStatus || args.live ? { rows:rows(args.live ? 12 : undefined), generating:stopButtons().length > 0 } : rows();
    if (operation === 'composerTarget') {
      const { input } = composer(provider);
      if (!input) throw Error('The official Bot composer is unavailable.');
      input.setAttribute('data-aexus-bot-input', '');
      return { selector: '[data-aexus-bot-input]' };
    }
    if (operation === 'prepareSend') {
      const { input, send } = composer(provider);
      if (!input || (!send && provider !== 'grok')) throw Error('The official Chrome page has no verified Bot send control.');
      if (normalized(input.value || input.innerText)) throw Error('The Chrome conversation already contains a draft.');
      input.setAttribute('data-aexus-bot-input', '');
      if (send) send.setAttribute('data-aexus-bot-send', '');
      return { before: rows().filter((row) => row.role === 'user').map((row) => row.id), hasSendButton: Boolean(send) };
    }
    if (operation === 'findSent') {
      const before = new Set(args.before);
      const row = rows().find((row) => row.role === 'user' && !before.has(row.id) &&
        normalized(row.text) === normalized(args.text) && (!args.hasFiles || row.files.length));
      return row ? { id:row.id, accepted:true } : null;
    }
    if (operation === 'attachment') return readAttachment(args.messageId,args.fileId,args.offset,args.length);
    if (operation === 'stop') {
      const buttons = stopButtons();
      if (buttons.length !== 1) throw Error('The official Chrome conversation has no verified stop control.');
      buttons[0].click();
      return { ok:true };
    }
    throw Error('This Bot operation is unavailable on the verified Chrome webpage.');
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (!message?.botOperation || sender.id !== chrome.runtime.id) return;
    const host = message.provider === 'dots' ? 'chatgpt.com' : message.provider === 'grok' ? 'grok.com' : '';
    if (!host || location.origin !== 'https://' + host || message.url !== location.href) {
      respond({ ok:false,error:'The official Bot page changed.' });
      return;
    }
    void run(message.provider, message.botOperation, message.args || {}).then(
      (data) => respond({ ok:true,data }),
      (error) => respond({ ok:false,error:String(error.message || error) }),
    );
    return true;
  });
})();
