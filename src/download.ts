import { Hono } from 'hono';
import { clientIp, errorResponse, registry, type AppEnv } from './common';

export const downloadRoutes = new Hono<AppEnv>();

/** 수신자 진입점: 코드로 파일 목록 조회. 실패는 IP별 집계 → 429 */
downloadRoutes.get('/sessions/:code', async (c) => {
  const code = c.req.param('code');
  if (!/^\d{6}$/.test(code)) return c.json({ error: 'not_found' }, 404);

  const result = await registry(c.env).lookup(code, clientIp(c));
  if (!result.ok) return errorResponse(c, result.error);
  return c.json(
    { code, expiresAt: result.expiresAt, files: result.files },
    200,
    { 'cache-control': 'no-store' },
  );
});

/** 파일 다운로드 — DO에서 메타데이터만 조회하고 바이트는 R2에서 직접 스트리밍 */
downloadRoutes.get('/sessions/:code/files/:fileId', async (c) => {
  const info = await registry(c.env).getDownload(c.req.param('code'), c.req.param('fileId'));
  if (!info.ok) return errorResponse(c, info.error);

  const range = parseRange(c.req.header('range'), info.size);
  if (range === 'invalid') {
    return new Response(null, {
      status: 416,
      headers: { 'content-range': `bytes */${info.size}` },
    });
  }

  const obj = await c.env.BUCKET.get(info.r2Key, range ? { range } : undefined);
  if (obj === null) return c.json({ error: 'not_found' }, 404);

  const headers = new Headers({
    'content-type': info.contentType,
    'x-content-type-options': 'nosniff',
    'accept-ranges': 'bytes',
    'cache-control': 'private, no-store',
    'content-disposition': contentDisposition(info.name),
    etag: obj.httpEtag,
  });

  if (range) {
    const end = range.offset + range.length - 1;
    headers.set('content-length', String(range.length));
    headers.set('content-range', `bytes ${range.offset}-${end}/${info.size}`);
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set('content-length', String(info.size));
  return new Response(obj.body, { status: 200, headers });
});

/**
 * 단일 범위 Range 헤더 파싱 (수GB 이어받기 지원).
 * 다중 범위는 스펙상 무시 가능 — 전체 응답으로 대응.
 */
function parseRange(
  header: string | undefined,
  size: number,
): { offset: number; length: number } | 'invalid' | undefined {
  if (!header || size === 0) return undefined;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return undefined;
  const [, startStr, endStr] = m;

  if (startStr === '' && endStr === '') return 'invalid';
  if (startStr === '') {
    // suffix: 마지막 N바이트
    const suffix = Number.parseInt(endStr, 10);
    if (suffix === 0) return 'invalid';
    const offset = Math.max(0, size - suffix);
    return { offset, length: size - offset };
  }
  const start = Number.parseInt(startStr, 10);
  if (start >= size) return 'invalid';
  const end = endStr === '' ? size - 1 : Math.min(Number.parseInt(endStr, 10), size - 1);
  if (end < start) return 'invalid';
  return { offset: start, length: end - start + 1 };
}

/** 비ASCII 파일명을 위한 RFC 5987 인코딩 */
function contentDisposition(name: string): string {
  // 백슬래시는 quoted-string 이스케이프로 해석되어 헤더를 깨뜨릴 수 있어 함께 치환
  const fallback = name.replace(/[^\x20-\x7e]|\\/g, '_').replace(/"/g, "'");
  const encoded = encodeURIComponent(name)
    .replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
