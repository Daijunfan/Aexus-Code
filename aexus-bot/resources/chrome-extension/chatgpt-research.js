// Read the visible research report in the iframe owned by the latest turn.
// Keep the iframe's signed address inside the extension.
const CHATGPT_RESEARCH_ORIGIN = 'https://connector-id-dfbccc248e43b6fe7d187129e21b5ec8.web-sandbox.oaiusercontent.com';

async function chatGptResearchPanel(tabId, conversationUrl) {
  const expected = new URL(conversationUrl);
  if (expected.origin !== 'https://chatgpt.com' || !/^\/c\/[a-f\d-]+\/?$/i.test(expected.pathname)) return null;
  try {
    const [top] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (path, origin) => {
        if (location.origin !== 'https://chatgpt.com' || location.pathname.replace(/\/$/, '') !== path) return null;
        const conversation = document.querySelector(`[data-chatgpt-conversation-selection-target="${CSS.escape(path.split('/').at(-1))}"]`);
        const turn = [...(conversation?.querySelectorAll('[data-virtualized-turn]') || [])].at(-1);
        const frames = [...(turn?.querySelectorAll('iframe[title="Deep research"]') || [])].filter(frame =>
          frame.getClientRects().length > 0 && !frame.closest('[hidden],[aria-hidden="true"]') &&
          frame.closest('[data-mcp-app-frame]')?.getAttribute('data-mcp-app-origin-generated') === origin &&
          new URL(frame.src).origin === origin);
        return frames.length === 1 ? frames[0].src : null;
      },
      args: [expected.pathname.replace(/\/$/, ''), CHATGPT_RESEARCH_ORIGIN],
    });
    if (!top?.result) return null;
    const frames = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: (href, origin) => {
        if (location.origin !== origin || location.href !== href) return null;
        const text = node => (node?.innerText || node?.textContent || '').trim();
        const visible = node => node.getClientRects().length > 0 && !node.closest('[hidden],[aria-hidden="true"]');
        const docs = [document];
        for (const frame of document.querySelectorAll('iframe')) {
          if (frame.contentDocument && visible(frame)) docs.push(frame.contentDocument);
        }
        for (const doc of docs) {
          const info = text(doc.body);
          if (!/(?:research completed|研究已完成|研究完成于|已完成研究)/i.test(info)) continue;
          const cards = [...doc.querySelectorAll('button,[role="button"],article,[role="document"]')].filter(visible);
          const report = cards.map(node => ({node, body:text(node) || node.getAttribute('aria-label') || ''}))
            .filter(({body}) => body.length >= 80).sort((a,b) => b.body.length - a.body.length)[0];
          if (!report) continue;
          const render = globalThis.aexusRelayMarkdown;
          const rich = render && [...report.node.children].map(node => render(node, true)).filter(Boolean).join('\n\n');
          const body = (rich && rich.length >= report.body.length / 2 ? rich : report.body).slice(0, 120000);
          const heading = text(report.node.querySelector('h1,h2,h3')) || (report.body.split('\n')[0] || '').trim();
          const asking = /(?:开展研究前|研究前需要|开始研究前|需要你补充的信息|questions? before|clarifications? before|information i need|before (?:i|we) (?:begin|start))/i.test(heading);
          const questions = [...new Set(body.split('\n').flatMap(line =>
            line.match(/[^？?]{6,220}[？?]/gu) || []).map(question => question.replace(/^\s*[-*#\d.)、]+\s*/, '').trim()))].slice(0, 8);
          const sources = /\b(\d+)\s+sources?\b|(\d+)\s*(?:个)?来源/i.exec(info);
          return {
            text: body,
            researchState: {
              stage: asking ? 'clarifying' : 'completed', title: heading.slice(0, 150),
              ...(asking && questions.length ? {questions} : {}),
              ...(sources ? {sourcesCount: Number(sources[1] || sources[2])} : {}),
            },
          };
        }
        return null;
      },
      args: [top.result, CHATGPT_RESEARCH_ORIGIN],
    });
    const reports = frames.filter(frame => frame.frameId !== 0 && frame.result);
    return reports.length === 1 ? reports[0].result : null;
  } catch {
    return null;
  }
}
