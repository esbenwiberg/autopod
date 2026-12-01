/** This acknowledges use of only the named saved commit, not final sandbox contents. */
export interface SavedHostChecksRequest {
  id: string;
  sequence: number;
  expectedBinding: string;
  acceptUnknownSandboxChanges: true;
  reason: string;
}
