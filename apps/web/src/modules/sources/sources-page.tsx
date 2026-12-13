import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { HardDrive, Plus } from "lucide-react";
import { Button } from "@meldgrove/ui/button";
import { Card } from "@meldgrove/ui/card";
import { EmptyState, ErrorState, LoadingState } from "@meldgrove/ui/states";
import { Page, PageHeader } from "@meldgrove/ui/page";
import { useIsSuperadmin } from "@/hooks/use-me";
import { useT } from "@/i18n";
import { sourcesQuery } from "./api";
import { messages } from "./messages";
import { KindChoices } from "./source-form-page";
import { SourcesTable } from "./sources-table";

export function AddSourceButton() {
  const t = useT(messages);
  return (
    <Button asChild>
      <Link to="/sources/new">
        <Plus />
        {t("add")}
      </Link>
    </Button>
  );
}

export function SourcesPage() {
  const t = useT(messages);
  const superadmin = useIsSuperadmin();
  const sources = useQuery(sourcesQuery());
  return (
    <Page>
      <PageHeader
        title={t("title")}
        description={t("description")}
        actions={superadmin ? <AddSourceButton /> : null}
      />
      {sources.isLoading ? (
        <LoadingState />
      ) : sources.isError || !sources.data ? (
        <ErrorState error={sources.error} onRetry={() => void sources.refetch()} />
      ) : sources.data.items.length === 0 ? (
        <>
          <EmptyState
            icon={<HardDrive />}
            title={t("noSources")}
            description={superadmin ? t("noSourcesHint") : undefined}
          />
          {superadmin ? <KindChoices /> : null}
        </>
      ) : (
        <Card className="py-0">
          <SourcesTable sources={sources.data.items} showSchedule />
        </Card>
      )}
    </Page>
  );
}
