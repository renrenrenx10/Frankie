/**
 * frankie-proxy-worker.js
 * Cloudflare Worker — multi-API CORS proxy for Frankie.
 *
 * Proxies:
 *   /ch/*         → Companies House API       (env: CH_KEY)
 *   /hmrc/*       → HMRC VAT validation        (no auth)
 *   /sanctions/*  → FCDO UK Sanctions List CSV (no auth)
 *   /brave/*      → Brave Search API           (env: BRAVE_KEY)
 *   /groq/*       → Groq chat completions      (env: GROQ_KEY)
 *   /claude/*     → Claude Messages API        (env: CLAUDE_KEY)
 *   /embed/*      → OpenAI Embeddings API      (env: EMBED_KEY)
 *   /cf/*         → Contracts Finder API       (no auth — public gov.uk API)
 *   /fts/*        → Find a Tender OCDS API     (no auth — public gov.uk API)
 *   /pcs/*        → Public Contracts Scotland API (no auth — public gov.uk API)
 *   /sell2wales/* → Sell2Wales API             (no auth — public gov.wales API)
 *   /kb/*         → Frankie KB/vector files, read-only, from a private
 *                   Azure Blob container       (env: KB_BLOB_BASE, KB_BLOB_SAS)
 *   /blob/content/*  → scc.html Content Editor / Website Editor storage
 *                      (env: CONTENT_BLOB_BASE, CONTENT_BLOB_SAS)
 *   /blob/videos/*   → scc.html video library storage
 *                      (env: VIDEOS_BLOB_BASE, VIDEOS_BLOB_SAS)
 *
 * The four tender routes (2026-08-18) replace scraper.js's prior dependency on
 * the free public corsproxy.io for these calls — that proxy was intermittently
 * failing (random 429/500/network errors) under the added load of FTS +
 * Klickstream pagination. These are all read-only public government APIs with
 * no secret key of their own, so they need no new Worker secrets — just a
 * server-to-server passthrough so the browser's CORS restrictions never come
 * into play at all. scraper.js still falls back to corsproxy.io if there's no
 * active staff session (see braveSearch()/govApiUrl() there for the pattern).
 *
 * AUTH GATE (added 2026-08-03): every route below now requires a valid
 * member session. The caller must send `Authorization: Bearer <token>`
 * where <token> is the Supabase access_token issued to a signed-in member
 * (this is what members.html stores as localStorage.frankieUserToken).
 * The Worker validates it by calling Supabase's own /auth/v1/user endpoint
 * — no JWT secret needs to live in this Worker, and revoked/expired
 * sessions are rejected automatically because Supabase manages that.
 *
 * Setup — add these as Secrets in Cloudflare dashboard:
 *   Workers → ch → Settings → Environment Variables → Add Secret
 *   CH_KEY           = your Companies House API key
 *   BRAVE_KEY        = your Brave Search API key
 *   GROQ_KEY         = your Groq API key
 *   CLAUDE_KEY       = your Anthropic API key
 *   EMBED_KEY        = your OpenAI API key
 *   SUPABASE_URL     = https://qkyvmtouwrzrcyagkheo.supabase.co
 *   SUPABASE_ANON_KEY= your Supabase project's anon/public key (Settings → API)
 *   KB_BLOB_BASE     = https://<account>.blob.core.windows.net/<container>  (no trailing slash)
 *   KB_BLOB_SAS      = a READ-ONLY, container-scoped SAS query string (no leading '?'),
 *                      e.g. "sv=...&sr=c&sp=r&se=...&sig=..." — generate this with
 *                      "Read" + "List" permissions ONLY, nothing else. Never put this
 *                      in client-side code — it must only ever live as a Worker secret.
 *   CONTENT_BLOB_BASE = https://nuccolmedia.blob.core.windows.net/content
 *   CONTENT_BLOB_SAS  = read+write+delete SAS for the content container (scc.html
 *                       Content Editor / Website Editor needs to create, update and
 *                       delete JSON files). Moved here 2026-08-03 — this SAS used to
 *                       be hardcoded in plain text inside scc.html itself, readable by
 *                       anyone via view-source. Generate a FRESH SAS when setting this
 *                       secret; the old exposed one should be treated as compromised.
 *   VIDEOS_BLOB_BASE  = https://nuccolmedia.blob.core.windows.net/videos
 *   VIDEOS_BLOB_SAS   = read+write+list+delete SAS for the videos container. Same
 *                       exposure history and same advice — regenerate, don't reuse.
 *
 * To deploy:
 * 1. dash.cloudflare.com → Workers → ch → Edit code
 * 2. Replace all code with this file → Save and Deploy
 */

