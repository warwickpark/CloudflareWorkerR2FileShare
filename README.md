# FileShare

Send Anywhere 스타일의 개인용 파일 공유 서비스. Cloudflare Workers + R2 + Durable Objects (무료 플랜)로 동작한다.

- 보내는 사람이 파일을 올리면 **6자리 코드** 발급, 받는 사람은 코드 입력으로 다운로드
- 동시 세션 **최대 5개**, 전체 **10GB 예산**을 모든 세션이 나눠 사용 (UI에 사용량/남은 용량 표시), 활성화 후 **1시간 TTL** 자동 삭제
- 수GB 파일 지원: 브라우저에서 64MiB 청크로 잘라 R2 멀티파트 업로드 (Workers 무료 플랜의 100MB 요청 바디 한도 우회)
- 다운로드는 Range 요청(이어받기) 지원

## 구조

```
브라우저 UI (public/, Workers Static Assets)
   → Worker (Hono, src/index.ts)
       → SessionRegistry DO (src/registry.ts) — 세션/코드/만료 관리, SQLite + Alarm
       → R2 버킷 (fileshare) — 파일 본문, sessions/{sessionId}/{fileId}
```

- 세션 5개 제한·코드 할당은 단일 Durable Object가 원자적으로 처리
- 만료 정리는 DO Alarm이 수행 (R2 객체 삭제, 미완료 멀티파트 중단)
- 업로드 권한은 세션 생성 시 발급되는 `x-upload-token`으로 보호 (코드만 아는 수신자는 읽기 전용)
- 코드 무차별 대입은 IP당 시간당 30회 실패 제한(429)으로 차단

## 개발

> Node.js가 시스템 PATH에 없다면: 이 프로젝트 셋업 시 포터블 Node 22가
> `%LOCALAPPDATA%\Programs\node`에 설치되어 있다. PATH에 추가하거나 전체 경로로 실행.

```sh
npm install
npm run dev      # http://localhost:8787 (R2/DO는 miniflare가 로컬 시뮬레이션)
npm test         # vitest (Workers 런타임 내 실행)
npm run check    # 타입 체크
```

## 배포

```sh
npx wrangler login
npx wrangler r2 bucket create fileshare

# 백스톱: 미완료 멀티파트 업로드 1일 뒤 자동 중단 (Alarm 유실 대비)
npx wrangler r2 bucket lifecycle add fileshare abort-incomplete-mpu --abort-multipart-days 1 -y

npm run deploy
```

## API

| Method | Path | 인증 | 설명 |
|---|---|---|---|
| GET | `/api/usage` | — | 전역 사용량/남은 용량/세션 수 |
| POST | `/api/sessions` | — | 세션 생성 (5개 초과 시 409) |
| POST | `/api/sessions/:code/files` | 토큰 | 파일 등록, 64MiB 초과 시 멀티파트 시작 |
| PUT | `/api/sessions/:code/files/:id/content` | 토큰 | 소형 파일 단일 업로드 |
| PUT | `/api/sessions/:code/files/:id/parts/:n` | 토큰 | 멀티파트 파트 업로드 |
| POST | `/api/sessions/:code/files/:id/complete` | 토큰 | 업로드 완료 (크기 검증 포함) |
| DELETE | `/api/sessions/:code/files/:id` | 토큰 | 파일 업로드 중단·정리 |
| POST | `/api/sessions/:code/activate` | 토큰 | 세션 공개, TTL 1시간 시작 |
| GET | `/api/sessions/:code` | — | 파일 목록 조회 (수신자) |
| GET | `/api/sessions/:code/files/:id` | — | 다운로드 (Range 지원) |
| DELETE | `/api/sessions/:code` | 토큰 | 조기 종료 |

주요 상수는 [src/config.ts](src/config.ts)에서 조정한다.

## 보안

**적용된 방어**
- 업로드 권한: 세션 생성 시 발급되는 32바이트 토큰(상수 시간 비교). 코드만 아는 수신자는 읽기 전용
- 코드 무차별 대입: IP당 30회/시간 + 전역 500회/시간 실패 시 429 (분산 IP 백스톱)
- 업로드된 contentType은 MIME 형식을 강제하고 그 외는 `application/octet-stream`, 다운로드에 `nosniff` + `attachment` 적용
- 정적 UI에 CSP(`default-src 'self'`), 프레이밍 금지 등 보안 헤더 (`public/_headers`)
- 상태 변경 API는 커스텀 헤더 토큰 요구 + CORS 미개방 → CSRF 면역

**수용된 리스크 (의도적 결정)**
- `POST /api/sessions`는 무인증이다. **URL을 아는 누구나** 세션 5개를 점유하거나 저장 예산 10GB를 소진할 수 있다. 소수 지인만 쓰는 전제로 URL 비공개에 의존하며, 남용이 확인되면 접속 키를 도입한다:
  `wrangler secret put ACCESS_KEY`로 비밀을 만들고, 세션 생성/파일 등록 라우트에서 요청 헤더와 비교한 뒤, UI에서 최초 1회 입력받아 localStorage에 저장하면 된다.
- 워크커 URL(workers.dev)은 비밀이 아니다 — 공유 코드처럼 다뤄서 공개 채널에 올리지 말 것.

**배포 시 필수**
- R2 라이프사이클 규칙(미완료 멀티파트 1일 후 중단)은 **선택이 아니라 필수**다. 업로드 도중 중단된 파트는 사용량 회계 밖에서 실제 R2 스토리지를 점유하며, 이 규칙과 6시간 가드 만료가 이를 회수한다.
