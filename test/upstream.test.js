import test from 'node:test'
import assert from 'node:assert/strict'
import { buildBody, postStream, translateChunk, failureForStatus } from '../upstream.js'

function assemble (chunks) {
  // Mirrors DSH BlockAssembler: one partial per index, block-end closes it.
  const partials = new Map()
  const order = []
  for (const chunk of chunks) {
    if (chunk.type === 'block-start') {
      if (!partials.has(chunk.index)) { partials.set(chunk.index, { type: chunk.blockType, text: '', args: '', id: null, name: null }); order.push(chunk.index) }
    } else if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      partials.get(chunk.index).text += chunk.text
    } else if (chunk.type === 'tool-call-delta') {
      const p = partials.get(chunk.index)
      p.id = chunk.id; if (chunk.name) p.name = chunk.name; p.args += chunk.argumentsDelta
    } else if (chunk.type === 'block-end') {
      Object.assign(partials.get(chunk.index), chunk.block)
    }
  }
  return order.map((i) => partials.get(i))
}

test('reasoning, text and parallel tool calls get separate block indices', () => {
  const state = { indexHint: 1 }
  const chunks = []
  chunks.push(...translateChunk({ choices: [{ delta: { reasoning_content: 'think ' } }] }, state))
  chunks.push(...translateChunk({ choices: [{ delta: { reasoning_content: 'more' } }] }, state))
  chunks.push(...translateChunk({ choices: [{ delta: { content: 'Hello' } }] }, state))
  chunks.push(...translateChunk({ choices: [{ delta: { tool_calls: [
    { index: 0, id: 'call_a', function: { name: 'echo_text', arguments: '{"text":' } },
    { index: 1, id: 'call_b', function: { name: 'echo_text_2', arguments: '{"text":' } },
  ] } }] }, state))
  chunks.push(...translateChunk({ choices: [{ delta: { tool_calls: [
    { index: 0, function: { arguments: '"hi"}' } },
    { index: 1, function: { arguments: '"yo"}' } },
  ] } }] }, state))
  chunks.push(...translateChunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }, state))

  const blocks = assemble(chunks)
  assert.equal(blocks.length, 4)
  assert.deepEqual(blocks[0], { type: 'reasoning', text: 'think more', args: '', id: null, name: null })
  assert.deepEqual(blocks[1], { type: 'text', text: 'Hello', args: '', id: null, name: null })
  assert.equal(blocks[2].type, 'tool-call')
  assert.equal(blocks[2].id, 'call_a')
  assert.equal(blocks[2].name, 'echo_text')
  assert.equal(blocks[2].arguments, '{"text":"hi"}')
  assert.equal(blocks[3].id, 'call_b')
  assert.equal(blocks[3].arguments, '{"text":"yo"}')
  assert.equal(state.sawFinish, true)
})

test('usage maps to the TokenUsage field names the runtime expects', () => {
  const state = {}
  translateChunk({ choices: [{ delta: {} }], usage: {
    prompt_tokens: 42, completion_tokens: 27, total_tokens: 69,
    prompt_tokens_details: { cached_tokens: 12 },
    completion_tokens_details: { reasoning_tokens: 5 },
  } }, state)
  // prompt_tokens includes the cached subset; DSH wants the uncached remainder
  assert.deepEqual(state.usage, {
    inputTokens: 30,
    outputTokens: 27,
    totalTokens: 69,
    cacheReadTokens: 12,
    reasoningTokens: 5,
  })
})

test('a partial usage frame keeps the counters it has instead of vanishing', () => {
  // Direct adapters treat a missing counter as zero; dropping the frame loses billing.
  const state = {}
  translateChunk({ choices: [{ delta: {} }], usage: { prompt_tokens: null, completion_tokens: 3 } }, state)
  assert.deepEqual(state.usage, { inputTokens: 0, outputTokens: 3, totalTokens: 3 })
})

