/**
 * identark/gateways/control-plane
 * ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
 * ControlPlaneGateway — production implementation of AgentGateway.
 *
 * Routes all requests through the IdentArk control plane. The agent
 * holds zero API keys or credentials. All credentialed operations are
 * executed by the control plane on the agent's behalf.
 */

import type { AgentGateway } from "../gateway.js";
import type {
  Message,
  LLMResponse,
  PresignedURL,
  StreamChunk,
  ToolCall,
  CredentialSession,
} from "../types.js";
import { Role, messageToOpenAiDict } from "../types.js";
import {
  AuthenticationError,
  ConfigurationError,
  ContentPolicyError,
  ControlPlaneError,
  CostCapExceededError,
  CredentialExportError,
  CredentialNotExportableError,
  CredentialResolveScopeError,
  NetworkError,
  PathNotAllowedError,
  SessionNotFoundError,
} from "../errors.js";

/**
 * Where conversation history lives.
 *
 * - `"server"` (default): the control plane keeps it, encrypted and deleted
 *   after the organisation's retention period; you send only the new turn.
 * - `"client"`: zero retention. This gateway keeps the history in memory and
 *   sends the full conversation each call; the control plane stores none of it.
 */
export type HistoryMode = "server" | "client";

/**
 * Providers the control plane can run a governed action on. Paystack is the
 * payment rail for Nigerian merchants; Stripe serves Nigeria only through it.
 */
export type CapabilityProvider = "stripe" | "paystack" | "github" | "aws";

/**
 * Production implementation of AgentGateway.
 *
 * Routes all requests through the IdentArk control plane. When running
 * inside an IdentArk sandbox, all parameters are auto-detected from
 * environment variables — no arguments required.
 */
export class ControlPlaneGateway implements AgentGateway {
  private apiKey: string;
  private url: string;
  private _sessionId?: string;
  private timeout: number;
  private maxRetries: number;
  private historyMode: HistoryMode;
  /** Client-held conversation, OpenAI-shaped so assistant tool calls survive replay. */
  private clientHistory: Record<string, unknown>[] = [];

  /**
   * Create a new ControlPlaneGateway instance.
   *
   * @param apiKey - IdentArk API key. Auto-detected from IDENTARK_API_KEY or
   *                 IDENTARK_SESSION_TOKEN env vars.
   * @param url - Control plane base URL. Auto-detected from IDENTARK_CONTROL_PLANE_URL.
   * @param sessionId - Session identifier. Auto-detected from IDENTARK_SESSION_ID.
   *                    If neither is set, the gateway keeps the session the control
   *                    plane assigns on the first call and reuses it for every later
   *                    call, so costs add up in one session. Set it yourself if several
   *                    calls may start before the first one returns.
   * @param timeout - Per-request timeout in seconds. Default: 30.
   * @param maxRetries - Retry attempts on transient failures. Default: 3.
   * @param history - `"server"` (default) or `"client"` for zero retention.
   *                  Auto-detected from IDENTARK_HISTORY_MODE.
   */
  constructor(
    apiKey?: string,
    url?: string,
    sessionId?: string,
    timeout: number = 30.0,
    maxRetries: number = 3,
    history?: HistoryMode,
  ) {
    this.apiKey =
      apiKey ||
      (process.env.IDENTARK_SESSION_TOKEN as string | undefined) ||
      (process.env.IDENTARK_API_KEY as string | undefined) ||
      "";

    this.url =
      url || (process.env.IDENTARK_CONTROL_PLANE_URL as string | undefined) || "";
    const sessionIdValue =
      sessionId || (process.env.IDENTARK_SESSION_ID as string | undefined);
    if (sessionIdValue) {
      this._sessionId = sessionIdValue;
    }
    this.timeout = timeout;
    this.maxRetries = maxRetries;

    const mode = history || (process.env.IDENTARK_HISTORY_MODE as string | undefined) || "server";
    if (mode !== "server" && mode !== "client") {
      throw new ConfigurationError(`history must be "server" or "client", got "${mode}".`);
    }
    this.historyMode = mode;

    if (!this.apiKey) {
      throw new ConfigurationError(
        "No API key found. Provide apiKey= or set IDENTARK_API_KEY " +
          "(outside sandbox) / IDENTARK_SESSION_TOKEN (inside sandbox).",
      );
    }
    if (!this.url) {
      throw new ConfigurationError(
        "No control plane URL found. Provide url= or set IDENTARK_CONTROL_PLANE_URL.",
      );
    }
  }

