import { DurableObject } from 'cloudflare:workers';
import {
  ACTIVE_TTL_MS,
  CODE_ATTEMPT_LIMIT,
  CODE_ATTEMPT_WINDOW_MS,
  GLOBAL_ATTEMPT_LIMIT,
  MAX_FILES_PER_SESSION,
  MAX_SESSIONS,
  TOTAL_BUDGET_BYTES,
  PART_SIZE,
  UPLOAD_GUARD_TTL_MS,
} from './config';

export type RegistryError =
  | 'session_limit'
  | 'not_found'
  | 'unauthorized'
  | 'rate_limited'
  | 'quota_exceeded'
  | 'too_many_files'
  | 'bad_state'
  | 'size_mismatch';

export interface FileEntry {
  id: string;
  name: string;
  size: number;
  contentType: string;
  status: 'uploading' | 'done';
}

interface SessionRow extends Record<string, SqlStorageValue> {
  id: string;
  code: string;
  upload_token: string;
  status: 'uploading' | 'active';
  created_at: number;
  expires_at: number;
  total_size: number;
}

interface FileRow extends Record<string, SqlStorageValue> {
  id: string;
  session_id: string;
  name: string;
  size: number;
  content_type: string;
  r2_key: string;
  upload_id: string | null;
  status: 'uploading' | 'done';
}

/**
 * 단일 인스턴스("global")로 동작하는 세션 레지스트리.
 * 세션 수 제한(5개)과 코드 할당의 원자성은 DO의 직렬 실행이 보장한다.
 * 파일 바이트 스트리밍은 Worker가 R2와 직접 주고받고,
 * R2 메타데이터 연산(멀티파트 생성/완료/삭제)은 상태 일관성을 위해 여기서 수행한다.
 */
