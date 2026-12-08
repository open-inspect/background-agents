"use client";

import { use } from "react";
import { PullRequestDetailView } from "@/components/pull-requests/pull-request-detail";

export default function PullRequestPage({
  params,
}: {
  params: Promise<{ owner: string; name: string; number: string }>;
}) {
  const { owner, name, number } = use(params);
  return (
    <PullRequestDetailView
      owner={decodeURIComponent(owner)}
      name={decodeURIComponent(name)}
      number={Number(number)}
    />
  );
}
