import type {
  Modality,
  PathsModelsGetParametersQueryInclude,
  Provider,
  SchemaChatCompletionMessageToolCall,
  SchemaCompletionUsage,
  SchemaCreateChatCompletionRequest,
  SchemaCreateChatCompletionResponse,
  SchemaCreateChatCompletionStreamResponse,
  SchemaCreateDecisionRequest,
  SchemaCreateImageRequest,
  RequestBodyCreateImageEditRequest,
  SchemaCreateMessagesRequest,
  SchemaCreateMusicRequest,
  SchemaCreateSFXRequest,
  SchemaCreateSpeechRequest,
  RequestBodyCreateTranscriptionRequest,
  SchemaCreateTranscriptionResponseVerboseJson,
  SchemaDecision,
  SchemaError,
  SchemaImagesResponse,
  SchemaMessagesResponse,
  SchemaMessagesStreamEvent,
  SchemaMessagesToolUseBlock,
  SchemaMessagesUsage,
  SchemaListModelsResponse,
  SchemaMcpjsonrpcRequest,
  SchemaMcpjsonrpcResponse,
  SchemaOAuthProtectedResourceMetadata,
  SchemaToolCallExtraContent,
} from './types/generated';
import {
  ChatCompletionToolType,
  MCPJSONRPCRequestMethod,
} from './types/generated';

/**
 * Modality filters for listModels, sent as comma-separated query params.
 */
export interface ListModelsOptions {
  inputModalities?: Modality[];
  outputModalities?: Modality[];
}

/** The only MCP protocol version the gateway's `/mcp` endpoint speaks. */
export const MCP_PROTOCOL_VERSION = '2026-07-28';

/**
 * Kept in sync with `package.json` by the `version` npm script that
 * `npm version` (and so semantic-release) runs; a test pins the two together.
 */
const SDK_VERSION = '0.33.0';

const MCP_CLIENT_INFO = {
  name: '@inference-gateway/sdk',
  version: SDK_VERSION,
};

/** Statuses on which `/mcp` still answers with a JSON-RPC error envelope. */
const MCP_JSONRPC_ERROR_STATUSES = new Set([400, 404]);

export interface ChatCompletionStreamCallbacks {
  onOpen?: () => void;
  onChunk?: (chunk: SchemaCreateChatCompletionStreamResponse) => void;
  onReasoning?: (reasoningContent: string) => void;
  onContent?: (content: string) => void;
  onTool?: (toolCall: SchemaChatCompletionMessageToolCall) => void;
  onUsageMetrics?: (usage: SchemaCompletionUsage) => void;
  onFinish?: (
    response: SchemaCreateChatCompletionStreamResponse | null
  ) => void;
  onError?: (error: SchemaError) => void;
  onMCPTool?: (toolCall: SchemaChatCompletionMessageToolCall) => void;
}

export interface MessagesStreamCallbacks {
  onOpen?: () => void;
  onEvent?: (event: SchemaMessagesStreamEvent) => void;
  onContent?: (text: string) => void;
  onThinking?: (thinking: string) => void;
  onTool?: (toolUse: SchemaMessagesToolUseBlock) => void;
  onUsageMetrics?: (usage: SchemaMessagesUsage) => void;
  onFinish?: (message: SchemaMessagesResponse | null) => void;
  onError?: (error: SchemaError) => void;
}

/**
 * Scrapes an `"error"` or `"message"` string out of a payload that is not valid JSON.
 */
function extractErrorMessage(data: string): string | undefined {
  return (
    data.match(/"error":\s*"([^"]+)"/)?.[1] ??
    data.match(/"message":\s*"([^"]+)"/)?.[1]
  );
}

/**
 * Reads an SSE stream line by line and invokes onData for each `data:` payload.
 */
async function readSSEStream(
  body: ReadableStream<Uint8Array>,
  onData: (data: string) => void | Promise<void>,
  abortSignal?: AbortSignal
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      if (abortSignal?.aborted) {
        throw new Error('Stream processing was aborted');
      }

      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          await onData(line.slice(5).trim());
        }
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader might already be closed, ignore
    }
  }
}