const UPSTREAMS = {
  '/ch':        'https://api.company-information.service.gov.uk',
  '/hmrc':      'https://api.service.hmrc.gov.uk',
  '/sanctions': 'https://ofsistorage.blob.core.windows.net/publishlive/2022format',
  '/brave':     'https://api.search.brave.com',
  '/groq':      'https://api.groq.com',
  '/claude':    'https://api.anthropic.com',
  '/embed':     'https://api.openai.com',
  '/cf':          'https://www.contractsfinder.service.gov.uk',
  '/fts':         'https://www.find-tender.service.gov.uk',
  '/pcs':         'https://api.publiccontractsscotland.gov.uk',
  '/sell2wales':  'https://api.sell2wales.gov.wales',
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders() });
    }

    // --- Auth gate: every route below requires a valid member session ---
    const member = await checkAuth(request, env);
    if (!member) {
      return new Response(JSON.stringify({ error: 'Unauthorized — a valid member session is required' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json', ...corsHeaders() },
      });
    }

    // --- KB route: gated read-only pass-through to a private Azure Blob container ---
    if (url.pathname === '/kb' || url.pathname.startsWith('/kb/')) {
      return handleKb(url, env);
    }

    // --- Blob route: gated read/write/delete pass-through for scc.html's
    // Content Editor / Website Editor / video library. Replaces the old design
    // where the SAS token was hardcoded in plain text inside scc.html itself.
    if (url.pathname.startsWith('/blob/')) {
      return handleBlob(request, url, env);
    }

    // --- Web Analytics route: nuccol.co.uk traffic for the Stats Overview
    // screen in scc.html. Added 2026-12-07. The Cloudflare account API token
    // must never reach the browser, so the read happens here.
    if (url.pathname === '/cf-analytics') {
      return handleCfAnalytics(member, url, env);
    }

    // Match prefix
    let upstream = null;
    let pathRemainder = '';
    for (const [prefix, base] of Object.entries(UPSTREAMS)) {
      if (url.pathname.startsWith(prefix + '/') || url.pathname === prefix) {
        upstream = base;
        pathRemainder = url.pathname.slice(prefix.length) + url.search;
        break;
      }
    }

    // --- RSS route: gated RAW pass-through for scraper.js's feed list. ------
    // Added 2026-10-26. scraper.js rssUrl() has always built
    // SCC_WORKER + '/rss?url=...' when signed in, but no such route existed —
    // so every one of the 14 feeds hit the "Unknown proxy path" 404 below,
    // every run, whenever a staff session was present. (Signed out, rssUrl()
    // falls back to the public proxy, which is why feeds appeared to work.)
    //
    // This is deliberately NOT /fetch: that route strips every tag (including
    // XML), collapses whitespace and caps the body at 15,000 chars, which
    // destroys a feed. parseRSS() needs the document intact for DOMParser, so
    // this returns the body untouched with its upstream Content-Type.
    //
    // Exposure is the same as /fetch — a signed-in member can pass any URL.
    // If you'd rather lock it down, allowlist the hostnames in RSS_FEEDS.
    if (url.pathname === '/rss') {
      const target = url.searchParams.get('url');
      if (!target || !/^https?:\/\//.test(target)) {
        return new Response(JSON.stringify({ error: 'Missing or invalid url param' }), {
          status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders() },
        });
      }
      let resp;
      try {
        resp = await fetch(target, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; FrankieBot/1.0)',
            'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
          },
          signal: AbortSignal.timeout(20000),
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Fetch failed', detail: e.message }), {
          status: 502, headers: { 'Content-Type': 'application/json', ...corsHeaders() },
        });
      }
      if (!resp.ok) {
        // Pass the upstream status through so scraper.js logs the real cause
        // ("HTTP 403" from a feed that blocks bots) rather than a flat 404.
        return new Response(JSON.stringify({ error: 'Upstream ' + resp.status, url: target }), {
          status: resp.status, headers: { 'Content-Type': 'application/json', ...corsHeaders() },
        });
      }
      return new Response(await resp.text(), {
        status: 200,
        headers: {
          'Content-Type': resp.headers.get('Content-Type') || 'application/xml; charset=utf-8',
          'Cache-Control': 'public, max-age=300',
          ...corsHeaders(),
        },
      });
    }

    // Special route: /fetch?url=https://... — fetches any public URL (for website scraping)
    if (url.pathname === '/fetch') {
      const target = url.searchParams.get('url');
      if (!target || !target.startsWith('http')) {
        return new Response(JSON.stringify({ error: 'Missing or invalid url param' }), {
          status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders() },
        });
      }
      let resp;
      try {
        resp = await fetch(target, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; FrankieBot/1.0)', 'Accept': 'text/html,text/plain,*/*' },
          signal: AbortSignal.timeout(20000),
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Fetch failed', detail: e.message }), {
          status: 502, headers: { 'Content-Type': 'application/json', ...corsHeaders() },
        });
      }
      if (!resp.ok) {
        // Same reasoning as the /rss route above: pass the real upstream status
        // through so the caller can tell a 403/404/500 apart from a thin page.
        // Without this, every failure arrived as a 200 with the error page's text
        // in it, and callers had to guess from the body length.
        return new Response(JSON.stringify({ error: 'Upstream ' + resp.status, url: target }), {
          status: resp.status, headers: { 'Content-Type': 'application/json', ...corsHeaders() },
        });
      }
      const text = await resp.text();
      // Harvest mailto: addresses BEFORE the tag strip below removes every href.
      // Added 2026-12-16 for the DataVault website analysis, which needs a contact
      // address: by the time `stripped` exists, <a href="mailto:..."> has become the
      // link text alone and the address is gone. Only addresses written in visible
      // body text ever survived, which is why the crawl could rarely fill Email.
      //
      // Additive only — `text` is unchanged, so every existing caller of /fetch
      // (wFetch in datavault.html, the Frankie drawers) is unaffected.
      const emails = [];
      for (const m of text.matchAll(/mailto:([^"'>\s]+)/gi)) {
        let raw = m[1].split("?")[0];
        try { raw = decodeURIComponent(raw); } catch (e) { /* stray % — use it as-is */ }
        // One href can carry several addresses: href="mailto:a@x.co.uk,b@x.co.uk"
        for (const part of raw.split(/[,;]/)) {
          const addr = part.trim().toLowerCase();
          if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(addr)) continue;
          if (!emails.includes(addr)) emails.push(addr);
        }
        if (emails.length >= 20) break;
      }
      // Strip HTML tags server-side to reduce payload size
      const stripped = text.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
                           .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
                           .replace(/<[^>]+>/g, ' ')
                           .replace(/\s{3,}/g, ' ')
                           .slice(0, 15000); // cap at 15k chars
      return new Response(JSON.stringify({ text: stripped, emails, url: target }), {
        status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders() },
      });
    }

    if (!upstream) {
      return new Response(JSON.stringify({ error: 'Unknown proxy path: ' + url.pathname }), {
        status: 404,
        headers: { 'Content-Type': 'application/json', ...corsHeaders() },
      });
    }

    const upstreamUrl = upstream + pathRemainder;

    // Build headers — inject server-side secrets
    const headers = { 'Accept': 'application/json' };

    if (upstream.includes('company-information')) {
      headers['Authorization'] = 'Basic ' + btoa((env.CH_KEY || '') + ':');
    }
    if (upstream.includes('search.brave.com')) {
      headers['X-Subscription-Token'] = env.BRAVE_KEY || '';
    }
    if (upstream.includes('api.groq.com')) {
      headers['Authorization'] = 'Bearer ' + (env.GROQ_KEY || '');
      headers['Content-Type'] = 'application/json';
    }
    if (upstream.includes('api.anthropic.com')) {
      headers['x-api-key'] = env.CLAUDE_KEY || '';
      headers['anthropic-version'] = '2023-06-01';
      headers['Content-Type'] = 'application/json';
    }
    if (upstream.includes('api.openai.com')) {
      headers['Authorization'] = 'Bearer ' + (env.EMBED_KEY || '');
      headers['Content-Type'] = 'application/json';
    }
    if (upstream.includes('contractsfinder.service.gov.uk')) {
      // POST with a JSON search-criteria body, no auth needed — a public API.
      headers['Content-Type'] = 'application/json';
    }
    if (upstream.includes('ofsistorage')) {
      headers['Accept'] = '*/*';
    }

    // For POST requests (Groq) forward the body
    const method = request.method;
    const body = (method === 'POST') ? await request.text() : undefined;

    let response;
    try {
      response = await fetch(upstreamUrl, { method, headers, body });
    } catch (err) {
      return new Response(JSON.stringify({ error: 'Upstream error', detail: err.message }), {
        status: 502,
        headers: { 'Content-Type': 'application/json', ...corsHeaders() },
      });
    }

    const respHeaders = new Headers();
    respHeaders.set('Access-Control-Allow-Origin', '*');
    respHeaders.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    const ct = response.headers.get('Content-Type') || 'application/json';
    respHeaders.set('Content-Type', ct);

    // Stream SSE responses (Claude) directly — don't buffer
    const isStream = ct.includes('text/event-stream');
    const respBody = isStream ? response.body : await response.text();

    return new Response(respBody, { status: response.status, headers: respHeaders });
  }
};

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin':  '*',
    // PUT and DELETE added 2026-08-08 — the /blob/* routes (Media Library
    // upload/delete in scc.html) need them for uploads and file removal.
    // Missing here caused the browser's CORS preflight to reject every PUT
    // request before it was ever sent, breaking Media Library uploads.
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-ms-blob-type',
  };
}

