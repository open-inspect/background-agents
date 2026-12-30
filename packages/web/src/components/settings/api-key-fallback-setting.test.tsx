// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiKeyFallbackStatus } from "@open-inspect/shared/types/provider-accounts";
import { ApiKeyFallbackSetting } from "./api-key-fallback-setting";

let status: ApiKeyFallbackStatus | undefined;
const setDailyLimit = vi.fn();

vi.mock("@/hooks/use-api-key-fallback", () => ({
  useApiKeyFallback: () => ({ status, error: undefined, setDailyLimit }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const limitInput = () => screen.getByLabelText("Daily limit in USD");

describe("ApiKeyFallbackSetting", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDailyLimit.mockResolvedValue(undefined);
  });
  afterEach(cleanup);

  it("suggests no amount while off, and needs one to turn on", async () => {
    status = { dailyLimitUsd: null, spentTodayUsd: 0 };
    render(<ApiKeyFallbackSetting canManage available />);
    const turnOn = screen.getByRole<HTMLButtonElement>("button", { name: "Turn on" });
    expect((limitInput() as HTMLInputElement).value).toBe("");
    expect(turnOn.disabled).toBe(true);
    fireEvent.change(limitInput(), { target: { value: "0" } });
    expect(turnOn.disabled).toBe(true);
    fireEvent.change(limitInput(), { target: { value: "25" } });
    fireEvent.click(turnOn);
    await waitFor(() => expect(setDailyLimit).toHaveBeenCalledWith(25));
  });

  it("shows today's spend and turns off", async () => {
    status = { dailyLimitUsd: 25, spentTodayUsd: 3.456 };
    render(<ApiKeyFallbackSetting canManage available />);
    expect(screen.getByText(/\$3\.46 of \$25\.00 used today/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(setDailyLimit).toHaveBeenCalledWith(null));
  });

  it("is read-only without permission to manage provider accounts", () => {
    status = { dailyLimitUsd: 25, spentTodayUsd: 0 };
    render(<ApiKeyFallbackSetting canManage={false} available />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("On")).toBeTruthy();
  });

  it("hides without an account and a key, unless a limit is still set", () => {
    status = { dailyLimitUsd: null, spentTodayUsd: 0 };
    const { rerender } = render(<ApiKeyFallbackSetting canManage available={false} />);
    expect(screen.queryByText("API key fallback")).toBeNull();
    status = { dailyLimitUsd: 25, spentTodayUsd: 0 };
    rerender(<ApiKeyFallbackSetting canManage available={false} />);
    expect(screen.getByRole("button", { name: "Turn off" })).toBeTruthy();
  });
});
