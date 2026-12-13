import type { ReactNode } from "react";
import { CircleX, TriangleAlert } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@meldgrove/ui/alert";
import type { Run } from "@backups/shared/api/runs";
import { useT } from "@/i18n";
import { messages } from "./messages";

/**
 * A run's error and its warnings, each in an alert. `limit` shows only the first warnings and
 * says how many more there are; `footer` follows each alert's text (a link to the run).
 */
export function RunProblems({
  run,
  errorTitle,
  warningsTitle,
  limit,
  footer,
}: {
  run: Pick<Run, "error" | "warnings">;
  errorTitle?: string;
  warningsTitle?: string;
  limit?: number;
  footer?: ReactNode;
}) {
  const t = useT(messages);
  const shown = limit === undefined ? run.warnings : run.warnings.slice(0, limit);
  const more = run.warnings.length - shown.length;
  return (
    <>
      {run.error ? (
        <Alert variant="destructive">
          <CircleX />
          <AlertTitle>{errorTitle ?? t("error")}</AlertTitle>
          <AlertDescription className="break-words">
            <p>{run.error}</p>
            {footer}
          </AlertDescription>
        </Alert>
      ) : null}
      {run.warnings.length ? (
        <Alert className="border-amber-300 dark:border-amber-500/40">
          <TriangleAlert className="text-amber-600" />
          <AlertTitle>{warningsTitle ?? t("warnings")}</AlertTitle>
          <AlertDescription>
            <ul className="list-disc pl-4">
              {shown.map((warning, index) => (
                <li key={index} className="break-words">
                  {warning}
                </li>
              ))}
              {more > 0 ? <li>{t("moreWarnings", { count: more })}</li> : null}
            </ul>
            {footer}
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  );
}
