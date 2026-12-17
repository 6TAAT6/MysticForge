import type { Server, ServerResponse } from 'node:http';

export class Drain {
  draining = false;
  activeRequests = 0;
  activeStreams = 0;
  private closing?: Server;

  begin() {
    this.draining = true;
  }

  track(res: ServerResponse, stream = false) {
    if (stream) this.activeStreams++;
    else this.activeRequests++;
    const done = () => {
      res.off('finish', done);
      res.off('close', done);
      if (stream) this.activeStreams--;
      else this.activeRequests--;
      // 关闭监听后才完成的长连接，此时才转为空闲状态。
      if (this.closing && !this.activeRequests && !this.activeStreams) {
        setImmediate(() => this.closing?.closeIdleConnections());
      }
    };
    res.once('finish', done);
    res.once('close', done);
  }

  close(server: Server) {
    this.begin();
    this.closing = server;
    return new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
}
