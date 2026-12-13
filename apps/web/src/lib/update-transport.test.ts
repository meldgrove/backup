import { UpdatesController } from "@meldgrove/ui/updates/core";
import { expect, it, vi } from "vitest";
import { verifyPasskey } from "./auth-client";
import { updateTransport } from "./update-transport";

vi.mock("./auth-client", () => ({ verifyPasskey: vi.fn() }));

it.each([true, false])(
  "prompts once without replaying the install and stops on real access loss (verification starts: %s)",
  async (starts) => {
    const challenge = vi.mocked(verifyPasskey).mockReset();
    if (starts) challenge.mockResolvedValue(undefined);
    else challenge.mockRejectedValue(new Error("offline"));
    const send = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error: { code: "verification_required" } }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ error: { code: "forbidden" } }, { status: 403 }));
    vi.stubGlobal("fetch", send);
    const controller = new UpdatesController({
      transport: updateTransport,
      appName: "Test",
      project: "test",
    });
    try {
      await controller.install({
        version: "1.2.3",
        preview: false,
        publishedAt: null,
        url: null,
        notes: [],
        changes: 0,
        installsAt: null,
        failed: null,
      });
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0]?.[0]).toBe("/api/v1/admin/updates/install");
      expect(verifyPasskey).toHaveBeenCalledOnce();
      expect(controller.getSnapshot()).toMatchObject({ stopped: false, waiting: false, pending: null });
      await controller.check();
      expect(controller.getSnapshot().stopped).toBe(true);
      expect(verifyPasskey).toHaveBeenCalledOnce();
    } finally {
      controller.dispose();
      vi.unstubAllGlobals();
    }
  },
);
