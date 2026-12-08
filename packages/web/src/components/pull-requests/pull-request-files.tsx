"use client";

import { useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { useTheme } from "next-themes";
import type { PullRequestFile } from "@open-inspect/shared/types/pull-request-inbox";
import { ErrorBanner } from "@/components/ui/error-banner";
import { ChevronDownIcon, ChevronRightIcon, FileIcon } from "@/components/ui/icons";
import { usePullRequestFiles } from "@/hooks/use-pull-requests";
import { useSessionDiffPreferences } from "@/hooks/use-session-diff-preferences";
import { cn } from "@/lib/utils";
import { DiffStat } from "./pull-request-badges";

const PierreDiffRenderer = dynamic(() => import("@/components/pierre-diff-renderer"), {
  ssr: false,
  loading: () => <p className="px-4 py-3 text-xs text-muted-foreground">Loading diff…</p>,
});

/**
 * GitHub returns each file's hunks without file headers; the renderer needs a
 * complete single-file unified diff.
 */
export function toUnifiedPatch(file: PullRequestFile): string {
  const before =
    file.status === "added" ? "/dev/null" : `a/${file.previousFilename ?? file.filename}`;
  const after = file.status === "removed" ? "/dev/null" : `b/${file.filename}`;
  return `--- ${before}\n+++ ${after}\n${file.patch ?? ""}\n`;
}

function viewedStorageKey(pullRequestId: string): string {
  return `pull-request-viewed:${pullRequestId}`;
}

/** Files marked viewed, remembered per pull request in this browser. */
function useViewedFiles(pullRequestId: string) {
  const [viewed, setViewed] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(viewedStorageKey(pullRequestId));
      setViewed(new Set(stored ? (JSON.parse(stored) as string[]) : []));
    } catch {
      setViewed(new Set());
    }
  }, [pullRequestId]);
  const toggle = (filename: string) => {
    setViewed((current) => {
      const next = new Set(current);
      if (next.has(filename)) next.delete(filename);
      else next.add(filename);
      try {
        window.localStorage.setItem(viewedStorageKey(pullRequestId), JSON.stringify([...next]));
      } catch {
        // Storage can be full or disabled; viewed state then lasts for the page only.
      }
      return next;
    });
  };
  return { viewed, toggle };
}

/** A distinct element id per filename: the path's UTF-8 bytes in hex. */
function fileAnchor(filename: string): string {
  const bytes = new TextEncoder().encode(filename);
  return `file-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** The Files tab: every changed file's diff, with a file list beside it. */
export function PullRequestFiles({
  pullRequestId,
  owner,
  name,
  number,
}: {
  pullRequestId: string;
  owner: string;
  name: string;
  number: number;
}) {
  const { files, error, loading } = usePullRequestFiles(owner, name, number);
  const { viewed, toggle } = useViewedFiles(pullRequestId);
  const { resolvedTheme } = useTheme();
  const { diffStyle, setDiffStyle } = useSessionDiffPreferences();
  const [filter, setFilter] = useState("");
  const shown = useMemo(
    () =>
      (files?.files ?? []).filter((file) =>
        file.filename.toLowerCase().includes(filter.trim().toLowerCase())
      ),
    [files, filter]
  );

  if (error && !files) {
    return (
      <div className="p-6">
        <ErrorBanner role="alert">Changed files failed to load.</ErrorBanner>
      </div>
    );
  }
  if (loading && !files) {
    return <p className="p-6 text-sm text-muted-foreground">Loading changed files…</p>;
  }
  if (!files || files.files.length === 0) {
    return <p className="p-6 text-sm text-muted-foreground">This pull request changes no files.</p>;
  }

  return (
    <div className="flex min-h-0 flex-1">
      <div className="min-w-0 flex-1 space-y-3 overflow-y-auto p-4">
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>
            {viewed.size} of {files.files.length} viewed
            {files.truncated ? " · GitHub lists only the first files of very large changes" : ""}
          </span>
          <span className="inline-flex overflow-hidden rounded-sm border border-border">
            {(["unified", "split"] as const).map((style) => (
              <button
                key={style}
                type="button"
                onClick={() => setDiffStyle(style)}
                aria-pressed={diffStyle === style}
                className={cn(
                  "px-2 py-0.5 capitalize",
                  diffStyle === style ? "bg-muted text-foreground" : "hover:text-foreground"
                )}
              >
                {style}
              </button>
            ))}
          </span>
        </div>
        {shown.map((file) => (
          <FileDiff
            key={file.filename}
            file={file}
            viewed={viewed.has(file.filename)}
            onToggleViewed={() => toggle(file.filename)}
            diffStyle={diffStyle}
            themeType={resolvedTheme === "dark" ? "dark" : "light"}
          />
        ))}
      </div>
      <aside className="hidden w-72 shrink-0 overflow-y-auto border-l border-border-muted p-3 lg:block">
        <input
          type="search"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder="Filter files…"
          aria-label="Filter files"
          className="mb-2 h-8 w-full rounded-sm border border-border bg-input px-2.5 text-sm placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-hidden"
        />
        <ul className="space-y-0.5">
          {shown.map((file) => (
            <li key={file.filename}>
              <a
                href={`#${fileAnchor(file.filename)}`}
                className={cn(
                  "flex items-center gap-1.5 truncate rounded-sm px-1.5 py-1 text-xs hover:bg-muted",
                  viewed.has(file.filename) ? "text-muted-foreground" : "text-foreground"
                )}
                title={file.filename}
              >
                <FileIcon className="size-3 shrink-0" />
                <span className="truncate">{file.filename}</span>
              </a>
            </li>
          ))}
        </ul>
      </aside>
    </div>
  );
}

function FileDiff({
  file,
  viewed,
  onToggleViewed,
  diffStyle,
  themeType,
}: {
  file: PullRequestFile;
  viewed: boolean;
  onToggleViewed: () => void;
  diffStyle: "unified" | "split";
  themeType: "light" | "dark";
}) {
  const [collapsed, setCollapsed] = useState(viewed);
  useEffect(() => setCollapsed(viewed), [viewed]);
  return (
    <section
      id={fileAnchor(file.filename)}
      className="scroll-mt-4 overflow-hidden rounded-md border border-border-muted"
    >
      <header className="flex items-center gap-2 border-b border-border-muted bg-muted/40 px-3 py-2">
        <button
          type="button"
          onClick={() => setCollapsed((value) => !value)}
          aria-expanded={!collapsed}
          aria-label={collapsed ? `Expand ${file.filename}` : `Collapse ${file.filename}`}
          className="text-muted-foreground hover:text-foreground"
        >
          {collapsed ? (
            <ChevronRightIcon className="size-3.5" />
          ) : (
            <ChevronDownIcon className="size-3.5" />
          )}
        </button>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
          {file.previousFilename && file.previousFilename !== file.filename
            ? `${file.previousFilename} → ${file.filename}`
            : file.filename}
        </span>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <input type="checkbox" checked={viewed} onChange={onToggleViewed} />
          Viewed
        </label>
        <DiffStat additions={file.additions} deletions={file.deletions} />
      </header>
      {collapsed ? null : file.patch ? (
        <PierreDiffRenderer
          patch={toUnifiedPatch(file)}
          diffStyle={diffStyle}
          wrap={false}
          themeType={themeType}
        />
      ) : (
        <p className="px-4 py-3 text-xs text-muted-foreground">
          GitHub shows no diff for this file (binary, or too large).
        </p>
      )}
    </section>
  );
}
