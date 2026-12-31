import {z} from 'zod';

const model = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/);
const endpoint = z.string().max(2048).refine(value => {
  try {
    if (!/^https?:\/\//.test(value) || /[?#\\\u0000-\u0020\u007f]/.test(value) || value.split('/')[2]?.includes('@')) return false;
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !!url.hostname && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
});
/** The priority order and the model IDs for subscription logins. A single
 * release can change the order without rewriting anyone's explicit choice. */
export const LOGIN_MODELS = [
  {kind:'codex-cli', provider:'Codex', model:'gpt-6.3-astra', label:'GPT-6.3 Astra', effort:'xhigh'},
  {kind:'antigravity-cli', provider:'Antigravity', model:'gemini-4-neon-high', label:'Gemini 4 Neon', effort:'high'},
  {kind:'claude-code', provider:'Claude Code', model:'claude-opus-5-5', label:'Opus 5.5', effort:'high'},
] as const;
export type LoginKind = typeof LOGIN_MODELS[number]['kind'];
export const loginModel = (kind:LoginKind) => LOGIN_MODELS.find(entry => entry.kind === kind)!;

export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
export const ReasoningEffortSchema = z.enum(REASONING_EFFORTS);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const OPENROUTER_API_BASE = 'https://openrouter.ai/api/v1';

const reasoningEffort = ReasoningEffortSchema.optional();

/** Metadata only. Credentials are owned by the signed Mac app's Keychain service. */
export const ModelAccessChoiceSchema = z.discriminatedUnion('kind', [
  z.strictObject({kind:z.literal('none')}),
  z.strictObject({kind:z.literal('claude-code'),reasoningEffort}),
  z.strictObject({kind:z.literal('codex-cli'),reasoningEffort}),
  z.strictObject({kind:z.literal('antigravity-cli'),reasoningEffort}),
  z.strictObject({kind:z.literal('api'),provider:z.enum(['anthropic','openai','openrouter']),model,keychainRef:z.uuid(),reasoningEffort}),
  z.strictObject({kind:z.literal('endpoint'),url:endpoint,model,keychainRef:z.uuid().optional(),reasoningEffort}),
]);
// Automatic is a preference. Workers only receive a resolved choice.
export const ModelPreferenceSchema = z.union([z.strictObject({kind:z.literal('automatic'),reasoningEffort}),ModelAccessChoiceSchema]);
export type ModelAccessChoice = z.infer<typeof ModelAccessChoiceSchema>;

/** Canonical environment names consumed by ai-tweak-cli inside the worker only. */
export const ModelAccessEnvironment = {
  kind:'SCAN_TO_MAKE_AI_ACCESS', model:'SCAN_TO_MAKE_AI_MODEL',
  provider:'SCAN_TO_MAKE_AI_PROVIDER', endpoint:'SCAN_TO_MAKE_AI_ENDPOINT',
  keyName:'SCAN_TO_MAKE_AI_KEY_ENV', secret:'SCAN_TO_MAKE_MODEL_KEY', effort:'SCAN_TO_MAKE_AI_EFFORT',
} as const;
