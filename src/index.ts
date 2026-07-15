import { Hono } from 'hono';
import { downloadRoutes } from './download';
import { uploadRoutes } from './upload';
import { registry, type AppEnv } from './common';

export { SessionRegistry } from './registry';

const app = new Hono<AppEnv>();

/** 전역 사용량 — 보내기 화면의 남은 용량 표시용 */
app.get('/api/usage', async (c) => {
  const usage = await registry(c.env).getUsage();
  return c.json(
    { ...usage, remaining: usage.total - usage.used },
    200,
    { 'cache-control': 'no-store' },
  );
});

// 라우트 등록 순서: 구체적인 업로드 경로 → 다운로드/조회 경로
app.route('/api', uploadRoutes);
app.route('/api', downloadRoutes);

app.notFound((c) => c.json({ error: 'not_found' }, 404));
app.onError((err, c) => {
  console.error('unhandled error:', err);
  return c.json({ error: 'internal' }, 500);
});

// 정적 UI(public/)는 wrangler assets 설정이 Worker보다 먼저 서빙하고,
// run_worker_first: ["/api/*"] 로 API만 Worker가 받는다.
export default app;
