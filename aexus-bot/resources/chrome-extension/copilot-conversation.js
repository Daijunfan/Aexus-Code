// Read the same conversation and generation endpoints used by the local Copilot UI.
// The portal's own Send button remains the only writer.
(() => {
  let active;
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const incomplete = '已收到消息，但尚未返回完整回复。请查看对应网页会话。';
  const origins = ['http://127.0.0.1:8766', 'http://localhost:8766'];
  if (!origins.includes(location.origin) || typeof globalThis.aexusCopilotConversation === 'function') return;
  const normalize = text => String(text || '').trim().replace(/\r\n/g, '\n');
  const documents = message => (Array.isArray(message.artifacts) ? message.artifacts : [])
    .filter(file => file && /^[a-z\d_-]+$/i.test(String(file.id)) &&
      typeof file.name === 'string' && /^[^/\\<>]{1,160}\.(?:docx|xlsx|pptx|pdf)$/i.test(file.name))
    .map(({id,name}) => ({id,name}));
  function currentChat() {
    const url = new URL(location.href);
    if (!origins.includes(url.origin) || url.pathname !== '/') throw Error('请选择本机 Claude 工作台的会话');
    const id = url.searchParams.get('chat');
    if (id && !/^[a-z\d_-]+$/i.test(id)) throw Error('Claude 工作台会话 ID 无效');
    return {id,url:url.href};
  }
  async function readChat(id, signal) {
    const response = await fetch('/api/chats/' + encodeURIComponent(id), {
      redirect:'error', cache:'no-store', signal:AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (!response.ok) throw Error('无法读取 Claude 工作台会话（' + response.status + '）');
    const chat = await response.json();
    if (chat.id !== id || !Array.isArray(chat.messages) || !chat.pool) throw Error('Claude 工作台未确认此会话');
    return chat;
  }
  function update(state, fields) {
    if (Object.entries(fields).every(([key,value]) => state[key] === value)) return;
    Object.assign(state, fields);
    state.revision++;
    state.changed.dispatchEvent(new Event('revision'));
  }
  function waitForRevision(state, after, waitMs) {
    const signal = state.controller.signal;
    if (state.revision !== after || state.done || signal.aborted || waitMs <= 0) return;
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        state.changed.removeEventListener('revision', finish);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, waitMs);
      state.changed.addEventListener('revision', finish, {once:true});
      signal.addEventListener('abort', finish, {once:true});
    });
  }
  async function readStream(chatId, generation, state) {
    const stream = new AbortController();
    const signal = AbortSignal.any([state.controller.signal, stream.signal]);
    let reader, idleTimer;
    const armIdle = () => {
      clearTimeout(idleTimer);
      // The portal sends a heartbeat every 15 seconds while the model is quiet.
      idleTimer = setTimeout(() => stream.abort(), 45000);
    };
    try {
      armIdle();
      const response = await fetch('/api/chats/' + encodeURIComponent(chatId) + '/generation/' + generation, {
        redirect:'error', cache:'no-store', signal,
      });
      if (response.status === 404) return;
      if (!response.ok || Number(response.headers.get('X-Generation-Id')) !== generation) throw Error('无法接续工作台的这次回答');
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '', text = '', thinkingText = '';
      for (;;) {
        const part = await reader.read();
        if (part.done) return;
        armIdle();
        if (currentChat().id !== chatId) throw Error('Claude 工作台会话已切换');
        buffer += decoder.decode(part.value,{stream:true});
        let newline;
        while ((newline=buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0,newline); buffer = buffer.slice(newline+1);
          if (!line.trim()) continue;
          const item = JSON.parse(line);
          // A new subscription starts at event zero for the same generation.
          // Keep the visible prefix until the replay catches up.
          if (item.type === 'delta') {
            text += item.text;
            if (!state.text.startsWith(text)) update(state,{text});
          }
          if (item.type === 'reasoning') {
            thinkingText += item.text;
            if (!state.thinkingText.startsWith(thinkingText)) update(state,{thinkingText});
          }
          if (item.type === 'status' || item.type === 'heartbeat') update(state,{phase:String(item.text || '')});
          if (item.type === 'done' || item.type === 'error') return true;
        }
      }
    } finally {
      clearTimeout(idleTimer);
      await reader?.cancel().catch(() => {});
    }
  }
  async function observe(params, state) {
    const signal = state.controller.signal;
    const acceptBy = Date.now() + 25000;
    let receipt, watchedGeneration, fallbackBy, failures=0, readFailures=0, emptyPolls=0;
    while (!signal.aborted) {
      const {id,url} = currentChat();
      if ((params.before.chatId && id !== params.before.chatId) || (receipt && id !== receipt.chatId)) {
        throw Error('Claude 工作台会话已切换');
      }
      if (id) {
        let chat;
        try { chat = await readChat(id,signal); readFailures = 0; }
        catch (error) {
          if (signal.aborted) throw error;
          if (++readFailures >= 3) throw receipt ? Error(incomplete) : error;
          await delay(500);
          continue;
        }
        if (currentChat().id !== id) throw Error('Claude 工作台会话已切换');
        const matches = chat.messages.filter(m => m.role === 'user' && m.id > params.before.lastUserId &&
          normalize(m.content) === normalize(params.prompt) && (!params.accountId || m.pool === params.accountId));
        if (!receipt && matches.length > 1) throw Error('Claude 工作台出现多条相同回执，无法确认这次回答');
        const user = receipt ? chat.messages.find(m=>m.id===receipt.userId && m.role==='user') : matches[0];
        if (receipt && !user) throw Error('工作台中无法找到已确认的消息');
        if (user) {
          if (!receipt) {
            receipt = {chatId:id,userId:user.id,pool:user.pool,model:user.model};
            update(state,{url});
          }
          const next = chat.messages[chat.messages.indexOf(user)+1];
          if (next) {
            if (next.role !== 'assistant' || next.pool !== receipt.pool || next.model !== receipt.model ||
                (watchedGeneration && next.id !== watchedGeneration)) throw Error('工作台回答与已确认的消息、账号或模型不匹配');
            update(state,{text:next.content || '',thinkingText:next.reasoning || '',documents:documents(next),error:next.error || undefined,done:true});
            return;
          }
          const generation = chat.generation;
          if (watchedGeneration && generation && generation !== watchedGeneration) throw Error('工作台正在生成另一条回答');
          if (generation) emptyPolls=0;
          else if (++emptyPolls>=3) throw Error('工作台已结束生成，但未保存与本条消息对应的回答');
          if (Number.isSafeInteger(generation) && generation > user.id && failures < 3) {
            watchedGeneration = generation;
            try {
              if (await readStream(id,generation,state)) continue;
            } catch (cause) { if (signal.aborted) throw cause; }
            failures++;
          }
          if (failures >= 3) {
            fallbackBy ??= Date.now() + 45000;
            if (Date.now() >= fallbackBy) throw Error(incomplete);
            update(state,{phase:'provider_delayed'});
          }
        }
      }
      if (!receipt && Date.now() >= acceptBy) throw Error('Claude 工作台未确认这条消息，请检查原会话后再决定是否重试');
      await delay(receipt ? (failures>=3 ? 4000 : 1000) : 250);
    }
  }
  globalThis.aexusCopilotConversation = async params => {
    const {id} = currentChat();
    if (params.action === 'document') {
      if (!id || id !== params.chatId) throw Error('Claude 工作台会话已切换。');
      const signal = AbortSignal.timeout(10000);
      const chat = await readChat(id, signal);
      const matches = chat.messages.filter((message, index) => message.role === 'assistant' &&
        chat.messages[index - 1]?.role === 'user' &&
        normalize(chat.messages[index - 1].content) === normalize(params.prompt) &&
        message.pool === chat.messages[index - 1].pool && message.model === chat.messages[index - 1].model &&
        (!params.accountId || message.pool === params.accountId) &&
        documents(message).some(file => file.id === params.fileId && file.name === params.name));
      if (currentChat().id !== id || matches.length !== 1) throw Error('Claude 工作台未确认此回复的文档。');
      const response = await fetch('/api/files/' + encodeURIComponent(params.fileId) + '/download', {
        redirect: 'error', cache: 'no-store', signal,
      });
      const limit = 20 * 1024 * 1024;
      if (!response.ok || Number(response.headers.get('Content-Length')) > limit) throw Error('Claude 文档下载失败或超过 20 MB。');
      const blob = await response.blob();
      if (!blob.size || blob.size > limit) throw Error('Claude 文档为空或超过 20 MB。');
      const dataBase64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',', 2)[1]);
        reader.onerror = () => reject(Error('无法读取 Claude 下载的文档。'));
        reader.readAsDataURL(blob);
      });
      return {name: params.name, dataBase64};
    }
    if (params.action === 'baseline' || params.action === 'history') {
      if (!id) return {chatId:null,lastUserId:0};
      const chat = await readChat(id, new AbortController().signal);
      if (currentChat().id !== id) throw Error('读取期间 Claude 工作台会话已切换');
      if (params.action === 'baseline') return {chatId:id,accountId:chat.pool,lastUserId:chat.messages.findLast(m=>m.role==='user')?.id || 0};
      return {chatId:id,accountId:chat.pool,modelId:chat.model,title:chat.title,
        messages:chat.messages.map(m=>({role:m.role,text:m.content || '',error:m.error || undefined,accountId:m.pool,modelId:m.model,created:m.created,
          ...(m.role==='assistant' && m.reasoning ? {thinkingText:m.reasoning} : {}),
          ...(m.role==='assistant' && documents(m).length ? {documents:documents(m)} : {})}))};
    }
    if (params.action === 'release') {
      if (active?.id===params.watchId) {active.controller.abort();active=undefined;}
      return {};
    }
    if (params.action !== 'follow' || !params.watchId) throw Error('未知工作台操作');
    if (active?.id !== params.watchId) {
      active?.controller.abort();
      const state={id:params.watchId,controller:new AbortController(),changed:new EventTarget(),revision:0,text:'',thinkingText:'',done:false};
      active=state;
      observe(params,state).catch(cause=>{if(!state.controller.signal.aborted)update(state,{error:cause.message,done:true});});
    }
    const state = active;
    await waitForRevision(state, params.after, Math.max(0, Math.min(8000, Number(params.waitMs) || 0)));
    if (active !== state || state.controller.signal.aborted) throw Error('Claude 工作台观察已结束');
    const {revision,text,thinkingText,phase,done,error,url,documents:output}=state;
    if (revision===params.after) return {revision};
    const previous=state.deliveredText || '';
    const previousThinking=state.deliveredThinking || '';
    const continuous=params.after===state.deliveredRevision;
    const change=continuous && text.startsWith(previous) ? {append:text.slice(previous.length)} : {text};
    const thought=continuous && thinkingText.startsWith(previousThinking)
      ? (thinkingText===previousThinking ? {} : {thinkingAppend:thinkingText.slice(previousThinking.length)}) : {thinkingText};
    state.deliveredText=text;
    state.deliveredThinking=thinkingText;
    state.deliveredRevision=revision;
    return {revision,...change,...thought,phase,done,error,url,documents:output};
  };
})();
