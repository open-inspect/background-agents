import { controlPlaneScopedPath } from "@/lib/connection-scope";
import { settingsProxy } from "@/lib/settings-proxy";

export const { GET } = settingsProxy(
  (_params, request) =>
    controlPlaneScopedPath("/model-provider-account-defaults", request.nextUrl.searchParams),
  "provider account defaults"
);
