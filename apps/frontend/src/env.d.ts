interface ImportMetaEnv {
  /** The backend origin, or `/api` behind the dev proxy (see vite.config.ts). */
  readonly VITE_BACKEND_URL: string;
}

/** Network Information, which only Chromium has. */
interface Navigator {
  readonly connection?: {
    readonly saveData?: boolean;
    readonly effectiveType?: string;
  };
}
