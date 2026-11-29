import * as React from "react";
import { type LucideIcon } from "lucide-react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center rounded-pill border px-2.5 py-0.5 text-xs font-medium transition-colors duration-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
  {
    variants: {
      variant: {
        default: "border-transparent bg-brand-light text-brand-dark",
        secondary: "border-transparent bg-surface-2 text-ink",
        success: "border-transparent bg-success/15 text-emerald-800 dark:text-success",
        warning: "border-transparent bg-warning/15 text-amber-900 dark:text-warning",
        destructive: "border-transparent bg-danger/15 text-red-800 dark:text-danger",
        outline: "border-border text-ink",
      },
    },
    defaultVariants: { variant: "default" },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof badgeVariants> {
  dot?: boolean;
  icon?: LucideIcon;
}

function Badge({ className, variant, dot, icon: Icon, ...props }: BadgeProps) {
  return (
    <div className={cn(badgeVariants({ variant }), className)} {...props}>
      {dot && <span className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-current" />}
      {Icon && <Icon className="mr-1 h-3 w-3" />}
      {props.children}
    </div>
  );
}

export { Badge, badgeVariants };
