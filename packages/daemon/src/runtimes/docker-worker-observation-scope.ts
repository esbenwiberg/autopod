import { AsyncLocalStorage } from 'node:async_hooks';

interface DockerWorkerOwner {
  podId: string;
  containerId: string;
  isCurrent(): boolean;
}

export const dockerWorkerObservationScope = new AsyncLocalStorage<DockerWorkerOwner>();

/** Bind lazy runtime pulls to the exact admitted agent run. */
export async function* observeDockerWorker<T>(
  events: AsyncIterable<T>,
  owner: DockerWorkerOwner,
): AsyncGenerator<T> {
  const iterator = events[Symbol.asyncIterator]();
  let done = false;
  try {
    while (true) {
      const event = await dockerWorkerObservationScope.run(owner, () => iterator.next());
      if (event.done) {
        done = true;
        return;
      }
      yield event.value;
    }
  } finally {
    if (!done) await dockerWorkerObservationScope.run(owner, () => iterator.return?.());
  }
}
