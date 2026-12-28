import { describe, expect, it, vi, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { Session } from '../../src/router/session.js';
import { AuthError, TransportError } from '../../src/router/errors.js';

const HOST = '192.0.2.1';
const LOGIN = 'admin';
const PASSWORD = 'p4ssw0rd';
const REALM = 'Keenetic Test';
const CHALLENGE = 'abcdef0123456789';
const COOKIE_NAME = 'Xk3nD0mMy';

function expectedKey(): string {
  const md5 = createHash('md5').update(`${LOGIN}:${REALM}:${PASSWORD}`).digest('hex');
  return createHash('sha256').update(`${CHALLENGE}${md5}`).digest('hex');
}

function challengeResponse(): Response {
  return new Response(null, {
    status: 401,
    headers: {
      'X-NDM-Realm': REALM,
      'X-NDM-Challenge': CHALLENGE,
      'Set-Cookie': `${COOKIE_NAME}=sid-1; Path=/; Max-Age=300; HttpOnly`
    }
  });
}

afterEach(() => vi.restoreAllMocks());


describe('Session authentication', () => {
  it('reads realm and challenge, posts the derived key, then replays the request', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      calls.push({ url: u, init });
      if (u.endsWith('/auth') && init?.method !== 'POST') return challengeResponse();
      if (u.endsWith('/auth')) return new Response(null, { status: 200 });
      if (calls.filter(c => c.url.endsWith('/rci/show/version')).length === 1) {
        return new Response(null, { status: 401 });
      }
      return new Response(JSON.stringify({ title: '5.1.3' }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const session = new Session({ host: HOST, login: LOGIN, password: PASSWORD });
    const res = await session.request('GET', '/rci/show/version');

    expect(res.status).toBe(200);
    const authPost = calls.find(c => c.url.endsWith('/auth') && c.init?.method === 'POST');
    expect(authPost).toBeDefined();
    expect(JSON.parse(String(authPost!.init!.body))).toEqual({
      login: LOGIN,
      password: expectedKey()
    });
  });

  it('sends back the randomly named session cookie', async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/auth') && init?.method !== 'POST') return challengeResponse();
      if (u.endsWith('/auth')) return new Response(null, { status: 200 });
      const cookie = new Headers(init?.headers).get('cookie');
      return new Response(JSON.stringify({ cookie }), { status: cookie ? 200 : 401 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const session = new Session({ host: HOST, login: LOGIN, password: PASSWORD });
    const res = await session.request('GET', '/rci/show/version');
    expect(await res.json()).toEqual({ cookie: `${COOKIE_NAME}=sid-1` });
  });

  it('fails with a clear error when the challenge headers are absent (KeenDNS)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 401 }))
    );

    const session = new Session({ host: HOST, login: LOGIN, password: PASSWORD });
    await expect(session.request('GET', '/rci/show/version')).rejects.toThrow(AuthError);
    await expect(session.request('GET', '/rci/show/version')).rejects.toThrow(/KeenDNS|remote/i);
  });

  it('reports rejected credentials distinctly from a missing challenge', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith('/auth') && init?.method !== 'POST') return challengeResponse();
        return new Response(null, { status: 401 });
      })
    );

    const session = new Session({ host: HOST, login: LOGIN, password: PASSWORD });
    await expect(session.request('GET', '/rci/show/version')).rejects.toThrow(/rejected credentials/i);
  });

  it('tries HTTPS first for bare hosts and reuses it without logging errors', async () => {
    const seenUrls: string[] = [];
    const logs: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        seenUrls.push(String(url));
        return new Response('{"ok":true}', { status: 200 });
      })
    );

    const session = new Session({
      host: 'example.keenetic.link',
      login: LOGIN,
      password: PASSWORD,
      log: msg => logs.push(msg)
    });
    await session.request('GET', '/rci/a');
    await session.request('GET', '/rci/b');

    expect(seenUrls).toEqual([
      'https://example.keenetic.link/rci/a',
      'https://example.keenetic.link/rci/b'
    ]);
    expect(logs).toEqual([]);
  });

  it('falls back to HTTP when HTTPS fails, logs it, and reuses HTTP thereafter', async () => {
    const seenUrls: string[] = [];
    const logs: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        const u = String(url);
        seenUrls.push(u);
        if (u.startsWith('https://')) {
          throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
        }
        return new Response('{"ok":true}', { status: 200 });
      })
    );

    const session = new Session({
      host: '192.168.1.1',
      login: LOGIN,
      password: PASSWORD,
      log: msg => logs.push(msg)
    });
    expect((await session.request('GET', '/rci/a')).status).toBe(200);
    expect((await session.request('GET', '/rci/b')).status).toBe(200);

    expect(seenUrls).toEqual([
      'https://192.168.1.1/rci/a',
      'http://192.168.1.1/rci/a',
      'http://192.168.1.1/rci/b'
    ]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('HTTPS');
    expect(logs[0]).toContain('ECONNREFUSED');
    expect(logs[0]).toContain('falling back to HTTP');
  });

  it('logs both HTTPS and HTTP failures and throws TransportError when neither connects', async () => {
    const logs: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        const u = String(url);
        if (u.startsWith('https://')) {
          throw new TypeError('fetch failed', { cause: { code: 'EPROTO' } });
        }
        throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      })
    );

    const session = new Session({
      host: '192.168.1.1',
      login: LOGIN,
      password: PASSWORD,
      log: msg => logs.push(msg)
    });
    const error = await session.request('GET', '/rci/a').catch(err => err);

    expect(error).toBeInstanceOf(TransportError);
    expect((error as Error).message).toContain('EPROTO');
    expect((error as Error).message).toContain('ECONNREFUSED');
    expect(logs).toHaveLength(2);
    expect(logs[0]).toContain('HTTPS');
    expect(logs[0]).toContain('EPROTO');
    expect(logs[1]).toContain('HTTP');
    expect(logs[1]).toContain('ECONNREFUSED');
  });
});

