import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';

const BASE = 'https://fileshare.test';

// vitest-pool-workers v4는 테스트별 스토리지 격리를 제공하지 않으므로
// 매 테스트 전에 레지스트리 상태를 직접 초기화한다
beforeEach(async () => {
  const stub = env.REGISTRY.get(env.REGISTRY.idFromName('global'));
  await runInDurableObject(stub, async (_instance, state) => {
    state.storage.sql.exec('DELETE FROM files; DELETE FROM sessions; DELETE FROM code_failures;');
    await state.storage.deleteAlarm();
  });
});

async function createSession(): Promise<{ status: number; body: any }> {
  const res = await SELF.fetch(`${BASE}/api/sessions`, { method: 'POST' });
  return { status: res.status, body: await res.json() };
}

async function registerFile(
  code: string,
  token: string,
  name: string,
  size: number,
  contentType = 'application/octet-stream',
): Promise<{ status: number; body: any }> {
  const res = await SELF.fetch(`${BASE}/api/sessions/${code}/files`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-upload-token': token },
    body: JSON.stringify({ name, size, contentType }),
  });
  return { status: res.status, body: await res.json() };
}

/** 소형 파일 업로드 전체 플로우 (등록 → 업로드 → 완료) */
async function uploadSmallFile(code: string, token: string, name: string, content: Uint8Array) {
  const reg = await registerFile(code, token, name, content.byteLength);
  expect(reg.status).toBe(201);
  expect(reg.body.multipart).toBe(false);
  const fileId = reg.body.fileId as string;

  const put = await SELF.fetch(`${BASE}/api/sessions/${code}/files/${fileId}/content`, {
    method: 'PUT',
    headers: { 'x-upload-token': token },
    body: content,
  });
  expect(put.status).toBe(200);

  const complete = await SELF.fetch(`${BASE}/api/sessions/${code}/files/${fileId}/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-upload-token': token },
    body: '{}',
  });
  expect(complete.status).toBe(200);
  return fileId;
}

async function activate(code: string, token: string) {
  return SELF.fetch(`${BASE}/api/sessions/${code}/activate`, {
    method: 'POST',
    headers: { 'x-upload-token': token },
  });
}

describe('세션 생성', () => {
  it('세션은 5개까지만 생성되고 6번째는 409를 반환한다', async () => {
    for (let i = 0; i < 5; i++) {
      const { status } = await createSession();
      expect(status).toBe(201);
    }
    const sixth = await createSession();
    expect(sixth.status).toBe(409);
    expect(sixth.body.error).toBe('session_limit');
  });

  it('생성 응답에 6자리 코드와 토큰이 포함된다', async () => {
    const { status, body } = await createSession();
    expect(status).toBe(201);
    expect(body.code).toMatch(/^\d{6}$/);
    expect(body.token).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('업로드 권한', () => {
  it('토큰 없이 파일을 등록하면 403', async () => {
    const { body } = await createSession();
    const reg = await registerFile(body.code, 'wrong-token', 'a.txt', 10);
    expect(reg.status).toBe(403);
  });

  it('전체 예산 10GB를 넘는 파일 등록은 413', async () => {
    const { body } = await createSession();
    const reg = await registerFile(body.code, body.token, 'huge.bin', 11 * 1000 ** 3);
    expect(reg.status).toBe(413);
    expect(reg.body.error).toBe('quota_exceeded');
  });

  it('여러 세션의 합이 예산을 넘으면 413, 세션 종료로 예산이 반환된다', async () => {
    // 첫 세션이 9.5GB 점유 (등록은 메타데이터만이라 실제 업로드 불필요)
    const first = await createSession();
    const big = await registerFile(first.body.code, first.body.token, 'big.bin', 9_500_000_000);
    expect(big.status).toBe(201);

    // 둘째 세션의 1GB는 남은 500MB를 초과 → 413
    const second = await createSession();
    const over = await registerFile(second.body.code, second.body.token, 'over.bin', 1_000_000_000);
    expect(over.status).toBe(413);

    // 첫 세션을 종료하면 예산이 돌아와 등록 성공
    const del = await SELF.fetch(`${BASE}/api/sessions/${first.body.code}`, {
      method: 'DELETE',
      headers: { 'x-upload-token': first.body.token },
    });
    expect(del.status).toBe(200);
    const retry = await registerFile(second.body.code, second.body.token, 'over.bin', 1_000_000_000);
    expect(retry.status).toBe(201);
  });

  it('파일 없이 activate하면 409', async () => {
    const { body } = await createSession();
    const res = await activate(body.code, body.token);
    expect(res.status).toBe(409);
  });
});

describe('공유 왕복', () => {
  it('업로드 → 활성화 → 조회 → 다운로드까지 내용이 보존된다', async () => {
    const { body: session } = await createSession();
    const content = new TextEncoder().encode('hello world');
    const fileId = await uploadSmallFile(session.code, session.token, '한글 이름.txt', content);

    const act = await activate(session.code, session.token);
    expect(act.status).toBe(200);

    const lookup = await SELF.fetch(`${BASE}/api/sessions/${session.code}`);
    expect(lookup.status).toBe(200);
    const listing: any = await lookup.json();
    expect(listing.files).toHaveLength(1);
    expect(listing.files[0].name).toBe('한글 이름.txt');
    expect(listing.files[0].size).toBe(content.byteLength);

    const dl = await SELF.fetch(`${BASE}/api/sessions/${session.code}/files/${fileId}`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-disposition')).toContain("filename*=UTF-8''");
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(content);
  });

  it('Range 요청은 206과 해당 구간을 반환한다 (이어받기)', async () => {
    const { body: session } = await createSession();
    const content = new TextEncoder().encode('hello world');
    const fileId = await uploadSmallFile(session.code, session.token, 'r.txt', content);
    await activate(session.code, session.token);

    const dl = await SELF.fetch(`${BASE}/api/sessions/${session.code}/files/${fileId}`, {
      headers: { range: 'bytes=6-10' },
    });
    expect(dl.status).toBe(206);
    expect(dl.headers.get('content-range')).toBe(`bytes 6-10/${content.byteLength}`);
    expect(await dl.text()).toBe('world');
  });

  it('활성화 전 세션은 코드로 조회되지 않는다', async () => {
    const { body: session } = await createSession();
    await uploadSmallFile(session.code, session.token, 'a.txt', new Uint8Array([1]));
    const lookup = await SELF.fetch(`${BASE}/api/sessions/${session.code}`);
    expect(lookup.status).toBe(404);
  });
});

describe('세션 삭제', () => {
  it('삭제 후에는 조회와 다운로드가 모두 404', async () => {
    const { body: session } = await createSession();
    const content = new Uint8Array([1, 2, 3]);
    const fileId = await uploadSmallFile(session.code, session.token, 'x.bin', content);
    await activate(session.code, session.token);

    const del = await SELF.fetch(`${BASE}/api/sessions/${session.code}`, {
      method: 'DELETE',
      headers: { 'x-upload-token': session.token },
    });
    expect(del.status).toBe(200);

    const lookup = await SELF.fetch(`${BASE}/api/sessions/${session.code}`);
    expect(lookup.status).toBe(404);
    const dl = await SELF.fetch(`${BASE}/api/sessions/${session.code}/files/${fileId}`);
    expect(dl.status).toBe(404);
  });
});

describe('사용량 조회', () => {
  it('등록된 파일 크기가 사용량에 반영된다', async () => {
    const empty: any = await (await SELF.fetch(`${BASE}/api/usage`)).json();
    expect(empty.used).toBe(0);
    expect(empty.sessions).toBe(0);
    expect(empty.remaining).toBe(empty.total);

    const { body: session } = await createSession();
    await registerFile(session.code, session.token, 'a.bin', 12345);

    const after: any = await (await SELF.fetch(`${BASE}/api/usage`)).json();
    expect(after.used).toBe(12345);
    expect(after.sessions).toBe(1);
    expect(after.maxSessions).toBe(5);
    expect(after.remaining).toBe(after.total - 12345);
  });
});

describe('무차별 대입 방어', () => {
  it('잘못된 코드 조회가 30회를 넘으면 429', async () => {
    for (let i = 0; i < 30; i++) {
      const res = await SELF.fetch(`${BASE}/api/sessions/000000`);
      expect(res.status).toBe(404);
    }
    const throttled = await SELF.fetch(`${BASE}/api/sessions/000000`);
    expect(throttled.status).toBe(429);
  });

  it('분산 IP라도 전체 실패 500회를 넘으면 새 IP도 즉시 429', { timeout: 30_000 }, async () => {
    // IP 16개 × 30회 + 17번째 IP 20회 = 정확히 500회 실패
    for (let ip = 1; ip <= 17; ip++) {
      const attempts = ip <= 16 ? 30 : 20;
      for (let i = 0; i < attempts; i++) {
        const res = await SELF.fetch(`${BASE}/api/sessions/000000`, {
          headers: { 'cf-connecting-ip': `10.0.0.${ip}` },
        });
        expect(res.status).toBe(404);
      }
    }
    const fresh = await SELF.fetch(`${BASE}/api/sessions/000000`, {
      headers: { 'cf-connecting-ip': '10.0.0.99' },
    });
    expect(fresh.status).toBe(429);
  });
});

describe('콘텐츠 타입 방어', () => {
  it('비정상 contentType은 octet-stream으로 강제되고 다운로드에 nosniff가 붙는다', async () => {
    const { body: session } = await createSession();
    const content = new TextEncoder().encode('<script>alert(1)</script>');
    const reg = await registerFile(
      session.code, session.token, 'evil.html', content.byteLength,
      'text/html; charset=utf-8\r\nX-Injected: 1',
    );
    expect(reg.status).toBe(201);

    await SELF.fetch(`${BASE}/api/sessions/${session.code}/files/${reg.body.fileId}/content`, {
      method: 'PUT',
      headers: { 'x-upload-token': session.token },
      body: content,
    });
    await SELF.fetch(`${BASE}/api/sessions/${session.code}/files/${reg.body.fileId}/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-upload-token': session.token },
      body: '{}',
    });
    await activate(session.code, session.token);

    const dl = await SELF.fetch(`${BASE}/api/sessions/${session.code}/files/${reg.body.fileId}`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-type')).toBe('application/octet-stream');
    expect(dl.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('정상 MIME 타입은 그대로 보존된다', async () => {
    const { body: session } = await createSession();
    const content = new Uint8Array([137, 80, 78, 71]);
    const reg = await registerFile(session.code, session.token, 'a.png', content.byteLength, 'image/png');
    await SELF.fetch(`${BASE}/api/sessions/${session.code}/files/${reg.body.fileId}/content`, {
      method: 'PUT',
      headers: { 'x-upload-token': session.token },
      body: content,
    });
    await SELF.fetch(`${BASE}/api/sessions/${session.code}/files/${reg.body.fileId}/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-upload-token': session.token },
      body: '{}',
    });
    await activate(session.code, session.token);

    const dl = await SELF.fetch(`${BASE}/api/sessions/${session.code}/files/${reg.body.fileId}`);
    expect(dl.headers.get('content-type')).toBe('image/png');
  });
});