/**
 * Handles streaming response processing with enhanced support for MCP and tool calls
 */
class StreamProcessor {
  private callbacks: ChatCompletionStreamCallbacks;
  private clientProvidedTools: Set<string>;
  private incompleteToolCalls = new Map<
    number,
    {
      id: string;
      type: ChatCompletionToolType;
      function: {
        name: string;
        arguments: string;
      };
      extra_content?: SchemaToolCallExtraContent;
    }
  >();

  constructor(
    callbacks: ChatCompletionStreamCallbacks,
    clientProvidedTools: Set<string>
  ) {
    this.callbacks = callbacks;
    this.clientProvidedTools = clientProvidedTools;
  }

  async processStream(
    body: ReadableStream<Uint8Array>,
    abortSignal?: AbortSignal
  ): Promise<void> {
    try {
      await readSSEStream(
        body,
        (data) => this.processSSEData(data),
        abortSignal
      );
    } catch (error) {
      if (abortSignal?.aborted || (error as Error).name === 'AbortError') {
        console.log('Stream processing was cancelled');
        return;
      }

      const apiError: SchemaError = {
        error: (error as Error).message || 'Unknown error',
      };
      this.callbacks.onError?.(apiError);
      throw error;
    }
  }

  private async processSSEData(data: string): Promise<void> {
    if (data === '[DONE]') {
      this.finalizeIncompleteToolCalls();
      this.callbacks.onFinish?.(null);
      return;
    }

    const chunk = this.parseChunk(data);
    if (!chunk) return;

    if ('error' in chunk && chunk.error) {
      this.reportEmbeddedError(chunk.error);
      return;
    }

    const validChunk = chunk as SchemaCreateChatCompletionStreamResponse;
    this.callbacks.onChunk?.(validChunk);

    if (validChunk.usage && this.callbacks.onUsageMetrics) {
      this.callbacks.onUsageMetrics(validChunk.usage);
    }

    const choice = validChunk.choices?.[0];
    if (!choice) return;

    this.handleReasoningContent(choice);

    const content = choice.delta?.content;
    if (content) {
      this.callbacks.onContent?.(content);
    }

    this.handleToolCalls(choice);

    this.handleFinishReason(choice);
  }

  /**
   * Parses an SSE payload, reporting invalid JSON to onError and returning null.
   * Only parsing sits in the try so consumer callback errors are not mislabeled.
   */
  private parseChunk(data: string): StreamChunkWithError | null {
    try {
      return JSON.parse(data);
    } catch (parseError) {
      this.callbacks.onError?.({
        error:
          extractErrorMessage(data) ??
          `Failed to parse SSE data: ${(parseError as Error).message}`,
      });
      return null;
    }
  }

  /**
   * Reports an error the gateway embedded in the stream when a provider fails mid-stream.
   */
  private reportEmbeddedError(error: unknown): void {
    this.callbacks.onError?.({
      error: typeof error === 'string' ? error : JSON.stringify(error),
    });
  }

  private handleReasoningContent(choice: {
    delta?: { reasoning_content?: string; reasoning?: string };
  }): void {
    const reasoningContent = choice.delta?.reasoning_content;
    if (reasoningContent !== undefined) {
      this.callbacks.onReasoning?.(reasoningContent);
    }

    const reasoning = choice.delta?.reasoning;
    if (reasoning !== undefined) {
      this.callbacks.onReasoning?.(reasoning);
    }
  }

