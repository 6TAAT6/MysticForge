import type { Server, ServerResponse } from 'node:http';

export class Drain {
  draining = false;
  activeRequests = 0;
  activeStreams = 0;
  activeTasks = 0;
  private closing?: Server;
  private taskWaiters: Array<() => void> = [];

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
      if (this.closing && !this.activeRequests && !this.activeStreams && !this.activeTasks) {
        setImmediate(() => this.closing?.closeIdleConnections());
      }
    };
    res.once('finish', done);
    res.once('close', done);
  }

  /**
   * 追踪异步结算任务（如流式响应断开后的数据库退款/落库事务），确保关闭服务时不提前关闭 SQLite。
   */
  async trackTask<T>(work: () => Promise<T>): Promise<T> {
    this.activeTasks++;
    try {
      return await work();
    } finally {
      this.activeTasks--;
      if (this.activeTasks === 0) {
        const waiters = this.taskWaiters.splice(0);
        for (const notify of waiters) notify();
        if (this.closing && !this.activeRequests && !this.activeStreams) {
          setImmediate(() => this.closing?.closeIdleConnections());
        }
      }
    }
  }

  waitTasks(): Promise<void> {
    if (this.activeTasks === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.taskWaiters.push(resolve);
    });
  }

  async close(server: Server, onBeforeFinalClose?: () => void) {
    this.begin();
    this.closing = server;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await this.waitTasks();
    onBeforeFinalClose?.();
  }
}
