import dns from 'dns/promises';
import net from 'net';

function cleanIpString(ip: string): string {
  return ip.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
}

function isLinkLocalOrMetadataIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  return false;
}

function isLinkLocalOrMetadataIp(ip: string): boolean {
  const clean = cleanIpString(ip);
  if (net.isIPv4(clean)) {
    return isLinkLocalOrMetadataIpv4(clean);
  }
  if (net.isIPv6(clean)) {
    if (clean === '::') return true;
    if (clean.startsWith('::ffff:')) {
      return isLinkLocalOrMetadataIpv4(clean.slice(7));
    }
    if (clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) {
      return true;
    }
    return false;
  }
  return true;
}

function isLoopbackIp(ip: string): boolean {
  const clean = cleanIpString(ip);
  if (clean === '::1') return true;
  if (clean.startsWith('::ffff:')) {
    return isLoopbackIp(clean.slice(7));
  }
  if (net.isIPv4(clean)) {
    const firstOctet = Number(clean.split('.')[0]);
    return firstOctet === 127 || firstOctet === 0;
  }
  return false;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const clean = cleanIpString(ip);
  if (net.isIPv4(clean)) {
    return isPrivateOrReservedIpv4(clean);
  }
  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('::ffff:')) {
      return isPrivateOrReservedIpv4(clean.slice(7));
    }
    // fc00::/7 (unique local), fe80::/10 (link-local), ff00::/8 (multicast)
    if (
      clean.startsWith('fc') ||
      clean.startsWith('fd') ||
      clean.startsWith('fe8') ||
      clean.startsWith('fe9') ||
      clean.startsWith('fea') ||
      clean.startsWith('feb') ||
      clean.startsWith('ff')
    ) {
      return true;
    }
    return false;
  }
  return true;
}

export async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL format.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS URLs are allowed.');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname === 'metadata.goog'
  ) {
    throw new Error('Local or internal hostnames are not permitted.');
  }

  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error('Private or reserved IP addresses are not permitted.');
    }
    return parsed;
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch {
    throw new Error('Unable to resolve target hostname.');
  }

  if (!records.length || records.some((r) => isPrivateOrReservedIp(r.address))) {
    throw new Error('Target hostname resolves to a restricted IP address.');
  }

  return parsed;
}

export async function assertSafeHaUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid Home Assistant URL format.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS URLs are allowed for Home Assistant.');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!hostname || hostname.endsWith('.internal') || hostname === 'metadata.goog') {
    throw new Error('Internal metadata hostnames are not permitted for Home Assistant.');
  }

  const ownPort = String(process.env.PORT || '3001');
  const urlPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  if ((hostname === 'localhost' || hostname.endsWith('.localhost')) && urlPort === ownPort) {
    throw new Error('Home Assistant URL cannot target this application server.');
  }

  const allowPrivateHa = process.env.ALLOW_LOCAL_HA === 'true' || process.env.NODE_ENV !== 'production';

  if (net.isIP(hostname)) {
    if (isLinkLocalOrMetadataIp(hostname)) {
      throw new Error('Link-local and metadata IP addresses are not permitted for Home Assistant.');
    }
    if (isLoopbackIp(hostname) && urlPort === ownPort) {
      throw new Error('Home Assistant URL cannot target this application server.');
    }
    if (!allowPrivateHa && isPrivateOrReservedIp(hostname)) {
      throw new Error('Private network Home Assistant URLs require ALLOW_LOCAL_HA=true or a public HTTPS address.');
    }
    return parsed;
  }

  if (!allowPrivateHa) {
    return assertSafeExternalUrl(rawUrl);
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch {
    throw new Error('Unable to resolve Home Assistant hostname.');
  }

  if (!records.length) {
    throw new Error('Unable to resolve Home Assistant hostname.');
  }

  for (const r of records) {
    if (isLinkLocalOrMetadataIp(r.address)) {
      throw new Error('Home Assistant hostname resolves to a restricted metadata or link-local IP address.');
    }
    if (isLoopbackIp(r.address) && urlPort === ownPort) {
      throw new Error('Home Assistant hostname cannot target this application server.');
    }
  }

  return parsed;
}

export async function safeExternalFetch(
  rawUrl: string,
  init: RequestInit = {},
  maxRedirects = 5
): Promise<Response> {
  let currentUrl = (await assertSafeExternalUrl(rawUrl)).toString();
  let currentInit: RequestInit = { ...init, redirect: 'manual' };

  for (let i = 0; i <= maxRedirects; i++) {
    const res = await fetch(currentUrl, currentInit);
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!location) {
        return res;
      }
      if (i === maxRedirects) {
        throw new Error('Too many redirects.');
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = (await assertSafeExternalUrl(nextUrl)).toString();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && (currentInit.method || 'GET').toUpperCase() === 'POST')) {
        const nextHeaders = new Headers(currentInit.headers);
        nextHeaders.delete('content-length');
        nextHeaders.delete('content-type');
        currentInit = { ...currentInit, method: 'GET', body: undefined, headers: nextHeaders, redirect: 'manual' };
      }
      continue;
    }
    return res;
  }

  throw new Error('Too many redirects.');
}
