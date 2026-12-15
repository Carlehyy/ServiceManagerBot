import { createRoot } from 'react-dom/client'
import { App } from './App'
import { ThemeProvider } from '@/components/theme-provider'
import '@fontsource/inter/400.css'
import '@fontsource/inter/500.css'
import '@fontsource/inter/700.css'
import './index.css'

createRoot(document.getElementById('root')!).render(
  <ThemeProvider>
    <App />
  </ThemeProvider>,
)
