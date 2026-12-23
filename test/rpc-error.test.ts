import { expect, it } from "vitest";
import { rpcErrorMessage } from "@/app/rpc-error.ts";
import { socketMessageSchema } from "@/worker/socket-schema.ts";

it("shortens a long parser error to one the room accepts, keeping its start", () => {
  const error = rpcErrorMessage(new Error(`Parse error on line 2: ${"expected ".repeat(300)}`));
  const message = { type: "rpc_result", reqId: "request-1", ok: false, error };
  expect(socketMessageSchema.safeParse(message).success).toBe(true);
  expect(error).toMatch(/^Parse error on line 2: expected /);
});