export class SessionRegistry extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id           TEXT PRIMARY KEY,
        code         TEXT NOT NULL UNIQUE,
        upload_token TEXT NOT NULL,
        status       TEXT NOT NULL,
        created_at   INTEGER NOT NULL,
        expires_at   INTEGER NOT NULL,
        total_size   INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS files (
        id           TEXT PRIMARY KEY,
        session_id   TEXT NOT NULL,
        name         TEXT NOT NULL,
        size         INTEGER NOT NULL,
        content_type TEXT NOT NULL,
        r2_key       TEXT NOT NULL,
        upload_id    TEXT,
        status       TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS code_failures (
        ip           TEXT PRIMARY KEY,
        count        INTEGER NOT NULL,
        window_start INTEGER NOT NULL
      );
    `);
  }

  // ── 세션 생성 ──────────────────────────────────────────────

  async createSession(): Promise<
    { ok: true; code: string; token: string } | { ok: false; error: RegistryError }
  > {
    await this.purgeExpired();

    const count = this.ctx.storage.sql
      .exec<{ n: number }>('SELECT COUNT(*) AS n FROM sessions')
      .one().n;
    if (count >= MAX_SESSIONS) return { ok: false, error: 'session_limit' };

    const code = this.allocateCode();
    const id = crypto.randomUUID();
    const token = randomHex(32);
    const now = Date.now();
    const expiresAt = now + UPLOAD_GUARD_TTL_MS;

    this.ctx.storage.sql.exec(
      'INSERT INTO sessions (id, code, upload_token, status, created_at, expires_at, total_size) VALUES (?, ?, ?, ?, ?, ?, 0)',
      id, code, token, 'uploading', now, expiresAt,
    );
    await this.scheduleNextAlarm();
    return { ok: true, code, token };
  }

  // ── 파일 등록 / 업로드 ─────────────────────────────────────

  async registerFile(
    code: string,
    token: string,
    name: string,
    size: number,
    contentType: string,
  ): Promise<
    | { ok: true; fileId: string; partSize: number; multipart: boolean }
    | { ok: false; error: RegistryError }
  > {
    const session = this.authorize(code, token);
    if (!session) return { ok: false, error: 'unauthorized' };
    if (session.status !== 'uploading') return { ok: false, error: 'bad_state' };

    const fileCount = this.ctx.storage.sql
      .exec<{ n: number }>('SELECT COUNT(*) AS n FROM files WHERE session_id = ?', session.id)
      .one().n;
    if (fileCount >= MAX_FILES_PER_SESSION) return { ok: false, error: 'too_many_files' };
    if (this.usedBytes() + size > TOTAL_BUDGET_BYTES) return { ok: false, error: 'quota_exceeded' };

    const fileId = crypto.randomUUID();
    const r2Key = `sessions/${session.id}/${fileId}`;
    const multipart = size > PART_SIZE;

    let uploadId: string | null = null;
    if (multipart) {
      const mp = await this.env.BUCKET.createMultipartUpload(r2Key, {
        httpMetadata: { contentType: contentType || 'application/octet-stream' },
      });
      uploadId = mp.uploadId;
    }

    this.ctx.storage.sql.exec(
      'INSERT INTO files (id, session_id, name, size, content_type, r2_key, upload_id, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      fileId, session.id, name, size, contentType || 'application/octet-stream', r2Key, uploadId, 'uploading',
    );
    this.ctx.storage.sql.exec(
      'UPDATE sessions SET total_size = total_size + ? WHERE id = ?',
      size, session.id,
    );
    return { ok: true, fileId, partSize: PART_SIZE, multipart };
  }

  /** Worker가 파트/본문 업로드 전에 토큰을 검증하고 R2 좌표를 얻는다 */
  async authorizeUpload(
    code: string,
    token: string,
    fileId: string,
  ): Promise<
    | { ok: true; r2Key: string; uploadId: string | null; size: number; multipart: boolean }
    | { ok: false; error: RegistryError }
  > {
    const session = this.authorize(code, token);
    if (!session) return { ok: false, error: 'unauthorized' };
    const file = this.getFile(session.id, fileId);
    if (!file) return { ok: false, error: 'not_found' };
    if (file.status !== 'uploading') return { ok: false, error: 'bad_state' };
    return {
      ok: true,
      r2Key: file.r2_key,
      uploadId: file.upload_id,
      size: file.size,
      multipart: file.upload_id !== null,
    };
  }

  /**
   * 업로드 완료 처리. 멀티파트면 R2 complete를 수행하고,
   * 실제 저장된 크기가 등록된 크기와 일치하는지 검증한다.
   */
  async completeFile(
    code: string,
    token: string,
    fileId: string,
    parts?: { partNumber: number; etag: string }[],
  ): Promise<{ ok: true } | { ok: false; error: RegistryError }> {
    const session = this.authorize(code, token);
    if (!session) return { ok: false, error: 'unauthorized' };
    const file = this.getFile(session.id, fileId);
    if (!file) return { ok: false, error: 'not_found' };
    if (file.status !== 'uploading') return { ok: false, error: 'bad_state' };

    let storedSize = -1;
    if (file.upload_id) {
      if (!parts?.length) return { ok: false, error: 'bad_state' };
      const mp = this.env.BUCKET.resumeMultipartUpload(file.r2_key, file.upload_id);
      const obj = await mp.complete(parts);
      storedSize = obj.size;
    } else {
      const head = await this.env.BUCKET.head(file.r2_key);
      if (!head) return { ok: false, error: 'bad_state' };
      storedSize = head.size;
    }

    if (storedSize !== file.size) {
      // 손상된 업로드는 즉시 정리하고 재시도 여지를 남긴다
      await this.env.BUCKET.delete(file.r2_key);
      this.ctx.storage.sql.exec('DELETE FROM files WHERE id = ?', fileId);
      this.ctx.storage.sql.exec(
        'UPDATE sessions SET total_size = total_size - ? WHERE id = ?',
        file.size, session.id,
      );
      return { ok: false, error: 'size_mismatch' };
    }

    this.ctx.storage.sql.exec(
      "UPDATE files SET status = 'done', upload_id = NULL WHERE id = ?",
      fileId,
    );
    return { ok: true };
  }

  async abortFile(
    code: string,
    token: string,
    fileId: string,
  ): Promise<{ ok: true } | { ok: false; error: RegistryError }> {
    const session = this.authorize(code, token);
    if (!session) return { ok: false, error: 'unauthorized' };
    const file = this.getFile(session.id, fileId);
    if (!file) return { ok: false, error: 'not_found' };

    await this.cleanupFileStorage(file);
    this.ctx.storage.sql.exec('DELETE FROM files WHERE id = ?', fileId);
    this.ctx.storage.sql.exec(
      'UPDATE sessions SET total_size = total_size - ? WHERE id = ?',
      file.size, session.id,
    );
    return { ok: true };
  }

  /** 전역 사용량 — UI 표시용. 만료분을 먼저 정리해 정확한 값을 돌려준다 */
  async getUsage(): Promise<{
    used: number;
    total: number;
    sessions: number;
    maxSessions: number;
  }> {
    await this.purgeExpired();
    const sessions = this.ctx.storage.sql
      .exec<{ n: number }>('SELECT COUNT(*) AS n FROM sessions')
      .one().n;
    return {
      used: this.usedBytes(),
      total: TOTAL_BUDGET_BYTES,
      sessions,
      maxSessions: MAX_SESSIONS,
    };
  }

  // ── 활성화 / 조회 / 다운로드 ───────────────────────────────

  async activate(
    code: string,
    token: string,
  ): Promise<{ ok: true; expiresAt: number } | { ok: false; error: RegistryError }> {
    const session = this.authorize(code, token);
    if (!session) return { ok: false, error: 'unauthorized' };
    if (session.status !== 'uploading') return { ok: false, error: 'bad_state' };

    const pending = this.ctx.storage.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM files WHERE session_id = ? AND status != 'done'",
        session.id,
      )
      .one().n;
    const total = this.ctx.storage.sql
      .exec<{ n: number }>('SELECT COUNT(*) AS n FROM files WHERE session_id = ?', session.id)
      .one().n;
    if (total === 0 || pending > 0) return { ok: false, error: 'bad_state' };

    const expiresAt = Date.now() + ACTIVE_TTL_MS;
    this.ctx.storage.sql.exec(
      "UPDATE sessions SET status = 'active', expires_at = ? WHERE id = ?",
      expiresAt, session.id,
    );
    await this.scheduleNextAlarm();
    return { ok: true, expiresAt };
  }

  /** 수신자 진입점. 실패는 IP별로 집계해 무차별 대입을 차단한다 */
  async lookup(
    code: string,
    ip: string,
  ): Promise<
    | { ok: true; expiresAt: number; files: FileEntry[] }
    | { ok: false; error: RegistryError }
  > {
    if (this.isThrottled(ip)) return { ok: false, error: 'rate_limited' };

    const session = this.getActiveSessionByCode(code);
    if (!session) {
      this.recordFailure(ip);
      return { ok: false, error: 'not_found' };
    }

    const files = this.ctx.storage.sql
      .exec<FileRow>(
        "SELECT * FROM files WHERE session_id = ? AND status = 'done' ORDER BY rowid",
        session.id,
      )
      .toArray()
      .map((f) => ({
        id: f.id,
        name: f.name,
        size: f.size,
        contentType: f.content_type,
        status: f.status,
      }));
    return { ok: true, expiresAt: session.expires_at, files };
  }

  async getDownload(
    code: string,
    fileId: string,
  ): Promise<
    | { ok: true; r2Key: string; name: string; size: number; contentType: string }
    | { ok: false; error: RegistryError }
  > {
    const session = this.getActiveSessionByCode(code);
    if (!session) return { ok: false, error: 'not_found' };
    const file = this.getFile(session.id, fileId);
    if (!file || file.status !== 'done') return { ok: false, error: 'not_found' };
    return {
      ok: true,
      r2Key: file.r2_key,
      name: file.name,
      size: file.size,
      contentType: file.content_type,
    };
  }

  async deleteSession(
    code: string,
    token: string,
  ): Promise<{ ok: true } | { ok: false; error: RegistryError }> {
    const session = this.authorize(code, token);
    if (!session) return { ok: false, error: 'unauthorized' };
    await this.destroySession(session);
    await this.scheduleNextAlarm();
    return { ok: true };
  }

  // ── 만료 정리 (Alarm) ─────────────────────────────────────

  async alarm(): Promise<void> {
    await this.purgeExpired();
    this.ctx.storage.sql.exec(
      'DELETE FROM code_failures WHERE window_start < ?',
      Date.now() - CODE_ATTEMPT_WINDOW_MS,
    );
    await this.scheduleNextAlarm();
  }

  private async purgeExpired(): Promise<void> {
    const now = Date.now();
    const expired = this.ctx.storage.sql
      .exec<SessionRow>('SELECT * FROM sessions WHERE expires_at <= ?', now)
      .toArray();
    for (const session of expired) {
      await this.destroySession(session);
    }
  }

  private async destroySession(session: SessionRow): Promise<void> {
    const files = this.ctx.storage.sql
      .exec<FileRow>('SELECT * FROM files WHERE session_id = ?', session.id)
      .toArray();
    for (const file of files) {
      await this.cleanupFileStorage(file);
    }
    this.ctx.storage.sql.exec('DELETE FROM files WHERE session_id = ?', session.id);
    this.ctx.storage.sql.exec('DELETE FROM sessions WHERE id = ?', session.id);
  }

  private async cleanupFileStorage(file: FileRow): Promise<void> {
    if (file.upload_id) {
      try {
        await this.env.BUCKET.resumeMultipartUpload(file.r2_key, file.upload_id).abort();
      } catch {
        // 이미 완료/중단된 업로드 — R2 라이프사이클 규칙이 백스톱
      }
    }
    await this.env.BUCKET.delete(file.r2_key);
  }

  private async scheduleNextAlarm(): Promise<void> {
    const next = this.ctx.storage.sql
      .exec<{ t: number | null }>('SELECT MIN(expires_at) AS t FROM sessions')
      .one().t;
    if (next !== null) {
      await this.ctx.storage.setAlarm(next);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  // ── 내부 헬퍼 ─────────────────────────────────────────────

  /** 모든 세션(uploading + active)이 점유 중인 바이트 합 */
  private usedBytes(): number {
    return this.ctx.storage.sql
      .exec<{ used: number | null }>('SELECT SUM(total_size) AS used FROM sessions')
      .one().used ?? 0;
  }

  private allocateCode(): string {
    // 활성 세션 ≤5개이므로 충돌은 사실상 없지만 루프로 보장
    for (;;) {
      const buf = new Uint32Array(1);
      crypto.getRandomValues(buf);
      const code = String(buf[0] % 1_000_000).padStart(6, '0');
      const exists = this.ctx.storage.sql
        .exec<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE code = ?', code)
        .one().n;
      if (exists === 0) return code;
    }
  }

  private authorize(code: string, token: string): SessionRow | null {
    const rows = this.ctx.storage.sql
      .exec<SessionRow>('SELECT * FROM sessions WHERE code = ? AND expires_at > ?', code, Date.now())
      .toArray();
    const session = rows[0];
    if (!session || !token || !timingSafeEqual(session.upload_token, token)) return null;
    return session;
  }

  private getActiveSessionByCode(code: string): SessionRow | null {
    const rows = this.ctx.storage.sql
      .exec<SessionRow>(
        "SELECT * FROM sessions WHERE code = ? AND status = 'active' AND expires_at > ?",
        code, Date.now(),
      )
      .toArray();
    return rows[0] ?? null;
  }

  private getFile(sessionId: string, fileId: string): FileRow | null {
    const rows = this.ctx.storage.sql
      .exec<FileRow>('SELECT * FROM files WHERE id = ? AND session_id = ?', fileId, sessionId)
      .toArray();
    return rows[0] ?? null;
  }

  /** 빈 문자열 키('')는 전역 카운터 — 분산 IP 추측에 대한 백스톱 */
  private isThrottled(ip: string): boolean {
    return (
      this.failureCount('') >= GLOBAL_ATTEMPT_LIMIT ||
      this.failureCount(ip) >= CODE_ATTEMPT_LIMIT
    );
  }

  private failureCount(key: string): number {
    const rows = this.ctx.storage.sql
      .exec<{ count: number; window_start: number }>(
        'SELECT count, window_start FROM code_failures WHERE ip = ?', key,
      )
      .toArray();
    const row = rows[0];
    if (!row || Date.now() - row.window_start > CODE_ATTEMPT_WINDOW_MS) return 0;
    return row.count;
  }

  private recordFailure(ip: string): void {
    this.bumpFailure(ip);
    this.bumpFailure('');
  }

  private bumpFailure(key: string): void {
    const now = Date.now();
    if (this.failureCount(key) === 0) {
      this.ctx.storage.sql.exec(
        'INSERT OR REPLACE INTO code_failures (ip, count, window_start) VALUES (?, 1, ?)',
        key, now,
      );
    } else {
      this.ctx.storage.sql.exec(
        'UPDATE code_failures SET count = count + 1 WHERE ip = ?', key,
      );
    }
  }
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 문자열 비교 시간차로 토큰이 유출되지 않도록 상수 시간 비교 */
function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}
