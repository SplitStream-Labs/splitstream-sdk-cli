import { createHash } from 'node:crypto';

import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import {
  MERKLE_HASH_BYTES,
  SplitStreamError,
  buildClaimProof,
  buildMerkleTree,
  computeManifestRoot,
  computeMerkleRoot,
  hashPair,
  merkleLeaf,
  merkleProofAtIndex,
  merkleProofForLeaf,
  parseManifest,
  verifyMerkleProof,
  type MerkleTree,
} from '../src/index.js';
import {
  ADDRESS_A,
  ADDRESS_B,
  ADDRESS_C,
  AMOUNT_A,
  AMOUNT_B,
  AMOUNT_C,
  GOLDEN,
  goldenManifest,
} from './fixtures.js';

/** A distinct, valid Stellar address per seed byte. */
const address = (seed: number): string => Keypair.fromRawEd25519Seed(Buffer.alloc(32, seed)).publicKey();

/**
 * A distinct, valid Stellar address for any index. Any 32 bytes form a valid
 * `G...` strkey, so this skips key derivation and stays fast for large trees.
 */
const manyAddress = (index: number): string =>
  StrKey.encodeEd25519PublicKey(createHash('sha256').update(`leaf-${index}`).digest());

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/** True when `proof` folds `leaf` up to `root`. */
const proves = (proof: readonly Uint8Array[], leaf: Uint8Array, root: Uint8Array): boolean =>
  verifyMerkleProof(proof.map(hex), hex(leaf), hex(root));

describe('merkleLeaf', () => {
  it('matches the golden leaf hashes', () => {
    // These values lock the exact leaf pre-image: the full ScVal-form XDR of
    // `Address` (44 bytes) followed by the ScVal-form XDR of `i128` (20 bytes),
    // with no domain-separation prefix. The crossing check against
    // splitstream-actions' own fixture lives in `merkleGolden.test.ts`.
    expect(merkleLeaf(ADDRESS_A, AMOUNT_A)).toHaveLength(32);
    expect(Buffer.from(merkleLeaf(ADDRESS_A, AMOUNT_A)).toString('hex')).toBe(GOLDEN.leafA);
    expect(Buffer.from(merkleLeaf(ADDRESS_B, AMOUNT_B)).toString('hex')).toBe(GOLDEN.leafB);
    expect(Buffer.from(merkleLeaf(ADDRESS_C, AMOUNT_C)).toString('hex')).toBe(GOLDEN.leafC);
  });

  it('produces different leaves for different amounts', () => {
    const a = Buffer.from(merkleLeaf(ADDRESS_A, AMOUNT_A)).toString('hex');
    const b = Buffer.from(merkleLeaf(ADDRESS_A, AMOUNT_B)).toString('hex');
    expect(a).not.toBe(b);
  });

  it('rejects an invalid Stellar address', () => {
    expect(() => merkleLeaf('not-an-address', 1n)).toThrow(SplitStreamError);
  });

  it('rejects an amount outside the i128 range', () => {
    expect(() => merkleLeaf(ADDRESS_A, 1n << 127n)).toThrow(SplitStreamError);
  });
});

