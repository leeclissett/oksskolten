import { describe, it, expect, vi, beforeEach } from 'vitest'
import { assertSafeUrl, classifyAddress, safeFetch } from './ssrf.js'

// Mock dns lookup
const mockLookup = vi.fn()
vi.mock('node:dns/promises', () => ({ lookup: (...args: unknown[]) => mockLookup(...args) }))

// Mock global fetch
const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

beforeEach(() => {
  vi.clearAllMocks()
  mockLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
})

// ---------------------------------------------------------------------------
// assertSafeUrl
// ---------------------------------------------------------------------------
describe('assertSafeUrl', () => {
  describe('protocol checks', () => {
    it('allows http', async () => {
      await expect(assertSafeUrl('http://example.com')).resolves.toBeUndefined()
    })

    it('allows https', async () => {
      await expect(assertSafeUrl('https://example.com')).resolves.toBeUndefined()
    })

    it('blocks ftp', async () => {
      await expect(assertSafeUrl('ftp://example.com')).rejects.toThrow('disallowed protocol')
    })

    it('blocks file', async () => {
      await expect(assertSafeUrl('file:///etc/passwd')).rejects.toThrow('disallowed protocol')
    })
  })

  describe('hostname checks', () => {
    it('blocks localhost', async () => {
      await expect(assertSafeUrl('http://localhost')).rejects.toThrow('private hostname')
    })

    it('blocks .local suffix', async () => {
      await expect(assertSafeUrl('http://myhost.local')).rejects.toThrow('private hostname')
    })

    it.each(['http://localhost./', 'http://LOCALHOST./', 'http://myhost.local./', 'http://service.internal./'])(
      'blocks %s (trailing dot)',
      async (url) => {
        await expect(assertSafeUrl(url)).rejects.toThrow('private hostname')
      },
    )

    it('blocks .internal suffix', async () => {
      await expect(assertSafeUrl('http://service.internal')).rejects.toThrow('private hostname')
    })
  })

  describe('IP literal checks', () => {
    it.each([
      ['http://127.0.0.1', '127.0.0.1'],
      ['http://10.0.0.1', '10.0.0.1'],
      ['http://172.16.0.1', '172.16.0.1'],
      ['http://172.31.255.255', '172.31.255.255'],
      ['http://192.168.1.1', '192.168.1.1'],
      ['http://169.254.0.1', '169.254.0.1'],
      ['http://0.0.0.0', '0.0.0.0'],
    ])('blocks private IPv4 %s', async (url) => {
      await expect(assertSafeUrl(url)).rejects.toThrow('private IP')
    })

    it('blocks IPv6 loopback [::1]', async () => {
      await expect(assertSafeUrl('http://[::1]')).rejects.toThrow('private IP')
    })

    it('blocks IPv6 fc00::', async () => {
      await expect(assertSafeUrl('http://[fc00::1]')).rejects.toThrow('private IP')
    })

    it('blocks IPv6 fe80:: link-local', async () => {
      await expect(assertSafeUrl('http://[fe80::1]')).rejects.toThrow('private IP')
    })

    it('allows public IPv4', async () => {
      await expect(assertSafeUrl('http://93.184.216.34')).resolves.toBeUndefined()
    })

    it('does not call DNS for IP literals', async () => {
      await assertSafeUrl('http://93.184.216.34')
      expect(mockLookup).not.toHaveBeenCalled()
    })
  })

  describe('DNS resolution checks', () => {
    it('blocks hostname resolving to private IP', async () => {
      mockLookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
      await expect(assertSafeUrl('http://evil.com')).rejects.toThrow(
        'resolves to private IP',
      )
    })

    it('allows hostname resolving to public IP', async () => {
      mockLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
      await expect(assertSafeUrl('http://example.com')).resolves.toBeUndefined()
    })

    it('tolerates DNS failure (lets fetch handle it)', async () => {
      mockLookup.mockRejectedValue(new Error('ENOTFOUND'))
      await expect(assertSafeUrl('http://nonexistent.example')).resolves.toBeUndefined()
    })
  })

  describe('edge: 172.x boundary', () => {
    it('allows 172.15.x.x (not private)', async () => {
      await expect(assertSafeUrl('http://172.15.0.1')).resolves.toBeUndefined()
    })

    it('blocks 172.16.0.1', async () => {
      await expect(assertSafeUrl('http://172.16.0.1')).rejects.toThrow('private IP')
    })

    it('allows 172.32.0.1 (not private)', async () => {
      await expect(assertSafeUrl('http://172.32.0.1')).resolves.toBeUndefined()
    })
  })
})