  private handleToolCalls(choice: {
    delta?: {
      tool_calls?: Array<{
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
        extra_content?: SchemaToolCallExtraContent;
      }>;
    };
  }): void {
    const toolCalls = choice.delta?.tool_calls;
    if (!toolCalls || toolCalls.length === 0) return;

    for (const toolCallChunk of toolCalls) {
      const index = toolCallChunk.index;

      if (!this.incompleteToolCalls.has(index)) {
        this.incompleteToolCalls.set(index, {
          id: toolCallChunk.id || '',
          type: ChatCompletionToolType.function,
          function: {
            name: toolCallChunk.function?.name || '',
            arguments: toolCallChunk.function?.arguments || '',
          },
          extra_content: toolCallChunk.extra_content,
        });
      } else {
        const existingToolCall = this.incompleteToolCalls.get(index)!;

        if (toolCallChunk.id) {
          existingToolCall.id = toolCallChunk.id;
        }

        if (toolCallChunk.function?.name) {
          existingToolCall.function.name = toolCallChunk.function.name;
        }

        if (toolCallChunk.function?.arguments) {
          existingToolCall.function.arguments +=
            toolCallChunk.function.arguments;
        }

        if (toolCallChunk.extra_content) {
          existingToolCall.extra_content = toolCallChunk.extra_content;
        }
      }
    }
  }

  private handleFinishReason(choice: { finish_reason?: string | null }): void {
    const finishReason = choice.finish_reason;
    if (finishReason === 'tool_calls' && this.incompleteToolCalls.size > 0) {
      this.finalizeIncompleteToolCalls();
    }
  }

  private finalizeIncompleteToolCalls(): void {
    this.incompleteToolCalls.forEach((toolCall) => {
      if (!toolCall.id || !toolCall.function.name) {
        globalThis.console.warn('Incomplete tool call detected:', toolCall);
        return;
      }

      const completedToolCall: SchemaChatCompletionMessageToolCall = {
        id: toolCall.id,
        type: toolCall.type,
        function: {
          name: toolCall.function.name,
          arguments: toolCall.function.arguments,
        },
        ...(toolCall.extra_content && {
          extra_content: toolCall.extra_content,
        }),
      };

      if (this.isMCPTool(toolCall.function.name)) {
        try {
          if (toolCall.function.arguments) {
            JSON.parse(toolCall.function.arguments);
          }
          this.callbacks.onMCPTool?.(completedToolCall);
        } catch (argError) {
          const isIncompleteJSON =
            toolCall.function.arguments &&
            !toolCall.function.arguments.trim().endsWith('}');

          if (isIncompleteJSON) {
            globalThis.console.warn(
              `Incomplete MCP tool arguments for ${toolCall.function.name} (stream was likely interrupted):`,
              toolCall.function.arguments
            );
          } else {
            globalThis.console.warn(
              `Invalid MCP tool arguments for ${toolCall.function.name}:`,
              argError
            );
          }
        }
      } else {
        this.callbacks.onTool?.(completedToolCall);
      }
    });
    this.incompleteToolCalls.clear();
  }

  private isMCPTool(toolName: string): boolean {
    if (!toolName || typeof toolName !== 'string') {
      return false;
    }

    return !this.clientProvidedTools.has(toolName);
  }
}

/**
 * Handles streaming for the Anthropic-compatible Messages API.
 * Reassembles streamed tool inputs from `input_json_delta` events.
 */
class MessagesStreamProcessor {
  private callbacks: MessagesStreamCallbacks;
  private message: SchemaMessagesResponse | null = null;
  private pendingToolUse: {
    block: SchemaMessagesToolUseBlock;
    json: string;
  } | null = null;

  constructor(callbacks: MessagesStreamCallbacks) {
    this.callbacks = callbacks;
  }

  async processStream(
    body: ReadableStream<Uint8Array>,
    abortSignal?: AbortSignal
  ): Promise<void> {
    try {
      await readSSEStream(
        body,
        (data) => this.processSSEData(data),
        abortSignal
      );
    } catch (error) {
      if (abortSignal?.aborted || (error as Error).name === 'AbortError') {
        console.log('Stream processing was cancelled');
        return;
      }

      const apiError: SchemaError = {
        error: (error as Error).message || 'Unknown error',
      };
      this.callbacks.onError?.(apiError);
      throw error;
    }
  }

