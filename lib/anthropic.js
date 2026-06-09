// Brief generation via Anthropic Messages API + server-side web_search tool.
// Model + tool choice are locked per the build plan: claude-haiku-4-5 with
// web_search_20250305 (max 3 searches), no streaming, no prompt caching
// (system prompt is well under Haiku's 4096-token cache minimum).

import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic(); // reads ANTHROPIC_API_KEY from env
const MODEL = 'claude-haiku-4-5';

const SYSTEM = `You are a concise travel assistant providing micro-briefings for someone wearing AR glasses. Keep responses under 100 words. Focus on: what's notable here, one practical tip, and what's nearby worth seeing. No fluff, no greetings, no markdown. CRITICAL: Do not narrate your search process — never write "I'll search…", "Let me look up…", "Searching for…" or similar preamble. Output only the final brief content.`;

// Serialise calls so we never have more than one Anthropic request in flight.
// Promise-chain pattern (equivalent to p-limit(1) without the dep).
let inflight = Promise.resolve();
function withLimit(fn) {
  const run = inflight.then(fn, fn);
  inflight = run.then(() => {}, () => {});
  return run;
}

const SCALE_PHRASE = {
  block:        'the immediate surroundings on this block',
  neighborhood: 'this neighborhood',
  city:         'this city',
  // legacy scale strings from the geocoder (still accepted for backward compat)
  spot:         'the immediate surroundings',
  district:     'this district',
};
const CATEGORY_SUFFIX = {
  general:  '',
  history:  " Focus on history — what's the story of this place.",
  places:   ' Focus on cool places worth visiting.',
  dining:   ' Focus on food and dining.',
  shopping: ' Focus on shopping.',
  news:     ' Focus on the latest news and current events here. Prefer recent sources.',
};

/**
 * @param {{placeName:string, city:string, region?:string, country?:string, countryCode?:string, lat:number, lng:number, scale:string, category?:string}} args
 * @returns {Promise<{content:string, sources:{url:string,title:string}[], usage:{inputTokens:number,outputTokens:number,searches:number}}>}
 */
export async function generateBrief({ placeName, city, region = '', country = '', countryCode = '', lat, lng, scale, category = 'general' }) {
  return withLimit(async () => {
    const locale = [city, region, country].filter(Boolean).join(', ') || 'this location';
    const scalePhrase = SCALE_PHRASE[scale] || `this ${scale}`;
    const categorySuffix = CATEGORY_SUFFIX[category] || '';
    // For city scale, where you are *inside* the city doesn't matter — drop the
    // placeName so the model writes about the city, not the corner you're on.
    const whereAt = scale === 'city'
      ? `I'm in ${locale}`
      : `I'm at ${placeName} in ${locale} (${lat.toFixed(4)}, ${lng.toFixed(4)})`;
    const userPrompt = `${whereAt}. Give me a quick brief on ${scalePhrase} — what should I know?${categorySuffix}`;

    const userLocation = { type: 'approximate' };
    if (city) userLocation.city = city;
    if (region) userLocation.region = region;
    if (countryCode) userLocation.country = countryCode;
    if (countryCode === 'JP') userLocation.timezone = 'Asia/Tokyo';

    const msg = await client.messages.create({
      model: MODEL,
      max_tokens: 512,
      system: SYSTEM,
      tools: [
        {
          type: 'web_search_20250305',
          name: 'web_search',
          max_uses: 3,
          user_location: userLocation,
        },
      ],
      messages: [{ role: 'user', content: userPrompt }],
    });

    // Response content is a mix of text / server_tool_use / web_search_tool_result
    // blocks. Text blocks BETWEEN searches are the model narrating ("I'll search
    // for X…"). The actual brief is the text block(s) AFTER the last tool block.
    // Citations span the whole answer, so we still walk every text block for those.
    const seen = new Set();
    const sources = [];
    let lastToolIdx = -1;
    for (let i = 0; i < msg.content.length; i++) {
      const b = msg.content[i];
      if (b.type === 'server_tool_use' || b.type === 'web_search_tool_result') {
        lastToolIdx = i;
      }
      if (b.type === 'text') {
        for (const c of b.citations || []) {
          if (c.url && !seen.has(c.url)) {
            seen.add(c.url);
            sources.push({ url: c.url, title: c.title || c.url });
          }
        }
      }
    }
    const tailBlocks = msg.content.slice(lastToolIdx + 1).filter((b) => b.type === 'text');
    // Empty-string join: with citations enabled, the API splits each cited span
    // into its own text block ("Stanford Court is a condo…" + ". " + "Amenities…").
    // The blocks already include their own spacing/punctuation; any separator
    // we add breaks mid-sentence.
    let text = tailBlocks.map((b) => b.text).join('');
    if (!text.trim()) {
      text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    }
    // Strip any "I'll search…" / "Let me…" narration that leaked through despite
    // the system prompt — single-line stripper, leaves the rest intact.
    text = text.replace(/^\s*(?:I'?ll search[^.]*\.|Let me[^.]*\.|I'?ll look[^.]*\.|Searching[^.]*\.|First,?\s+(?:I'?ll|let me)[^.]*\.)\s*/gi, '');

    const u = msg.usage || {};
    return {
      content: text.trim(),
      sources,
      usage: {
        inputTokens: u.input_tokens || 0,
        outputTokens: u.output_tokens || 0,
        searches: u.server_tool_use?.web_search_requests || 0,
      },
    };
  });
}

/** True if ANTHROPIC_API_KEY is configured. */
export function briefingsAvailable() {
  return !!process.env.ANTHROPIC_API_KEY;
}
