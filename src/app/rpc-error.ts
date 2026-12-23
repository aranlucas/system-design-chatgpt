import { errorMessage } from "../shared/errors.ts";
import { MAX_RPC_ERROR_LENGTH } from "../shared/protocol.ts";

/** An error the room will accept. Mermaid's parser can list every token it expected. */
export function rpcErrorMessage(cause: unknown): string {
  return errorMessage(cause).slice(0, MAX_RPC_ERROR_LENGTH);
}
