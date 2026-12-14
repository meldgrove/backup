import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useMe } from "@/hooks/use-me";
import { appIcons } from "@/app-icons";

type Link = { id: keyof typeof appIcons; name: string; origin: string };
const withIcon = (link: Link) => ({
  ...link,
  icon: Object.hasOwn(appIcons, link.id) ? appIcons[link.id] : undefined,
});

// Keep the current user's menu open during a refresh. A failed or empty
// response removes the links, even if the query cache still has old data.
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
  return query.isSuccess ? (query.data.applications ?? []).map(withIcon) : [];
}
