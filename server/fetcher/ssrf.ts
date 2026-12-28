import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

/**
 * public          — routable on the internet
 * private-network — a LAN, ULA or tailnet (CGNAT) address: refused, except for the
 *                   one host of a feed the user subscribed to (allowPrivateNetwork)
 * local           — loopback, link-local, unspecified, multicast, or a non-public
 *                   IPv4 address wrapped in IPv6: always refused
 */
type AddressClass = 'public' | 'private-network' | 'local'

function classifyIPv4(octets: number[]): AddressClass {
  const [a, b] = octets
  if (a === 0 || a === 127) return 'local' // "this network", loopback
  if (a === 169 && b === 254) return 'local' // link-local, cloud metadata
  if (a >= 224) return 'local' // multicast, reserved, broadcast
  if (a === 10) return 'private-network'
  if (a === 172 && b >= 16 && b <= 31) return 'private-network'
  if (a === 192 && b === 168) return 'private-network'
  if (a === 100 && b >= 64 && b <= 127) return 'private-network' // 100.64.0.0/10: CGNAT, Tailscale
  return 'public'
}

function parseIPv4(ip: string): number[] {
  return ip.split('.').map(Number)
}

/** Expand a valid IPv6 address (as accepted by net.isIP) to its eight 16-bit groups. */
function parseIPv6(ip: string): number[] {
  let text = ip
  // Trailing dotted quad (::ffff:192.168.1.1) → two hex groups
  const lastColon = text.lastIndexOf(':')
  const tail = text.slice(lastColon + 1)
  if (tail.includes('.')) {
    const [a, b, c, d] = parseIPv4(tail)
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const toGroups = (part: string) => (part === '' ? [] : part.split(':').map(g => parseInt(g, 16)))
  const gap = text.indexOf('::')
  if (gap === -1) return toGroups(text)
  const head = toGroups(text.slice(0, gap))
  const rest = toGroups(text.slice(gap + 2))
  return [...head, ...new Array(8 - head.length - rest.length).fill(0), ...rest]
}

function classifyIPv6(groups: number[]): AddressClass {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups
  const v4 = (hi: number, lo: number) => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]

  // IPv6 forms that carry an IPv4 address. A wrapped address that is not public is
  // refused outright: nobody subscribes to a LAN feed by its IPv6-mapped spelling.
  let embedded: number[] | null = null
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0) {
    if (g4 === 0 && g5 === 0) {
      if (g6 === 0 && g7 <= 1) return 'local' // :: and ::1
      embedded = v4(g6, g7) // ::a.b.c.d  IPv4-compatible (deprecated)
    } else if (g4 === 0 && g5 === 0xffff) {
      embedded = v4(g6, g7) // ::ffff:a.b.c.d  IPv4-mapped
    } else if (g4 === 0xffff && g5 === 0) {
      embedded = v4(g6, g7) // ::ffff:0:a.b.c.d  IPv4-translated (SIIT)
    }
  } else if (g0 === 0x64 && g1 === 0xff9b && (g2 === 0 || g2 === 1)) {
    embedded = v4(g6, g7) // 64:ff9b::/96 and 64:ff9b:1::/48  NAT64
  } else if (g0 === 0x2002) {
    embedded = v4(g1, g2) // 2002::/16  6to4
  }
  if (embedded) return classifyIPv4(embedded) === 'public' ? 'public' : 'local'

  if ((g0 & 0xffc0) === 0xfe80) return 'local' // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return 'local' // fec0::/10 site-local (deprecated)
  if ((g0 & 0xff00) === 0xff00) return 'local' // ff00::/8 multicast
  if ((g0 & 0xfe00) === 0xfc00) return 'private-network' // fc00::/7 unique local
  return 'public'
}

/** Classify an IP address. Anything that is not a valid address is treated as local (refused). */
export function classifyAddress(address: string): AddressClass {
  const ip = address.replace(/%.*$/, '') // drop an IPv6 zone id (fe80::1%eth0)
  const family = isIP(ip)
  if (family === 4) return classifyIPv4(parseIPv4(ip))
  if (family === 6) return classifyIPv6(parseIPv6(ip))
  return 'local'
}

