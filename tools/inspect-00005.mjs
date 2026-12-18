import fs from 'node:fs';
const base = new URL('../logs/exchanges/', import.meta.url);
const j = JSON.parse(fs.readFileSync(base + '00005.req.dec.json', 'utf8'));
function brief(v, depth = 0) {
  if (v === null) return null;
  if (typeof v === 'string') return v.length > 160 ? v.slice(0, 160) + `…(${v.length})` : v;
  if (typeof v !== 'object') return v;
  if (Array.isArray(v)) return `[array len=${v.length}]`;
  return `{obj keys=${Object.keys(v).join(',')}}`;
}
for (const [k, v] of Object.entries(j)) console.log(k, '=', JSON.stringify(brief(v)));
console.log('--- available_tool_list names ---');
console.log((j.available_tool_list || []).map((t) => (typeof t === 'string' ? t : t.name || t.tool_name || JSON.stringify(t).slice(0, 60))).join(', '));
console.log('--- mcp_tool_list ---');
console.log(JSON.stringify(j.mcp_tool_list)?.slice(0, 800));
console.log('--- agent_dsl ---');
console.log(JSON.stringify(j.agent_dsl)?.slice(0, 1500));
console.log('--- agent_static_dsl_name / config_name / model_name ---', j.agent_static_dsl_name, j.config_name, j.model_name, j.mode_type, j.agent_type, j.function);
console.log('--- user_input ---');
console.log(JSON.stringify(j.user_input)?.slice(0, 1000));
console.log('--- render_context ---');
console.log(JSON.stringify(j.render_context)?.slice(0, 1500));