  private processSSEData(data: string): void {
    if (data === '[DONE]') {
      this.callbacks.onFinish?.(this.message);
      return;
    }

    let event: SchemaMessagesStreamEvent;
    try {
      event = JSON.parse(data);
    } catch (parseError) {
      this.callbacks.onError?.({
        error: `Failed to parse SSE data: ${(parseError as Error).message}`,
      });
      return;
    }

    this.callbacks.onEvent?.(event);

    switch (event.type) {
      case 'message_start':
        this.message = event.message ?? null;
        break;
      case 'content_block_start':
        if (event.content_block?.type === 'tool_use') {
          this.pendingToolUse = { block: event.content_block, json: '' };
        }
        break;
      case 'content_block_delta':
        if (event.delta?.text) {
          this.callbacks.onContent?.(event.delta.text);
        }
        if (event.delta?.thinking) {
          this.callbacks.onThinking?.(event.delta.thinking);
        }
        if (event.delta?.partial_json && this.pendingToolUse) {
          this.pendingToolUse.json += event.delta.partial_json;
        }
        break;
      case 'content_block_stop':
        this.finalizePendingToolUse();
        break;
      case 'message_delta':
        if (event.usage) {
          this.callbacks.onUsageMetrics?.(event.usage);
        }
        break;
      case 'message_stop':
        this.callbacks.onFinish?.(this.message);
        break;
      case 'error':
        this.callbacks.onError?.({
          error: event.error?.error?.message || 'Unknown stream error',
        });
        break;
    }
  }

  private finalizePendingToolUse(): void {
    if (!this.pendingToolUse) return;

    const { block, json } = this.pendingToolUse;
    this.pendingToolUse = null;

    try {
      const input = json ? JSON.parse(json) : block.input;
      this.callbacks.onTool?.({ ...block, input });
    } catch {
      globalThis.console.warn(
        `Invalid tool input JSON for ${block.name} (stream was likely interrupted):`,
        json
      );
    }
  }
}

/**
 * Request for `createImageEdit`. Matches the generated multipart schema,
 * with binary fields typed as Blob for upload.
 */
export type CreateImageEditParams = Omit<
  RequestBodyCreateImageEditRequest['content']['multipart/form-data'],
  'image' | 'mask'
> & { image: Blob; mask?: Blob };

/**
 * Request for `createTranscription`. Matches the generated multipart schema,
 * with the audio typed as Blob for upload.
 */
export type CreateTranscriptionParams = Omit<
  RequestBodyCreateTranscriptionRequest['content']['multipart/form-data'],
  'file'
> & { file: Blob };

function toFormData(request: Record<string, unknown>): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(request)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      form.append(key, item instanceof Blob ? item : String(item));
    }
  }
  return form;
}

export interface ClientOptions {
  baseURL?: string;
  apiKey?: string;
  defaultHeaders?: Record<string, string>;
  defaultQuery?: Record<string, string>;
  timeout?: number;
  fetch?: typeof globalThis.fetch;
}

export class InferenceGatewayClient {
  private baseURL: string;
  private apiKey?: string;
  private defaultHeaders: Record<string, string>;
  private defaultQuery: Record<string, string>;
  private timeout: number;
  private fetchFn: typeof globalThis.fetch;

  constructor(options: ClientOptions = {}) {
    this.baseURL = options.baseURL || 'http://localhost:8080/v1';
    this.apiKey = options.apiKey;
    this.defaultHeaders = options.defaultHeaders || {};
    this.defaultQuery = options.defaultQuery || {};
    this.timeout = options.timeout || 60000; // Increased default timeout to 60 seconds
    this.fetchFn = options.fetch || globalThis.fetch;
  }

  /**
   * Creates a new instance of the client with the given options merged with the existing options.
   */
  withOptions(options: ClientOptions): InferenceGatewayClient {
    return new InferenceGatewayClient({
      baseURL: options.baseURL || this.baseURL,
      apiKey: options.apiKey || this.apiKey,
      defaultHeaders: { ...this.defaultHeaders, ...options.defaultHeaders },
      defaultQuery: { ...this.defaultQuery, ...options.defaultQuery },
      timeout: options.timeout || this.timeout,
      fetch: options.fetch || this.fetchFn,
    });
  }

