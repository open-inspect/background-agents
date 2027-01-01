"use client";

import { useState } from "react";
import Link from "next/link";
import { useRepos, type Repo } from "@/hooks/use-repos";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ErrorBanner } from "@/components/ui/error-banner";
import { SearchIcon } from "@/components/ui/icons";
import { matchesSearchTerms } from "@/lib/search";
import { onboardingLink } from "@/lib/repository-onboarding";

const SKELETON_REPO_COUNT = 3;

function repoSearchText(repo: Repo): string {
  return `${repo.fullName} ${repo.description ?? ""}`;
}

/**
 * The repositories sessions can use, each with an Onboard action that opens a new session in which
 * an agent sets up and verifies the repository's lifecycle scripts and suggests starter tasks.
 */
export function RepositoriesSettings() {
  const { repos, loading, error } = useRepos();
  const [query, setQuery] = useState("");
  const visibleRepos = repos.filter((repo) => matchesSearchTerms(repoSearchText(repo), query));

  return (
    <div>
      <h2 className="text-xl font-semibold text-foreground mb-1">Repositories</h2>
      <p className="text-sm text-muted-foreground mb-6">
        Onboard a repository to have an agent write and verify its{" "}
        <code className="font-mono text-xs">.openinspect/setup.sh</code>, check that install, build,
        lint and tests pass, and suggest starter tasks you can open in one click.
      </p>

      {error && !loading && repos.length === 0 ? (
        <ErrorBanner>Failed to load repositories.</ErrorBanner>
      ) : (
        <>
          <div className="relative mb-3 max-w-xs">
            <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search or filter..."
              aria-label="Search repositories"
              className="pl-8"
            />
          </div>

          <div className="border border-border overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/40 text-left text-xs text-muted-foreground">
                  <th scope="col" className="px-4 py-2 font-medium">
                    Repository
                  </th>
                  <th scope="col" className="px-4 py-2 font-medium whitespace-nowrap">
                    Default branch
                  </th>
                  <th scope="col" className="px-4 py-2 font-medium">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <RepositoryRowsSkeleton />
                ) : (
                  visibleRepos.map((repo) => <RepositoryRow key={repo.id} repo={repo} />)
                )}
              </tbody>
            </table>
            {!loading && visibleRepos.length === 0 && (
              <p className="px-4 py-6 text-sm text-muted-foreground text-center">
                {repos.length === 0
                  ? "No repositories found. Install the GitHub App on repositories to get started."
                  : "No repositories match your search."}
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function RepositoryRow({ repo }: { repo: Repo }) {
  return (
    <tr className="border-b border-border last:border-b-0 hover:bg-muted/50 transition">
      <td className="px-4 py-2.5 min-w-0 max-w-0 w-full">
        <div className="font-mono text-xs text-foreground truncate">{repo.fullName}</div>
        {repo.description && (
          <div className="text-xs text-muted-foreground truncate mt-0.5">{repo.description}</div>
        )}
      </td>
      <td className="px-4 py-2.5 font-mono text-xs text-muted-foreground whitespace-nowrap">
        {repo.defaultBranch}
      </td>
      <td className="px-4 py-2.5 text-right">
        <Button asChild variant="outline" size="xs">
          <Link href={onboardingLink(repo.fullName)} aria-label={`Onboard ${repo.fullName}`}>
            Onboard
          </Link>
        </Button>
      </td>
    </tr>
  );
}

function RepositoryRowsSkeleton() {
  return (
    <>
      {Array.from({ length: SKELETON_REPO_COUNT }, (_, index) => (
        <tr
          key={index}
          role={index === 0 ? "status" : undefined}
          aria-label={index === 0 ? "Loading repositories" : undefined}
          className="border-b border-border last:border-b-0 animate-pulse motion-reduce:animate-none"
        >
          <td className="px-4 py-2.5">
            <div className="h-3.5 w-48 bg-muted rounded" />
            <div className="h-3 w-64 bg-muted rounded mt-1.5" />
          </td>
          <td className="px-4 py-2.5">
            <div className="h-3.5 w-12 bg-muted rounded" />
          </td>
          <td className="px-4 py-2.5">
            <div className="h-6 w-16 bg-muted rounded ml-auto" />
          </td>
        </tr>
      ))}
    </>
  );
}