describe('buildMerkleTree', () => {
  it('matches the golden root for a three-leaf tree', () => {
    const tree = buildMerkleTree([
      { stellar: ADDRESS_A, amount: AMOUNT_A },
      { stellar: ADDRESS_B, amount: AMOUNT_B },
      { stellar: ADDRESS_C, amount: AMOUNT_C },
    ]);
    expect(Buffer.from(tree.root).toString('hex')).toBe(GOLDEN.root3);
    expect(tree.layers).toHaveLength(3);
  });

  it('orders leaves by ascending public-key bytes, not by leaf hash or input order', () => {
    const tree = buildMerkleTree([
      { stellar: ADDRESS_C, amount: AMOUNT_C },
      { stellar: ADDRESS_A, amount: AMOUNT_A },
      { stellar: ADDRESS_B, amount: AMOUNT_B },
    ]);
    // ADDRESS_B is the smallest pubkey, so its leaf comes first.
    expect(Buffer.from(tree.leaves[0] as Uint8Array).toString('hex')).toBe(GOLDEN.leafB);
    expect(Buffer.from(tree.leaves[1] as Uint8Array).toString('hex')).toBe(GOLDEN.leafA);
    expect(Buffer.from(tree.leaves[2] as Uint8Array).toString('hex')).toBe(GOLDEN.leafC);
  });

  it('uses the leaf itself as the root for a single leaf', () => {
    const tree = buildMerkleTree([{ stellar: ADDRESS_A, amount: 1n }]);
    expect(Buffer.from(tree.root).toString('hex')).toBe(GOLDEN.root1);
    expect(Buffer.from(tree.root).toString('hex')).toBe(GOLDEN.leaf1);
  });

  it('is independent of insertion order', () => {
    const orderA = buildMerkleTree([
      { stellar: ADDRESS_A, amount: AMOUNT_A },
      { stellar: ADDRESS_B, amount: AMOUNT_B },
      { stellar: ADDRESS_C, amount: AMOUNT_C },
    ]);
    const orderB = buildMerkleTree([
      { stellar: ADDRESS_C, amount: AMOUNT_C },
      { stellar: ADDRESS_B, amount: AMOUNT_B },
      { stellar: ADDRESS_A, amount: AMOUNT_A },
    ]);
    expect(Buffer.from(orderA.root).toString('hex')).toBe(Buffer.from(orderB.root).toString('hex'));
  });

  it('promotes an unpaired node unchanged and still proves every leaf', () => {
    // 5 leaves forces two rounds of odd-node promotion; every leaf must still
    // produce a proof that verifies against the same root.
    const entries = [1n, 2n, 3n, 4n, 5n].map((amount, index) => ({ stellar: address(10 + index), amount }));
    const tree = buildMerkleTree(entries);
    expect(tree.leaves).toHaveLength(5);

    for (const entry of entries) {
      const leaf = merkleLeaf(entry.stellar, entry.amount);
      const proof = merkleProofForLeaf(tree, leaf);
      expect(
        verifyMerkleProof(
          proof.map((sibling) => Buffer.from(sibling).toString('hex')),
          Buffer.from(leaf).toString('hex'),
          Buffer.from(tree.root).toString('hex'),
        ),
      ).toBe(true);
    }
  });

  it('refuses to build an empty tree', () => {
    expect(() => buildMerkleTree([])).toThrow(SplitStreamError);
  });

  it('rejects the same address twice, even with different amounts', () => {
    expect(() =>
      buildMerkleTree([
        { stellar: ADDRESS_A, amount: AMOUNT_A },
        { stellar: ADDRESS_B, amount: AMOUNT_B },
        { stellar: ADDRESS_A, amount: AMOUNT_C },
      ]),
    ).toThrow(new SplitStreamError(`cannot build a Merkle tree with duplicate Stellar addresses: ${ADDRESS_A}`));
  });

  it('rejects an exact duplicate row', () => {
    const row = { stellar: ADDRESS_B, amount: AMOUNT_B };
    expect(() => buildMerkleTree([row, row])).toThrow(SplitStreamError);
  });

  it('names every duplicated address once', () => {
    const inputs = [ADDRESS_C, ADDRESS_A, ADDRESS_C, ADDRESS_B, ADDRESS_A, ADDRESS_C].map((stellar, index) => ({
      stellar,
      amount: BigInt(index + 1),
    }));
    let message = '';
    try {
      buildMerkleTree(inputs);
    } catch (error) {
      message = (error as Error).message;
    }
    const named = message.replace(/^.*: /, '').split(', ');
    expect(named.sort()).toEqual([ADDRESS_A, ADDRESS_C].sort());
  });

  it('rejects duplicates through computeMerkleRoot too', () => {
    expect(() =>
      computeMerkleRoot([
        { stellar: ADDRESS_A, amount: 1n },
        { stellar: ADDRESS_A, amount: 1n },
      ]),
    ).toThrow(SplitStreamError);
  });

  it('accepts addresses that differ only in their key bytes', () => {
    // Two keys one byte apart sort next to each other; neither is a duplicate.
    const low = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 0));
    const next = StrKey.encodeEd25519PublicKey(Buffer.concat([Buffer.alloc(31, 0), Buffer.from([1])]));
    expect(buildMerkleTree([{ stellar: next, amount: 1n }, { stellar: low, amount: 1n }]).leaves).toHaveLength(2);
  });
});