  /**
   * Makes a request to the API.
   */
  private async request<T>(
    path: string,
    options: RequestInit = {},
    query: Record<string, string> = {},
    binary = false
  ): Promise<T> {
    const response = await this.fetchWithTimeout(path, options, query);

    if (!response.ok) {
      await this.throwHttpError(response);
    }

    if (binary) {
      return (await response.blob()) as T;
    }
    return response.json();
  }

  /**
   * Fetches `baseURL + path` with the client's headers, query and timeout.
   */
  private async fetchWithTimeout(
    path: string,
    options: RequestInit = {},
    query: Record<string, string> = {},
    baseURL: string = this.baseURL
  ): Promise<Response> {
    const headers = new Headers({
      ...(options.body instanceof FormData
        ? {}
        : { 'Content-Type': 'application/json' }),
      ...this.defaultHeaders,
      ...(options.headers as Record<string, string>),
    });

    if (this.apiKey) {
      headers.set('Authorization', `Bearer ${this.apiKey}`);
    }

    // Combine default query parameters with provided ones
    const queryParams = new URLSearchParams({
      ...this.defaultQuery,
      ...query,
    });

    const queryString = queryParams.toString();
    const url = `${baseURL}${path}${queryString ? `?${queryString}` : ''}`;

    const controller = new AbortController();
    const timeoutId = globalThis.setTimeout(
      () => controller.abort(),
      this.timeout
    );

    try {
      return await this.fetchFn(url, {
        ...options,
        headers,
        signal: controller.signal,
      });
    } finally {
      globalThis.clearTimeout(timeoutId);
    }
  }

  /**
   * Turns an error response into a thrown Error carrying the API's message.
   */
  private async throwHttpError(response: Response): Promise<never> {
    const error: { error?: string | { message?: string } } =
      await response.json();
    const message =
      typeof error.error === 'string' ? error.error : error.error?.message;
    throw new Error(message || `HTTP error! status: ${response.status}`);
  }

  /**
   * Lists the currently available models. A model matches a modality filter
   * when its modalities contain every requested value.
   */
  async listModels(
    provider?: Provider,
    include?: PathsModelsGetParametersQueryInclude[],
    options?: ListModelsOptions
  ): Promise<SchemaListModelsResponse> {
    const query: Record<string, string> = {};
    if (provider) {
      query.provider = provider;
    }
    if (include?.length) {
      query.include = include.join(',');
    }
    if (options?.inputModalities?.length) {
      query.input_modalities = options.inputModalities.join(',');
    }
    if (options?.outputModalities?.length) {
      query.output_modalities = options.outputModalities.join(',');
    }
    return this.request<SchemaListModelsResponse>(
      '/models',
      { method: 'GET' },
      query
    );
  }

  /**
   * Calls the gateway's own MCP server: a JSON-RPC 2.0 endpoint that
   * aggregates every configured MCP server. It lives at the root `/mcp`, not
   * under `/v1`, so the `/v1` suffix is stripped from the baseURL.
   * Only accessible when MCP_EXPOSE is enabled.
   *
   * The `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers the
   * endpoint requires are derived from the request, and the `params._meta`
   * entries it requires are defaulted for whatever the caller left out.
   *
   * JSON-RPC errors come back as an `error` envelope whatever the HTTP status;
   * only non-JSON-RPC failures (401, 403, 500) throw. Notifications (a request
   * without `id`) are not supported - this protocol version defines none.
   */
  async mcpJsonRpc(
    request: SchemaMcpjsonrpcRequest
  ): Promise<SchemaMcpjsonrpcResponse> {
    const meta = (request.params?._meta ?? {}) as Record<string, unknown>;
    const params = {
      ...request.params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': MCP_PROTOCOL_VERSION,
        'io.modelcontextprotocol/clientInfo': MCP_CLIENT_INFO,
        'io.modelcontextprotocol/clientCapabilities': {},
        ...meta,
      },
    };

