import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "./api";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: true,
      retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 2,
    },
    mutations: { retry: false },
  },
});

// Clearing the cache can refetch /me. Its 401 must not start a sign-in
// while the browser is still waiting for the provider to sign out.
export let signingOut = false;

export function clearForSignOut() {
  signingOut = true;
  queryClient.clear();
}
