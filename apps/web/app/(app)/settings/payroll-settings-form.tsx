"use client";

import { useFormState } from "react-dom";
import { useTranslations } from "next-intl";
import { updatePayrollSettings, type PayrollSettingsState } from "./actions";
import { SubmitButton } from "@/components/submit-button";
import { WeekdayPicker } from "@/components/weekday-picker";
import { Card } from "@/components/ui/card";
import { fieldClasses } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert } from "@/components/ui/alert";

const initial: PayrollSettingsState = {};

const JKK_LEVELS = ["very_low", "low", "medium", "high", "very_high"] as const;

/** Company-level working-days, UMP region, and BPJS JKK risk-class settings. */
export function PayrollSettingsForm({
  workweekDays,
  workDays,
  jkkRiskClass,
  region,
  availableRegions,
}: {
  workweekDays: number;
  workDays: number[];
  jkkRiskClass: string;
  region: string;
  availableRegions: string[];
}) {
  const t = useTranslations("settings");
  const [state, action] = useFormState(updatePayrollSettings, initial);

  return (
    <Card className="p-4">
      <form action={action} className="space-y-4">
        {state.error && <Alert variant="destructive">{state.error}</Alert>}
        {state.ok && <Alert variant="success">{t("payroll.saved")}</Alert>}

        <div className="space-y-1.5">
          <Label htmlFor="region">{t("payroll.region")}</Label>
          <select id="region" name="region" className={fieldClasses} defaultValue={region}>
            {availableRegions.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
          <p className="text-xs text-muted">{t("payroll.regionHint")}</p>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="jkkRiskClass">{t("payroll.jkkRiskClass")}</Label>
          <select
            id="jkkRiskClass"
            name="jkkRiskClass"
            className={fieldClasses}
            defaultValue={jkkRiskClass}
          >
            {JKK_LEVELS.map((lvl) => (
              <option key={lvl} value={lvl}>
                {t(`payroll.jkkLevels.${lvl}`)}
              </option>
            ))}
          </select>
          <p className="text-xs text-muted">{t("payroll.jkkHint")}</p>
        </div>

        <div className="space-y-1.5">
          <Label>{t("payroll.workDays")}</Label>
          <WeekdayPicker defaultSelected={workDays} />
          <p className="text-xs text-muted">{t("payroll.workDaysHint")}</p>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="workweekDays">{t("payroll.workweekDays")}</Label>
          <select
            id="workweekDays"
            name="workweekDays"
            className={fieldClasses}
            defaultValue={workweekDays}
          >
            <option value={5}>{t("payroll.workweek5")}</option>
            <option value={6}>{t("payroll.workweek6")}</option>
          </select>
          <p className="text-xs text-muted">{t("payroll.workweekHint")}</p>
        </div>

        <SubmitButton>{t("payroll.save")}</SubmitButton>
      </form>
    </Card>
  );
}
