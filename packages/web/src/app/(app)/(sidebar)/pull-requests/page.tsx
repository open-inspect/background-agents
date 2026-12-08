"use client";

import { Suspense, useCallback } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { PullRequestInbox } from "@/components/pull-requests/pull-request-inbox";
import {
  buildPullRequestInboxSearch,
  parsePullRequestInboxView,
  type PullRequestInboxView,
} from "@/lib/pull-requests";

export default function PullRequestsPage() {
  return (
    <Suspense fallback={null}>
      <PullRequestsContent />
    </Suspense>
  );
}

function PullRequestsContent() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const view = parsePullRequestInboxView(searchParams);

  const changeView = useCallback(
    (next: PullRequestInboxView) => {
      // Next syncs useSearchParams with native history calls when the state passed is not its own.
      const query = buildPullRequestInboxSearch(next);
      window.history.replaceState(null, "", query ? `${pathname}?${query}` : pathname);
    },
    [pathname]
  );

  return <PullRequestInbox view={view} onViewChange={changeView} />;
}