describe('Session retry behaviour', () => {
  it('raises AuthError on a second consecutive 401 instead of looping', async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/auth')) {
        return init?.method === 'POST' ? new Response(null, { status: 200 }) : challengeResponse();
      }
      return new Response(null, { status: 401 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const session = new Session({ host: HOST, login: LOGIN, password: PASSWORD });
    await expect(session.request('GET', '/rci/show/version')).rejects.toThrow(AuthError);

    const dataCalls = fetchMock.mock.calls.filter(c => String(c[0]).includes('/rci/')).length;
    expect(dataCalls).toBe(2);
  });

  it('single-flight: three concurrent expired requests trigger exactly one POST /auth', async () => {
    let authPosts = 0;
    const seen = new Set<string>();
    let releaseAuth!: () => void;
    const authGate = new Promise<void>(resolve => {
      releaseAuth = resolve;
    });
    let authPostStarted!: () => void;
    const onAuthPost = new Promise<void>(resolve => {
      authPostStarted = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith('/auth')) {
          if (init?.method === 'POST') {
            authPosts += 1;
            authPostStarted();
            await authGate;
            return new Response(null, { status: 200 });
          }
          return challengeResponse();
        }
        if (!seen.has(u)) {
          seen.add(u);
          return new Response(null, { status: 401 });
        }
        return new Response('{"ok":true}', { status: 200 });
      })
    );

    const session = new Session({ host: HOST, login: LOGIN, password: PASSWORD });
    const pending = Promise.all([
      session.request('GET', '/rci/a'),
      session.request('GET', '/rci/b'),
      session.request('GET', '/rci/c')
    ]);
    await onAuthPost;
    releaseAuth();
    const results = await pending;

    expect(results.map(r => r.status)).toEqual([200, 200, 200]);
    expect(authPosts).toBe(1);
  });

  it('a failed authentication is not cached - the next call retries it', async () => {
    let authPosts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith('/auth')) {
          if (init?.method === 'POST') {
            authPosts += 1;
            return new Response(null, { status: authPosts === 1 ? 401 : 200 });
          }
          return challengeResponse();
        }
        return authPosts >= 2
          ? new Response('{"ok":true}', { status: 200 })
          : new Response(null, { status: 401 });
      })
    );

    const session = new Session({ host: HOST, login: LOGIN, password: PASSWORD });
    await expect(session.request('GET', '/rci/a')).rejects.toThrow(AuthError);
    const res = await session.request('GET', '/rci/a');
    expect(res.status).toBe(200);
    expect(authPosts).toBe(2);
  });
});
