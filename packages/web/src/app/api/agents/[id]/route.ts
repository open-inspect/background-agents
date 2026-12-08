import { settingsProxy } from "@/lib/settings-proxy";

export const { GET, PUT, DELETE } = settingsProxy<{ id: string }>(
  ({ id }) => `/agents/${encodeURIComponent(id)}`,
  "agent"
);