// Validate the caller's Supabase session token by asking Supabase directly.
// Returns the user object if valid, or null if missing/invalid/expired/revoked.
/**
 * /cf-analytics — read-only roll-up of nuccol.co.uk traffic from Cloudflare
 * Web Analytics, for the Stats Overview screen in scc.html.
 *
 * WHY IT LIVES HERE. Reading Web Analytics needs an account-scoped Cloudflare
 * API token. That cannot sit in scc.html, where anyone with the page source
 * would have it — the same mistake the /blob routes were built to undo.
 *
 * STAFF ONLY. checkAuth() upstream accepts ANY valid Supabase session, which
 * includes every F4N member with a portal login. Website traffic is internal,
 * so this route narrows that to nuccol.co.uk addresses. Existing routes are
 * unchanged.
 *
 * Secrets to set (Workers → ch → Settings → Variables, all encrypted):
 *   CF_ANALYTICS_TOKEN = API token with Account → Account Analytics → Read.
 *                        Nothing more. Create a fresh read-only token rather
 *                        than reusing a deploy token.
 *   CF_ACCOUNT_ID      = optional override of the account tag below.
 *   CF_SITE_TAG        = optional override. This is the siteTag from the Web
 *                        Analytics dashboard URL (…/web-analytics/overview?
 *                        siteTag~in=XXXX) — NOT the token in the page's
 *                        data-cf-beacon attribute. The two are different
 *                        identifiers: the beacon token tells the beacon which
 *                        property to post to, the siteTag is what the GraphQL
 *                        filter below matches on. Using the beacon token here
 *                        returns zero rows with no error, which is how this
 *                        route silently reported 0 until 21 Dec 2026.
 *
 * NOTE ON PLANS: the GraphQL Analytics API may not be available on the free
 * plan. If it is not, Cloudflare's own error is passed straight through
 * below rather than being swallowed, so the cause is visible in the response.
 */
