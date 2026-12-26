// Shared OpenAI / Anthropic-ish message content normalization helpers.

export function imageUrlFromPart(p) {
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const objUrl = (v) => {
    if (typeof v === 'string') return str(v);
    if (v && typeof v === 'object') return str(v.url) || str(v.image_url) || str(v.image_id) || str(v.imageId);
    return null;
  };
  const bare = (v, media) => {
    const s = str(v);
    if (!s) return null;
    if (/^(data:|https?:\/\/)/i.test(s)) return s;
    if (/^[A-Za-z0-9+/=\s]+$/.test(s) && s.length > 64) return `data:${media || 'image/png'};base64,${s.replace(/\s+/g, '')}`;
    return null;
  };
  if (p?.source && typeof p.source === 'object') {
    const src = p.source;
    if (src.type === 'base64' && str(src.data)) {
      return `data:${src.media_type || src.mediaType || 'image/png'};base64,${String(src.data).replace(/\s+/g, '')}`;
    }
    if (str(src.url)) return str(src.url);
  }
  const direct = objUrl(p?.image_url) || objUrl(p?.imageUrl) || objUrl(p?.url) || objUrl(p?.image_id) || objUrl(p?.imageId);
  if (direct) return direct;
  if (str(p?.data)) return bare(p.data, p.media_type || p.mediaType || p.mime_type || p.mimeType);
  return null;
}

export function normalizeContent(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) {
    const s = content == null ? '' : String(content);
    return s ? [{ type: 'text', text: s }] : [];
  }
  const out = [];
  for (const p of content) {
    if (typeof p === 'string') {
      if (p) out.push({ type: 'text', text: p });
      continue;
    }
    if (!p || typeof p !== 'object') continue;
    const type = String(p.type || '').toLowerCase();
    if (type === 'text' || type === 'input_text' || type === 'tool_result') {
      if (type === 'tool_result' && Array.isArray(p.content)) {
        for (const sub of normalizeContent(p.content)) out.push(sub);
        continue;
      }
      const t = typeof p.text === 'string' ? p.text : (type === 'tool_result' ? partText(p.content) : '');
      if (t) out.push({ type: 'text', text: t });
      continue;
    }
    if (type === 'image_url' || type === 'input_image' || type === 'image') {
      const url = imageUrlFromPart(p);
      if (url) out.push({ type: 'image', url });
      continue;
    }
    if (!type && typeof p.text === 'string' && p.text) out.push({ type: 'text', text: p.text });
  }
  return out;
}

export function partText(content) {
  return normalizeContent(content).filter((p) => p.type === 'text').map((p) => p.text).join('');
}

export function partImages(content) {
  return normalizeContent(content).filter((p) => p.type === 'image').map((p) => p.url);
}

export function messageText(m) {
  if (!m || typeof m !== 'object') return '';
  let txt = partText(m.content);
  if (!txt && Array.isArray(m.content)) {
    txt = m.content.filter((p) => p?.type === 'tool_result').map((p) => partText(p.content)).join('\n');
  }
  return txt;
}

export function reasoningOf(m) {
  if (!m || typeof m !== 'object') return '';
  if (typeof m.reasoning_content === 'string') return m.reasoning_content;
  if (typeof m.reasoning === 'string') return m.reasoning;
  let r = '';
  if (Array.isArray(m.content)) {
    for (const p of m.content) {
      if (!p || typeof p !== 'object') continue;
      const t = String(p.type || '').toLowerCase();
      if (t === 'thinking' && typeof p.thinking === 'string') r += p.thinking;
      else if ((t === 'reasoning' || t === 'thinking') && typeof p.text === 'string') r += p.text;
    }
  }
  return r;
}
