// Types for pki.mjs (synthetic per-run PKI; not a product module).
export type SyntheticPki = Readonly<{
  dir: string;
  caCertFile: string;
  caKeyFile: string;
  leafCertFile: string;
  leafKeyFile: string;
  hostnames: string[];
  caFingerprint256: string;
  leafFingerprint256: string;
  leafSerialSha256: string;
}>;
export declare function createSyntheticPki(options: { dir: string; hostnames: string[]; caName?: string; days?: number }): Promise<SyntheticPki>;
