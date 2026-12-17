import { createAppServer } from './app.ts';

const host = process.env.MYSTIC_HOST || '127.0.0.1';
const port = Number(process.env.MYSTIC_PORT || 18176);
const server = createAppServer();

server.listen(port, host, () => {
  console.log(`${server.version.appName} ${server.version.displayVersion} 已监听 http://${host}:${port}`);
});

function shutdown() {
  if (server.drain.draining) return;
  server.shutdown().catch(error => {
    console.error('服务排空失败', error);
    process.exitCode = 1;
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