describe('hashPair', () => {
  const left = new Uint8Array(MERKLE_HASH_BYTES).fill(0xaa);
  const right = new Uint8Array(MERKLE_HASH_BYTES).fill(0xbb);

  it('is order-independent and is a bare SHA-256 of the sorted concatenation', () => {
    const ab = Buffer.from(hashPair(left, right)).toString('hex');
    const ba = Buffer.from(hashPair(right, left)).toString('hex');
    expect(ab).toBe(ba);

    // The frozen scheme adds no domain-separation prefix at internal nodes,
    // unlike the previous (incorrect) implementation.
    const sorted =
      Buffer.compare(Buffer.from(left), Buffer.from(right)) <= 0
        ? Buffer.concat([Buffer.from(left), Buffer.from(right)])
        : Buffer.concat([Buffer.from(right), Buffer.from(left)]);
    const undecorated = createHash('sha256').update(sorted).digest('hex');
    expect(ab).toBe(undecorated);
  });

  it('keeps the existing result for valid 32-byte inputs unchanged', () => {
    expect(Buffer.from(hashPair(left, right)).toString('hex')).toBe(
      'e2d80f78d79027556d6619a1400605abbdca6bb6eb24e0831e33ecd5466fa5f6',
    );

    const leafA = merkleLeaf(ADDRESS_A, AMOUNT_A);
    const leafB = merkleLeaf(ADDRESS_B, AMOUNT_B);
    expect(leafA).toHaveLength(MERKLE_HASH_BYTES);
    expect(hashPair(leafA, leafB)).toHaveLength(MERKLE_HASH_BYTES);
  });

  it('rejects a first input shorter than the required length', () => {
    expect(() => hashPair(new Uint8Array(MERKLE_HASH_BYTES - 1), right)).toThrow(SplitStreamError);
    expect(() => hashPair(new Uint8Array(MERKLE_HASH_BYTES - 1), right)).toThrow(
      /hashPair first argument must be 32 bytes, received 31/,
    );
  });

  it('rejects a second input shorter than the required length', () => {
    expect(() => hashPair(left, new Uint8Array(MERKLE_HASH_BYTES - 1))).toThrow(SplitStreamError);
    expect(() => hashPair(left, new Uint8Array(MERKLE_HASH_BYTES - 1))).toThrow(
      /hashPair second argument must be 32 bytes, received 31/,
    );
  });

  it('rejects a first input longer than the required length', () => {
    expect(() => hashPair(new Uint8Array(MERKLE_HASH_BYTES + 1), right)).toThrow(SplitStreamError);
    expect(() => hashPair(new Uint8Array(MERKLE_HASH_BYTES + 1), right)).toThrow(
      /hashPair first argument must be 32 bytes, received 33/,
    );
  });

  it('rejects a second input longer than the required length', () => {
    expect(() => hashPair(left, new Uint8Array(MERKLE_HASH_BYTES + 1))).toThrow(SplitStreamError);
    expect(() => hashPair(left, new Uint8Array(MERKLE_HASH_BYTES + 1))).toThrow(
      /hashPair second argument must be 32 bytes, received 33/,
    );
  });

  it('rejects when both inputs are invalid', () => {
    expect(() => hashPair(new Uint8Array(0), new Uint8Array(MERKLE_HASH_BYTES + 4))).toThrow(
      /hashPair first argument must be 32 bytes, received 0/,
    );
  });

  it('rejects values that are not Uint8Array instances', () => {
    expect(() => hashPair([1, 2, 3] as unknown as Uint8Array, right)).toThrow(SplitStreamError);
    expect(() => hashPair([1, 2, 3] as unknown as Uint8Array, right)).toThrow(
      /hashPair first argument must be a Uint8Array of 32 bytes/,
    );
  });
});

