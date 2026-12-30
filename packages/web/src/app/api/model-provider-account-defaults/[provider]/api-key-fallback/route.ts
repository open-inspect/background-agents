import { providerAccountSettingsProxy } from "@/lib/provider-account-proxy";
import { getModelProvider } from "@open-inspect/shared/model-providers";

type Params = { provider: string };
const { GET, PUT } = providerAccountSettingsProxy<Params>(
  ({ provider }) =>
    `/model-provider-account-defaults/${encodeURIComponent(provider)}/api-key-fallback`,
  "API key fallback",
  ({ provider }) => getModelProvider(provider) !== undefined
);

export { GET, PUT };
