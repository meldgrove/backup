import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useMe } from "@/hooks/use-me";
import { createElement } from "react";
import { CalendarDays, LayoutDashboard, ShieldCheck, Users, LifeBuoy, DatabaseBackup } from "lucide-react";
const icons = {
  hub: LayoutDashboard,
  crm: Users,
  event: CalendarDays,
  iam: ShieldCheck,
  helpdesk: LifeBuoy,
  backups: DatabaseBackup,
};
type Link = { id: keyof typeof icons; name: string; origin: string };
const withIcon = (link: Link) => ({ ...link, icon: createElement(icons[link.id]) });

// Fetch separately so a slow destination cannot block navigation. Hide stale
// and failed entries even when the query library retains a previous result.
export function useApplications() {
  const id = useMe().id;
  const query = useQuery({
    queryKey: ["app-switch", id],
    queryFn: ({ signal }) => api.get<{ applications: Link[] }>("/switcher", undefined, signal),
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: "always",
    refetchInterval: 30_000,
  });
  return query.isSuccess && query.fetchStatus === "idle"
    ? (query.data?.applications ?? []).map(withIcon)
    : [];
}
