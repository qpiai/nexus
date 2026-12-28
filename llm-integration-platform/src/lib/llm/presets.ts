/**
 * Known LLM providers. A preset only supplies defaults (API style, base URL, which env var holds
 * the key, and — where verified — a cost-effective default model). Any provider not listed here
 * still works: configure it by name with LLM_<NAME>_TYPE / _BASE_URL / _API_KEY / _MODEL, or add
 * it on the Admin → AI providers page. Anything that speaks the OpenAI Chat Completions API is
 * supported through the "openai-compatible" type.
 */

/** API styles the platform can talk to (each maps to an AI SDK provider package). */
export type ProviderType = 'openai' | 'anthropic' | 'google' | 'openai-compatible' | 'gateway';

export const PROVIDER_TYPES: readonly ProviderType[] = ['openai', 'anthropic', 'google', 'openai-compatible', 'gateway'];

export interface ProviderPreset {
  type: ProviderType;
  label: string;
  baseURL?: string;
  /** Env vars checked (in order) for the API key. */
  keyEnv: string[];
  /** Env var for the model list (legacy names kept for compatibility). */
  modelEnv?: string;
  /** Default models — only ones verified to exist. Empty = must be configured (or picked from the live model list). */
  defaultModels: string[];
  /** Local servers that need no key. */
  keyOptional?: boolean;
  /** Extra headers sent with every request. */
  headers?: Record<string, string>;
  docs?: string;
}

export const PRESETS: Record<string, ProviderPreset> = {
  google: {
    type: 'google', label: 'Google Gemini', keyEnv: ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
    modelEnv: 'GOOGLE_MODEL', defaultModels: ['gemini-3.5-flash-lite'], docs: 'https://aistudio.google.com/apikey',
  },
  openai: {
    type: 'openai', label: 'OpenAI', keyEnv: ['OPENAI_API_KEY'], modelEnv: 'OPENAI_MODEL', defaultModels: [],
    docs: 'https://platform.openai.com/api-keys',
  },
  anthropic: {
    type: 'anthropic', label: 'Anthropic', keyEnv: ['ANTHROPIC_API_KEY'], modelEnv: 'ANTHROPIC_MODEL', defaultModels: [],
    docs: 'https://console.anthropic.com/settings/keys',
  },
  gateway: {
    type: 'gateway', label: 'Vercel AI Gateway (one key, many providers)', keyEnv: ['AI_GATEWAY_API_KEY'], modelEnv: 'AI_GATEWAY_MODEL',
    defaultModels: [], docs: 'https://vercel.com/docs/ai-gateway',
  },
  groq: {
    type: 'openai-compatible', label: 'Groq', baseURL: 'https://api.groq.com/openai/v1', keyEnv: ['GROQ_API_KEY'],
    modelEnv: 'GROQ_MODEL', defaultModels: ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b'], docs: 'https://console.groq.com/keys',
  },
  openrouter: {
    type: 'openai-compatible', label: 'OpenRouter', baseURL: 'https://openrouter.ai/api/v1', keyEnv: ['OPENROUTER_API_KEY'],
    modelEnv: 'OPENROUTER_MODEL', defaultModels: ['google/gemini-3.5-flash-lite'],
    headers: { 'HTTP-Referer': 'https://github.com/qpiai/nexus', 'X-Title': 'QpiAI Nexus' }, docs: 'https://openrouter.ai/keys',
  },
  together: { type: 'openai-compatible', label: 'Together AI', baseURL: 'https://api.together.xyz/v1', keyEnv: ['TOGETHER_API_KEY'], modelEnv: 'TOGETHER_MODEL', defaultModels: [] },
  deepseek: { type: 'openai-compatible', label: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', keyEnv: ['DEEPSEEK_API_KEY'], modelEnv: 'DEEPSEEK_MODEL', defaultModels: [] },
  mistral: { type: 'openai-compatible', label: 'Mistral', baseURL: 'https://api.mistral.ai/v1', keyEnv: ['MISTRAL_API_KEY'], modelEnv: 'MISTRAL_MODEL', defaultModels: [] },
  xai: { type: 'openai-compatible', label: 'xAI', baseURL: 'https://api.x.ai/v1', keyEnv: ['XAI_API_KEY'], modelEnv: 'XAI_MODEL', defaultModels: [] },
  fireworks: { type: 'openai-compatible', label: 'Fireworks', baseURL: 'https://api.fireworks.ai/inference/v1', keyEnv: ['FIREWORKS_API_KEY'], modelEnv: 'FIREWORKS_MODEL', defaultModels: [] },
  cerebras: { type: 'openai-compatible', label: 'Cerebras', baseURL: 'https://api.cerebras.ai/v1', keyEnv: ['CEREBRAS_API_KEY'], modelEnv: 'CEREBRAS_MODEL', defaultModels: [] },
  ollama: { type: 'openai-compatible', label: 'Ollama (local)', baseURL: 'http://127.0.0.1:11434/v1', keyEnv: ['OLLAMA_API_KEY'], modelEnv: 'OLLAMA_MODEL', defaultModels: [], keyOptional: true },
  lmstudio: { type: 'openai-compatible', label: 'LM Studio (local)', baseURL: 'http://127.0.0.1:1234/v1', keyEnv: ['LMSTUDIO_API_KEY'], modelEnv: 'LMSTUDIO_MODEL', defaultModels: [], keyOptional: true },
};
