import { describe, expect, it } from "vitest";
import { ProviderCredentialError, ProviderRefreshError } from "./model-provider-account-adapters";
import { modelProviderAccountAdapterRegistry } from "./model-provider-account-default-adapters";
import { AmazonBedrockModelProviderAccountAdapter } from "./model-provider-account-amazon-bedrock-adapter";
import { attachPublicConfig } from "../model-provider-accounts/public-config";
import type { ModelProviderAccount } from "../db/model-provider-accounts";

const adapter = new AmazonBedrockModelProviderAccountAdapter();

describe("AmazonBedrockModelProviderAccountAdapter", () => {
  it("is registered, keyless, unverifiable and delivers no runtime credential", () => {
    expect(modelProviderAccountAdapterRegistry.get("amazon-bedrock")).toBeInstanceOf(
      AmazonBedrockModelProviderAccountAdapter
    );
    expect(modelProviderAccountAdapterRegistry.runtimeCredentialKind("amazon-bedrock")).toBe(
      "none"
    );
    expect(adapter.supportsVerification).toBe(false);
    expect(
      adapter.cachedAccess({ kind: "aws_default_credentials", fields: { region: "us-east-1" } })
    ).toBeNull();
    expect("deviceAuthorization" in adapter).toBe(false);
    expect("authorizationCode" in adapter).toBe(false);
  });

  it("connects with the region and drops a cleared one", async () => {
    const withRegion = await adapter.connect(
      adapter.parseConnectInput({
        provider: "amazon-bedrock",
        displayName: "AWS",
        fields: { region: "eu-west-1" },
      })
    );
    expect(withRegion).toEqual({
      credential: { kind: "aws_default_credentials", fields: { region: "eu-west-1" } },
    });
    const cleared = await adapter.connect(
      adapter.parseConnectInput({
        provider: "amazon-bedrock",
        displayName: "AWS",
        fields: { region: "" },
      })
    );
    expect(cleared.credential.fields).toEqual({});
    const none = await adapter.connect(
      adapter.parseConnectInput({ provider: "amazon-bedrock", displayName: "AWS", fields: {} })
    );
    expect(none.credential.fields).toEqual({});
    expect(none.externalAccountId).toBeUndefined();
  });

  it("accepts a reconnect and rejects a secret field or an unsafe region", async () => {
    await expect(
      adapter.connect(
        adapter.parseConnectInput({ provider: "amazon-bedrock", fields: { region: "us-west-2" } })
      )
    ).resolves.toMatchObject({ credential: { fields: { region: "us-west-2" } } });
    expect(() =>
      adapter.parseConnectInput({
        provider: "amazon-bedrock",
        displayName: "x",
        fields: { apiKey: "ABSKx" },
      })
    ).toThrow();
    const unsafe = adapter.parseConnectInput({
      provider: "amazon-bedrock",
      displayName: "x",
      fields: { region: "evil.com/x" },
    });
    await expect(adapter.connect(unsafe)).rejects.toBeInstanceOf(ProviderCredentialError);
  });

  it("parses stored credentials strictly by schema version and shape", () => {
    const payload = { kind: "aws_default_credentials", fields: { region: "us-east-1" } };
    expect(adapter.parseCredential(payload, 1)).toEqual(payload);
    expect(() => adapter.parseCredential(payload, 2)).toThrow(ProviderCredentialError);
    expect(() =>
      adapter.parseCredential({ kind: "application_default_credentials", fields: {} }, 1)
    ).toThrow(ProviderCredentialError);
    expect(adapter.publicConfig(adapter.parseCredential(payload, 1))).toEqual({
      region: "us-east-1",
    });
  });

  it("has nothing to refresh", async () => {
    await expect(
      adapter.refresh({ kind: "aws_default_credentials", fields: {} })
    ).rejects.toBeInstanceOf(ProviderRefreshError);
  });

  it("adds its region to the account response", async () => {
    const result = await attachPublicConfig(
      [
        {
          id: "a",
          provider: "amazon-bedrock",
          archivedAt: null,
        } as unknown as ModelProviderAccount,
      ],
      {
        readCredentialState: async () => ({
          payload: { kind: "aws_default_credentials", fields: { region: "us-west-2" } },
          credentialSchemaVersion: 1,
        }),
      } as never,
      modelProviderAccountAdapterRegistry
    );
    expect(result[0]).toMatchObject({ config: { region: "us-west-2" } });
  });
});
