/** Execution capabilities reported by a runner, independent of the host OS. */
export interface NamedRunnerCapabilities {
  guestOS: 'linux';
  guestArch: 'arm64';
  isolation: 'tart';
  slots: 1;
  imageDigest: string;
  checks: {
    imageVerified: boolean;
    guestBoot: boolean;
  };
}

export interface NamedRunnerDevice {
  deviceId: string;
  enrollmentGeneration: number;
  label: string;
  capabilities: NamedRunnerCapabilities;
  enrolledAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  connected: boolean;
  /** Live authenticated session and matching capability policy. This is not pod readiness. */
  executionEligible: boolean;
}

export interface NamedRunnerInventory {
  devices: NamedRunnerDevice[];
}
