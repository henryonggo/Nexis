"use client";

import { useFormStatus } from "react-dom";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";

export function SubmitButton({
  children,
  disabled = false,
  variant,
  size,
  className = "w-full",
}: {
  children: React.ReactNode;
  disabled?: boolean;
  variant?: "default" | "outline" | "secondary" | "destructive" | "ghost";
  size?: "default" | "sm" | "lg";
  className?: string;
}) {
  const { pending } = useFormStatus();
  const t = useTranslations("common");
  return (
    <Button
      type="submit"
      variant={variant}
      size={size}
      className={className}
      disabled={pending || disabled}
      aria-busy={pending}
    >
      {(pending ? t("processing") : children) as any}
    </Button>
  );
}
