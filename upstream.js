/**
 * OpenAI-compatible streaming transport for one USTC request.
 *
 * The adapter owns no SDK: it posts the same chat-completions body the pi-ai
 * adapter would, then translates SSE frames into DSH StreamChunk values.
 */

import { VERSION } from './version.js'

const DEFAULT_BASE_URL = 'https://api.llm.ustc.edu.cn'
const DEFAULT_IDLE_TIMEOUT_MS = 300_000

/** Errors the caller must treat as "rest this key and try another". */
export class UpstreamError extends Error {
  constructor(message, { status = 0, code = 'TRANSPORT', failure = null } = {}) {
    super(message)
    this.name = 'UpstreamError'
    this.status = status
    this.code = code
    // DSH's normalizeLlmFailure trusts own data properties when code and
    // failure.code agree; carrying both keeps the provider-neutral code.
    this.failure = failure ?? { message, code, ...(status >= 100 && status <= 599 ? { status } : {}) }
  }
}

function endpoints(baseURL) {
  const base = String(baseURL || DEFAULT_BASE_URL).replace(/\/+$/, '').replace(/\/v1$/, '')
  return { chat: base + '/v1/chat/completions' }
}

/** Map the provider's message history onto the wire body. */
export function buildBody(options) {
  const messages = []
  if (typeof options.system === 'string' && options.system.trim() !== '') {
    messages.push({ role: 'system', content: options.system })
  }
  for (const message of options.messages || []) {
    const blocks = Array.isArray(message.content) ? message.content : null
    const textOf = (value) => (typeof value === 'string'
      ? value
      : Array.isArray(value)
        ? value.filter((part) => part && part.type === 'text').map((part) => part.text).join('')
        : '')
    if (message.role === 'assistant' && blocks !== null) {
      const text = textOf(blocks)
      const calls = blocks.filter((block) => block && block.type === 'tool-call')
      // Assistant tool calls must be echoed back, or the gateway rejects the next
      // turn (tool message without tool_calls) and the agent loop loses the call.
      const entry = { role: 'assistant', content: text }
      if (calls.length > 0) {
        entry.tool_calls = calls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}) },
        }))
      }
      messages.push(entry)
      continue
    }
    if (message.role === 'tool') {
      const entry = { role: 'tool', content: textOf(message.content) }
      if (typeof message.toolCallId === 'string') entry.tool_call_id = message.toolCallId
      messages.push(entry)
      continue
    }
    messages.push({ role: message.role === 'developer' ? 'system' : message.role, content: textOf(message.content) })
  }

  const body = {
    model: options.model,
    messages,
    stream: true,
    // Without this the gateway never reports token usage, so the runtime and our own
    // accounting see no usage at all.
    stream_options: { include_usage: true },
  }
  // An invalid max_tokens is rejected by the gateway and cannot fail over to another
  // key, so only a sane positive integer is forwarded.
  if (Number.isSafeInteger(options.maxTokens) && options.maxTokens > 0) {
    body.max_tokens = Math.min(options.maxTokens, 1_048_576)
  }
  if (typeof options.temperature === 'number') body.temperature = options.temperature
  if (options.stop !== undefined) body.stop = options.stop
  // 'off' is our effort id; the gateway would reject it as an unknown level, and
  // omitting the field is what disables thinking for this model family.
  if (typeof options.reasoningEffort === 'string'
    && options.reasoningEffort !== '' && options.reasoningEffort !== 'off' && options.reasoningEffort !== 'none') {
    body.reasoning_effort = options.reasoningEffort
  }
  // Some gateways honour a forced tool choice; the debug round-trip uses it to make the
  // check deterministic instead of depending on the model's mood.
  if (options.toolChoice === 'required' || options.toolChoice === 'auto' || options.toolChoice === 'none') {
    body.tool_choice = options.toolChoice
  }
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    // Two shapes reach this point: the host's own {name, description, parameters} and the
    // OpenAI wire shape {type:'function', function:{...}} that pi-ai already produced. Only
    // the inner function is meaningful either way; reading tool.name on the wire shape
    // emitted "function":{...} with no name, which the gateway rejects as an invalid body.
    body.tools = options.tools.map((tool) => {
      const fn = tool && typeof tool.function === 'object' && tool.function !== null ? tool.function : tool
      return {
        type: 'function',
        function: { name: fn.name, description: fn.description, parameters: fn.parameters },
      }
    })
  }
  return body
}