// ---------------------------------------------------------------------------
// Private IPv4 addresses written as IPv6
// ---------------------------------------------------------------------------
describe('private IPv4 addresses written as IPv6', () => {
  it.each([
    ['IPv4-mapped LAN, hex', 'http://[::ffff:c0a8:101]/'],
    ['IPv4-mapped LAN, dotted', 'http://[::ffff:192.168.1.1]/'],
    ['IPv4-mapped loopback', 'http://[::ffff:127.0.0.1]/'],
    ['IPv4-mapped loopback, hex', 'http://[::ffff:7f00:1]/'],
    ['IPv4-mapped Docker bridge', 'http://[::ffff:172.18.0.2]/'],
    ['IPv4-mapped 10/8', 'http://[::ffff:10.0.0.1]/'],
    ['IPv4-mapped metadata address', 'http://[::ffff:169.254.169.254]/latest/meta-data'],
    ['IPv4-mapped tailnet', 'http://[::ffff:100.91.220.65]:3100/'],
    ['IPv4-mapped, fully expanded', 'http://[0:0:0:0:0:ffff:c0a8:0101]/'],
    ['IPv4-mapped, upper case', 'http://[::FFFF:C0A8:101]/'],
    ['IPv4-compatible', 'http://[::192.168.1.1]/'],
    ['IPv4-translated', 'http://[::ffff:0:192.168.1.1]/'],
    ['NAT64', 'http://[64:ff9b::192.168.1.1]/'],
    ['NAT64 local-use prefix', 'http://[64:ff9b:1::c0a8:101]/'],
    ['6to4', 'http://[2002:c0a8:101::1]/'],
  ])('blocks %s (%s)', async (_name, url) => {
    await expect(assertSafeUrl(url)).rejects.toThrow('private IP')
    expect(mockLookup).not.toHaveBeenCalled()
  })

  it.each([
    'http://[::ffff:c0a8:16d]:3100/api/feeds/all',
    'http://[::ffff:645b:dc41]:3100/api/feeds/all',
  ])('does not let %s through the subscribed-feed exception', async (url) => {
    await expect(safeFetch(url, undefined, { allowPrivateNetwork: true })).rejects.toThrow('private IP')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('blocks a redirect to an IPv4-mapped private address', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'http://[::ffff:c0a8:101]/admin' } }),
    )
    await expect(safeFetch('http://example.com')).rejects.toThrow('private IP')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('blocks a name that resolves to an IPv4-mapped private address', async () => {
    mockLookup.mockResolvedValue([{ address: '::ffff:192.168.1.1', family: 6 }])
    await expect(assertSafeUrl('http://evil.example')).rejects.toThrow('resolves to private IP')
  })

  it.each([
    'http://[::ffff:93.184.216.34]/',
    'http://[64:ff9b::5db8:d822]/',
    'http://[2606:4700:4700::1111]/',
  ])('allows public address %s', async (url) => {
    await expect(assertSafeUrl(url)).resolves.toBeUndefined()
  })

  it.each([
    'http://[fe80::1]/',
    'http://[febf::1]/', // top of fe80::/10, missed by a "fe80:" prefix test
    'http://[fec0::1]/',
    'http://[ff02::1]/',
    'http://[fd7a:115c:a1e0::1]/', // Tailscale ULA
    'http://[::]/',
  ])('blocks non-public IPv6 address %s', async (url) => {
    await expect(assertSafeUrl(url)).rejects.toThrow('private IP')
  })

  it('classifies addresses', () => {
    expect(classifyAddress('93.184.216.34')).toBe('public')
    expect(classifyAddress('192.168.1.109')).toBe('private-network')
    expect(classifyAddress('100.91.220.65')).toBe('private-network')
    expect(classifyAddress('fd00::1')).toBe('private-network')
    expect(classifyAddress('127.0.0.1')).toBe('local')
    expect(classifyAddress('0.1.2.3')).toBe('local')
    expect(classifyAddress('224.0.0.1')).toBe('local')
    expect(classifyAddress('::ffff:c0a8:101')).toBe('local')
    expect(classifyAddress('fe80::1%eth0')).toBe('local')
    expect(classifyAddress('not-an-address')).toBe('local')
  })
})