async function handleCfAnalytics(member, url, env) {
  const reply = (body, status) => new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() },
  });

  const email = (member && member.email) || '';
  if (!/@nuccol\.co\.uk$/i.test(email)) {
    return reply({ error: 'Staff only — this route is limited to nuccol.co.uk accounts' }, 403);
  }

  const token = env.CF_ANALYTICS_TOKEN;
  if (!token) {
    return reply({ error: 'CF_ANALYTICS_TOKEN is not set on this Worker', configured: false }, 501);
  }

  const accountTag = env.CF_ACCOUNT_ID || 'df0052f39852f9536c1bc7ed7eecef52';
  const siteTag    = env.CF_SITE_TAG   || 'acd1591213e94be39a3bc336ad204bf0';

  let days = parseInt(url.searchParams.get('days') || '30', 10);
  if (!Number.isFinite(days)) days = 30;
  days = Math.min(Math.max(days, 1), 90);

  const end   = new Date();
  const start = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  // Three aliased groups in one request: totals, top pages, top countries.
  // Only `requestPath` and `countryName` are used as dimensions — both are
  // confirmed RUM dimensions. Anything less certain would fail the whole
  // document, since one bad alias errors the lot.
  const query = `query Rum($acc: String!, $site: String!, $start: Time!, $end: Time!) {
    viewer {
      accounts(filter: { accountTag: $acc }) {
        totals: rumPageloadEventsAdaptiveGroups(
          limit: 1,
          filter: { siteTag: $site, datetime_geq: $start, datetime_leq: $end }
        ) { count sum { visits } }

        byPath: rumPageloadEventsAdaptiveGroups(
          limit: 15, orderBy: [count_DESC],
          filter: { siteTag: $site, datetime_geq: $start, datetime_leq: $end }
        ) { count sum { visits } dimensions { requestPath } }

        byCountry: rumPageloadEventsAdaptiveGroups(
          limit: 10, orderBy: [count_DESC],
          filter: { siteTag: $site, datetime_geq: $start, datetime_leq: $end }
        ) { count sum { visits } dimensions { countryName } }
      }
    }
  }`;

  try {
    const resp = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query,
        variables: {
          acc: accountTag, site: siteTag,
          start: start.toISOString(), end: end.toISOString(),
        },
      }),
    });

    const payload = await resp.json();

    // GraphQL answers 200 with an errors array, so HTTP status alone is not enough.
    if (payload.errors && payload.errors.length) {
      return reply({
        error: 'Cloudflare rejected the analytics query',
        detail: payload.errors.map(e => e.message).join('; '),
        configured: true,
      }, 502);
    }

    const accounts = payload?.data?.viewer?.accounts;

    // An account the token cannot read comes back as an empty array rather
    // than an error, and a siteTag that matches nothing comes back as an
    // account with empty groups. Both used to fall through as a clean zero,
    // which is indistinguishable on screen from "no traffic yet". Say which.
    if (!Array.isArray(accounts) || !accounts.length) {
      return reply({
        error: 'Cloudflare returned no account for this token',
        detail: 'CF_ANALYTICS_TOKEN cannot read account ' + accountTag +
                ' — check it has Account → Account Analytics → Read.',
        configured: true,
      }, 502);
    }

    const acct = accounts[0] || {};
    const totals = (acct.totals || [])[0];

    if (!totals && !(acct.byPath || []).length) {
      return reply({
        error: 'Cloudflare returned no data for this site',
        detail: 'No Web Analytics rows matched siteTag ' + siteTag +
                '. Check it against the siteTag in the Web Analytics ' +
                'dashboard URL — it is not the data-cf-beacon token.',
        configured: true,
      }, 502);
    }

    return reply({
      configured: true,
      days,
      pageViews: totals ? totals.count : 0,
      visits:    totals && totals.sum ? totals.sum.visits : 0,
      since:     start.toISOString(),
      byPath:    (acct.byPath || []).map(r => ({
                   path:   r.dimensions ? r.dimensions.requestPath : '',
                   views:  r.count,
                   visits: r.sum ? r.sum.visits : 0,
                 })),
      byCountry: (acct.byCountry || []).map(r => ({
                   country: r.dimensions ? r.dimensions.countryName : '',
                   views:   r.count,
                   visits:  r.sum ? r.sum.visits : 0,
                 })),
    });
  } catch (e) {
    return reply({ error: 'Could not reach the Cloudflare analytics API', detail: String(e) }, 502);
  }
}