function normalizeHostname(hostname: string): string {
  // Brackets off an IPv6 literal, and no trailing dot ("localhost." is localhost)
  return hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
}

function isIpLiteral(hostname: string): boolean {
  return /^[\d.]+$/.test(hostname) || hostname.startsWith('[')
}

/** Every address a name resolves to. A name is judged by the worst of them, not the first. */
async function resolveAll(hostname: string): Promise<string[]> {
  const results = await lookup(hostname, { all: true })
  return results.map(r => r.address)
}

async function isPrivateNetworkUrl(url: string): Promise<boolean> {
  const { hostname, protocol } = new URL(url)
  if (protocol !== 'http:' && protocol !== 'https:') return false

  const normalizedHostname = normalizeHostname(hostname)
  if (isIpLiteral(hostname)) {
    return classifyAddress(normalizedHostname) === 'private-network'
  }

  try {
    const addresses = await resolveAll(normalizedHostname)
    return addresses.some(address => classifyAddress(address) === 'private-network')
  } catch {
    return false
  }
}

interface SafeUrlOptions {
  allowedPrivateHostname?: string
}

async function assertSafeUrlWithOptions(url: string, options?: SafeUrlOptions): Promise<void> {
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked URL: disallowed protocol ${parsed.protocol}`)
  }
  const hostname = parsed.hostname
  const normalizedHostname = normalizeHostname(hostname)
  const isAllowedPrivateHostname = normalizedHostname === options?.allowedPrivateHostname
  if (
    (normalizedHostname === 'localhost' || normalizedHostname.endsWith('.local') || normalizedHostname.endsWith('.internal')) &&
    (!isAllowedPrivateHostname || normalizedHostname === 'localhost')
  ) {
    throw new Error(`Blocked URL: private hostname ${hostname}`)
  }
  const isRefused = (address: string): boolean => {
    const cls = classifyAddress(address)
    if (cls === 'public') return false
    return !(isAllowedPrivateHostname && cls === 'private-network')
  }
  // If hostname is already an IP literal, check directly
  if (isIpLiteral(hostname)) {
    if (isRefused(normalizedHostname)) {
      throw new Error(`Blocked URL: private IP ${normalizedHostname}`)
    }
    return
  }
  // Resolve DNS and check every address the name resolves to
  let addresses: string[]
  try {
    addresses = await resolveAll(normalizedHostname)
  } catch {
    // DNS resolution failed — let the subsequent fetch handle it
    return
  }
  const refused = addresses.find(isRefused)
  if (refused !== undefined) {
    throw new Error(`Blocked URL: ${hostname} resolves to private IP ${refused}`)
  }
}

export async function assertSafeUrl(url: string): Promise<void> {
  await assertSafeUrlWithOptions(url)
}

const MAX_REDIRECTS = 5
// Only actual redirect statuses per RFC 7231/7538.
// Excludes 300 (Multiple Choices) and 304 (Not Modified).
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export interface SafeFetchOptions {
  /** Allow an explicitly requested RFC 1918/ULA/tailnet (100.64.0.0/10) host, but not other private redirect targets. */
  allowPrivateNetwork?: boolean
}

export async function safeFetch(url: string, init?: RequestInit, options?: SafeFetchOptions): Promise<Response> {
  let allowedPrivateHostname: string | undefined
  if (options?.allowPrivateNetwork && await isPrivateNetworkUrl(url)) {
    allowedPrivateHostname = normalizeHostname(new URL(url).hostname)
  }

  const safeUrlOptions = { allowedPrivateHostname }
  await assertSafeUrlWithOptions(url, safeUrlOptions)
  let currentUrl = url
  for (let i = 0; i < MAX_REDIRECTS; i++) {
    const res = await fetch(currentUrl, { ...init, redirect: 'manual' })
    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get('location')
      if (!location) throw new Error(`Redirect without Location header from ${currentUrl}`)
      currentUrl = new URL(location, currentUrl).href
      await assertSafeUrlWithOptions(currentUrl, safeUrlOptions)
      continue
    }
    return res
  }
  throw new Error(`Too many redirects (max ${MAX_REDIRECTS})`)
}
