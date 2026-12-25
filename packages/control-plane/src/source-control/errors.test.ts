import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseProviderResponse } from "./errors";

const schema = z.object({ id: z.number() });
const parse = (body: BodyInit) => parseProviderResponse(new Response(body), schema, "Failed to x");

describe("parseProviderResponse", () => {
  it("returns a body that matches the schema", async () => {
    await expect(parse('{"id":1}')).resolves.toEqual({ id: 1 });
  });

  it("rejects a body that is not JSON as permanent", async () => {
    await expect(parse("<html>")).rejects.toMatchObject({
      errorType: "permanent",
      message: "Failed to x: response body is not JSON",
    });
  });

  it("rejects a body that does not match the schema as permanent", async () => {
    await expect(parse('{"id":"1"}')).rejects.toMatchObject({
      errorType: "permanent",
      message: "Failed to x: unexpected response shape (id)",
    });
  });

  it.each([
    new TypeError("terminated"),
    new DOMException("The operation timed out", "TimeoutError"),
  ])("reports a body cut off by $name as transient", async (failure) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"id":'));
        controller.error(failure);
      },
    });
    await expect(parse(body)).rejects.toMatchObject({
      name: "SourceControlProviderError",
      errorType: "transient",
      message: `Failed to x: ${failure.message}`,
    });
  });
});
