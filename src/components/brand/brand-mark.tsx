import { BRAND } from "@/lib/brand";
import { cn } from "@/lib/utils";

export interface BrandMarkProps {
  size?: "sm" | "md" | "lg" | "xl";
  className?: string;
  letter?: string;
}

const sizeClasses = {
  sm: "size-7 text-xs rounded-lg",
  md: "size-8 text-sm rounded-xl",
  lg: "size-10 text-base rounded-xl",
  xl: "size-12 text-xl rounded-2xl",
};

/**
 * BrandMark - Styled duotone letter tile for Prima CRM.
 * Uses primary tokens and rounded-xl styling per design system.
 */
export function BrandMark({ size = "md", className, letter }: BrandMarkProps) {
  const displayChar = letter ?? BRAND.monogram;

  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-center bg-gradient-to-br from-primary to-primary/85 text-primary-foreground font-heading font-bold shadow-xs select-none",
        sizeClasses[size],
        className,
      )}
      aria-hidden="true"
    >
      <span>{displayChar}</span>
    </div>
  );
}
