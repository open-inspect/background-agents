import type { EnrichedRepository } from "@open-inspect/shared/types/repository-catalog";
import { Button } from "@/components/ui/button";
import { Combobox, FIELD_COMBOBOX_TRIGGER_CLASS } from "@/components/ui/combobox";
import { ChevronDownIcon } from "@/components/ui/icons";

interface AddRepositoryOverrideProps {
  repositories: readonly Pick<EnrichedRepository, "fullName">[];
  value: string;
  onValueChange: (value: string) => void;
  onAdd: () => void;
}

export function AddRepositoryOverride({
  repositories,
  value,
  onValueChange,
  onAdd,
}: AddRepositoryOverrideProps) {
  const options = [...repositories]
    .sort((left, right) =>
      left.fullName.localeCompare(right.fullName, undefined, { sensitivity: "base" })
    )
    .map((repo) => ({ value: repo.fullName.toLowerCase(), label: repo.fullName }));
  const selectedLabel = options.find((option) => option.value === value)?.label;

  return (
    <div className="flex items-center gap-2">
      <div className="min-w-0 flex-1">
        <Combobox
          value={value}
          onChange={onValueChange}
          items={options}
          searchable
          searchPlaceholder="Search repositories..."
          direction="down"
          dropdownWidth="w-full"
          triggerClassName={FIELD_COMBOBOX_TRIGGER_CLASS}
          triggerAsCombobox
          ariaLabel="Select a repository"
        >
          <span className={`truncate ${selectedLabel ? "" : "text-muted-foreground"}`}>
            {selectedLabel ?? "Select a repository..."}
          </span>
          <ChevronDownIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
        </Combobox>
      </div>
      <Button onClick={onAdd} disabled={!value}>
        Add Override
      </Button>
    </div>
  );
}