describe('buildClaimProof', () => {
  it('produces the golden sibling hashes and verifies locally', () => {
    const manifest = goldenManifest();
    const proofB = buildClaimProof(manifest, ADDRESS_B);

    expect(proofB.github).toBe('grace');
    expect(proofB.amount).toBe(AMOUNT_B);
    expect(proofB.issuesClosed).toBe(25);
    expect(proofB.proof).toEqual([...GOLDEN.proofB]);
    expect(proofB.computedRoot).toBe(GOLDEN.root3);
    expect(proofB.manifestRoot).toBe(GOLDEN.root3);
    expect(proofB.rootMatches).toBe(true);
    expect(verifyMerkleProof(proofB.proof, proofB.leaf, proofB.computedRoot)).toBe(true);

    const proofA = buildClaimProof(manifest, ADDRESS_A);
    expect(proofA.proof).toEqual([...GOLDEN.proofA]);
    expect(verifyMerkleProof(proofA.proof, proofA.leaf, proofA.computedRoot)).toBe(true);

    // ADDRESS_C's leaf node was promoted unchanged, so its proof is shorter
    // than the tree height but still verifies.
    const proofC = buildClaimProof(manifest, ADDRESS_C);
    expect(proofC.proof).toEqual([...GOLDEN.proofC]);
    expect(proofC.proof).toHaveLength(1);
    expect(verifyMerkleProof(proofC.proof, proofC.leaf, proofC.computedRoot)).toBe(true);
  });

  it('produces an empty proof for a one-entry manifest (single-leaf root)', () => {
    const amount = 123_456_789n;
    const leaf = Buffer.from(merkleLeaf(ADDRESS_A, amount)).toString('hex');
    const manifest = {
      cycleId: 1,
      generatedAt: '2026-09-01T00:00:00.000Z',
      poolAmount: amount,
      totalIssuesClosed: 1,
      dustRemainder: 0n,
      merkleRoot: leaf,
      entries: [{ github: 'ada', stellar: ADDRESS_A, issuesClosed: 1, amount }],
    };

    const proof = buildClaimProof(manifest, ADDRESS_A);

    expect(proof.leaf).toBe(leaf);
    expect(proof.proof).toEqual([]);
    expect(proof.computedRoot).toBe(leaf);
    expect(proof.manifestRoot).toBe(leaf);
    expect(proof.rootMatches).toBe(true);
    expect(verifyMerkleProof(proof.proof, proof.leaf, proof.computedRoot)).toBe(true);
  });

  it('recomputes the root from the manifest rows', () => {
    expect(computeManifestRoot(goldenManifest())).toBe(GOLDEN.root3);
  });

  it('flags a manifest whose published root does not match its rows', () => {
    const tampered = goldenManifest({ merkleRoot: 'ff'.repeat(32) });
    const proof = buildClaimProof(tampered, ADDRESS_A);
    expect(proof.rootMatches).toBe(false);
    expect(proof.manifestRoot).toBe('ff'.repeat(32));
  });

  it('rejects a contributor that is not in the manifest', () => {
    const manifest = goldenManifest();
    expect(() => buildClaimProof(manifest, 'G'.padEnd(56, 'A'))).toThrow(SplitStreamError);
  });

  it('accepts a GitHub handle as the lookup key', () => {
    const proof = buildClaimProof(goldenManifest(), 'grace');
    expect(proof.contributor).toBe(ADDRESS_B);
  });

  it('verification fails when a sibling is tampered with', () => {
    const proof = buildClaimProof(goldenManifest(), ADDRESS_B);
    const tampered = [...proof.proof];
    tampered[0] = '00'.repeat(32);
    expect(verifyMerkleProof(tampered, proof.leaf, proof.computedRoot)).toBe(false);
  });
});

