import { useEffect, useMemo, useRef } from 'react'
import { useTheme } from 'next-themes'

const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-src 'none'"

// The trusted outer document applies frame-src to navigations of the inner document.
// srcdoc inherits the CSP and the opaque-origin sandbox. No uploaded code runs in the shell.
export function isolatedDocument(html: string) {
  const source = JSON.stringify(html).replaceAll('<', '\\u003c')
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="referrer" content="no-referrer"><style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block;overflow:hidden}</style>
<body><script>
const frame = document.createElement('iframe');
frame.title = '应用内容';
frame.sandbox = 'allow-scripts';
frame.referrerPolicy = 'no-referrer';
let theme;
function sync(){if(theme)frame.contentWindow.postMessage({type:'smbot:theme',theme},'*')}
addEventListener('message', e => {
  if(e.source===frame.contentWindow && e.data?.type==='smbot:ready')sync();
  if(e.source===parent && e.data?.type==='smbot:theme'){
    theme=e.data.theme==='dark'?'dark':'light';
    sync();
  }
});
frame.onload=sync;
frame.srcdoc=${source};
document.body.append(frame);
</script>`
}

export function WebAppFrame({ html, name }: { html: string; name: string }) {
  const ref = useRef<HTMLIFrameElement>(null)
  const { resolvedTheme } = useTheme()
  const source = useMemo(() => isolatedDocument(html), [html])
  const sync = () => ref.current?.contentWindow?.postMessage({ type: 'smbot:theme', theme: resolvedTheme === 'dark' ? 'dark' : 'light' }, '*')
  useEffect(() => { sync() }, [resolvedTheme])
  return <iframe ref={ref} className="block h-full w-full border-0" title={name} sandbox="allow-scripts"
    referrerPolicy="no-referrer" srcDoc={source} onLoad={sync} />
}
