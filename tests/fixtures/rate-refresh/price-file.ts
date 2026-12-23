type Entry = Record<string, unknown>

export const claude = (input: unknown, output: unknown, read?: unknown, write?: unknown): Entry => ({
  cache_creation_input_token_cost: write,
  cache_creation_input_token_cost_above_1hr: 8e-6,
  cache_read_input_token_cost: read,
  input_cost_per_token: input,
  litellm_provider: 'anthropic',
  max_input_tokens: 1000000,
  mode: 'chat',
  output_cost_per_token: output,
  supports_prompt_caching: true,
})

export const openai = (input: unknown, output: unknown, read?: unknown, mode = 'responses'): Entry => ({
  cache_read_input_token_cost: read,
  input_cost_per_token: input,
  input_cost_per_token_priority: 2.5e-6,
  litellm_provider: 'openai',
  mode,
  output_cost_per_token: output,
  supported_endpoints: ['/v1/responses'],
})

export const copilot = (input: unknown, output: unknown): Entry => ({
  input_cost_per_token: input,
  litellm_provider: 'github_copilot',
  mode: 'chat',
  output_cost_per_token: output,
})

// why(provider): a synthetic excerpt in the public file's shape: a sample entry, prices as JSON numbers in US dollars per token, other hosts of the same models under their own provider.
export const priceFile = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  sample_spec: {
    input_cost_per_token: 0,
    litellm_provider: 'one of https://docs.example.test/providers',
    mode: 'one of: chat, embedding, completion',
    output_cost_per_token: 0,
  },
  'claude-opus-5-5': claude(4e-6, 2e-5, 2e-7, 5e-6),
  'claude-haiku-5-5': { ...claude(1e-7, 5e-7, 1e-8, 1.25e-7), input_cost_per_token_above_100k_tokens: 5e-7 },
  'bedrock/claude-opus-5-5': { ...claude(9e-6, 9e-5), litellm_provider: 'bedrock' },
  'gpt-6.1-codex': openai(1.25e-6, 1e-5, 1.25e-7),
  'gpt-image-2': { ...openai(5e-6, 4e-5), mode: 'image_generation' },
  'ft:gpt-6.1-codex': openai(3e-6, 1.2e-5),
  'text-embedding-4': { ...openai(2e-8, 0), mode: 'embedding' },
  'github_copilot/claude-opus-5.5': copilot(4e-6, 2e-5),
  ...over,
})
