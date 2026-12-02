// Checks a result from ChatGPT against the JSON schema the pipeline asked for, and
// cleans it the way Anthropic's structured outputs would have: unknown keys are dropped,
// numbers or booleans sent as text are converted, and anything missing or of the wrong
// type is reported so ChatGPT can correct it. Covers the schema features the pipeline
// uses: type (object, array, string, integer, number, boolean), properties, required,
// items and enum.
export function conform(schema, value, path = 'result') {
  const errors = [];
  const out = walk(schema || {}, value, path, errors);
  return { value: out, errors };
}

function walk(s, v, path, errors) {
  const type = Array.isArray(s.type) ? s.type.find((t) => t !== 'null') : s.type;
  if (v === null && Array.isArray(s.type) && s.type.includes('null')) return null;
  if (s.enum && !s.enum.includes(v)) { errors.push(`${path} must be one of ${JSON.stringify(s.enum)} (got ${JSON.stringify(v)?.slice(0, 60)})`); return v; }
  switch (type) {
    case 'object': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) { errors.push(`${path} must be an object`); return v; }
      const props = s.properties || {};
      const out = {};
      for (const r of s.required || []) if (!(r in v) || v[r] === undefined) errors.push(`${path}.${r} is required`);
      for (const [k, sub] of Object.entries(props)) if (k in v && v[k] !== undefined) out[k] = walk(sub, v[k], `${path}.${k}`, errors);
      if (!s.properties) return v;
      return out;
    }
    case 'array':
      if (!Array.isArray(v)) { errors.push(`${path} must be an array`); return v; }
      return s.items ? v.map((x, i) => walk(s.items, x, `${path}[${i}]`, errors)) : v;
    case 'string':
      if (typeof v === 'string') return v;
      if (typeof v === 'number' || typeof v === 'boolean') return String(v);
      errors.push(`${path} must be a string`); return v;
    case 'integer':
    case 'number': {
      const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
      if (typeof n !== 'number' || Number.isNaN(n) || (type === 'integer' && !Number.isInteger(n))) { errors.push(`${path} must be ${type === 'integer' ? 'an integer' : 'a number'}`); return v; }
      return n;
    }
    case 'boolean':
      if (typeof v === 'boolean') return v;
      if (v === 'true' || v === 'false') return v === 'true';
      errors.push(`${path} must be true or false`); return v;
    default:
      return v;
  }
}
