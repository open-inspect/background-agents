import type { NextRequest } from "next/server";
import { buildControlPlanePath } from "@/lib/control-plane-query";
import { controlPlaneJsonGetProxy } from "@/lib/control-plane-json-proxy";

export const { GET } = controlPlaneJsonGetProxy(
  (request: NextRequest) =>
    buildControlPlanePath("/pull-requests", new URL(request.url).searchParams, [
      "state",
      "reviewer",
      "author",
      "q",
      "after",
      "before",
    ]),
  "pull requests"
);
