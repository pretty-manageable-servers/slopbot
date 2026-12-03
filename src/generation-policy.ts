// Execution bounds are shared by native streaming and the envelope parser.
export const DEFAULT_MAX_TOOL_ROUNDS = 64;
export const MAX_TOOL_CALLS_PER_BATCH = 64;
export const MAX_TOOL_ARGUMENT_CHARS = 64000;
export const MAX_PROVIDER_EVENT_CHARS = 2000000;
// An engineering allowance for the file reader's bounded image frames, not a
// billing token count. Encoded image bytes are not literal model text tokens.
export const IMAGE_INPUT_RESERVE = 8192;
export const PRO_USAGE_MULTIPLIER = 2;
export const PRO_TIME_LIMIT_MS = 60 * 60 * 1000;
export const PRO_DRAFTS = 3;
export const PRO_MAX_PARALLEL_HELPERS = 4;
export const PRO_WRAP_UP_OUTPUT_TOKENS = 4000;
export const HELPER_TOOL = "helper_run";
export const HELPER_BRIEF_MAX_CHARS = 8000;
export const HELPER_RESULT_MAX_CHARS = 16000;
