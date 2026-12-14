/// <reference types="vite/client" />

// Client-side env vars must be prefixed with VITE_ and are PUBLIC.
// Secrets such as OPENAI_API_KEY are read only on the server (see api/openai.ts).
interface ImportMetaEnv {
  readonly MODE: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