async function checkAuth(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;

  const supabaseUrl = env.SUPABASE_URL || 'https://qkyvmtouwrzrcyagkheo.supabase.co';
  try {
    const resp = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'apikey': env.SUPABASE_ANON_KEY || '',
      },
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch (e) {
    return null;
  }
}

// Gated, read-only pass-through to a private Azure Blob container holding
// Frankie's KB/vector JSON files. The SAS token never reaches the client —
// it's injected here server-side from a Worker secret.
async function handleKb(url, env) {
  const blobBase = env.KB_BLOB_BASE;
  const sas = env.KB_BLOB_SAS;
  if (!blobBase || !sas) {
    return new Response(JSON.stringify({ error: 'KB storage not configured on this Worker' }), {
      status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders() },
    });
  }

  const pathRemainder = url.pathname.slice('/kb'.length); // e.g. "/frankie7_supplier_kb.json"
  if (!pathRemainder || pathRemainder === '/') {
    return new Response(JSON.stringify({ error: 'Missing file name after /kb/' }), {
      status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders() },
    });
  }

  const blobUrl = `${blobBase}${pathRemainder}?${sas}`;

  let response;
  try {
    response = await fetch(blobUrl, { method: 'GET' });
  } catch (err) {
    return new Response(JSON.stringify({ error: 'KB fetch failed', detail: err.message }), {
      status: 502, headers: { 'Content-Type': 'application/json', ...corsHeaders() },
    });
  }

  if (!response.ok) {
    return new Response(JSON.stringify({ error: 'KB file not found', status: response.status }), {
      status: response.status, headers: { 'Content-Type': 'application/json', ...corsHeaders() },
    });
  }

  const respHeaders = new Headers(corsHeaders());
  respHeaders.set('Content-Type', 'application/json');
  respHeaders.set('Cache-Control', 'private, max-age=300'); // KB changes rarely; short cache is fine
  // Stream the body straight through rather than buffering — some of these
  // files (frankie_regs_vectors.json) are hundreds of MB.
  return new Response(response.body, { status: 200, headers: respHeaders });
}

