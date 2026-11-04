const tokenCache = new Map();

async function fetchOAuthToken(auth, timeoutMs) {
  const key = `${auth.tokenUrl}|${auth.clientId}|${auth.scope ?? ''}`;
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > Date.now() + 10_000) return cached.token;

  const params = new URLSearchParams({ grant_type: 'client_credentials' });
  if (auth.scope) params.set('scope', auth.scope);
  if (auth.audience) params.set('audience', auth.audience);
  const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (auth.clientAuth === 'body') {
    params.set('client_id', auth.clientId);
    params.set('client_secret', auth.clientSecret);
  } else {
    headers.authorization = `Basic ${Buffer.from(`${auth.clientId}:${auth.clientSecret}`).toString('base64')}`;
  }
  const res = await fetch(auth.tokenUrl, {
    method: 'POST', headers, body: params, signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`OAuth token request failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  const json = JSON.parse(text);
  if (!json.access_token) throw new Error('OAuth token response has no access_token');
  tokenCache.set(key, { token: json.access_token, expiresAt: Date.now() + (json.expires_in ?? 300) * 1000 });
  return json.access_token;
}

/** Applies an (already template-resolved) auth block to the outgoing headers/query. */
export async function applyAuth(auth, headers, query, timeoutMs) {
  if (!auth || auth === 'none' || auth.type === 'none') return;
  switch (auth.type) {
    case 'bearer':
      headers.authorization = `Bearer ${auth.token}`;
      break;
    case 'basic':
      headers.authorization = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`;
      break;
    case 'apikey':
      if (auth.in === 'query') query[auth.name] = auth.value;
      else headers[auth.name.toLowerCase()] = auth.value;
      break;
    case 'oauth2_client_credentials':
      headers.authorization = `Bearer ${await fetchOAuthToken(auth, timeoutMs)}`;
      break;
  }
}
