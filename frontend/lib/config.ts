export interface RuntimeConfig {
  /** "/api" (this server forwards to the backend) or the backend's own URL. */
  apiBase: string;
  supabaseUrl: string;
  supabaseKey: string;
  /** Local use only: no login, everyone is the same user. */
  authDisabled: boolean;
}

export const LIMITS = {
  requestMs: 30_000,
  chatIdleMs: 180_000,
  uploadMs: 1_800_000,
  fileMb: 50,
  files: 20,
  guestFileMb: 10,
  guestDocuments: 3,
};

let current: RuntimeConfig = { apiBase: "/api", supabaseUrl: "", supabaseKey: "", authDisabled: false };

export const getConfig = () => current;
export function setConfig(config: RuntimeConfig) {
  current = config;
}