  /**
   * Send new messages to the LLM via the control plane.
   */
  async invokeLlm(
    newMessages: Message[],
    tools?: Record<string, unknown>[],
    toolChoice: string | Record<string, unknown> = "auto",
  ): Promise<LLMResponse> {
    const newDicts = newMessages.map((m) => messageToOpenAiDict(m));
    const payload = this._llmPayload(newDicts, tools, toolChoice);

    const data = await this._post("/llm/invoke", payload);
    this._adoptSession(data.session_id);
    const response = this._parseLlmResponse(data);
    if (this.historyMode === "client") {
      const assistant: Record<string, unknown> = {
        role: "assistant",
        content: response.message.content,
      };
      if (response.tool_calls) {
        assistant.tool_calls = response.tool_calls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.function.name, arguments: tc.function.arguments },
        }));
      }
      this.clientHistory.push(...newDicts, assistant);
    }
    return response;
  }

  /**
   * Persist messages to conversation history.
   *
   * With `history: "client"` they are kept in this gateway only.
   */
  async persistMessages(messages: Message[]): Promise<void> {
    if (this.historyMode === "client") {
      this.clientHistory.push(...messages.map((m) => messageToOpenAiDict(m)));
      return;
    }
    const payload: Record<string, unknown> = {
      messages: messages.map((m) => messageToOpenAiDict(m)),
    };
    if (this._sessionId) {
      payload.session_id = this._sessionId;
    }

    const data = await this._post("/messages/persist", payload);
    this._adoptSession(data?.session_id);
  }

  /**
   * Request a presigned URL for workspace file access.
   */
  async requestFileUrl(filePath: string, method: string = "PUT"): Promise<PresignedURL> {
    if (!filePath.startsWith("/workspace/")) {
      throw new PathNotAllowedError(filePath);
    }

    const payload: Record<string, unknown> = {
      file_path: filePath,
      method,
    };
    if (this._sessionId) {
      payload.session_id = this._sessionId;
    }

    const data = await this._post("/files/presigned-urls", payload);
    return {
      url: data.url as string,
      expires_at: data.expires_at as string,
      method: data.method as string,
      file_path: data.file_path as string,
    };
  }

  /**
   * Stream the LLM response via SSE from the control plane.
   */
  async *invokeLlmStream(
    newMessages: Message[],
    tools?: Record<string, unknown>[],
    toolChoice: string | Record<string, unknown> = "auto",
  ): AsyncGenerator<StreamChunk> {
    const newDicts = newMessages.map((m) => messageToOpenAiDict(m));
    const payload = this._llmPayload(newDicts, tools, toolChoice);
    const streamed: string[] = [];
    const recordReply = () => {
      if (this.historyMode === "client") {
        this.clientHistory.push(...newDicts, { role: "assistant", content: streamed.join("") });
      }
    };

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
      "X-IdentArk-SDK": "1.0.0",
    };

    const url = `${this.url.replace(/\/$/, "")}/llm/stream`;
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(this.timeout * 1000),
    });

    if (!response.ok) {
      const text = await response.text();
      this._raise4xx(response.status, text);
    }
    this._adoptSession(response.headers?.get?.("X-Session-ID"));

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("Response has no body");
    }

    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line.startsWith("data:")) continue;

          const data = line.slice("data:".length).trim();
          if (data === "[DONE]") {
            recordReply();
            return;
          }

          let event: Record<string, unknown>;
          try {
            event = JSON.parse(data);
          } catch {
            continue;
          }
          if (typeof event !== "object" || event === null) continue;
          if ("error" in event && event.error) {
            throw new ControlPlaneError(String(event.error));
          }
          // The control plane streams `delta`; `content` is accepted for older servers.
          const usage =
            event.usage && typeof event.usage === "object"
              ? (event.usage as Record<string, unknown>)
              : {};
          const content = String(event.content ?? event.delta ?? "");
          streamed.push(content);
          yield {
            content,
            finish_reason: (event.finish_reason as string | undefined) || null,
            model: (event.model as string | undefined) || "unknown",
            input_tokens: Number(usage.input_tokens ?? event.input_tokens ?? 0) || 0,
            output_tokens: Number(usage.output_tokens ?? event.output_tokens ?? 0) || 0,
          };
        }
      }
      recordReply();
    } finally {
      reader.releaseLock();
    }
  }

  /** The session this gateway uses, or `undefined` before the first call assigns one. */
  get sessionId(): string | undefined {
    return this._sessionId;
  }

  /** Keep the session the control plane assigned, unless one is already set. */
  private _adoptSession(value: unknown): void {
    if (!this._sessionId && typeof value === "string" && value) {
      this._sessionId = value;
    }
  }

  /** `"server"` or `"client"` (zero retention). */
  getHistoryMode(): HistoryMode {
    return this.historyMode;
  }

  /** The client-held conversation (`history: "client"` only). */
  get history(): Record<string, unknown>[] {
    return [...this.clientHistory];
  }

  /** Forget the client-held conversation (`history: "client"` only). */
  clearHistory(): void {
    this.clientHistory = [];
  }

  private _llmPayload(
    newDicts: Record<string, unknown>[],
    tools: Record<string, unknown>[] | undefined,
    toolChoice: string | Record<string, unknown>,
  ): Record<string, unknown> {
    const payload: Record<string, unknown> =
      this.historyMode === "client"
        ? { new_messages: [...this.clientHistory, ...newDicts], store_history: false }
        : { new_messages: newDicts };
    if (this._sessionId) {
      payload.session_id = this._sessionId;
    }
    if (tools) {
      payload.tools = tools;
      payload.tool_choice = toolChoice;
    }
    return payload;
  }

  /**
   * Return the authoritative total session cost from the control plane.
   */
  async getSessionCost(): Promise<number> {
    const params = new URLSearchParams();
    if (this._sessionId) {
      params.append("session_id", this._sessionId as string);
    }

    const data = await this._get("/sessions/cost", params);
    const costValue = data.cost_usd as string | number | undefined;
    return parseFloat(String(costValue ?? "0.0"));
  }

  /**
   * Export a credential's plaintext from the control plane.
   *
   * @deprecated Agents should not hold credentials: let the gateway use them
   * server-side (`invokeLlm`, `requestCapability`, managed tools). The control
   * plane now refuses this call unless the API key holds the
   * `credentials:resolve` scope *and* an org owner has marked the credential
   * exportable, so it is only useful for local development tooling. The method
   * keeps its signature and will be removed in a future major release.
   *
   * Structured credentials expose their complete field map on
   * `session.fields`; single-value kinds keep the established `session.value`
   * shape. Treat both as sensitive and never log the returned object.
   *
   * @throws {CredentialNotExportableError} the credential is not exportable.
   * @throws {CredentialResolveScopeError} the key lacks `credentials:resolve`
   *   or is bound to an agent.
   */
  async resolveCredential(path: string): Promise<CredentialSession> {
    warnResolveCredentialDeprecated();
    if (!path.trim()) {
      throw new Error("path must not be empty");
    }
    const params = new URLSearchParams({ path });
    let data: Record<string, unknown>;
    try {
      data = await this._get("/credentials/resolve", params);
    } catch (error) {
      if (error instanceof ControlPlaneError && error.status_code === 403) {
        throw credentialExportError(error, path);
      }
      throw error;
    }
    const rawFields = data.fields;
    return {
      name: String(data.name || ""),
      path: String(data.path || path),
      value: String(data.value || ""),
      type: String(data.type || ""),
      rotated_at: data.rotated_at ? String(data.rotated_at) : null,
      kind: String(data.kind || "api_key"),
      category: String(data.category || "llm"),
      fields: rawFields && typeof rawFields === "object" && !Array.isArray(rawFields)
        ? rawFields as Record<string, unknown>
        : null,
    };
  }

  /**
   * Request a governed external action, such as a payment, a payment link or
   * a refund. Credentials never enter agent code.
   *
   * The control plane checks the grant, reserves any budget, waits for human
   * approval when the grant requires it, and executes with a credential the
   * agent never sees. Reusing an idempotency key returns the recorded outcome
   * instead of acting twice.
   */
  async requestCapability(
    capability: string,
    provider: CapabilityProvider,
    payload: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<Record<string, unknown>> {
    return this._post("/gateway/requests", {
      capability_id: capability,
      provider,
      payload,
      idempotency_key: idempotencyKey,
    });
  }

  /**
   * Read the durable status of a governed action, and its result where the
   * action returns one (for example a Paystack checkout link).
   */
  async getCapabilityExecution(executionId: string): Promise<Record<string, unknown>> {
    return this._get(`/gateway/executions/${encodeURIComponent(executionId)}`);
  }

  /**
   * Close the gateway connection.
   */
  async close(): Promise<void> {
    // No resources to clean up with fetch API
  }

  // ── HTTP internals ────────────────────────────────────────────────────────

  private async _post(path: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this._request("POST", path, { body: JSON.stringify(payload) });
  }

  private async _get(
    path: string,
    params: URLSearchParams | null = null,
  ): Promise<Record<string, unknown>> {
    const url = params ? `${path}?${params.toString()}` : path;
    return this._request("GET", url);
  }

  private async _request(
    method: string,
    path: string,
    options?: RequestInit,
  ): Promise<Record<string, unknown>> {
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          "X-IdentArk-SDK": "1.0.0",
        };

        const url = `${this.url.replace(/\/$/, "")}${path}`;
        const response = await fetch(url, {
          method,
          headers,
          redirect: "error",
          ...options,
          signal: AbortSignal.timeout(this.timeout * 1000),
        });

        if (response.ok) {
          return (await response.json()) as Record<string, unknown>;
        }

        if (response.status >= 300 && response.status < 500) {
          const text = await response.text();
          this._raise4xx(response.status, text);
        }

        // 5xx — transient, retry
        lastError = new ControlPlaneError(
          `Control plane error ${response.status}`,
          response.status,
        );

        if (attempt < this.maxRetries) {
          await this._sleep(2 ** (attempt - 1));
        }
      } catch (exc) {
        // Re-throw client errors immediately — they should never be retried.
        // Any ControlPlaneError caught here came from _raise4xx (5xx responses
        // set lastError instead of throwing), so a plain 403/400 is permanent
        // too and must not be retried into a NetworkError.
        if (
          exc instanceof ControlPlaneError ||
          exc instanceof ContentPolicyError ||
          exc instanceof PathNotAllowedError
        ) {
          throw exc;
        }

        if (
          exc instanceof TypeError ||
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (exc as any).name === "AbortError"
        ) {
          lastError = new Error(
            `Request timeout or network error: ${(exc as Error).message}`,
          );
        } else {
          lastError = exc as Error;
        }

        if (attempt < this.maxRetries) {
          await this._sleep(2 ** (attempt - 1));
        }
      }
    }

    throw new NetworkError(
      `All ${this.maxRetries} attempts to control plane failed for ${path}.`,
      this.maxRetries,
      (lastError instanceof ControlPlaneError) ? lastError.status_code : undefined,
    );
  }

  private _raise4xx(status: number, text: string): never {
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(text);
    } catch {
      // Ignore JSON parsing errors
    }

    // FastAPI wraps structured errors as {"detail": {...}}; read through it when
    // the top level carries no error_code of its own.
    const detail = body.detail;
    if (detail && typeof detail === "object" && !Array.isArray(detail) && !("error_code" in body)) {
      const rest = Object.fromEntries(Object.entries(body).filter(([key]) => key !== "detail"));
      body = { ...(detail as Record<string, unknown>), ...rest };
    }

    const errorCode = (body.error_code as string) || "unknown";
    const message =
      (body.message as string) ||
      (typeof body.detail === "string" ? body.detail : "") ||
      text;

    if (status === 401 || errorCode === "authentication_failed") {
      throw new AuthenticationError(
        message,
        (body.session_id as string) || "",
        (body.reason as string) || "",
      );
    }

    if (status === 402 || errorCode === "cost_cap_exceeded") {
      throw new CostCapExceededError(
        message,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        parseFloat(body.cap_usd as any) || 0,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        parseFloat(body.consumed_usd as any) || 0,
        (body.session_id as string) || "",
      );
    }

    if (status === 404 || errorCode === "session_not_found") {
      throw new SessionNotFoundError((body.session_id as string) || "unknown");
    }

    if (errorCode === "content_policy") {
      throw new ContentPolicyError(message);
    }

    const requiredScope = typeof body.required_scope === "string" ? body.required_scope : null;
    throw new ControlPlaneError(message, status, errorCode, requiredScope);
  }

  private _parseLlmResponse(data: Record<string, unknown>): LLMResponse {
    const msgData = (data.message || {}) as Record<string, unknown>;
    const usageData = (data.usage || {}) as Record<string, unknown>;

    let toolCalls: ToolCall[] | undefined;
    if (data.tool_calls) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      toolCalls = (data.tool_calls as any[]).map((tc) => ({
        id: tc.id,
        function: {
          name: tc.function.name,
          arguments: tc.function.arguments,
        },
      }));
    }

    const roleStr = (msgData.role as string) || "assistant";
    const roleValue = Object.values(Role).includes(roleStr as Role)
      ? (roleStr as Role)
      : Role.ASSISTANT;

    const response: LLMResponse = {
      message: {
        role: roleValue,
        content: (msgData.content as string) || "",
        tokens: (usageData.output_tokens as number) || 0,
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cost_usd: parseFloat(data.cost_usd as any) || 0.0,
      model: (data.model as string) || "unknown",
      finish_reason: (data.finish_reason as string) || "stop",
      usage: {
        input_tokens: (usageData.input_tokens as number) || 0,
        output_tokens: (usageData.output_tokens as number) || 0,
        total_tokens: (usageData.total_tokens as number) || 0,
        cached_tokens: (usageData.cached_tokens as number) || 0,
      },
    };

    if (toolCalls) {
      response.tool_calls = toolCalls;
    }

    return response;
  }

  private _sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms * 1000));
  }
}

