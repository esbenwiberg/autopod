import type { ArtifactOutput, ExecutionTarget, NativeGoalProcessIdentity } from '@autopod/shared';
import type {
  ContainerManager,
  ContainerSpawnConfig,
  ContainerStartOptions,
  DirectoryExtractionOptions,
  ExecOptions,
  FileWriteOptions,
  SandboxFactsArtifactObserver,
} from '../interfaces/container-manager.js';

export interface RoutingContainerManagerOptions {
  local: ContainerManager;
  sandbox?: ContainerManager;
  resolveTarget(containerId: string): ExecutionTarget | null | undefined;
}

export class RoutingContainerManager implements ContainerManager {
  private readonly local: ContainerManager;
  private readonly sandbox?: ContainerManager;
  private readonly resolveTarget: RoutingContainerManagerOptions['resolveTarget'];

  constructor(options: RoutingContainerManagerOptions) {
    this.local = options.local;
    this.sandbox = options.sandbox;
    this.resolveTarget = options.resolveTarget;
  }

  get supportsExecRecovery(): boolean {
    return this.local.supportsExecRecovery === true;
  }

  spawn(config: ContainerSpawnConfig): Promise<string> {
    return this.local.spawn(config);
  }

  kill(containerId: string): Promise<void> {
    return this.delegate(containerId).kill(containerId);
  }

  refreshFirewall(containerId: string, script: string): Promise<void> {
    return this.delegate(containerId).refreshFirewall(containerId, script);
  }

  stop(containerId: string): Promise<void> {
    return this.delegate(containerId).stop(containerId);
  }

  start(containerId: string, options?: ContainerStartOptions): Promise<void> {
    return this.delegate(containerId).start(containerId, options);
  }

  writeFile(
    containerId: string,
    path: string,
    content: string | Buffer,
    options?: FileWriteOptions,
  ): Promise<void> {
    const manager = this.delegate(containerId);
    return options
      ? manager.writeFile(containerId, path, content, options)
      : manager.writeFile(containerId, path, content);
  }

  writeManagedControl(
    containerId: string,
    stateRoot: string,
    key: string,
    content: string,
  ): Promise<void> {
    const manager = this.delegate(containerId);
    if (!manager.writeManagedControl)
      return Promise.reject(new Error('managed-control-file-channel-unavailable'));
    return manager.writeManagedControl(containerId, stateRoot, key, content);
  }

  readFile(containerId: string, path: string): Promise<string> {
    return this.delegate(containerId).readFile(containerId, path);
  }

  readFileBinary(containerId: string, path: string): Promise<Buffer> {
    return this.delegate(containerId).readFileBinary(containerId, path);
  }

  extractManagedOutput(
    containerId: string,
    staging: string,
    output: ArtifactOutput,
  ): Promise<void> {
    const manager = this.delegate(containerId);
    if (!manager.extractManagedOutput) throw new Error('managed-output-unavailable');
    return manager.extractManagedOutput(containerId, staging, output);
  }

  extractDirectoryFromContainer(
    containerId: string,
    containerPath: string,
    hostPath: string,
    excludes?: string[],
    options?: DirectoryExtractionOptions,
  ): Promise<void> {
    return this.delegate(containerId).extractDirectoryFromContainer(
      containerId,
      containerPath,
      hostPath,
      excludes,
      options,
    );
  }

  async getExecutionMetadata(containerId: string) {
    const delegate = this.delegate(containerId);
    return delegate.getExecutionMetadata
      ? delegate.getExecutionMetadata(containerId)
      : {
          imageDigest: null,
          memoryLimitBytes: null,
          cpuLimit: null,
          networkMode: null,
        };
  }

  getStatus(containerId: string): Promise<'running' | 'stopped' | 'deleted' | 'unknown'> {
    return this.delegate(containerId).getStatus(containerId);
  }

  execInContainer(containerId: string, command: string[], options?: ExecOptions) {
    return this.delegate(containerId).execInContainer(containerId, command, options);
  }

  execStreaming(containerId: string, command: string[], options?: ExecOptions) {
    return this.delegate(containerId).execStreaming(containerId, command, options);
  }

  getSandboxFactsArtifactObserver(containerId: string): SandboxFactsArtifactObserver | undefined {
    if (this.resolveTarget(containerId) !== 'sandbox') return undefined;
    const observe = this.sandbox?.getSandboxFactsArtifactObserver?.(containerId);
    if (!observe) return undefined;
    return async (path, assertCurrent) => {
      const assertRouteCurrent = () => {
        assertCurrent();
        if (this.resolveTarget(containerId) !== 'sandbox')
          throw new Error('Sandbox Facts artifact probe route is no longer current');
      };
      assertRouteCurrent();
      const proof = await observe(path, assertRouteCurrent);
      assertRouteCurrent();
      return proof;
    };
  }

  execObserved(containerId: string, command: string[], options: ExecOptions) {
    const manager = this.delegate(containerId);
    return manager.execObserved
      ? manager.execObserved(containerId, command, options)
      : manager.execInContainer(containerId, command, options);
  }

  terminateRecordedExec(identity: NativeGoalProcessIdentity): Promise<number> {
    const manager = this.delegate(identity.containerId);
    if (!manager.terminateRecordedExec)
      return Promise.reject(new Error('Recorded exec recovery is unavailable on this backend'));
    return manager.terminateRecordedExec(identity);
  }

  private delegate(containerId: string): ContainerManager {
    const target = this.resolveTarget(containerId);
    if (target === 'sandbox' && this.sandbox) return this.sandbox;
    return this.local;
  }
}
