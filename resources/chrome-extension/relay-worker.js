// Use a distinct script URL so Chrome discards the worker cached before upgrade.
importScripts(
  'dom-to-markdown.js',
  'chatgpt-research.js',
  'background-tabs.js',
  'background-media-cookies.js',
  'background-ws.js',
  'background.js?implementation=76'
);
