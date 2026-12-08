import useSWR from "swr";
import type {
  PullRequestDetail,
  PullRequestFilesResponse,
  PullRequestInboxResponse,
} from "@open-inspect/shared/types/pull-request-inbox";
import { useAuthSession } from "@/lib/auth-session";
import {
  buildPullRequestApiPath,
  buildPullRequestInboxApiPath,
  type PullRequestInboxView,
} from "@/lib/pull-requests";
import { usableFetchData } from "@/lib/swr-fetch-error";

/** Pull requests are live provider data; refresh while the page stays open. */
const PULL_REQUEST_REFRESH_INTERVAL_MS = 60_000;

export function usePullRequestInbox(view: PullRequestInboxView) {
  const { data: session } = useAuthSession();
  const { data, error, isLoading, isValidating } = useSWR<PullRequestInboxResponse>(
    session ? buildPullRequestInboxApiPath(view) : null,
    { keepPreviousData: true, refreshInterval: PULL_REQUEST_REFRESH_INTERVAL_MS }
  );
  return {
    page: usableFetchData(data, error),
    error,
    loading: !session || isLoading,
    validating: isValidating,
  };
}

interface PullRequestDetailResponse {
  pullRequest: PullRequestDetail;
  viewerLogin: string | null;
}

export function usePullRequestDetail(owner: string, name: string, number: number) {
  const { data: session } = useAuthSession();
  const { data, error, isLoading } = useSWR<PullRequestDetailResponse>(
    session ? buildPullRequestApiPath(owner, name, number) : null,
    { refreshInterval: PULL_REQUEST_REFRESH_INTERVAL_MS }
  );
  const usable = usableFetchData(data, error);
  return {
    pullRequest: usable?.pullRequest,
    viewerLogin: usable?.viewerLogin ?? null,
    error,
    loading: !session || isLoading,
  };
}

export function usePullRequestFiles(owner: string, name: string, number: number, enabled = true) {
  const { data: session } = useAuthSession();
  const { data, error, isLoading } = useSWR<PullRequestFilesResponse>(
    session && enabled ? `${buildPullRequestApiPath(owner, name, number)}/files` : null
  );
  return { files: usableFetchData(data, error), error, loading: !session || isLoading };
}
