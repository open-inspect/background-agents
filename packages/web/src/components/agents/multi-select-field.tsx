"use client";

import { useState } from "react";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { CheckIcon, ChevronDownIcon, XIcon } from "@/components/ui/icons";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export interface MultiSelectOption {
  value: string;
  label: string;
  description?: string;
}

interface MultiSelectFieldProps {
  id?: string;
  placeholder: string;
  searchPlaceholder: string;
  emptyMessage: string;
  options: readonly MultiSelectOption[];
  value: readonly string[];
  onChange: (value: string[]) => void;
  disabled?: boolean;
  loading?: boolean;
}

/** A searchable picker for several values, shown as removable chips under the trigger. */
export function MultiSelectField({
  id,
  placeholder,
  searchPlaceholder,
  emptyMessage,
  options,
  value,
  onChange,
  disabled,
  loading,
}: MultiSelectFieldProps) {
  const [open, setOpen] = useState(false);
  const selected = new Set(value);
  const labels = new Map(options.map((option) => [option.value, option.label]));

  const toggle = (optionValue: string) => {
    onChange(
      selected.has(optionValue)
        ? value.filter((entry) => entry !== optionValue)
        : [...value, optionValue]
    );
  };

  return (
    <div className="space-y-2">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            id={id}
            type="button"
            disabled={disabled}
            aria-haspopup="listbox"
            aria-expanded={open}
            className="flex h-11 w-full items-center justify-between rounded-sm border border-border bg-input px-3 text-left text-sm text-foreground shadow-xs transition hover:border-foreground/20 focus-visible:border-ring focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span className={cn(value.length === 0 && "text-muted-foreground")}>
              {value.length === 0 ? placeholder : `${placeholder} (${value.length})`}
            </span>
            <ChevronDownIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-(--radix-popover-trigger-width) p-0">
          <Command>
            <CommandInput placeholder={searchPlaceholder} />
            <CommandList>
              <CommandEmpty>{loading ? "Loading…" : emptyMessage}</CommandEmpty>
              <CommandGroup>
                {options.map((option) => {
                  const isSelected = selected.has(option.value);
                  return (
                    <CommandItem
                      key={option.value}
                      value={`${option.label} ${option.value}`}
                      onSelect={() => toggle(option.value)}
                      aria-selected={isSelected}
                    >
                      <span
                        className={cn(
                          "mr-2 flex h-4 w-4 items-center justify-center",
                          isSelected ? "text-foreground" : "text-transparent"
                        )}
                        aria-hidden="true"
                      >
                        <CheckIcon className="h-4 w-4" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{option.label}</span>
                        {option.description && (
                          <span className="block truncate text-xs text-muted-foreground">
                            {option.description}
                          </span>
                        )}
                      </span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {value.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label={`Selected ${placeholder.toLowerCase()}`}>
          {value.map((entry) => (
            <li
              key={entry}
              className="inline-flex items-center gap-1 rounded-full border border-border-muted bg-muted px-2.5 py-0.5 text-xs text-foreground"
            >
              {labels.get(entry) ?? entry}
              <button
                type="button"
                disabled={disabled}
                onClick={() => toggle(entry)}
                className="text-muted-foreground hover:text-foreground"
                aria-label={`Remove ${labels.get(entry) ?? entry}`}
              >
                <XIcon className="h-3 w-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
