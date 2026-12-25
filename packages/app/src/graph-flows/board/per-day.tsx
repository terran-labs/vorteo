import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ColumnChart, Panel } from "@/screens/factory/overview-kit";
import { dayLabels } from "@/screens/factory/overview-model";
import { sum } from "./statistics-model";

/** What a flow finished on each of the last days, oldest first, ending today. */
export function PerDay({
  perDay,
  now,
  label,
  sample = false,
}: {
  perDay: readonly number[];
  now: number;
  /** Says the chart in words, from its number of days and its total. */
  label: "flowBoard.statistics.perDayLabel" | "flowBoard.statistics.runsPerDayLabel";
  sample?: boolean;
}) {
  const { t } = useTranslation();
  const labels = useMemo(() => dayLabels(perDay.length, now), [now, perDay.length]);
  return (
    <Panel title={t("flowBoard.statistics.perDay")} sample={sample}>
      <ColumnChart
        values={perDay}
        labels={labels}
        accessibilityLabel={t(label, { days: perDay.length, total: sum(perDay) })}
      />
    </Panel>
  );
}