describe('verifyMerkleProof hash lengths', () => {
  const valid = buildClaimProof(goldenManifest(), ADDRESS_B);
  const short = 'ab'.repeat(31);
  const long = 'ab'.repeat(33);

  it('accepts the golden proof, with or without a 0x prefix', () => {
    expect(valid.proof.length).toBeGreaterThan(0);
    expect(verifyMerkleProof(valid.proof, valid.leaf, valid.computedRoot)).toBe(true);
    expect(verifyMerkleProof(valid.proof.map((s) => `0x${s}`), `0x${valid.leaf}`, valid.computedRoot)).toBe(
      true,
    );
  });

  it.each([
    ['short', short, 31],
    ['long', long, 33],
    ['empty', '', 0],
  ])('rejects a leaf that is %s', (_, leaf, size) => {
    expect(() => verifyMerkleProof(valid.proof, leaf, valid.computedRoot)).toThrow(
      new SplitStreamError(`leaf must be 32 bytes, received ${size}`),
    );
  });

  it.each([
    ['short', short, 31],
    ['long', long, 33],
    ['empty', '', 0],
  ])('rejects a sibling that is %s and names its position', (_, sibling, size) => {
    const proof = [valid.proof[0] as string, sibling];
    expect(() => verifyMerkleProof(proof, valid.leaf, valid.computedRoot)).toThrow(
      new SplitStreamError(`proof[1] must be 32 bytes, received ${size}`),
    );
  });

  it.each([
    ['short', short, 31],
    ['long', long, 33],
    ['empty', '', 0],
  ])('rejects a root that is %s', (_, root, size) => {
    expect(() => verifyMerkleProof(valid.proof, valid.leaf, root)).toThrow(
      new SplitStreamError(`root must be 32 bytes, received ${size}`),
    );
  });

  it('rejects a short sibling even when the hashes would line up', () => {
    // Build the malformed root directly: hashPair now rejects non-32-byte
    // inputs, so model the old self-consistent (but invalid) root with the same
    // sorted-pair SHA-256 fold.
    const leaf = Buffer.from(merkleLeaf(ADDRESS_A, AMOUNT_A));
    const sibling = Buffer.from(short, 'hex');
    const sorted =
      Buffer.compare(leaf, sibling) <= 0
        ? Buffer.concat([leaf, sibling])
        : Buffer.concat([sibling, leaf]);
    const root = createHash('sha256').update(sorted).digest('hex');
    expect(() => verifyMerkleProof([short], leaf.toString('hex'), root)).toThrow(SplitStreamError);
  });

  it('still reports bad hex before checking the length', () => {
    expect(() => verifyMerkleProof(valid.proof, 'zz'.repeat(32), valid.computedRoot)).toThrow(
      'leaf contains non-hex characters',
    );
  });
});

