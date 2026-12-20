import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@meldgrove/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@meldgrove/ui/card";
import { ConfirmDialog } from "@meldgrove/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@meldgrove/ui/dialog";
import { SecretInput } from "@meldgrove/ui/secret-input";
import { checks } from "@backup/shared/api/monitoring";
import type { SourceRead } from "@backup/shared/api/sources";
import { ToneBadge } from "@/components/status";
import { When } from "@/components/when";
import { useT } from "@/i18n";
import { errorMessage } from "@/lib/api";
import { useNewToken } from "./api";
import { messages } from "./messages";

export function CheckBadges({ source }: { source: SourceRead }) {
  const t = useT(messages);
  const { availability, preparation } = source;
  const failures = availability?.failures ?? 0;
  if (!source.enabled) return null;
  return (
    <>
      {source.monitoringOverdue ? (
        <ToneBadge tone="danger">{t("monitoringOverdue")}</ToneBadge>
      ) : availability || source.monitoring?.healthUrl ? (
        <div className="flex items-center gap-2">
          <span className="text-muted-foreground text-xs">{t("availability")}</span>
          <ToneBadge
            tone={!availability ? "muted" : failures >= 3 ? "danger" : failures ? "warning" : "success"}
          >
            {!availability
              ? t("checking")
              : failures >= 3
                ? t("unavailable")
                : failures
                  ? t("failures", { count: failures })
                  : t("responding")}
          </ToneBadge>
        </div>
      ) : null}
      {preparation ? (
        <div className="flex items-center gap-2">
          <span className="text-muted-foreground text-xs">{t("preparation")}</span>
          <ToneBadge
            tone={preparation.problem ? "danger" : preparation.status === "succeeded" ? "success" : "muted"}
          >
            {t(preparation.status)}
          </ToneBadge>
        </div>
      ) : null}
    </>
  );
}

function PreparationToken({ source }: { source: SourceRead }) {
  const t = useT(messages);
  const issue = useNewToken("preparation-token");
  const [confirm, setConfirm] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const create = () =>
    issue.mutateAsync(source.id).then(
      (result) => setToken(result.token),
      (error: unknown) => {
        toast.error(errorMessage(error));
      },
    );
  return (
    <div className="grid justify-items-start gap-2">
      {!source.hasPreparationToken && <p className="text-amber-700 dark:text-amber-400">{t("noToken")}</p>}
      <Button
        type="button"
        variant="outline"
        disabled={issue.isPending}
        onClick={() => (source.hasPreparationToken ? setConfirm(true) : void create())}
      >
        {source.hasPreparationToken ? t("replacePrep") : t("issuePrep")}
      </Button>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={t("replacePrep")}
        description={t("replaceHint")}
        confirmLabel={t("replacePrep")}
        destructive
        onConfirm={create}
      />
      <Dialog
        open={token !== null}
        onOpenChange={(open) => {
          if (!open) {
            setToken(null);
            issue.reset();
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("prepToken")}</DialogTitle>
            <DialogDescription>
              {t("tokenOnce")} {t("reportTokenHint")}
            </DialogDescription>
          </DialogHeader>
          <SecretInput aria-label={t("prepToken")} readOnly copyable value={token ?? ""} />
          <p className="text-sm">{t("reportHelp")}</p>
          <code className="text-xs break-all">{window.location.origin}/api/preparation/v1/report</code>
          <Button
            type="button"
            onClick={() => {
              setToken(null);
              issue.reset();
            }}
          >
            {t("done")}
          </Button>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function MonitoringCard({ source }: { source: SourceRead }) {
  const t = useT(messages);
  const { monitoring, availability, preparation, deliveries } = source;
  if (!monitoring && !checks.some((check) => deliveries?.[check])) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("monitoring")}</h2>
        </CardTitle>
      </CardHeader>
      <CardContent className="grid gap-4 text-sm">
        <div className="flex flex-wrap items-center gap-3">
          <ToneBadge tone={monitoring?.severity === "critical" ? "warning" : "muted"}>
            {monitoring?.severity === "critical" ? t("critical") : t("normal")}
          </ToneBadge>
          <CheckBadges source={source} />
        </div>
        {monitoring?.healthUrl || availability ? (
          <div className="flex flex-wrap gap-2">
            <span className="break-all">{monitoring?.healthUrl ?? t("availability")}</span>
            {availability ? (
              <>
                <When value={availability.at} />
                {availability.message}
              </>
            ) : null}
          </div>
        ) : null}
        {preparation && (
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {preparation.at && (
              <span>
                {t("preparation")} · <When value={preparation.at} />
              </span>
            )}
            <span>
              {t("deadline")} · <When value={preparation.deadline} />
            </span>
          </div>
        )}
        {source.config && monitoring?.preparationBy ? <PreparationToken source={source} /> : null}
        {checks.map((check) => {
          const alert = deliveries?.[check];
          if (!alert) return null;
          return (
            <div className="grid gap-2 border-t pt-3 sm:grid-cols-3" key={check}>
              <div className="font-medium">
                {t(check)} · {t(alert.problem ? "alert" : "recovery")}
              </div>
              {(["email", "slack"] as const).map((channel) => (
                <div key={channel} className="flex flex-wrap items-center gap-2">
                  {t(channel === "email" ? "emailChannel" : "slackChannel")}
                  <ToneBadge
                    tone={
                      alert[channel].status === "failed"
                        ? "danger"
                        : alert[channel].status === "sent"
                          ? "success"
                          : "muted"
                    }
                  >
                    {t(alert[channel].status)}
                  </ToneBadge>
                  {alert[channel].status !== "off" && <When value={alert[channel].at} />}
                </div>
              ))}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
