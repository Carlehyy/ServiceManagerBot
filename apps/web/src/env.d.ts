/// <reference types="vite/client" />

// Vite replaces this expression in the installed ReUI calendar and Gantt components.
declare const process: { readonly env: { readonly NODE_ENV: string } }
