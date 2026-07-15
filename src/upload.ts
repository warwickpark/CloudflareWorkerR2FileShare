import { Hono } from 'hono';
import { PART_SIZE } from './config';
import { errorResponse, registry, uploadToken, type AppEnv } from './common';

export const uploadRoutes = new Hono<AppEnv>();

/** 다운로드 시 그대로 반영되는 값이므로 형식을 강제하고 그 외에는 octet-stream */
const CONTENT_TYPE_RE = /^[\w.+-]+\/[\w.!#$&^+-]{1,100}$/;

function sanitizeContentType(value: unknown): string {
  if (typeof value === 'string' && value.length <= 120 && CONTENT_TYPE_RE.test(value)) {
    return value;
  }
  return 'application/octet-stream';
}

/** 세션 생성 — 5개 제한은 레지스트리 DO가 원자적으로 강제 */
uploadRoutes.post('/sessions', async (c) => {
  const result = await registry(c.env).createSession();
  if (!result.ok) return errorResponse(c, result.error);
  return c.json({ code: result.code, token: result.token, partSize: PART_SIZE }, 201);
});

/** 파일 등록 — 64MiB 초과 파일은 R2 멀티파트 업로드가 시작된다 */
uploadRoutes.post('/sessions/:code/files', async (c) => {
  let body: { name?: unknown; size?: unknown; contentType?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const { name, size, contentType } = body;
  if (typeof name !== 'string' || name.length === 0 || name.length > 255) {
    return c.json({ error: 'invalid_name' }, 400);
  }
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
    return c.json({ error: 'invalid_size' }, 400);
  }
  const result = await registry(c.env).registerFile(
    c.req.param('code'),
    uploadToken(c),
    name,
    size,
    sanitizeContentType(contentType),
  );
  if (!result.ok) return errorResponse(c, result.error);
  return c.json(result, 201);
});

/** 소형 파일(≤ 파트 크기) 단일 업로드 */
uploadRoutes.put('/sessions/:code/files/:fileId/content', async (c) => {
  const auth = await registry(c.env).authorizeUpload(
    c.req.param('code'), uploadToken(c), c.req.param('fileId'),
  );
  if (!auth.ok) return errorResponse(c, auth.error);
  if (auth.multipart) return c.json({ error: 'use_multipart' }, 400);

  const body = c.req.raw.body;
  if (body === null) return c.json({ error: 'empty_body' }, 400);
  await c.env.BUCKET.put(auth.r2Key, body);
  return c.json({ ok: true });
});

/** 멀티파트 파트 업로드 — 바디는 Workers 요청 한도(100MB) 미만인 64MiB */
uploadRoutes.put('/sessions/:code/files/:fileId/parts/:n', async (c) => {
  const n = Number.parseInt(c.req.param('n'), 10);
  if (!Number.isInteger(n) || n < 1 || n > 10_000) {
    return c.json({ error: 'invalid_part_number' }, 400);
  }
  const auth = await registry(c.env).authorizeUpload(
    c.req.param('code'), uploadToken(c), c.req.param('fileId'),
  );
  if (!auth.ok) return errorResponse(c, auth.error);
  if (!auth.multipart || auth.uploadId === null) return c.json({ error: 'not_multipart' }, 400);
  if (n > Math.ceil(auth.size / PART_SIZE)) return c.json({ error: 'invalid_part_number' }, 400);

  const body = c.req.raw.body;
  if (body === null) return c.json({ error: 'empty_body' }, 400);

  const mp = c.env.BUCKET.resumeMultipartUpload(auth.r2Key, auth.uploadId);
  const part = await mp.uploadPart(n, body);
  return c.json({ partNumber: part.partNumber, etag: part.etag });
});

/** 업로드 완료 — 저장된 크기 검증까지 레지스트리에서 수행 */
uploadRoutes.post('/sessions/:code/files/:fileId/complete', async (c) => {
  let parts: { partNumber: number; etag: string }[] | undefined;
  try {
    const body = await c.req.json<{ parts?: { partNumber: number; etag: string }[] }>();
    parts = body.parts;
  } catch {
    parts = undefined;
  }
  const result = await registry(c.env).completeFile(
    c.req.param('code'), uploadToken(c), c.req.param('fileId'), parts,
  );
  if (!result.ok) return errorResponse(c, result.error);
  return c.json({ ok: true });
});

/** 실패한 파일 업로드 중단 및 정리 */
uploadRoutes.delete('/sessions/:code/files/:fileId', async (c) => {
  const result = await registry(c.env).abortFile(
    c.req.param('code'), uploadToken(c), c.req.param('fileId'),
  );
  if (!result.ok) return errorResponse(c, result.error);
  return c.json({ ok: true });
});

/** 모든 파일 업로드 완료 후 세션 공개 — 이때부터 TTL 1시간 */
uploadRoutes.post('/sessions/:code/activate', async (c) => {
  const result = await registry(c.env).activate(c.req.param('code'), uploadToken(c));
  if (!result.ok) return errorResponse(c, result.error);
  return c.json({ ok: true, expiresAt: result.expiresAt });
});

/** 조기 종료 — R2 객체까지 즉시 정리 */
uploadRoutes.delete('/sessions/:code', async (c) => {
  const result = await registry(c.env).deleteSession(c.req.param('code'), uploadToken(c));
  if (!result.ok) return errorResponse(c, result.error);
  return c.json({ ok: true });
});