describe('merkleProofForLeaf', () => {
  it('returns one sibling per hashing level and every sibling is a 32-byte hash', () => {
    const tree = buildMerkleTree([
      { stellar: ADDRESS_A, amount: AMOUNT_A },
      { stellar: ADDRESS_B, amount: AMOUNT_B },
      { stellar: ADDRESS_C, amount: AMOUNT_C },
      { stellar: address(4), amount: AMOUNT_B },
    ]);
    const leaf = merkleLeaf(ADDRESS_A, AMOUNT_A);
    const proof = merkleProofForLeaf(tree, leaf);
    expect(proof.length).toBeGreaterThan(0);
    expect(proof.length).toBeLessThanOrEqual(tree.layers.length - 1);
    for (const sibling of proof) {
      expect(sibling).toHaveLength(32);
    }
  });

  it('rejects a leaf that is not in the tree', () => {
    const tree = buildMerkleTree([
      { stellar: ADDRESS_A, amount: AMOUNT_A },
      { stellar: ADDRESS_B, amount: AMOUNT_B },
    ]);
    // Same address, different amount: a different leaf hash.
    expect(() => merkleProofForLeaf(tree, merkleLeaf(ADDRESS_A, AMOUNT_C))).toThrow(
      /leaf is not part of this Merkle tree/,
    );
  });

  it('keeps lookups separate per tree when the same leaf sits at different positions', () => {
    const leaf = merkleLeaf(ADDRESS_A, AMOUNT_A);
    const small = buildMerkleTree([
      { stellar: ADDRESS_A, amount: AMOUNT_A },
      { stellar: ADDRESS_B, amount: AMOUNT_B },
    ]);
    const large = buildMerkleTree([
      ...Array.from({ length: 9 }, (_, index) => ({ stellar: manyAddress(index), amount: 1n })),
      { stellar: ADDRESS_A, amount: AMOUNT_A },
    ]);
    const smallIndex = small.leaves.findIndex((candidate) => hex(candidate) === hex(leaf));
    const largeIndex = large.leaves.findIndex((candidate) => hex(candidate) === hex(leaf));
    expect(smallIndex).not.toBe(largeIndex);

    // Look up in both trees twice each, so the second call per tree hits its cached index.
    for (let round = 0; round < 2; round += 1) {
      expect(merkleProofForLeaf(small, leaf).map(hex)).toEqual(merkleProofAtIndex(small, smallIndex).map(hex));
      expect(merkleProofForLeaf(large, leaf).map(hex)).toEqual(merkleProofAtIndex(large, largeIndex).map(hex));
    }
    expect(proves(merkleProofForLeaf(small, leaf), leaf, small.root)).toBe(true);
    expect(proves(merkleProofForLeaf(large, leaf), leaf, large.root)).toBe(true);
  });

  it('matches merkleProofAtIndex for every leaf of a large tree', () => {
    const tree = buildMerkleTree(
      Array.from({ length: 1025 }, (_, index) => ({ stellar: manyAddress(index), amount: BigInt(index + 1) })),
    );
    for (const [index, leaf] of tree.leaves.entries()) {
      expect(merkleProofForLeaf(tree, leaf).map(hex)).toEqual(merkleProofAtIndex(tree, index).map(hex));
    }
  });
});

