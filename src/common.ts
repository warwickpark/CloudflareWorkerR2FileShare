import type { Context } from 'hono';
import type { RegistryError, SessionRegistry } from './registry';

export type AppEnv = { Bindings: Env };

/** 레지스트리 DO는 전역 단일 인스턴스 — 모든 세션 상태 변경이 여기로 직렬화된다 */
export function registry(env: Env): DurableObjectStub<SessionRegistry> {
  return env.REGISTRY.get(env.REGISTRY.idFromName('global'));
}

export function clientIp(c: Context<AppEnv>): string {
  return c.req.header('cf-connecting-ip') ?? 'local';
}

export function uploadToken(c: Context<AppEnv>): string {
  return c.req.header('x-upload-token') ?? '';
}

const STATUS_MAP: Record<RegistryError, number> = {
  session_limit: 409,
  not_found: 404,
  unauthorized: 403,
  rate_limited: 429,
  quota_exceeded: 413,
  too_many_files: 400,
  bad_state: 409,
  size_mismatch: 400,
};

export function errorResponse(c: Context<AppEnv>, error: RegistryError): Response {
  return c.json({ error }, STATUS_MAP[error] as 400);
}
