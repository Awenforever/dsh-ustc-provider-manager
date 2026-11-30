// OpenAI-compatible edge for the pool provider.
//
// `dsh-llm-pi-ai` owns one route per provider id. To make `ustc-lb` a normal provider that
// shows up in Settings - Models, pi-ai must own the route: it speaks OpenAI to this endpoint,
// and this endpoint decides which key serves the request. That is also why request-level
// parameters (max_tokens, reasoning effort, tools, streaming) must pass through untouched:
// they belong to the caller, not to a key.

/** Map an OpenAI chat-completions body onto the pool's request options. */
export function requestFromBody(body) {
  if (body === null || typeof body !== 'object') return { ok: false, reason: 'body-required' }
  const messages = Array.isArray(body.messages) ? body.messages : null
  if (messages === null || messages.length === 0) return { ok: false, reason: 'messages-required' }
  if (typeof body.model !== 'string' || body.model === '') return { ok: false, reason: 'model-required' }
  return {
    ok: true,
    options: {
      model: body.model,
      // The caller's body, forwarded verbatim by the edge path. Rebuilding it from the fields
      // below drops everything the pool does not model (max_completion_tokens, store,
      // stream_options, response_format, ...) and once mangled tool names. The pool's job is
      // choosing a key, not re-authoring the request.
      rawBody: body,
      messages,
      maxTokens: Number.isFinite(body.max_tokens) ? body.max_tokens : (Number.isFinite(body.max_output_tokens) ? body.max_output_tokens : undefined),
      // Passed through verbatim: the pool must not reinterpret what the caller asked for.
      tools: body.tools,
      toolChoice: body.tool_choice,
      temperature: body.temperature,
      topP: body.top_p,
      reasoningEffort: body.reasoning_effort,
      reasoning: body.reasoning,
      sessionId: typeof body.user === 'string' && body.user !== '' ? body.user : undefined,
    },
  }
}

/** One OpenAI chunk for a text fragment. */
export function textChunk(id, model, text, index = 0) {
  return {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index, delta: { content: text }, finish_reason: null }],
  }
}

/** Final chunk: carries the stop reason and closes the stream. */
export function finalChunk(id, model, finishReason, usage, index = 0) {
  const chunk = {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index, delta: {}, finish_reason: finishReason || 'stop' }],
  }
  if (usage !== undefined) chunk.usage = usage
  return chunk
}

/** Translate one internal stream chunk into zero or more OpenAI chunks. */
export function chunksFromInternal(internal, id, model) {
  if (internal === null || typeof internal !== 'object') return []
  if (internal.type === 'text-delta' && typeof internal.text === 'string' && internal.text !== '') {
    return [textChunk(id, model, internal.text)]
  }
  if (internal.type === 'tool-call' && internal.toolCall !== undefined) {
    return [{
      id,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta: { tool_calls: [internal.toolCall] }, finish_reason: null }],
    }]
  }
  return []
}

/** SSE frame, exactly as OpenAI writes them. */
export function sseFrame(payload) {
  return 'data: ' + JSON.stringify(payload) + '\n\n'
}

export const SSE_DONE = 'data: [DONE]\n\n'
