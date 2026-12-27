import { describe, expect, it } from 'vitest';

import * as sdk from '../src/index.js';

const EXPECTED_EXPORTS = [
  // errors
  'SPLITSTREAM_CONTRACT_ERRORS',
  'SplitStreamError',
  'contractError',
  'parseContractErrorCode',
  'splitstreamErrorName',
  'toSplitStreamError',
  // types
  'CLAIM_CHALLENGE_WINDOW_SECS',
  'CLAIM_CLOCK_SKEW_TOLERANCE_SECS',
  'ManifestParseError',
  'U64_MAX',
  'findManifestEntry',
  'isClaimWindowOpen',
  'isValidContractId',
  'isValidRpcUrl',
  'isValidStellarAddress',
  'normalizeCycleId',
  'parseCycleInfo',
  'parseManifest',
  'parseVesting',
  // amounts
  'formatTokenAmount',
  'formatTokenAmountWithSeparators',
  'parseTokenAmount',
  'percentOf',
  'truncateAddress',
  // bytes
  'ED25519_PUBLIC_KEY_BYTES',
  'MERKLE_HASH_BYTES',
  'bytesToBase64',
  'bytesToHex',
  'bytesToI128',
  'compareBytes',
  'concatBytes',
  'hexToBytes',
  'i128ToBytes',
  // merkle
  'buildClaimProof',
  'buildMerkleTree',
  'computeManifestRoot',
  'computeMerkleRoot',
  'hashPair',
  'manifestToLeafInputs',
  'merkleLeaf',
  'merkleProofAtIndex',
  'merkleProofForLeaf',
  'verifyMerkleProof',
  // xdr
  'addressToScVal',
  'bytesToScVal',
  'findContractErrorCode',
  'i128ToScVal',
  'isVoidScVal',
  'proofToScVal',
  'scValToBigInt',
  'scValToBool',
  'scValToHexOrNull',
  'scValToNativeValue',
  'scValToString',
  'u32ToScVal',
  'u64ToScVal',
  'xdr',
  // client
  'SplitStreamClient',
  'TOKEN_METHODS',
  'VAULT_METHODS',
].sort();

describe('SDK public entrypoint exports', () => {
  it('exports the expected public API surface', () => {
    expect(Object.keys(sdk).sort()).toEqual(EXPECTED_EXPORTS);
  });

  it('exposes key helpers and constants used by consumers', () => {
    expect(sdk.CLAIM_CHALLENGE_WINDOW_SECS).toBe(86_400n);
    expect(typeof sdk.buildClaimProof).toBe('function');
    expect(typeof sdk.computeManifestRoot).toBe('function');
    expect(typeof sdk.parseManifest).toBe('function');
    expect(typeof sdk.SplitStreamClient).toBe('function');
    expect(sdk.SPLITSTREAM_CONTRACT_ERRORS[1]).toBe('NotInitialized');
  });
});
