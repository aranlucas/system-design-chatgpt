// Worker secrets and the ROOM RPC type, declared here because `cf workers types`
// only emits bindings and types a same-Worker Durable Object binding as an
// untyped namespace. `declare global` merges this with the Env that
// `cf workers types` generates in worker-configuration.d.ts.
import type { DiagramRoom } from "./index";

declare global {
  interface Env {
    ROOM: DurableObjectNamespace<DiagramRoom>;
    /** Exact plain-text token supplied by the OpenAI submission portal. */
    OPENAI_APPS_CHALLENGE?: string;
    /** Comma-separated exact callback hostnames controlled by trusted MCP receivers. */
    MCP_EVENT_CALLBACK_HOSTS?: string;
    BETTER_AUTH_SECRET: string;
    AUTH_CLIENT_ID: string;
    AUTH_CLIENT_SECRET: string;
  }
}
