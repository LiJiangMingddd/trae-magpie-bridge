import { createHash } from 'node:crypto';

export function toolsSignature(tools = []) {
  const names = (Array.isArray(tools) ? tools : []).map((t) => String(t?.name || '')).filter(Boolean).sort();
  return createHash('sha1').update(names.join('\n')).digest('hex');
}

export function isToolRoutingError(accOrMessage) {
  const msg = typeof accOrMessage === 'string'
    ? accOrMessage
    : String(accOrMessage?.error || '');
  if (!msg) return false;
  return /consecutive invalid tool call|is not available in given tool list|invalid tool call/i.test(msg);
}

export function buildToolRoutingFallbackText() {
  return 'I ran into a tool routing issue with the tool name. Let me try a different approach or use an available tool directly.';
}

// Upstream Trae reserves certain tool names (currently ToolSearch) and executes
// them internally on the server instead of forwarding them to the client agent.
// Give such client tools a collision-free alias when talking to upstream, and
// translate back to the exact client tool name on responses.
const UPSTREAM_RESERVED_TOOL_NAMES = new Set(['ToolSearch']);
const UPSTREAM_ALIAS_PREFIX = 'ct_';

export function toUpstreamToolName(clientName) {
  const n = String(clientName || '');
  if (UPSTREAM_RESERVED_TOOL_NAMES.has(n)) return UPSTREAM_ALIAS_PREFIX + n;
  return n;
}

export function fromUpstreamToolName(upstreamName, clientToolNames = null) {
  const n = String(upstreamName || '');
  if (clientToolNames && clientToolNames.has(n)) return n;
  if (n.startsWith(UPSTREAM_ALIAS_PREFIX)) {
    const candidate = n.slice(UPSTREAM_ALIAS_PREFIX.length);
    if (UPSTREAM_RESERVED_TOOL_NAMES.has(candidate)) return candidate;
    if (clientToolNames && clientToolNames.has(candidate)) return candidate;
  }
  if (UPSTREAM_RESERVED_TOOL_NAMES.has(n)) {
    const aliased = UPSTREAM_ALIAS_PREFIX + n;
    // If client happens to declare both, still prefer exact match above.
    return n;
  }
  return n;
}
