import { settingsProxy } from "@/lib/settings-proxy";

export const { GET, PUT } = settingsProxy(
  () => "/model-provider-settings",
  "model provider settings"
);
