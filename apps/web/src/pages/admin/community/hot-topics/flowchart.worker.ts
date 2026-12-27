// In a dedicated worker elkjs would install its own message loop. Select
// its embedded engine during import. beautiful-mermaid also assigns self
// when restoring globals, so shadow the read-only getter in this worker.
self.onmessage = async (event: MessageEvent<{ source: string; preview: boolean }>) => {
  Object.defineProperties(globalThis, {
    document: { value: null, configurable: true },
    self: { value: self, writable: true, configurable: true },
  })
  try {
    const { renderFlowchart, longPreview } = await import('./renderFlowchart')
    const src = renderFlowchart(event.data.source)
    self.postMessage(src ? { src, thumb: event.data.preview ? longPreview(src) : undefined } : null)
  } catch {
    self.postMessage(null)
  } finally {
    Reflect.deleteProperty(globalThis, 'document')
    Reflect.deleteProperty(globalThis, 'self')
  }
}