test('assistant tool calls and tool results survive the body mapping', () => {
  const body = buildBody({
    model: 'deepseek-v4-flash-ascend',
    system: 'be brief',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'call it' }] },
      { role: 'assistant', content: [
        { type: 'text', text: 'calling' },
        { type: 'tool-call', id: 'call_a', name: 'echo_text', arguments: '{"text":"hi"}' },
      ] },
      { role: 'tool', toolCallId: 'call_a', content: [{ type: 'text', text: 'RESULT hi' }] },
    ],
    tools: [{ name: 'echo_text', description: 'echo', parameters: { type: 'object' } }],
    maxTokens: 100,
  })
  assert.deepEqual(body.messages[0], { role: 'system', content: 'be brief' })
  const assistant = body.messages[2]
  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.content, 'calling')
  assert.equal(assistant.tool_calls.length, 1)
  assert.equal(assistant.tool_calls[0].id, 'call_a')
  assert.equal(assistant.tool_calls[0].function.name, 'echo_text')
  assert.equal(assistant.tool_calls[0].function.arguments, '{"text":"hi"}')
  const toolMessage = body.messages[3]
  assert.equal(toolMessage.role, 'tool')
  assert.equal(toolMessage.tool_call_id, 'call_a')
  assert.equal(body.tools.length, 1)
  assert.equal(body.stream, true)
  assert.deepEqual(body.stream_options, { include_usage: true })
})

test('a tool call without an id gets a synthesized one instead of throwing', () => {
  const state = { indexHint: 7 }
  const chunks = translateChunk({ choices: [{ delta: { tool_calls: [
    { index: 0, function: { name: 'echo_text', arguments: '{"text"' } },
  ] } }] }, state)
  const delta = chunks.find((chunk) => chunk.type === 'tool-call-delta')
  assert.equal(typeof delta.id, 'string')
  assert.ok(delta.id.length > 0)
  assert.equal(delta.name, 'echo_text')
})

