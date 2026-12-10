/**
 * @file authorized-url-guard.ts
 * @description Validación fail-closed de enlaces de YouTube (solo referencia conforme a ToS)
 * y enlaces HTTPS públicos directos de audio con protección estricta contra SSRF.
 */

import dns from 'node:dns';
import net from 'node:net';
import { ValidationError } from '../errors.ts';

export interface ParsedYouTubeReference {
  readonly videoId: string;
  readonly canonicalUrl: string;
  readonly embedUrl: string;
}

export type DnsLookupFn = (hostname: string) => Promise<ReadonlyArray<{ address: string }>>;

const YOUTUBE_HOSTNAMES = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'www.youtube-nocookie.com',
  'youtube-nocookie.com',
]);

const BLOCKED_MEDIA_PLATFORMS = [
  'youtube.com',
  'youtu.be',
  'googlevideo.com',
  'youtube-nocookie.com',
  'vimeo.com',
  'spotify.com',
  'soundcloud.com',
] as const;

const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/**
 * Valida si una URL corresponde oficialmente a un video de YouTube y extrae su ID sin descargar medios.
 */
export function parseAndValidateYouTubeUrl(rawUrl: string): ParsedYouTubeReference {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new ValidationError('Debes proporcionar un enlace de YouTube válido.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError('El enlace de YouTube no tiene un formato de URL válido.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ValidationError('Solo se permiten enlaces web http/https de YouTube.');
  }

  if (parsed.username || parsed.password) {
    throw new ValidationError('El enlace de YouTube no puede incluir credenciales embebidas.');
  }

  const host = parsed.hostname.toLowerCase();
  if (!YOUTUBE_HOSTNAMES.has(host)) {
    throw new ValidationError(
      'El dominio indicado no corresponde a una URL oficial de YouTube.'
    );
  }

  let candidateId: string | null = null;
  if (host === 'youtu.be') {
    const segs = parsed.pathname.split('/').filter(Boolean);
    candidateId = segs[0] ?? null;
  } else if (parsed.pathname === '/watch') {
    candidateId = parsed.searchParams.get('v');
  } else {
    const segs = parsed.pathname.split('/').filter(Boolean);
    if (segs.length >= 2 && (segs[0] === 'embed' || segs[0] === 'shorts' || segs[0] === 'live')) {
      candidateId = segs[1] ?? null;
    }
  }

  if (!candidateId || !YOUTUBE_VIDEO_ID_RE.test(candidateId)) {
    throw new ValidationError(
      'No se pudo identificar un identificador válido de video de YouTube en el enlace.'
    );
  }

  return {
    videoId: candidateId,
    canonicalUrl: `https://www.youtube.com/watch?v=${candidateId}`,
    embedUrl: `https://www.youtube-nocookie.com/embed/${candidateId}`,
  };
}

/**
 * Indica si el hostname pertenece a plataformas de streaming o video donde está prohibida
 * la extracción directa o descarga no autorizada de audio.
 */
export function isYouTubeOrBlockedStreamingHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.+$/, '');
  return BLOCKED_MEDIA_PLATFORMS.some(
    (blocked) => lower === blocked || lower.endsWith(`.${blocked}`)
  );
}

