// Own shutdown before loading the application graph, including a stop
// immediately after launch. The signed app passes its owner signal directly.
const owner = new AbortController();
const stop = () => owner.abort();
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
try {
  const {serveCompanion} = await import('./companion-runtime.js');
  if (!owner.signal.aborted) await serveCompanion(owner.signal);
} finally {
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
}
export {};