    const headers: Record<string, string> = {
      'MCP-Protocol-Version': String(
        params._meta['io.modelcontextprotocol/protocolVersion']
      ),
      'Mcp-Method': request.method,
    };
    if (
      request.method === MCPJSONRPCRequestMethod.tools_call &&
      typeof request.params?.name === 'string'
    ) {
      headers['Mcp-Name'] = request.params.name;
    }

    const response = await this.fetchWithTimeout(
      '/mcp',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...request, params }),
      },
      {},
      this.rootURL
    );

    if (!response.ok && !MCP_JSONRPC_ERROR_STATUSES.has(response.status)) {
      await this.throwHttpError(response);
    }

    return response.json();
  }

  /**
   * Fetches the OAuth 2.0 Protected Resource Metadata (RFC 9728) advertised
   * for the MCP endpoint, which points at the authorization servers that mint
   * tokens for it. Served without a token; returns 404 unless auth is enabled
   * and the MCP endpoint is exposed.
   */
  async getMCPProtectedResourceMetadata(): Promise<SchemaOAuthProtectedResourceMetadata> {
    const response = await this.fetchWithTimeout(
      '/.well-known/oauth-protected-resource/mcp',
      { method: 'GET' },
      {},
      this.rootURL
    );

    if (!response.ok) {
      await this.throwHttpError(response);
    }

    return response.json();
  }

  /**
   * The gateway root, for the endpoints that live outside the `/v1` prefix.
   */
  private get rootURL(): string {
    return this.baseURL.replace('/v1', '');
  }

  /**
   * Creates a chat completion.
   */
  async createChatCompletion(
    request: Omit<SchemaCreateChatCompletionRequest, 'stream'>,
    provider?: Provider
  ): Promise<SchemaCreateChatCompletionResponse> {
    const query: Record<string, string> = {};
    if (provider) {
      query.provider = provider;
    }
    return this.request<SchemaCreateChatCompletionResponse>(
      '/chat/completions',
      {
        method: 'POST',
        body: JSON.stringify({ ...request, stream: false }),
      },
      query
    );
  }

  /**
   * Creates a streaming chat completion.
   * This method always sets stream=true internally, so there's no need to specify it in the request.
   *
   * @param request - Chat completion request (must include at least model and messages)
   * @param callbacks - Callbacks for handling streaming events
   * @param provider - Optional provider to use for this request
   * @param abortSignal - Optional AbortSignal to cancel the request
   */
  async streamChatCompletion(
    request: Omit<
      SchemaCreateChatCompletionRequest,
      'stream' | 'stream_options'
    >,
    callbacks: ChatCompletionStreamCallbacks,
    provider?: Provider,
    abortSignal?: AbortSignal
  ): Promise<void> {
    try {
      const response = await this.initiateStreamingRequest(
        '/chat/completions',
        {
          ...request,
          stream: true,
          stream_options: {
            include_usage: true,
          },
        },
        provider,
        abortSignal
      );

      if (!response.body) {
        const error: SchemaError = {
          error: 'Response body is not readable',
        };
        callbacks.onError?.(error);
        throw new Error('Response body is not readable');
      }

      callbacks.onOpen?.();

      // Extract tool names from client-provided tools
      const clientProvidedTools = new Set<string>();
      if (request.tools) {
        for (const tool of request.tools) {
          if (tool.type === 'function' && tool.function?.name) {
            clientProvidedTools.add(tool.function.name);
          }
        }
      }

      const streamProcessor = new StreamProcessor(
        callbacks,
        clientProvidedTools
      );
      await streamProcessor.processStream(response.body, abortSignal);
    } catch (error) {
      const apiError: SchemaError = {
        error: (error as Error).message || 'Unknown error occurred',
      };
      callbacks.onError?.(apiError);
      throw error;
    }
  }

  /**
   * Creates a message via the Anthropic-compatible Messages API.
   * Not every provider implements the Messages API; unsupported providers
   * return an error suggesting `/chat/completions` instead.
   */
  async createMessage(
    request: Omit<SchemaCreateMessagesRequest, 'stream'>,
    provider?: Provider
  ): Promise<SchemaMessagesResponse> {
    const query: Record<string, string> = {};
    if (provider) {
      query.provider = provider;
    }
    return this.request<SchemaMessagesResponse>(
      '/messages',
      {
        method: 'POST',
        body: JSON.stringify({ ...request, stream: false }),
      },
      query
    );
  }

  /**
   * Creates a streaming message via the Anthropic-compatible Messages API.
   * This method always sets stream=true internally, so there's no need to
   * specify it in the request.
   *
   * @param request - Messages request (must include model, max_tokens and messages)
   * @param callbacks - Callbacks for handling streaming events
   * @param provider - Optional provider to use for this request
   * @param abortSignal - Optional AbortSignal to cancel the request
   */
  async streamMessage(
    request: Omit<SchemaCreateMessagesRequest, 'stream'>,
    callbacks: MessagesStreamCallbacks,
    provider?: Provider,
    abortSignal?: AbortSignal
  ): Promise<void> {
    try {
      const response = await this.initiateStreamingRequest(
        '/messages',
        { ...request, stream: true },
        provider,
        abortSignal
      );

      if (!response.body) {
        const error: SchemaError = {
          error: 'Response body is not readable',
        };
        callbacks.onError?.(error);
        throw new Error('Response body is not readable');
      }

      callbacks.onOpen?.();

      const streamProcessor = new MessagesStreamProcessor(callbacks);
      await streamProcessor.processStream(response.body, abortSignal);
    } catch (error) {
      const apiError: SchemaError = {
        error: (error as Error).message || 'Unknown error occurred',
      };
      callbacks.onError?.(apiError);
      throw error;
    }
  }

  /**
   * Creates an image via the OpenAI-compatible Images API.
   * Not every provider supports image generation; unsupported providers
   * return an error.
   */
  async createImage(
    request: SchemaCreateImageRequest,
    provider?: Provider
  ): Promise<SchemaImagesResponse> {
    const query: Record<string, string> = {};
    if (provider) {
      query.provider = provider;
    }
    return this.request<SchemaImagesResponse>(
      '/images/generations',
      {
        method: 'POST',
        body: JSON.stringify(request),
      },
      query
    );
  }

  /**
   * Creates a decision via the OpenAI Decisions API relay.
   * Only OpenAI supports it; other providers reject with the gateway error.
   */
  async createDecision(
    request: SchemaCreateDecisionRequest,
    provider?: Provider
  ): Promise<SchemaDecision> {
    const query: Record<string, string> = {};
    if (provider) {
      query.provider = provider;
    }
    return this.request<SchemaDecision>(
      '/decisions',
      {
        method: 'POST',
        body: JSON.stringify(request),
      },
      query
    );
  }

  /**
   * Generates speech audio from text via the OpenAI-compatible Audio API.
   * Not every provider supports it; unsupported ones return an error.
   */
  async createSpeech(
    request: SchemaCreateSpeechRequest,
    provider?: Provider
  ): Promise<Blob> {
    const query: Record<string, string> = {};
    if (provider) {
      query.provider = provider;
    }
    return this.request<Blob>(
      '/audio/speech',
      {
        method: 'POST',
        body: JSON.stringify(request),
      },
      query,
      true
    );
  }

  /**
   * Generates a sound effect or ambience clip from a text prompt, or scores
   * a video when `request.video` is set to an https URL or a base64 data URI.
   * `prompt` is required unless `video` is given. Not every provider supports
   * it, and unsupported providers or fields return an error.
   */
  async createSFX(
    request: SchemaCreateSFXRequest,
    provider?: Provider
  ): Promise<Blob> {
    const query: Record<string, string> = {};
    if (provider) {
      query.provider = provider;
    }
    return this.request<Blob>(
      '/audio/sfx',
      {
        method: 'POST',
        body: JSON.stringify(request),
      },
      query,
      true
    );
  }

  /**
   * Composes a music clip from a text prompt.
   * Not every provider supports it; unsupported ones return an error.
   */
  async createMusic(
    request: SchemaCreateMusicRequest,
    provider?: Provider
  ): Promise<Blob> {
    const query: Record<string, string> = {};
    if (provider) {
      query.provider = provider;
    }
    return this.request<Blob>(
      '/audio/music',
      {
        method: 'POST',
        body: JSON.stringify(request),
      },
      query,
      true
    );
  }

  /**
   * Creates an edited or extended image via the OpenAI-compatible Images API.
   * Sent as `multipart/form-data`. Not every provider supports it.
   */
  async createImageEdit(
    request: CreateImageEditParams,
    provider?: Provider
  ): Promise<SchemaImagesResponse> {
    return this.requestImageForm('/images/edits', request, provider);
  }

  private requestImageForm(
    path: string,
    request: Record<string, unknown>,
    provider?: Provider
  ): Promise<SchemaImagesResponse> {
    const query: Record<string, string> = {};
    if (provider) {
      query.provider = provider;
    }
    return this.request<SchemaImagesResponse>(
      path,
      { method: 'POST', body: toFormData(request) },
      query
    );
  }

  /**
   * Transcribes audio via the OpenAI-compatible Audio API, sent as
   * `multipart/form-data`. Resolves to the transcription object for `json`
   * and `verbose_json`, and to the plain text for `text`, `srt` and `vtt`.
   */
  async createTranscription(
    request: CreateTranscriptionParams,
    provider?: Provider
  ): Promise<SchemaCreateTranscriptionResponseVerboseJson | string> {
    const query: Record<string, string> = {};
    if (provider) {
      query.provider = provider;
    }
    const response = await this.fetchWithTimeout(
      '/audio/transcriptions',
      { method: 'POST', body: toFormData(request) },
      query
    );
    if (!response.ok) {
      await this.throwHttpError(response);
    }
    if (response.headers.get('Content-Type')?.includes('application/json')) {
      return response.json();
    }
    return response.text();
  }

  /**
   * Initiates a streaming request to an SSE endpoint
   */
  private async initiateStreamingRequest(
    path: string,
    body: Record<string, unknown>,
    provider?: Provider,
    abortSignal?: AbortSignal
  ): Promise<Response> {
    const query: Record<string, string> = {};
    if (provider) {
      query.provider = provider;
    }

    const queryParams = new URLSearchParams({
      ...this.defaultQuery,
      ...query,
    });

    const queryString = queryParams.toString();
    const url = `${this.baseURL}${path}${queryString ? `?${queryString}` : ''}`;

    const headers = new Headers({
      'Content-Type': 'application/json',
      ...this.defaultHeaders,
    });

    if (this.apiKey) {
      headers.set('Authorization', `Bearer ${this.apiKey}`);
    }

    const controller = new AbortController();

    const combinedSignal = abortSignal
      ? AbortSignal.any([abortSignal, controller.signal])
      : controller.signal;

    const timeoutId = globalThis.setTimeout(
      () => controller.abort(),
      this.timeout
    );

    try {
      const response = await this.fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: combinedSignal,
      });

      if (!response.ok) {
        let errorMessage = `HTTP error! status: ${response.status}`;
        try {
          const error: { error?: string | { message?: string } } =
            await response.json();
          const message =
            typeof error.error === 'string'
              ? error.error
              : error.error?.message;
          errorMessage = message || errorMessage;
        } catch {
          // Failed to parse error response as JSON, use status message
        }
        throw new Error(errorMessage);
      }

      return response;
    } finally {
      globalThis.clearTimeout(timeoutId);
    }
  }

  /**
   * Proxy a request to a specific provider.
   */
  async proxy<T = unknown>(
    provider: Provider,
    path: string,
    options: RequestInit = {}
  ): Promise<T> {
    return this.request<T>(`/proxy/${provider}/${path}`, options);
  }

  /**
   * Health check endpoint.
   */
  async healthCheck(): Promise<boolean> {
    try {
      const response = await this.fetchFn(`${this.rootURL}/health`);
      return response.ok;
    } catch {
      return false;
    }
  }
}

// Add type definition for stream chunks that may contain errors
type StreamChunkWithError = SchemaCreateChatCompletionStreamResponse & {
  error?: string | object;
};
