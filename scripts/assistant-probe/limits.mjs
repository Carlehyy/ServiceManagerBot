// When assembling standalone archives, copy apps/assistant-runtime/limits.mjs
// over this entrypoint so the archive and app enforce the same limits.
export * from '../../apps/assistant-runtime/limits.mjs'
