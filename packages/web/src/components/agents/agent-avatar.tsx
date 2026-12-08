import { cn } from "@/lib/utils";

/** An agent's initial in a circle; agents have no uploaded images. */
export function AgentAvatar({ name, size = "md" }: { name: string; size?: "sm" | "md" | "lg" }) {
  const initial = name.trim().charAt(0).toUpperCase() || "A";
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full border border-border-muted bg-muted font-medium text-foreground",
        size === "sm" && "h-5 w-5 text-[10px]",
        size === "md" && "h-8 w-8 text-sm",
        size === "lg" && "h-11 w-11 text-base"
      )}
    >
      {initial}
    </span>
  );
}
