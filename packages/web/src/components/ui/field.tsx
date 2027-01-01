import { cn } from "@/lib/utils";

export function FieldDescription({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <p className={cn("text-xs text-muted-foreground mt-1 leading-normal", className)}>{children}</p>
  );
}

/**
 * A short field with its label beside the control, to save vertical space. Stacks the label above
 * when the row's container is too narrow for two columns.
 */
export function FieldRow({
  label,
  htmlFor,
  labelId,
  description,
  messages,
  children,
}: {
  label: React.ReactNode;
  htmlFor: string;
  labelId?: string;
  description?: React.ReactNode;
  /** Errors and warnings, shown under the description. */
  messages?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="@container">
      <div className="grid gap-x-4 gap-y-1.5 @md:grid-cols-[9rem_minmax(0,1fr)]">
        <label
          id={labelId}
          htmlFor={htmlFor}
          className="text-sm font-medium text-foreground @md:flex @md:min-h-9 @md:items-center @md:self-start"
        >
          {label}
        </label>
        <div className="min-w-0">
          <div className="@md:max-w-xs">{children}</div>
          {description && <FieldDescription>{description}</FieldDescription>}
          {messages}
        </div>
      </div>
    </div>
  );
}
