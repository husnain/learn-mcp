// embed() wraps Workers AI @cf/baai/bge-m3 (1,024 dimensions, free tier).
// Set TEST_EMBEDDER=test-lexicon-v1 to run a deterministic word-list embedder
// that works without a network. vitest.config.ts sets it automatically.

const DIMS = 1024;

// Fixed word→dimension table. Words sharing a slot produce identical components,
// so related texts get a high cosine similarity with no network call.
const LEXICON: Record<string, number> = {
  discount: 0, discounts: 0, discounting: 0,
  approval: 1, approve: 1, approved: 1, authorisation: 1, authorization: 1,
  manager: 2, management: 2, supervisor: 2,
  new: 3,
  customer: 4, customers: 4, account: 4, accounts: 4,
  limit: 5, cap: 5, maximum: 5,
  percent: 6, percentage: 6,
  return: 7, returns: 7, refund: 7, refunds: 7,
  product: 8, products: 8, item: 8, items: 8, goods: 8,
  days: 9, day: 9,
  within: 10, before: 10,
  opened: 11, used: 11, damaged: 11,
  credit: 12, payment: 12,
  invoice: 13, terms: 13,
  net: 14,
  combine: 15, combined: 15, promotional: 16, clearance: 16,
  written: 17, require: 17, required: 17,
  first: 18, initial: 18,
  order: 19, orders: 19,
};

/** Exported for eval scripts that run outside the Worker runtime. */
export function lexiconEmbed(text: string): number[] {
  const vec = new Float64Array(DIMS);
  const words = text.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ");
  for (const word of words) {
    const dim = LEXICON[word];
    if (dim !== undefined) vec[dim] = 1;
  }
  // Normalise to unit length so cosine distance (<=>) is meaningful.
  const mag = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  if (mag === 0) {
    // No lexicon words: stable per-text position in dims 500-1023 to stay clear
    // of lexicon range (0-19) and avoid accidental similarity with known terms.
    const h = [...text].reduce((a, c) => Math.imul(a, 31) + c.charCodeAt(0) | 0, 0);
    vec[500 + (Math.abs(h) % 524)] = 1;
    return Array.from(vec);
  }
  return Array.from(vec, v => v / mag);
}

export async function embed(ai: Ai, text: string): Promise<number[]> {
  if (process.env['TEST_EMBEDDER'] === 'test-lexicon-v1') {
    return lexiconEmbed(text);
  }
  const result = await ai.run('@cf/baai/bge-m3', { text: [text] });
  // The return type is a union; cast to the embedding-output shape we need.
  const output = result as unknown as { data?: ArrayLike<number>[] };
  const raw = output.data?.[0];
  if (!raw) throw new Error('@cf/baai/bge-m3 returned no embedding data');
  const vec = Array.from(raw); // Float32Array → number[]
  if (vec.length !== DIMS) {
    throw new Error(`@cf/baai/bge-m3 returned ${vec.length} dimensions, expected ${DIMS}`);
  }
  return vec;
}
