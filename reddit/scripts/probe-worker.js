// A module worker that only answers, to see whether the webview lets the page start one from its own origin.
self.onmessage = e =>
  self.postMessage({echo: e.data, module: typeof importScripts === 'undefined'})
