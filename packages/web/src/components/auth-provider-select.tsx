"use client";

import { isSubscriptionProviderId } from "@/lib/auth-connections";
import type { AuthConnection } from "@/lib/auth-connections";
import { SubscriptionProviderIcon } from "@/components/subscription-provider-icon";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const UNSET_VALUE = "__no_provider__";

/** The connection as it reads on its own: "OpenAI · API key", with the default marked. */
export function authConnectionText(connection: AuthConnection): string {
  return `${connection.providerName} · ${connection.label}${connection.isDefault ? " · Default" : ""}`;
}

function groupByProvider(connections: readonly AuthConnection[]): AuthConnection[][] {
  const groups = new Map<string, AuthConnection[]>();
  for (const connection of connections) {
    groups.set(connection.provider, [...(groups.get(connection.provider) ?? []), connection]);
  }
  return [...groups.values()];
}

/**
 * The one place the provider is chosen: every way of authenticating, grouped by provider. The
 * agent harness, model and reasoning effort that follow depend on it. With `unsetLabel` it also
 * offers choosing none, which leaves those unconstrained (or inherited).
 */
export function AuthProviderSelect({
  id,
  connections,
  value,
  onChange,
  unsetLabel,
  disabled,
  className,
  density,
  describedBy,
  placeholder = "Choose how to authenticate",
}: {
  id?: string;
  connections: readonly AuthConnection[];
  /** The connection in use; undefined while none is chosen. */
  value: AuthConnection | undefined;
  /** `undefined` when the person chose no provider. */
  onChange: (connection: AuthConnection | undefined) => void;
  unsetLabel?: string;
  disabled?: boolean;
  className?: string;
  density?: "compact";
  describedBy?: string;
  placeholder?: string;
}) {
  const byId = new Map(connections.map((connection) => [connection.id, connection]));
  return (
    <Select
      disabled={disabled}
      value={value?.id ?? (unsetLabel ? UNSET_VALUE : "")}
      onValueChange={(next) => onChange(next === UNSET_VALUE ? undefined : byId.get(next))}
    >
      <SelectTrigger
        id={id}
        density={density}
        className={className ?? "w-full"}
        aria-label="Authentication provider"
        aria-describedby={describedBy}
      >
        <SelectValue placeholder={placeholder}>
          {value ? (
            <span className="flex min-w-0 items-center gap-2">
              {isSubscriptionProviderId(value.provider) && (
                <SubscriptionProviderIcon provider={value.provider} className="size-4" />
              )}
              <span className="truncate">{authConnectionText(value)}</span>
            </span>
          ) : (
            unsetLabel
          )}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        {unsetLabel && <SelectItem value={UNSET_VALUE}>{unsetLabel}</SelectItem>}
        {groupByProvider(connections).map((group) => (
          <SelectGroup key={group[0].provider}>
            <SelectLabel>{group[0].providerName}</SelectLabel>
            {group.map((connection) => (
              <SelectItem
                key={connection.id}
                value={connection.id}
                disabled={!connection.connected}
              >
                {connection.isDefault ? `${connection.label} · Default` : connection.label}
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  );
}
