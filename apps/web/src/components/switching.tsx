import { useMe } from "@/hooks/use-me";
import { useEffect, useState } from "react";
import { Button } from "@meldgrove/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@meldgrove/ui/card";
import { Input } from "@meldgrove/ui/input";
import { api } from "@/lib/api";

type Status = { peers: { origin: string; connected: boolean }[] };
const load = () => api.get<Status>("/switcher/settings");
const change = (action: "offer" | "disconnect") => api.post<{ code?: string }>("/switcher", { action });

export function SwitcherSettings() {
  const me = useMe();
  return <Connection key={me.id} />;
}
function Connection() {
  const [status, setStatus] = useState<Status>();
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    const refresh = () =>
      void load().then(
        (data) => {
          if (active) {
            setFailed(false);
            setStatus(data);
            if (data.peers?.[0]?.connected) setCode("");
          }
        },
        () => {
          if (active) {
            setStatus(undefined);
            setCode("");
            setFailed(true);
          }
        },
      );
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
    };
  }, []);
  useEffect(() => {
    if (!code) return;
    const timer = setTimeout(() => setCode(""), 600000);
    return () => clearTimeout(timer);
  }, [code]);
  const hub = status?.peers?.[0];
  async function run(action: "offer" | "disconnect") {
    setPending(true);
    setFailed(false);
    setCode("");
    try {
      const result = await change(action);
      if (result.code) setCode(result.code);
      else location.reload();
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }
  if (!hub && !failed) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>App switcher</CardTitle>
        <CardDescription className="break-all">{hub?.origin}</CardDescription>
      </CardHeader>
      <CardContent className="grid justify-items-start gap-3 text-sm">
        {hub &&
          (hub.connected ? (
            <>
              <p>Connected to Hub</p>
              <Button variant="outline" disabled={pending} onClick={() => void run("disconnect")}>
                Disconnect
              </Button>
            </>
          ) : (
            <>
              <p>
                Use the same superadmin account here and in Hub. Enter the code in Hub under Administration →
                App switcher within 10 minutes. People will see only apps they can open.
              </p>
              {code && (
                <Input
                  readOnly
                  value={code}
                  autoComplete="off"
                  aria-label="Connection code"
                  onFocus={(e) => e.target.select()}
                  className="font-mono"
                />
              )}
              <Button variant="outline" disabled={pending} onClick={() => void run("offer")}>
                {code ? "Create a new code" : "Create connection code"}
              </Button>
            </>
          ))}
        {failed && <p role="alert">Could not update the Hub connection. Try again.</p>}
      </CardContent>
    </Card>
  );
}
