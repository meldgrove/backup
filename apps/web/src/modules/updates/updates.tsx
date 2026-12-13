import { updateTransport } from "@/lib/update-transport";
import type { ReactNode } from "react";
import { UpdatesProvider } from "@meldgrove/ui/updates";
import { useIsSuperadmin } from "@/hooks/use-me";
import { sessionEnded } from "@/lib/api";

/** The deployment guide of the released version, for superadmins without an update service. */
const DEPLOYMENT_GUIDE =
  "https://github.com/meldgrove/backups/blob/stable/docs/deployment.md#automatic-updates";

/**
 * Superadmins: the update status that the header button and the Updates page
 * share (polling, installing, following the restart). Everyone else gets
 * 404 from the routes, so nothing asks for them.
 */
export function AdminUpdates({ appName, children }: { appName: string; children: ReactNode }) {
  if (!useIsSuperadmin()) return children;
  return (
    <UpdatesProvider
      appName={appName}
      // The systemd unit of a server set up as in docs/deployment.md (/srv/backups).
      project="backups"
      transport={updateTransport}
      guideUrl={DEPLOYMENT_GUIDE}
      // US English dates, as everywhere in the app.
      dateLocale="en-US"
      // An ended session (401, sign-in page): the app's sign-in handler, as for a 401 of any
      // API request. A lost admin role (403, 404) only stops the requests.
      onSignedOut={(reason) => {
        if (reason === "signed-out") sessionEnded();
      }}
    >
      {children}
    </UpdatesProvider>
  );
}