// ---------------------------------------------------------------------------
// Every address a name resolves to
// ---------------------------------------------------------------------------
describe('names with several addresses', () => {
  it('asks DNS for all addresses', async () => {
    await assertSafeUrl('http://example.com')
    expect(mockLookup).toHaveBeenCalledWith('example.com', { all: true })
  })

  it('blocks a name whose second address is private', async () => {
    mockLookup.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '192.168.1.1', family: 4 },
    ])
    await expect(assertSafeUrl('http://rebind.example')).rejects.toThrow(
      'resolves to private IP 192.168.1.1',
    )
  })

  it('blocks a name whose last address is loopback over IPv6', async () => {
    mockLookup.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
      { address: '::1', family: 6 },
    ])
    await expect(assertSafeUrl('http://rebind.example')).rejects.toThrow('resolves to private IP ::1')
  })

  it('blocks a name whose second address is on the tailnet', async () => {
    mockLookup.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '100.91.220.65', family: 4 },
    ])
    await expect(assertSafeUrl('http://rebind.example')).rejects.toThrow('resolves to private IP')
  })

  it('allows a name whose addresses are all public', async () => {
    mockLookup.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ])
    await expect(assertSafeUrl('http://example.com')).resolves.toBeUndefined()
  })

  it('does not fetch when any address is private', async () => {
    mockLookup.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ])
    await expect(safeFetch('http://rebind.example')).rejects.toThrow('resolves to private IP')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('blocks a redirect to a name whose second address is private', async () => {
    mockLookup
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([
        { address: '93.184.216.34', family: 4 },
        { address: '172.18.0.2', family: 4 },
      ])
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'http://rebind.example/' } }),
    )
    await expect(safeFetch('http://example.com')).rejects.toThrow('resolves to private IP 172.18.0.2')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('subscribed feed: allows a LAN name whose addresses are all on private networks', async () => {
    mockLookup.mockResolvedValue([
      { address: '192.168.1.109', family: 4 },
      { address: '100.91.220.65', family: 4 },
    ])
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }))
    const res = await safeFetch('http://letterfeed.lan.example/api/feeds/all', undefined, {
      allowPrivateNetwork: true,
    })
    expect(res.status).toBe(200)
  })

  it('subscribed feed: still blocks a LAN name that also resolves to loopback', async () => {
    mockLookup.mockResolvedValue([
      { address: '192.168.1.109', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ])
    await expect(
      safeFetch('http://letterfeed.lan.example/api/feeds/all', undefined, { allowPrivateNetwork: true }),
    ).rejects.toThrow('resolves to private IP 127.0.0.1')
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// 100.64.0.0/10 (CGNAT, Tailscale) is a private network
// ---------------------------------------------------------------------------
describe('100.64.0.0/10', () => {
  it.each([
    'http://100.64.0.0/',
    'http://100.91.220.65:3100/',
    'http://100.100.100.100/', // Tailscale MagicDNS / local API
    'http://100.127.255.255/',
  ])('blocks %s for article links', async (url) => {
    await expect(assertSafeUrl(url)).rejects.toThrow('private IP')
    await expect(safeFetch(url)).rejects.toThrow('private IP')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each(['http://100.63.255.255/', 'http://100.128.0.0/'])(
    'allows %s (outside the range)',
    async (url) => {
      await expect(assertSafeUrl(url)).resolves.toBeUndefined()
    },
  )

  it('blocks a name that resolves into the range', async () => {
    mockLookup.mockResolvedValue([{ address: '100.91.220.65', family: 4 }])
    await expect(assertSafeUrl('http://letterfeed.home.example')).rejects.toThrow('resolves to private IP')
  })

  it('subscribed feed: allows a name that resolves into the range', async () => {
    mockLookup.mockResolvedValue([{ address: '100.91.220.65', family: 4 }])
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }))
    const res = await safeFetch('http://letterfeed.home.example/api/feeds/all', undefined, {
      allowPrivateNetwork: true,
    })
    expect(res.status).toBe(200)
  })

  it('blocks a redirect from a public URL into the range, also with the feed opt-in', async () => {
    mockFetch.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: 'http://100.91.220.65:3100/api/feeds/all' } }),
    )
    await expect(safeFetch('http://example.com')).rejects.toThrow('private IP')
    await expect(
      safeFetch('http://example.com', undefined, { allowPrivateNetwork: true }),
    ).rejects.toThrow('private IP')
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('blocks a redirect from a subscribed tailnet feed to another tailnet host', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'http://100.100.100.100/' } }),
    )
    await expect(
      safeFetch('http://100.91.220.65:3100/api/feeds/all', undefined, { allowPrivateNetwork: true }),
    ).rejects.toThrow('private IP')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('blocks a redirect from a subscribed tailnet feed to the LAN', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'http://192.168.1.1/' } }),
    )
    await expect(
      safeFetch('http://100.91.220.65:3100/api/feeds/all', undefined, { allowPrivateNetwork: true }),
    ).rejects.toThrow('private IP')
  })
})