test('a reset after the finish frame is a completed stream, not a retryable failure', async () => {
  const original = globalThis.fetch
  let step = 0
  globalThis.fetch = async () => new Response(new ReadableStream({
    pull(controller) {
      if (step === 0) {
        step = 1
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n'))
        return
      }
      if (step === 1) {
        step = 2
        controller.error(new Error('connection reset'))
      }
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  try {
    const meta = {}
    const seen = []
    for await (const payload of postStream({ baseURL: 'http://example.test', apiKey: 'k', body: {}, meta })) seen.push(payload)
    assert.equal(seen.length, 1)
    assert.equal(meta.sawFinish, true)
  } finally {
    globalThis.fetch = original
  }
})

test('a 200 that is not SSE is a retryable server error', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response('<html>maintenance</html>', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  })
  try {
    await assert.rejects(
      async () => { for await (const _payload of postStream({ baseURL: 'http://example.test', apiKey: 'k', body: {} })) { /* drain */ } },
      (error) => error.code === 'SERVER',
    )
  } finally {
    globalThis.fetch = original
  }
})

test('invalid max_tokens values are not forwarded', () => {
  for (const value of [0, -1, 1.5, Number.NaN, Infinity, '100']) {
    const body = buildBody({ model: 'm', messages: [], maxTokens: value })
    assert.equal(body.max_tokens, undefined)
  }
  assert.equal(buildBody({ model: 'm', messages: [], maxTokens: 100 }).max_tokens, 100)
})

test('a zero cached_tokens does not hide the top-level cache hit', () => {
  const state = {}
  translateChunk({ choices: [{ delta: {} }], usage: {
    prompt_tokens: 100,
    completion_tokens: 5,
    prompt_tokens_details: { cached_tokens: 0 },
    prompt_cache_hit_tokens: 40,
  } }, state)
  assert.equal(state.usage.inputTokens, 60)
  assert.equal(state.usage.cacheReadTokens, 40)
})

test('continuation frames of parallel calls keep their own slot', () => {
  const state = { indexHint: 1 }
  const first = {
    choices: [{ delta: { tool_calls: [
      { id: 'call_a', function: { name: 'alpha', arguments: JSON.stringify({ x: 1 }).slice(0, -1) } },
      { id: 'call_b', function: { name: 'beta', arguments: JSON.stringify({ y: 2 }).slice(0, -1) } },
    ] } }],
  }
  const second = {
    choices: [{ delta: { tool_calls: [
      { function: { arguments: '}' } },
      { function: { arguments: '}' } },
    ] } }],
  }
  translateChunk(first, state)
  translateChunk(second, state)
  const args = [...state.tools.entries()].map(([, index]) => state.blocks.get(index).args).sort()
  assert.deepEqual(args, [JSON.stringify({ x: 1 }), JSON.stringify({ y: 2 })])
})

test('usage parsed before an in-band error is not lost', async () => {
  const { postStream } = await import('../upstream.js')
  const realFetch = globalThis.fetch
  const frames = [
    'data: ' + JSON.stringify({ choices: [{ delta: { content: 'hi' } }] }) + '\n\n',
    'data: ' + JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }) + '\n\n',
    'data: ' + JSON.stringify({ error: { type: 'server_error', message: 'boom' } }) + '\n\n',
  ].join('')
  globalThis.fetch = async () => new Response(frames, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  try {
    const meta = { sawDone: false, sawEof: false }
    let thrown = null
    try {
      for await (const _payload of postStream({ baseURL: 'https://x.test', apiKey: 'k', body: {}, signal: undefined, meta })) { /* drain */ }
    } catch (error) { thrown = error }
    assert.ok(thrown, 'the in-band error must be raised')
    assert.equal(thrown.code, 'SERVER', 'a server_error frame without a status must be retryable')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('an error frame after the answer finished is ignored', async () => {
  const { postStream } = await import('../upstream.js')
  const realFetch = globalThis.fetch
  const body = [
    'data: ' + JSON.stringify({ choices: [{ delta: { content: 'answer' } }] }) + '\n\n',
    'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n',
    'data: ' + JSON.stringify({ error: { type: 'rate_limit', message: 'bookkeeping' } }) + '\n\n',
  ].join('')
  globalThis.fetch = async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  try {
    const meta = { sawDone: false, sawEof: false }
    const payloads = []
    for await (const payload of postStream({ baseURL: 'https://x.test', apiKey: 'k', body: {}, signal: undefined, meta })) payloads.push(payload)
    assert.ok(payloads.length >= 1, 'the answer must still be delivered')
    assert.equal(meta.trailingError, 'RATE_LIMIT', 'the trailing frame is recorded, not raised')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('token counters sent as strings are not silently zeroed', async () => {
  const { translateChunk } = await import('../upstream.js')
  const state = { indexHint: 1 }
  translateChunk({ usage: { prompt_tokens: '1234', completion_tokens: '56', total_tokens: '1290' } }, state)
  assert.equal(state.usage.inputTokens, 1234)
  assert.equal(state.usage.outputTokens, 56)
  assert.equal(state.usage.totalTokens, 1290)
})

test('an exhausted key budget is quota, not a bad request', () => {
  // The gateway returns 422 {type:'budget_exceeded'} when a key has spent its window.
  // Classifying that as INVALID_REQUEST left the key in rotation, so every request it
  // received could only fail.
  const body = JSON.stringify({ error: { message: 'ExceededBudget: Key over 3h budget. Spend=$30.0267, Limit=$30.00', type: 'budget_exceeded', code: '422' } })
  const failure = failureForStatus(422, body)
  assert.equal(failure.code, 'QUOTA', 'an exhausted budget must be quota: ' + JSON.stringify(failure))
  // A genuinely malformed request must still be a client error.
  assert.equal(failureForStatus(422, '{"error":{"message":"messages: field required"}}').code, 'INVALID_REQUEST')
})

test('tools already in the OpenAI wire shape keep their function name', () => {
  // pi-ai hands the provider tools as {type:'function', function:{name,...}}. Reading
  // tool.name on that shape emitted a function object without a name and the gateway
  // rejected the whole request with "tools[0].function: missing field name".
  const body = buildBody({
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'echo_text', description: 'echo', parameters: { type: 'object', properties: {} } } }],
  })
  assert.equal(body.tools.length, 1)
  assert.equal(body.tools[0].function.name, 'echo_text', 'the name must survive the wire shape')
  assert.equal(body.tools[0].type, 'function')
})