function ipv4BytesToInt(octets: number[]): number {
  return (
    (((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0)
  );
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const num = ipv4BytesToInt(parts);
  const ranges: ReadonlyArray<readonly [number, number]> = [
    [0x00000000, 0x00ffffff], // 0.0.0.0/8 ("this network")
    [0x0a000000, 0x0affffff], // 10.0.0.0/8 (RFC 1918)
    [0x64400000, 0x647fffff], // 100.64.0.0/10 (CGNAT)
    [0x7f000000, 0x7fffffff], // 127.0.0.0/8 (Loopback)
    [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 (Link-local / cloud metadata)
    [0xac100000, 0xac1fffff], // 172.16.0.0/12 (RFC 1918)
    [0xc0000000, 0xc00000ff], // 192.0.0.0/24
    [0xc0000200, 0xc00002ff], // 192.0.2.0/24 (TEST-NET-1)
    [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16 (RFC 1918)
    [0xc6120000, 0xc613ffff], // 198.18.0.0/15
    [0xc6336400, 0xc63364ff], // 198.51.100.0/24
    [0xcb007100, 0xcb0071ff], // 203.0.113.0/24
    [0xe0000000, 0xffffffff], // Multicast + Reserved + Broadcast
  ];
  return ranges.some(([start, end]) => num >= start && num <= end);
}

function expandIpv6ToWords(ip: string): number[] | null {
  const withoutZone = ip.split('%')[0]!.toLowerCase();
  // Manejar sufijo IPv4 embebido (::ffff:127.0.0.1)
  let working = withoutZone;
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4Part = working.slice(lastColon + 1);
    const v4Octets = v4Part.split('.').map((p) => Number.parseInt(p, 10));
    if (v4Octets.length !== 4 || v4Octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((v4Octets[0]! << 8) | v4Octets[1]!).toString(16);
    const lo = ((v4Octets[2]! << 8) | v4Octets[3]!).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const fillCount = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (fillCount < 0 || (halves.length === 1 && left.length !== 8)) {
    return null;
  }

  const fullParts = [
    ...left,
    ...Array.from({ length: fillCount }, () => '0'),
    ...right,
  ];
  if (fullParts.length !== 8) return null;

  const words = fullParts.map((h) => Number.parseInt(h, 16));
  if (words.some((w) => !Number.isInteger(w) || w < 0 || w > 0xffff)) {
    return null;
  }
  return words;
}

/**
 * Determina si una dirección IPv4 o IPv6 pertenece a rangos locales, privados, loopback,
 * link-local (metadatos cloud 169.254.169.254) o reservados no enrutables en Internet pública.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, '');
  const version = net.isIP(clean);
  if (version === 4) {
    return isPrivateOrReservedIpv4(clean);
  }
  if (version === 6) {
    const words = expandIpv6ToWords(clean);
    if (!words) return true;
    const isZero = words.every((w) => w === 0);
    const isLoopback = words.slice(0, 7).every((w) => w === 0) && words[7] === 1;
    if (isZero || isLoopback) return true;

    // fc00::/7 (Unique Local Addresses)
    if ((words[0]! & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (Link-Local) y fec0::/10 (Site-Local)
    if ((words[0]! & 0xffc0) === 0xfe80 || (words[0]! & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (Multicast)
    if ((words[0]! & 0xff00) === 0xff00) return true;
    // IPv4-mapped ::ffff:0:0/96
    const isV4Mapped =
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0xffff;
    if (isV4Mapped) {
      const a = (words[6]! >> 8) & 0xff;
      const b = words[6]! & 0xff;
      const c = (words[7]! >> 8) & 0xff;
      const d = words[7]! & 0xff;
      return isPrivateOrReservedIpv4(`${a}.${b}.${c}.${d}`);
    }
    return false;
  }
  return true;
}

function matchesAllowlist(hostname: string, allowlistRaw?: string): boolean {
  if (!allowlistRaw || !allowlistRaw.trim()) {
    return true;
  }
  const host = hostname.trim().toLowerCase().replace(/\.+$/, '');
  const entries = allowlistRaw
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/^\*\./, '.'))
    .filter(Boolean);

  if (entries.length === 0) {
    return true;
  }

  return entries.some((entry) => {
    if (entry.startsWith('.')) {
      return host.endsWith(entry) || host === entry.slice(1);
    }
    return host === entry || host.endsWith(`.${entry}`);
  });
}

/**
 * Verifica que un enlace de audio directo sea estrictamente HTTPS público,
 * no pertenezca a YouTube ni plataformas bloqueadas, y pase protección SSRF (DNS + IP).
 */
export async function assertSafePublicHttpsAudioUrl(
  rawUrl: string,
  options: {
    readonly allowlist?: string | undefined;
    readonly dnsLookup?: DnsLookupFn | undefined;
  } = {}
): Promise<URL> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new ValidationError('Debes ingresar un enlace HTTPS autorizado para el archivo de audio.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError('El enlace proporcionado no tiene un formato de URL válido.');
  }

  if (parsed.protocol !== 'https:') {
    throw new ValidationError(
      'Por seguridad solo se permiten enlaces cifrados con protocolo HTTPS para descargar audio.'
    );
  }

  if (parsed.username || parsed.password) {
    throw new ValidationError('No se permiten credenciales incrustadas dentro de la URL.');
  }

  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) {
    throw new ValidationError('La URL proporcionada no contiene un nombre de servidor válido.');
  }

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localdomain')
  ) {
    throw new ValidationError(
      'Por seguridad no se permiten enlaces dirigidos a direcciones locales o internas.'
    );
  }

  if (isYouTubeOrBlockedStreamingHost(host)) {
    throw new ValidationError(
      'No está permitido extraer ni descargar audio directamente desde YouTube o plataformas de streaming. Usa la opción de enlace de YouTube como referencia o sube tu archivo autorizado.'
    );
  }

  if (net.isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new ValidationError(
        'Por seguridad se bloqueó el acceso a direcciones IP privadas, locales o reservadas.'
      );
    }
  }

  if (!matchesAllowlist(host, options.allowlist)) {
    throw new ValidationError(
      'El dominio del enlace no figura en la lista de orígenes autorizados por la administración.'
    );
  }

  const lookupFn: DnsLookupFn =
    options.dnsLookup ??
    (async (hostname: string) => dns.promises.lookup(hostname, { all: true }));

  if (net.isIP(host) === 0) {
    let resolved: ReadonlyArray<{ address: string }>;
    try {
      resolved = await lookupFn(host);
    } catch {
      throw new ValidationError(
        'No se pudo resolver la dirección pública del servidor indicado en el enlace.'
      );
    }
    if (!resolved || resolved.length === 0) {
      throw new ValidationError('El servidor del enlace no devolvió direcciones públicas válidas.');
    }
    for (const rec of resolved) {
      if (isPrivateOrReservedIp(rec.address)) {
        throw new ValidationError(
          'Por seguridad se bloqueó el enlace porque resuelve hacia una red privada o interna.'
        );
      }
    }
  }

  return parsed;
}