// ---------------------------------------------------------------------------
// LetterFeed on the NAS: a feed the user subscribes to, by LAN and by tailnet address
// ---------------------------------------------------------------------------
describe('LetterFeed feed on the NAS', () => {
  const feeds = [
    ['LAN', 'http://192.168.1.109:3100/api/feeds/all'],
    ['tailnet', 'http://100.91.220.65:3100/api/feeds/all'],
  ] as const

  it.each(feeds)('fetches the subscribed feed on its %s address', async (_name, url) => {
    mockFetch.mockResolvedValue(
      new Response('<feed xmlns="http://www.w3.org/2005/Atom"/>', {
        status: 200,
        headers: { 'content-type': 'application/atom+xml' },
      }),
    )
    const res = await safeFetch(url, undefined, { allowPrivateNetwork: true })
    expect(res.status).toBe(200)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(mockFetch).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: 'manual' }))
    expect(mockLookup).not.toHaveBeenCalled()
  })

  it.each(feeds)('follows a redirect on the same host (%s)', async (_name, url) => {
    mockFetch
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/api/feeds/all/' } }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
    const res = await safeFetch(url, undefined, { allowPrivateNetwork: true })
    expect(res.status).toBe(200)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it.each(feeds)('refuses the same address as an article link (%s)', async (_name, url) => {
    await expect(safeFetch(url)).rejects.toThrow('private IP')
    await expect(assertSafeUrl(url)).rejects.toThrow('private IP')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each(feeds)('refuses a public page redirecting to it (%s)', async (_name, url) => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: url } }))
    await expect(safeFetch('https://example.com/article')).rejects.toThrow('private IP')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// safeFetch
// ---------------------------------------------------------------------------
describe('safeFetch', () => {
  it('fetches a safe URL', async () => {
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }))
    const res = await safeFetch('http://example.com')
    expect(res.status).toBe(200)
  })

  it('rejects private URL without calling fetch', async () => {
    await expect(safeFetch('http://127.0.0.1')).rejects.toThrow('private IP')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('fetches an explicitly allowed private-network URL', async () => {
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }))

    const res = await safeFetch(
      'http://192.168.1.109:3100/api/feeds/supra-insider',
      undefined,
      { allowPrivateNetwork: true },
    )

    expect(res.status).toBe(200)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it.each(['http://127.0.0.1', 'http://169.254.169.254/latest/meta-data'])(
    'does not allow sensitive local target %s through the private-network exception',
    async (url) => {
      await expect(safeFetch(url, undefined, { allowPrivateNetwork: true })).rejects.toThrow('private IP')
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it('follows safe redirects', async () => {
    mockFetch
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'http://example.com/page' } }),
      )
      .mockResolvedValueOnce(new Response('final', { status: 200 }))

    const res = await safeFetch('http://example.com')
    expect(res.status).toBe(200)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('blocks redirect to private IP', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 301, headers: { location: 'http://127.0.0.1/admin' } }),
    )
    await expect(safeFetch('http://example.com')).rejects.toThrow('private IP')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('blocks redirect to private hostname', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'http://localhost/secret' } }),
    )
    await expect(safeFetch('http://example.com')).rejects.toThrow('private hostname')
  })

  it('does not allow a public URL to redirect into the private network when opt-in is set', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'http://192.168.1.109/feed' } }),
    )

    await expect(
      safeFetch('http://example.com', undefined, { allowPrivateNetwork: true }),
    ).rejects.toThrow('private IP')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('blocks redirects from an allowed private host to a different private host', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'http://192.168.1.110/feed' } }),
    )

    await expect(
      safeFetch('http://192.168.1.109/feed', undefined, { allowPrivateNetwork: true }),
    ).rejects.toThrow('private IP')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('follows redirects on the same explicitly allowed private host', async () => {
    mockFetch
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: '/canonical-feed' } }),
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))

    const res = await safeFetch(
      'http://192.168.1.109/feed',
      undefined,
      { allowPrivateNetwork: true },
    )

    expect(res.status).toBe(200)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('throws on redirect without Location header', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 302 }))
    await expect(safeFetch('http://example.com')).rejects.toThrow('Redirect without Location')
  })

  it('throws after too many redirects', async () => {
    mockFetch.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: 'http://example.com/loop' } }),
    )
    await expect(safeFetch('http://example.com')).rejects.toThrow('Too many redirects')
    expect(mockFetch).toHaveBeenCalledTimes(5)
  })

  it('passes init options through to fetch', async () => {
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }))
    const signal = AbortSignal.timeout(5000)
    await safeFetch('http://example.com', { headers: { 'X-Test': '1' }, signal })
    expect(mockFetch).toHaveBeenCalledWith(
      'http://example.com',
      expect.objectContaining({ headers: { 'X-Test': '1' }, signal, redirect: 'manual' }),
    )
  })

  it('passes through 304 Not Modified without treating it as a redirect', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 304 }))
    const res = await safeFetch('http://example.com')
    expect(res.status).toBe(304)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('passes through 300 Multiple Choices without treating it as a redirect', async () => {
    mockFetch.mockResolvedValueOnce(new Response('choices', { status: 300 }))
    const res = await safeFetch('http://example.com')
    expect(res.status).toBe(300)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('validates each hop in a redirect chain', async () => {
    mockFetch
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'http://hop2.com' } }),
      )
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'http://hop3.com' } }),
      )
      .mockResolvedValueOnce(new Response('done', { status: 200 }))

    const res = await safeFetch('http://hop1.com')
    expect(res.status).toBe(200)
    expect(mockLookup).toHaveBeenCalledTimes(3) // hop1, hop2, hop3
  })
})
