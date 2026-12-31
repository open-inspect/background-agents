import { z } from "zod";
import type { ApiKeyFallbackService } from "../../api-key-fallback-service";

const switchSchema = z.discriminatedUnion("to", [
  z.object({
    to: z.literal("api_key"),
    sandboxId: z.string(),
    resetsAt: z.number().int().positive().nullable(),
  }),
  z.object({ to: z.literal("account") }),
]);

export class ApiKeyFallbackHandler {
  constructor(private readonly service: ApiKeyFallbackService) {}

  async record(request: Request): Promise<Response> {
    const parsed = switchSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return Response.json({ error: "Invalid fallback report" }, { status: 400 });
    }
    this.service.record(parsed.data);
    return Response.json({ ok: true });
  }
}
