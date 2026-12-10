import { useRef, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

export interface ChoiceOption<T extends string> {
  value: T;
  label: string;
  badge?: string;
  icon?: ReactNode;
  disabled?: boolean;
}

export interface ChoiceGroupProps<T extends string> {
  label: string;
  options: ReadonlyArray<ChoiceOption<T>>;
  value: T;
  onChange: (value: T) => void;
  tone?: "accent" | "mono";
  haptic?: boolean;
  className?: string;
}

export function ChoiceGroup<T extends string>({
  label,
  options,
  value,
  onChange,
  tone = "accent",
  haptic = true,
  className,
}: ChoiceGroupProps<T>) {
  const buttonRefs = useRef<Map<T, HTMLButtonElement>>(new Map());

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const enabled = options.filter((opt) => !opt.disabled);
    if (enabled.length === 0) return;

    const currentIndex = enabled.findIndex((opt) => opt.value === value);
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (currentIndex + 1) % enabled.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (currentIndex - 1 + enabled.length) % enabled.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = enabled.length - 1;
    }

    if (nextIndex === null) return;
    const nextOption = enabled[nextIndex];
    if (!nextOption) return;

    event.preventDefault();
    onChange(nextOption.value);
    buttonRefs.current.get(nextOption.value)?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label={label}
      onKeyDown={handleKeyDown}
      className={cn("flex flex-wrap items-center gap-2", className)}
    >
      {options.map((option) => {
        const checked = option.value === value;
        return (
          <button
            key={option.value}
            ref={(node) => {
              if (node) buttonRefs.current.set(option.value, node);
              else buttonRefs.current.delete(option.value);
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            disabled={option.disabled}
            data-checked={checked ? "true" : "false"}
            data-tone={tone}
            onClick={() => {
              if (option.disabled || checked) return;
              if (haptic) triggerHaptic(14);
              onChange(option.value);
            }}
            className="ev-choice-pill disabled:cursor-not-allowed disabled:opacity-40"
          >
            {option.icon ? <span className="inline-flex shrink-0">{option.icon}</span> : null}
            <span className="min-w-0 truncate">{option.label}</span>
            {option.badge ? (
              <span
                className={cn(
                  "shrink-0 rounded-full px-1.5 py-0.5 font-mono text-xs leading-none",
                  checked && tone === "mono"
                    ? "border border-current text-[var(--ev-on-primary)]"
                    : "bg-[var(--ev-subtle-bg)] text-[var(--ev-muted)]",
                )}
              >
                {option.badge}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
