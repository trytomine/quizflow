/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_QUIZFLOW_MODE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare module '*?url' {
  const src: string;
  export default src;
}

declare const __APP_VERSION__: string;
declare const __QUIZFLOW_DEFAULT_WORKER_URL__: string;