/** Seconds or an HTTP date; null when the header is absent or unparsable. */
const RETRY_AFTER_CEILING_MS = 6 * 3600_000

function parseRetryAfter(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(Math.round(seconds * 1000), RETRY_AFTER_CEILING_MS)
  const date = Date.parse(value)
  if (Number.isFinite(date)) {
    // A date is an absolute instant: a backwards clock turns a 4s wait into hours, and a
    // delay beyond the host's cap makes it drop the retry entirely. Bound both ends.
    const delta = date - Date.now()
    if (!(delta > 0)) return null
    return Math.min(delta, RETRY_AFTER_CEILING_MS)
  }
  return null
}

function inBandFailure(error) {
  const message = String(error && error.message || error || '')
  const status = Number(error && error.status)
  if (Number.isFinite(status) && status > 0) return failureForStatus(status, message)
  const hint = [error && error.code, error && error.type, message].filter(Boolean).join(' ')
  if (/context[\s_-]*(window|length)|maximum context|too many tokens|prompt is too long|input is too long/i.test(hint)) {
    return { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context window exceeded: ' + message }
  }
  if (/rate.?limit|too many requests/i.test(hint)) return { code: 'RATE_LIMIT', message: 'rate limited: ' + message }
  if (/quota|insufficient|balance/i.test(hint)) return { code: 'QUOTA', message: 'quota exhausted: ' + message }
  if (/auth|invalid.?key|unauthorized|forbidden/i.test(hint)) return { code: 'AUTH', message: 'auth rejected: ' + message }
  // Server-side faults without a status must stay retryable: labelling them
  // INVALID_REQUEST tells the host not to retry at all.
  if (/server.?error|internal.?error|overload|unavailable|try again|temporarily|upstream.?connect|bad.?gateway/i.test(hint)) {
    return { code: 'SERVER', message: 'upstream server error: ' + message }
  }
  return { code: 'INVALID_REQUEST', message: 'upstream error: ' + message }
}

export function failureForStatus(status, text) {
  const detail = String(text || '').slice(0, 300)
  if (/context[\s_-]*(window|length)|maximum context|too many tokens|prompt is too long|input is too long/i.test(detail)) {
    return { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context window exceeded: ' + detail }
  }
  if (status === 401 || status === 403) return { code: 'AUTH', message: 'auth rejected: ' + detail }
  // The gateway reports an exhausted key budget as 422 {type:"budget_exceeded"}; treating
  // it as a client error would keep sending requests to a key that cannot serve them.
  if (status === 402 || (/budget_exceeded|exceededbudget/i.test(detail) && (status === 422 || status === 400))) {
    return { code: 'QUOTA', message: 'quota exhausted: ' + detail }
  }
  if (status === 429) return { code: 'RATE_LIMIT', message: 'rate limited: ' + detail }
  if (status === 408 || status === 425) return { code: 'TIMEOUT', message: 'upstream timeout: ' + detail }
  if (status >= 500) return { code: 'SERVER', message: 'upstream server error: ' + detail }
  return { code: 'INVALID_REQUEST', message: 'upstream rejected the request (' + status + '): ' + detail }
}

async function readText(response) {
  try { return await response.text() } catch { return '' }
}

/** Split one SSE frame into payloads; returns { done } when [DONE] is seen. */
function parseFrame(frame) {
  const dataLines = []
  for (const rawLine of frame.split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '')
    if (!line.startsWith('data:')) continue
    let data = line.slice(5)
    if (data.startsWith(' ')) data = data.slice(1)
    if (data === '') continue
    dataLines.push(data)
  }
  if (dataLines.length === 0) return { done: false, payloads: [] }
  const joined = dataLines.join('\n').trim()
  if (joined === '[DONE]') return { done: true, payloads: [] }
  try {
    // One event, one JSON document -- even when the gateway split it across lines.
    return { done: false, payloads: [JSON.parse(joined)] }
  } catch {
    return { done: false, payloads: [] }
  }
}

/**
 * POST once and yield parsed SSE payloads.
 * Throws UpstreamError with the HTTP status so the pool can rest the key.
 */
export async function* postStream({ baseURL, apiKey, body, signal, idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS, meta = null }) {
  const url = endpoints(baseURL).chat
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  let idleTimer = null
  let timedOut = false
  const armIdle = () => {
    if (idleTimer !== null) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => { timedOut = true; controller.abort() }, idleTimeoutMs)
  }
  const failureCode = (aborted) => (timedOut ? 'TIMEOUT' : aborted ? 'ABORTED' : 'TRANSPORT')
  try {
    armIdle()
    let response
    try {
      response = await fetch(url, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          authorization: 'Bearer ' + apiKey,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'user-agent': 'dsh-ustc-provider-manager/' + VERSION,
        },
        body: JSON.stringify(body),
      })
    } catch (error) {
      const aborted = controller.signal.aborted
      const code = failureCode(aborted)
      throw new UpstreamError(code === 'TIMEOUT' ? 'upstream timed out' : aborted ? 'aborted' : 'transport failed: ' + String(error && error.message || error),
        { code })
    }

    if (!response.ok) {
      const text = await readText(response)
      const failure = failureForStatus(response.status, text)
      const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
      throw new UpstreamError(failure.message, {
        status: response.status,
        code: failure.code,
        failure: {
          message: failure.message,
          code: failure.code,
          status: response.status,
          ...(retryAfterMs !== null ? { providerRetryAfterMs: retryAfterMs } : {}),
        },
      })
    }

    const contentType = String(response.headers.get('content-type') || '')
    if (!contentType.includes('text/event-stream')) {
      const text = await readText(response)
      let detail = text
      try {
        const parsed = JSON.parse(text)
        if (parsed && parsed.error) detail = String(parsed.error.message || parsed.error)
      } catch { /* keep the raw body */ }
      const failure = failureForStatus(response.status, detail)
      throw new UpstreamError('unexpected non-SSE response: ' + failure.message, {
        status: response.status,
        code: response.status === 200 ? 'SERVER' : failure.code,
      })
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        armIdle()
        buffer += decoder.decode(value, { stream: true })
        for (;;) {
          const match = buffer.match(/\r?\n\r?\n/)
          if (match === null) break
          const index = match.index
          const frame = buffer.slice(0, index)
          buffer = buffer.slice(index + match[0].length)
          const parsed = parseFrame(frame)
          if (meta !== null && parsed.payloads.some((item) => item && item.choices && item.choices[0] && item.choices[0].finish_reason)) {
            meta.sawFinish = true
          }
          for (const payload of parsed.payloads) {
            if (payload && payload.error) {
              // The answer already finished; a trailing error is bookkeeping (a gateway
              // sending a fee or rate notice). Turning it into a failure would discard a
              // complete answer and make the host replay the turn.
              if (meta !== null && (meta.sawFinish || meta.sawDone)) {
                if (meta !== null) meta.trailingError = inBandFailure(payload.error).code
                continue
              }
              const failure = inBandFailure(payload.error)
              const status = Number(payload.error.status)
              throw new UpstreamError(failure.message, { status: Number.isFinite(status) ? status : 0, code: failure.code })
            }
            yield payload
          }
          if (parsed.done) {
            if (meta !== null) meta.sawDone = true
            return
          }
        }
      }
      // A final event without a trailing blank line would otherwise be dropped.
      if (meta !== null) meta.sawEof = true
      buffer += decoder.decode()
      const parsed = parseFrame(buffer)
      if (parsed.done && meta !== null) meta.sawDone = true
      for (const payload of parsed.payloads) {
        if (payload && payload.error) {
          // Same rule as inside the loop: a tail frame that arrives after the answer
          // finished is bookkeeping, not a failure.
          if (meta !== null && (meta.sawFinish || meta.sawDone)) {
            meta.trailingError = inBandFailure(payload.error).code
            continue
          }
          const failure = inBandFailure(payload.error)
          const status = Number(payload.error.status)
          throw new UpstreamError(failure.message, { status: Number.isFinite(status) ? status : 0, code: failure.code })
        }
        yield payload
      }
    } catch (error) {
      if (error instanceof UpstreamError) throw error
      // The answer already completed; a reset on the trailing [DONE] must not turn a
      // good completion into a retryable failure that gets replayed.
      if (meta !== null && (meta.sawFinish === true || meta.sawDone === true)) return
      const aborted = controller.signal.aborted
      const code = failureCode(aborted)
      throw new UpstreamError(code === 'TIMEOUT' ? 'upstream stream timed out' : aborted ? 'aborted' : 'stream read failed: ' + String(error && error.message || error),
        { code })
    } finally {
      try { await reader.cancel() } catch { /* the body may already be closed */ }
    }
  } finally {
    if (idleTimer !== null) clearTimeout(idleTimer)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

function closeBlocks(state) {
  const out = []
  const indexes = [...state.blocks.keys()].sort((left, right) => left - right)
  for (const index of indexes) {
    const block = state.blocks.get(index)
    if (block.closed) continue
    block.closed = true
    if (block.type === 'text') out.push({ type: 'block-end', index, block: { type: 'text', text: block.text } })
    else if (block.type === 'reasoning') out.push({ type: 'block-end', index, block: { type: 'reasoning', text: block.text } })
    else {
      state.toolArguments = state.toolArguments ?? []
      state.toolArguments.push(block.args)
      out.push({ type: 'block-end', index, block: { type: 'tool-call', id: block.id ?? 'call-' + index, name: block.name ?? '', arguments: block.args } })
    }
  }
  return out
}

/**
 * Translate one SSE payload into StreamChunks. Every content block gets its own
 * index: the assembler keys text, reasoning and each parallel tool call by index,
 * so reusing one index would merge (and corrupt) them.
 */
/**
 * Open tool-call slots in creation order, used when a continuation frame carries no
 * identity of its own.
 */
function openToolKeys(state) {
  const open = []
  if (!(state.tools instanceof Map) || !(state.blocks instanceof Map)) return open
  for (const [streamKey, index] of state.tools) {
    const block = state.blocks.get(index)
    if (block !== undefined && block.closed !== true) open.push(streamKey)
  }
  return open
}

export function translateChunk(payload, state) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return []
  if (!state.blocks) {
    state.blocks = new Map()
    state.nextIndex = 0
    state.tools = new Map()
    state.textIndex = null
    state.reasoningIndex = null
    state.sawFinish = false
    state.toolArguments = []
  }
  const out = []
  const choice = payload.choices && payload.choices[0]
  if (choice) {
    const delta = choice.delta || {}
    const reasoningText = typeof delta.reasoning_content === 'string' && delta.reasoning_content !== ''
      ? delta.reasoning_content
      : (typeof delta.reasoning === 'string'
        ? delta.reasoning
        : (typeof delta.reasoning_text === 'string' ? delta.reasoning_text : ''))
    if (reasoningText !== '') {
      if (state.reasoningIndex === null) {
        state.reasoningIndex = state.nextIndex++
        state.blocks.set(state.reasoningIndex, { type: 'reasoning', text: '', closed: false })
        out.push({ type: 'block-start', index: state.reasoningIndex, blockType: 'reasoning' })
      }
      const block = state.blocks.get(state.reasoningIndex)
      block.text += reasoningText
      out.push({ type: 'reasoning-delta', index: state.reasoningIndex, text: reasoningText })
    }
    if (typeof delta.content === 'string' && delta.content !== '') {
      if (state.textIndex === null) {
        state.textIndex = state.nextIndex++
        state.blocks.set(state.textIndex, { type: 'text', text: '', closed: false })
        out.push({ type: 'block-start', index: state.textIndex, blockType: 'text' })
      }
      const block = state.blocks.get(state.textIndex)
      block.text += delta.content
      out.push({ type: 'text-delta', index: state.textIndex, text: delta.content })
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const [position, toolCall] of delta.tool_calls.entries()) {
        if (!toolCall || typeof toolCall !== 'object') continue
        const rawIndex = Number(toolCall.index)
        const fn = toolCall.function || {}
        // Without a numeric index, identity is the only safe grouping key: using the
        // frame position merges parallel calls from separate frames into one block.
        const streamKey = Number.isInteger(rawIndex)
          ? 'i' + rawIndex
          : (typeof toolCall.id === 'string' && toolCall.id !== '')
            ? 'id:' + toolCall.id
            : (typeof fn.name === 'string' && fn.name !== '')
            ? 'name:' + fn.name
            // A continuation frame carries neither id nor name. With several calls in
            // flight it belongs to the earliest one still open, not to whichever frame
            // happened to be last.
            : (openToolKeys(state)[position] ?? state.lastToolKey ?? 'i0')
        state.lastToolKey = streamKey
        let blockIndex = state.tools.get(streamKey)
        if (blockIndex === undefined) {
          blockIndex = state.nextIndex++
          state.tools.set(streamKey, blockIndex)
          state.blocks.set(blockIndex, { type: 'tool-call', id: null, name: null, args: '', closed: false })
          out.push({ type: 'block-start', index: blockIndex, blockType: 'tool-call' })
        }
        const block = state.blocks.get(blockIndex)
        const id = toolCall.id || block.id || ('call-' + state.indexHint + '-' + blockIndex)
        block.id = id
        if (toolCall.function && typeof toolCall.function.name === 'string' && toolCall.function.name !== '') {
          block.name = toolCall.function.name
        }
        const argumentsDelta = toolCall.function && typeof toolCall.function.arguments === 'string'
          ? toolCall.function.arguments
          : ''
        block.args += argumentsDelta
        out.push({
          type: 'tool-call-delta',
          index: blockIndex,
          id,
          name: block.name ?? '',
          argumentsDelta,
        })
      }
    }
    if (choice.finish_reason) {
      state.finishReason = choice.finish_reason
      state.sawFinish = true
      out.push(...closeBlocks(state))
    }
  }
  const usageFrame = [payload.usage, Array.isArray(payload.choices) && payload.choices[0] ? payload.choices[0].usage : null]
    .find((candidate) => candidate && typeof candidate === 'object')
  if (usageFrame) {
    // A missing counter is zero, not a reason to drop the whole usage frame.
    // Some gateways send counters as strings; Number() plus a finite check keeps the
    // token panel honest instead of reporting zeros.
    const toNumber = (value) => {
      const parsed = Number(value)
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
    }
    const totalRaw = toNumber(usageFrame.total_tokens)
    const promptRaw = toNumber(usageFrame.prompt_tokens)
    const completionRaw = toNumber(usageFrame.completion_tokens)
    // With only a total available, assume it is all input: over-reporting input is
    // visible in the panel, reporting zeros silently hides the cost.
    const prompt = promptRaw ?? totalRaw ?? 0
    const completion = completionRaw ?? (totalRaw !== null && promptRaw === null ? 0 : 0)
    if (Number.isFinite(prompt) && Number.isFinite(completion)) {
      // Gateways report the cache hit in one of two places; a details object with 0 must
      // not hide the real top-level count.
      const cachedRaw = Math.max(
        Number(usageFrame.prompt_tokens_details?.cached_tokens) || 0,
        Number(usageFrame.prompt_cache_hit_tokens) || 0,
        Number(usageFrame.cached_tokens) || 0,
      )
      const writeRaw = Math.max(
        Number(usageFrame.cache_write_tokens) || 0,
        Number(usageFrame.prompt_tokens_details?.cache_write_tokens) || 0,
      )
      const cached = cachedRaw > 0 ? cachedRaw : undefined
      const written = writeRaw > 0 ? writeRaw : undefined
      const reasoning = usageFrame.completion_tokens_details?.reasoning_tokens
      // DSH's inputTokens is the *uncached* input; the cached subset is reported
      // separately, otherwise cache hits are counted twice in context pressure.
      const cachedCount = Number.isFinite(Number(cached)) ? Math.max(0, Math.min(Number(cached), prompt)) : 0
      const writeCount = Number.isFinite(Number(written)) ? Math.max(0, Math.min(Number(written), prompt - cachedCount)) : 0
      state.usage = {
        inputTokens: Math.max(0, prompt - cachedCount - writeCount),
        outputTokens: completion,
        // Never trust an upstream total: a gateway that leaves the cache out of it
        // makes DSH reject the whole usage frame.
        totalTokens: Math.max(0, prompt - cachedCount - writeCount) + completion + cachedCount + writeCount,
        ...(cachedCount > 0 ? { cacheReadTokens: cachedCount } : {}),
        ...(writeCount > 0 ? { cacheWriteTokens: writeCount } : {}),
        // A gateway can report reasoning outside the completion; an impossible value
        // makes the host discard the whole usage frame.
        ...(Number.isFinite(Number(reasoning)) && Number(reasoning) >= 0 && Number(reasoning) <= completion
          ? { reasoningTokens: Number(reasoning) }
          : {}),
      }
    }
  }
  return out
}
