// 서비스 전역 상수 — 무료 플랜 한도에 맞춰 산정된 값들

/** 동시 유지 가능한 세션 수 (uploading + active) */
export const MAX_SESSIONS = 5;

/** 멀티파트 파트 크기. Workers 무료 플랜 요청 바디 한도(100MB) 미만이어야 함 */
export const PART_SIZE = 64 * 1024 * 1024; // 64 MiB

/** 전체 저장 용량 예산. R2 무료 티어(10GB, 10진 단위) 안에서 모든 세션이 나눠 쓴다 */
export const TOTAL_BUDGET_BYTES = 10 * 1000 * 1000 * 1000; // 10 GB

/** 세션당 파일 개수 상한 */
export const MAX_FILES_PER_SESSION = 25;

/** activate 이후 세션 수명 */
export const ACTIVE_TTL_MS = 60 * 60 * 1000; // 1시간

/** 업로드가 activate까지 도달하지 못한 세션의 가드 만료 */
export const UPLOAD_GUARD_TTL_MS = 6 * 60 * 60 * 1000; // 6시간

/** 코드 무차별 대입 방어: IP당 윈도 내 조회 실패 허용 횟수 */
export const CODE_ATTEMPT_LIMIT = 30;
export const CODE_ATTEMPT_WINDOW_MS = 60 * 60 * 1000; // 1시간

/** 전역 백스톱: 분산 IP 추측 차단 — 윈도 내 전체 실패가 넘으면 조회 일괄 차단 */
export const GLOBAL_ATTEMPT_LIMIT = 500;