const RESOLVE_SCOPE = "credentials:resolve";
let resolveDeprecationWarned = false;

/** Warn once per process that resolveCredential exports plaintext. */
function warnResolveCredentialDeprecated(): void {
  if (resolveDeprecationWarned) return;
  resolveDeprecationWarned = true;
  const message =
    "ControlPlaneGateway.resolveCredential() is deprecated: it exports credential plaintext, " +
    "which the control plane now allows only for keys holding credentials:resolve and " +
    "credentials an org owner marked exportable. Let the gateway use credentials server-side instead.";
  const proc = (globalThis as { process?: { emitWarning?: (msg: string, opts: object) => void } }).process;
  if (proc && typeof proc.emitWarning === "function") {
    proc.emitWarning(message, { type: "DeprecationWarning", code: "IDENTARK_RESOLVE_CREDENTIAL" });
  } else {
    console.warn(`DeprecationWarning: ${message}`);
  }
}

/** @internal Reset the warn-once latch (tests only). */
export function _resetResolveCredentialDeprecation(): void {
  resolveDeprecationWarned = false;
}

/** Map a 403 from /credentials/resolve to a typed, actionable error. */
function credentialExportError(error: ControlPlaneError, path: string): CredentialExportError {
  const requiredScope = error.required_scope;
  if (error.error_code === "credential_not_exportable") {
    return new CredentialNotExportableError(
      `Credential '${path}' is not exportable. The gateway can use it server-side, but its ` +
        "plaintext cannot be read back. An org owner can mark it exportable for local development.",
      error.error_code,
      path,
    );
  }
  if (error.error_code === "agent_key_cannot_export") {
    return new CredentialResolveScopeError(
      "This API key is bound to an agent and can never export credentials. Use a separate, " +
        `unbound developer key holding ${RESOLVE_SCOPE}, or sign in with \`identark auth login\`.`,
      error.error_code,
      path,
      requiredScope ?? RESOLVE_SCOPE,
    );
  }
  if (error.error_code === "insufficient_scope" && (requiredScope === null || requiredScope === RESOLVE_SCOPE)) {
    return new CredentialResolveScopeError(
      `This API key lacks the ${RESOLVE_SCOPE} scope. It is never implied by org:admin or a ` +
        "preset; grant it explicitly to a developer key (agent keys cannot hold it).",
      error.error_code,
      path,
      RESOLVE_SCOPE,
    );
  }
  return new CredentialExportError(error.message, error.error_code, path, requiredScope);
}
