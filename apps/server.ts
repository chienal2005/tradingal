import { createServer } from 'node:http';
import { AutonomousPsRunner } from './trading-runner.js';

const PORT = Number(process.env.PORT ?? 10000);
const runner = new AutonomousPsRunner();

const server = createServer((req, res) => {
  const url = req.url ?? '/';
  if (url === '/health' || url === '/') {
    const status = runner.getStatus();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify(
        {
          ok: true,
          service: 'project-99-tradingal',
          uptimeSec: Math.round(process.uptime()),
          ...status,
        },
        null,
        2,
      ),
    );
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'Not found' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[project-99] HTTP health server listening on :${PORT}`);
  void runner.start().catch((err) => {
    console.error('[project-99] Runner startup error:', err instanceof Error ? err.message : String(err));
  });
});

async function shutdown(signal: string): Promise<void> {
  console.log(`[project-99] Received ${signal}, shutting down...`);
  await runner.stop();
  server.close(() => {
    process.exit(0);
  });
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
