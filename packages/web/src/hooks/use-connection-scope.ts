"use client";

import { createContext, useContext } from "react";
import type { ConnectionScope } from "@/lib/connection-scope";

/** Whose connections the provider settings below this provider read and change. */
export const ConnectionScopeContext = createContext<ConnectionScope>("workspace");

export function useConnectionScope(): ConnectionScope {
  return useContext(ConnectionScopeContext);
}
