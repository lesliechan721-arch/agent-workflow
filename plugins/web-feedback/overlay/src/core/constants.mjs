export const VERSION = '0.1.0';
export const COMPARE_CHANNEL = 'wf-compare-v1';
export const LOOPBACK_PREFIX = 'http://127.0.0.1:';
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_BATCH_IMAGES = 20;
export const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
export const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const SERVED_LAUNCH_PATH_RE = /^\/s\/[0-9a-f]{64}(?:\/(.*))?$/i;
export const SENSITIVE_HASH_RE = /(?:^|[^a-z0-9_])(?:token|access_token|id_token|code|key|secret|auth|sig|session|jwt|password|apikey|api_key|bearer)\s*=/i;
export const DECORATIVE_TAGS = new Set([
  'SVG', 'PATH', 'CIRCLE', 'RECT', 'LINE', 'POLYLINE', 'POLYGON', 'G', 'USE', 'DEFS', 'SYMBOL',
  'ELLIPSE', 'SPAN', 'I', 'B', 'EM', 'STRONG', 'SMALL', 'MARK',
]);
export const INTERACTIVE_SELECTOR = 'button,a,[role="button"],[role="link"],[role="tab"],[role="menuitem"],label,summary';
export const CONTAINER_SELECTOR = 'tr,li,article,section,dialog,[role="dialog"],[role="row"],[role="listitem"],[role="region"],aside,fieldset,form,main';
export const SHADOW_HOST_TAGS = new Set([
  'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DIV', 'FOOTER',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER',
  'MAIN', 'NAV', 'P', 'SECTION', 'SPAN',
]);