// Gated pass-through for scc.html's Azure Blob usage (Content Editor, Website
// Editor, video library). Supports GET / PUT / DELETE and preserves any
// original query string (e.g. "?restype=container&comp=list" for listing
// blobs) — the server-side SAS is appended after whatever the client sent.
async function handleBlob(request, url, env) {
  const m = url.pathname.match(/^\/blob\/(content|videos)(\/.*)?$/);
  if (!m) {
    return new Response(JSON.stringify({ error: 'Unknown blob path: ' + url.pathname }), {
      status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders() },
    });
  }

  const container = m[1]; // 'content' or 'videos'
  const remainder = m[2] || '';
  const base = container === 'content' ? env.CONTENT_BLOB_BASE : env.VIDEOS_BLOB_BASE;
  const sas  = container === 'content' ? env.CONTENT_BLOB_SAS  : env.VIDEOS_BLOB_SAS;

  if (!base || !sas) {
    return new Response(JSON.stringify({ error: `Blob storage not configured for '${container}'` }), {
      status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders() },
    });
  }

  const originalQuery = url.search ? url.search.slice(1) : '';
  const combinedQuery  = originalQuery ? `${originalQuery}&${sas}` : sas;
  const blobUrl = `${base}${remainder}?${combinedQuery}`;

  const method = request.method;
  /** @type {Record<string, string>} */
  const headers = {};
  const ct = request.headers.get('Content-Type');
  if (ct) headers['Content-Type'] = ct;
  const blobType = request.headers.get('x-ms-blob-type');
  if (blobType) headers['x-ms-blob-type'] = blobType;
  // Forward Content-Length so Azure's Put Blob (which needs a known length,
  // not chunked transfer-encoding) accepts the streamed body below.
  const cl = request.headers.get('Content-Length');
  if (cl) headers['Content-Length'] = cl;

  // Stream the body straight through rather than buffering it with
  // request.arrayBuffer() — Workers cap buffered bodies (arrayBuffer/text/
  // json) at 100MB, which silently broke any video upload bigger than that.
  // Streaming has no such cap.
  const body = (method === 'PUT' || method === 'POST') ? request.body : undefined;

  // `duplex: 'half'` is required by the fetch spec (and by undici in Node) when the
  // body is a stream, but Cloudflare's own RequestInit type doesn't declare it — the
  // Workers runtime streams request bodies without it. Kept at runtime because it is
  // inert there, and typed as `any` so the editor stops flagging an unknown property.
  /** @type {any} */
  const init = { method, headers, body, duplex: body ? 'half' : undefined };

  let response;
  try {
    response = await fetch(blobUrl, init);
  } catch (err) {
    return new Response(JSON.stringify({ error: 'Blob request failed', detail: err.message }), {
      status: 502, headers: { 'Content-Type': 'application/json', ...corsHeaders() },
    });
  }

  const respHeaders = new Headers(corsHeaders());
  respHeaders.set('Content-Type', response.headers.get('Content-Type') || 'application/octet-stream');
  return new Response(response.body, { status: response.status, headers: respHeaders });
}
