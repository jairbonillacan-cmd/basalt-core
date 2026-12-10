import { type HTMLAttributes, type ReactNode } from "react";
import { cn } from "../utils/cn";

export interface KbdProps extends HTMLAttributes<HTMLElement> {
  children: ReactNode;
}

export function Kbd({ className, children, ...rest }: KbdProps) {
  return (
    <kbd className={cn("ev-kbd", className)} {...rest}>
      {children}
    </kbd>
  );
}