describe('merkleProofAtIndex', () => {
  /** Builds a tree by hand from leaf hashes, using the same level rule as buildMerkleTree. */
  function treeFromLeaves(leaves: Uint8Array[]): MerkleTree {
    const layers: Uint8Array[][] = [leaves];
    let level = leaves;
    while (level.length > 1) {
      const next: Uint8Array[] = [];
      for (let index = 0; index < level.length; index += 2) {
        const left = level[index] as Uint8Array;
        const right = level[index + 1];
        next.push(right === undefined ? left : hashPair(left, right));
      }
      level = next;
      layers.push(level);
    }
    return { leaves, layers, root: level[0] as Uint8Array };
  }

  it('proves every leaf of a large tree, including promoted odd nodes at several levels', () => {
    // 1025 = 2^10 + 1: the last leaf is promoted at every level until the top.
    const tree = buildMerkleTree(
      Array.from({ length: 1025 }, (_, index) => ({ stellar: manyAddress(index), amount: BigInt(index + 1) })),
    );
    expect(tree.leaves).toHaveLength(1025);
    expect(tree.layers).toHaveLength(12);

    for (const [index, leaf] of tree.leaves.entries()) {
      const proof = merkleProofAtIndex(tree, index);
      expect(proof.length).toBeLessThanOrEqual(tree.layers.length - 1);
      expect(proves(proof, leaf, tree.root)).toBe(true);
    }
    // The promoted last leaf only pairs at the final level.
    expect(merkleProofAtIndex(tree, 1024)).toHaveLength(1);
  });

  it('builds the proof from the position even when two leaves hash the same', () => {
    // A repeated hash cannot come out of buildMerkleTree (duplicate addresses
    // are rejected), but a hand-built tree can hold one. Proofs must still be
    // positional: [x, y, x] gives index 0 and index 2 different proofs.
    const x = merkleLeaf(ADDRESS_A, AMOUNT_A);
    const y = merkleLeaf(ADDRESS_B, AMOUNT_B);
    const tree = treeFromLeaves([x, y, x]);

    const first = merkleProofAtIndex(tree, 0);
    const last = merkleProofAtIndex(tree, 2);
    expect(first.map(hex)).toEqual([hex(y), hex(x)]);
    expect(last.map(hex)).toEqual([hex(hashPair(x, y))]);
    expect(proves(first, x, tree.root)).toBe(true);
    expect(proves(last, x, tree.root)).toBe(true);

    // The hash-based wrapper keeps its old behavior: the first position wins.
    expect(merkleProofForLeaf(tree, x).map(hex)).toEqual(first.map(hex));
  });

  it('gives each position its own proof when every leaf hashes the same', () => {
    const x = merkleLeaf(ADDRESS_C, AMOUNT_C);
    const tree = treeFromLeaves([x, x, x, x, x]);
    const proofs = tree.leaves.map((_, index) => merkleProofAtIndex(tree, index));
    for (const proof of proofs) {
      expect(proves(proof, x, tree.root)).toBe(true);
    }
    // Index 4 is promoted twice and only pairs at the top level.
    expect(proofs[4]).toHaveLength(1);
    expect(proofs[0]).toHaveLength(3);
  });

  it('returns an empty proof for a single-leaf tree', () => {
    const tree = buildMerkleTree([{ stellar: ADDRESS_A, amount: AMOUNT_A }]);
    expect(merkleProofAtIndex(tree, 0)).toEqual([]);
  });

  it.each([-1, 3, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects index %s', (index) => {
    const tree = buildMerkleTree([
      { stellar: ADDRESS_A, amount: AMOUNT_A },
      { stellar: ADDRESS_B, amount: AMOUNT_B },
      { stellar: ADDRESS_C, amount: AMOUNT_C },
    ]);
    expect(() => merkleProofAtIndex(tree, index)).toThrow(SplitStreamError);
    expect(() => merkleProofAtIndex(tree, index)).toThrow(/out of range for a Merkle tree with 3 leaves/);
  });
});

describe('buildClaimProof on a large manifest', () => {
  it('reports each contributor at their canonical position with a proof that verifies', () => {
    const count = 300;
    const amounts = Array.from({ length: count }, (_, index) => BigInt(1_000 + index));
    const pool = amounts.reduce((sum, amount) => sum + amount, 0n);
    const stellars = Array.from({ length: count }, (_, index) => manyAddress(index));
    const tree = buildMerkleTree(stellars.map((stellar, index) => ({ stellar, amount: amounts[index] as bigint })));
    const manifest = parseManifest({
      cycleId: 9,
      generatedAt: '2026-12-01T00:00:00.000Z',
      poolAmount: pool.toString(),
      totalIssuesClosed: count,
      dustRemainder: '0',
      merkleRoot: hex(tree.root),
      entries: stellars.map((stellar, index) => ({
        github: `contributor-${index}`,
        stellar,
        issuesClosed: 1,
        amount: (amounts[index] as bigint).toString(),
      })),
    });

    // Canonical order is ascending public-key bytes.
    const byKey = [...stellars].sort((a, b) =>
      Buffer.compare(StrKey.decodeEd25519PublicKey(a), StrKey.decodeEd25519PublicKey(b)),
    );
    // Each buildClaimProof call rebuilds the whole tree, so check a spread of
    // contributors (every 13th, plus the last) rather than all of them.
    const sample = [...stellars.keys()].filter((index) => index % 13 === 0 || index === count - 1);
    for (const index of sample) {
      const stellar = stellars[index] as string;
      const claim = buildClaimProof(manifest, stellar);
      expect(claim.leafIndex).toBe(byKey.indexOf(stellar));
      expect(claim.leaf).toBe(hex(merkleLeaf(stellar, amounts[index] as bigint)));
      expect(claim.rootMatches).toBe(true);
      expect(verifyMerkleProof(claim.proof, claim.leaf, claim.computedRoot)).toBe(true);
    }
  });
});
