import { describe, expect, it } from 'vitest';

import {
  countIssuesByContributor,
  estimateAllocations,
  estimatePostCycleRootCost,
  extractClosingIssueRefs,
  formatStroops,
  normalizeGithubHandle,
  parseRepoSlug,
  type MergedPullRequest,
} from '../src/contributions.js';
import { ADDRESS_A, ADDRESS_B } from './fixtures.js';

function pullRequest(overrides: Partial<MergedPullRequest> = {}): MergedPullRequest {
  return {
    repo: 'org/repo',
    number: 1,
    title: 'a change',
    author: 'ada',
    mergedAt: '2026-08-01T00:00:00Z',
    body: null,
    url: 'https://github.com/org/repo/pull/1',
    ...overrides,
  };
}

describe('formatStroops', () => {
  it('formats zero as "0"', () => {
    expect(formatStroops(0n)).toBe('0');
  });

  it('formats positive values, trimming trailing fractional zeros', () => {
    expect(formatStroops(1n)).toBe('0.0000001');
    expect(formatStroops(10_000_000n)).toBe('1');
    expect(formatStroops(15_000_000n)).toBe('1.5');
    expect(formatStroops(12_345_678n)).toBe('1.2345678');
    expect(formatStroops(100_000_001n)).toBe('10.0000001');
  });

  it('formats negative values by signing the absolute value, never mixing signs', () => {
    // Regression: bigint % keeps the dividend's sign, so the old code produced
    // strings like "0.00000-1" for -1n and "-0.1"-style mixes below 1 XLM.
    expect(formatStroops(-1n)).toBe('-0.0000001');
    expect(formatStroops(-1_000_000n)).toBe('-0.1');
    expect(formatStroops(-10_000_000n)).toBe('-1');
    expect(formatStroops(-15_000_000n)).toBe('-1.5');
    expect(formatStroops(-12_345_678n)).toBe('-1.2345678');
    expect(formatStroops(-100_000_001n)).toBe('-10.0000001');
  });
});

describe('extractClosingIssueRefs', () => {
  it('matches every closing keyword case-insensitively', () => {
    const body = 'Closes #1, closes #2; FIXES #3 and Resolved #4';
    expect(extractClosingIssueRefs(body).sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  });

  it('returns distinct issue numbers only', () => {
    expect(extractClosingIssueRefs('Closes #5\nFixes #5')).toEqual([5]);
  });

  it('ignores issue mentions without a closing keyword and cross-repo refs', () => {
    expect(extractClosingIssueRefs('refs #9, see other/repo#10, part of #11')).toEqual([]);
  });

  it('handles an empty or missing body', () => {
    expect(extractClosingIssueRefs(null)).toEqual([]);
    expect(extractClosingIssueRefs('')).toEqual([]);
  });

  it('ignores closing references inside fenced code blocks', () => {
    const body = [
      'Closes #1',
      '```ts',
      'Closes #2',
      'Fixes #3',
      '```',
      '~~~',
      'Resolves #4',
      '~~~',
      'Fixes #5',
    ].join('\n');
    expect(extractClosingIssueRefs(body)).toEqual([1, 5]);
  });

  it('ignores closing references inside inline code spans', () => {
    expect(extractClosingIssueRefs('Use `Closes #2` and ``Fixes #3``; closes #1')).toEqual([1]);
  });

  it('ignores closing references inside HTML comments', () => {
    const body = 'Closes #1\n<!-- Closes #2\nFixes #3 -->\nResolves #4';
    expect(extractClosingIssueRefs(body)).toEqual([1, 4]);
  });

  it('ignores closing references in quoted examples', () => {
    const body = '> Closes #2\n>> Fixes #3\n\nResolves #1';
    expect(extractClosingIssueRefs(body)).toEqual([1]);
  });

  it('ignores lazy continuation lines of a blockquote', () => {
    expect(extractClosingIssueRefs('> quoted example\nCloses #2')).toEqual([]);
    expect(extractClosingIssueRefs('> quoted example\nCloses #2\n\nCloses #1')).toEqual([1]);
  });

  it('ignores blockquotes with leading spaces', () => {
    const body = ['   > Closes #2', '  > Fixes #3', ' > Resolves #4', '', 'Closes #1'].join('\n');
    expect(extractClosingIssueRefs(body)).toEqual([1]);
  });

  it('keeps only real references when prose mixes real and ignored references', () => {
    const body = [
      'Closes #1',
      '```',
      'Closes #2',
      '```',
      'Example: `Fixes #3`',
      '<!-- Resolves #4 -->',
      '> Closes #5',
      '',
      'Also fixes #6 and CLOSES #1.',
    ].join('\n');
    expect(extractClosingIssueRefs(body)).toEqual([1, 6]);
  });

  it('preserves spacing when removing ignored regions so text cannot join', () => {
    expect(extractClosingIssueRefs('Clo<!-- -->ses #9')).toEqual([]);
  });

  it('does not bridge a keyword to an issue number through inline code', () => {
    expect(extractClosingIssueRefs('Closes `draft` #42')).toEqual([]);
  });

  it('does not bridge a keyword to an issue number through an HTML comment', () => {
    expect(extractClosingIssueRefs('Closes<!-- -->#42')).toEqual([]);
    expect(extractClosingIssueRefs('Closes <!-- --> #42')).toEqual([42]);
  });

  it('does not bridge a keyword to an issue number through a fenced code block', () => {
    const body = ['Closes', '```', 'note', '```', '#42'].join('\n');
    expect(extractClosingIssueRefs(body)).toEqual([]);
  });

  it('does not bridge a keyword to an issue number through a blockquote', () => {
    const body = ['Closes', '> quoted example', '#42'].join('\n');
    expect(extractClosingIssueRefs(body)).toEqual([]);
  });

  it('ignores closing references after an unclosed code fence', () => {
    expect(extractClosingIssueRefs('Closes #1\n```\nCloses #2\nFixes #3')).toEqual([1]);
    expect(extractClosingIssueRefs('Closes #1\n~~~\nResolves #2')).toEqual([1]);
  });

  it('ignores closing references after an unclosed HTML comment', () => {
    expect(extractClosingIssueRefs('Closes #1\n<!-- Closes #2\nFixes #3')).toEqual([1]);
  });

  it('requires a closing fence with a matching character and enough length', () => {
    const body = [
      '````',
      'Closes #2',
      '```',
      'Fixes #3',
      '~~~~',
      'Resolves #4',
      '````',
      'Closes #1',
    ].join('\n');
    expect(extractClosingIssueRefs(body)).toEqual([1]);
  });

  it('accepts a closing fence longer than the opening fence', () => {
    expect(extractClosingIssueRefs('```\nCloses #2\n````\nCloses #1')).toEqual([1]);
    expect(extractClosingIssueRefs('~~~\nCloses #2\n~~~~\nCloses #1')).toEqual([1]);
  });

  it('ignores fenced code blocks indented by 0 to 3 spaces', () => {
    const body = [
      'Closes #1',
      ' ```',
      'Closes #2',
      ' ```',
      '  ```',
      'Fixes #3',
      '  ```',
      '   ~~~',
      'Resolves #4',
      '   ~~~',
      'Closes #5',
    ].join('\n');
    expect(extractClosingIssueRefs(body)).toEqual([1, 5]);
  });

  it('handles CRLF line endings in ignored regions', () => {
    const body = [
      'Closes #1',
      '```',
      'Closes #2',
      '```',
      '> Closes #3',
      '<!-- Closes #4 -->',
      'Closes #5',
    ].join('\r\n');
    expect(extractClosingIssueRefs(body)).toEqual([1, 5]);
  });

  it('does not pair inline code spans across paragraphs', () => {
    const body = ['Use `foo', '', 'Closes #1', '', 'bar`'].join('\n');
    expect(extractClosingIssueRefs(body)).toEqual([1]);
    expect(extractClosingIssueRefs('Use `Closes #2\ncontinued` and Closes #1')).toEqual([1]);
  });
});

describe('countIssuesByContributor', () => {
  it('attributes distinct closed issues to the PR author', () => {
    const contributors = countIssuesByContributor([
      pullRequest({ number: 1, author: 'ada', body: 'Closes #1\nCloses #2' }),
      pullRequest({ number: 2, author: 'grace', body: 'Fixes #3' }),
    ]);
    expect(contributors.map((entry) => ({
      github: entry.github,
      issuesClosed: entry.issuesClosed,
      repos: [...entry.repos],
      pullRequests: entry.pullRequests.length,
    }))).toEqual([
      { github: 'ada', issuesClosed: 2, repos: ['org/repo'], pullRequests: 1 },
      { github: 'grace', issuesClosed: 1, repos: ['org/repo'], pullRequests: 1 },
    ]);
  });

  it('does not double-count an issue referenced by two PRs from the same author', () => {
    const contributors = countIssuesByContributor([
      pullRequest({ number: 1, author: 'ada', body: 'Closes #5' }),
      pullRequest({ number: 2, author: 'ada', body: 'Fixes #5' }),
    ]);
    expect(contributors).toHaveLength(1);
    expect(contributors[0]?.issuesClosed).toBe(1);
  });

  it('treats the same issue number in different repos as distinct', () => {
    const contributors = countIssuesByContributor([
      pullRequest({ repo: 'org/a', number: 1, author: 'ada', body: 'Closes #1' }),
      pullRequest({ repo: 'org/b', number: 2, author: 'ada', body: 'Closes #1' }),
    ]);
    expect(contributors[0]?.issuesClosed).toBe(2);
    expect([...(contributors[0]?.repos ?? [])].sort()).toEqual(['org/a', 'org/b']);
  });

  it('omits a PR that closes no issue', () => {
    const contributors = countIssuesByContributor([pullRequest({ body: 'no keyword' })]);
    expect(contributors).toEqual([]);
  });

  it('omits a PR with no author', () => {
    const contributors = countIssuesByContributor([pullRequest({ author: null, body: 'Closes #1' })]);
    expect(contributors).toEqual([]);
  });
});

describe('estimateAllocations', () => {
  it('applies the frozen floor formula and reports the remainder as dust', () => {
    const { allocations, dustRemainder, totalIssuesClosed } = estimateAllocations(
      [
        { github: 'ada', issuesClosed: 2, repos: ['org/repo'], pullRequests: [] },
        { github: 'grace', issuesClosed: 1, repos: ['org/repo'], pullRequests: [] },
      ],
      100n,
      { grace: ADDRESS_A },
    );

    expect(totalIssuesClosed).toBe(3);
    // floor(100 * 2 / 3) = 66, floor(100 * 1 / 3) = 33; 1 stroop remains.
    expect(allocations.map((entry) => entry.amount)).toEqual([66n, 33n]);
    expect(dustRemainder).toBe(1n);
    expect(allocations[0]?.address).toBeNull();
    expect(allocations[1]?.address).toBe(ADDRESS_A);
  });

  it('leaves the whole pool as dust when nothing qualified', () => {
    const { allocations, dustRemainder, totalIssuesClosed } = estimateAllocations([], 500n);
    expect(allocations).toEqual([]);
    expect(totalIssuesClosed).toBe(0);
    expect(dustRemainder).toBe(500n);
  });
});

describe('normalizeGithubHandle', () => {
  it('trims whitespace, lowercases and strips a leading @', () => {
    expect(normalizeGithubHandle('  @Alice  ')).toBe('alice');
    expect(normalizeGithubHandle('ALICE')).toBe('alice');
    expect(normalizeGithubHandle('@alice')).toBe('alice');
    expect(normalizeGithubHandle('alice')).toBe('alice');
    expect(normalizeGithubHandle('')).toBe('');
    expect(normalizeGithubHandle(null)).toBe('');
    expect(normalizeGithubHandle(undefined)).toBe('');
  });
});

describe('estimateAllocations handle normalization', () => {
  const contributors = [
    { github: 'Alice', issuesClosed: 2, repos: ['org/repo'], pullRequests: [] },
    { github: 'Grace', issuesClosed: 1, repos: ['org/repo'], pullRequests: [] },
  ] as const;

  it.each([
    { key: 'alice', label: 'lowercase' },
    { key: '@alice', label: '@ prefix' },
    { key: '  @Alice  ', label: 'whitespace, @ and mixed case' },
  ])('matches a contributor through a $label map key', ({ key }) => {
    const { allocations } = estimateAllocations(contributors, 100n, {
      [key]: ADDRESS_A,
      grace: ADDRESS_B,
    });

    expect(allocations[0]?.github).toBe('Alice');
    expect(allocations[0]?.address).toBe(ADDRESS_A);
    expect(allocations[1]?.address).toBe(ADDRESS_B);
  });

  it('rejects conflicting duplicate normalized keys instead of overwriting', () => {
    expect(() =>
      estimateAllocations(contributors, 100n, { alice: ADDRESS_A, '@Alice': ADDRESS_B }),
    ).toThrow(/"alice"/);
    expect(() =>
      estimateAllocations(contributors, 100n, { alice: ADDRESS_A, '@Alice': ADDRESS_B }),
    ).toThrow(/conflicting addresses/);
    expect(() =>
      estimateAllocations(contributors, 100n, { alice: ADDRESS_A, '@Alice': ADDRESS_B }),
    ).toThrow(new RegExp(ADDRESS_A));
  });

  it('accepts duplicate normalized keys that agree on the address', () => {
    const { allocations } = estimateAllocations(contributors, 100n, {
      alice: ADDRESS_A,
      '@Alice': ADDRESS_A,
      grace: ADDRESS_B,
    });
    expect(allocations.map((entry) => entry.address)).toEqual([ADDRESS_A, ADDRESS_B]);
  });

  it('rejects two different handles mapped to the same Stellar address', () => {
    const call = () =>
      estimateAllocations(contributors, 100n, { alice: ADDRESS_A, grace: ADDRESS_A });

    expect(call).toThrow(/duplicate Stellar address/);
    expect(call).toThrow(new RegExp(ADDRESS_A));
    expect(call).toThrow(/"alice"/);
    expect(call).toThrow(/"grace"/);
  });

  it('rejects an invalid Stellar address even when the map bypasses readAddressMap', () => {
    const call = () =>
      estimateAllocations(contributors, 100n, { alice: 'not-a-stellar-address' });

    expect(call).toThrow(/"alice"/);
    expect(call).toThrow(/"not-a-stellar-address"/);
    expect(call).toThrow(/not a valid Stellar account/);
  });

  it('rejects a non-string address at runtime', () => {
    expect(() =>
      estimateAllocations(contributors, 100n, { alice: 12 as unknown as string }),
    ).toThrow(/must be a string/);
  });

  it('keeps unique mappings and the frozen formula intact', () => {
    const { allocations, dustRemainder } = estimateAllocations(contributors, 100n, {
      alice: ADDRESS_A,
      grace: ADDRESS_B,
    });
    expect(allocations.map((entry) => entry.amount)).toEqual([66n, 33n]);
    expect(dustRemainder).toBe(1n);
    expect(allocations.map((entry) => entry.address)).toEqual([ADDRESS_A, ADDRESS_B]);
  });
});

describe('estimatePostCycleRootCost', () => {
  it('accepts 0 and reports a cycle-root-only footprint', () => {
    const cost = estimatePostCycleRootCost(0);
    expect(cost.contributorCount).toBe(0);
    expect(cost.instructions).toBe(50_000);
    expect(cost.readEntries).toBe(2);
    expect(cost.writeEntries).toBe(1);
    // 5 instruction units * 25 + 2 reads * 6250 + 1 write * 10000 + 100 classic.
    expect(cost.resourceFeeStroops).toBe(22_625n);
    expect(cost.totalStroops).toBe(22_725n);
    expect(cost.totalXlm).toBe('0.0022725');
  });

  it('accepts positive safe integers', () => {
    const cost = estimatePostCycleRootCost(3);
    expect(cost.contributorCount).toBe(3);
    expect(cost.instructions).toBe(95_000);
    expect(cost.writeEntries).toBe(4);
    expect(cost.totalStroops).toBeGreaterThan(0n);
    expect(estimatePostCycleRootCost(Number.MAX_SAFE_INTEGER).contributorCount).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });

  it.each([
    { value: -1, label: 'a negative integer' },
    { value: -0.5, label: 'a negative fraction' },
    { value: 1.5, label: 'a fractional value' },
    { value: Number.NaN, label: 'NaN' },
    { value: Number.POSITIVE_INFINITY, label: 'Infinity' },
    { value: Number.NEGATIVE_INFINITY, label: '-Infinity' },
    { value: Number.MAX_SAFE_INTEGER + 1, label: 'a value beyond the safe integer range' },
  ])('rejects $label', ({ value }) => {
    expect(() => estimatePostCycleRootCost(value)).toThrow(
      /contributorCount must be a non-negative safe integer/,
    );
  });

  it('rejects non-number runtime inputs', () => {
    expect(() => estimatePostCycleRootCost('3' as unknown as number)).toThrow(
      /non-negative safe integer/,
    );
    expect(() => estimatePostCycleRootCost(null as unknown as number)).toThrow(
      /non-negative safe integer/,
    );
    expect(() => estimatePostCycleRootCost(undefined as unknown as number)).toThrow(
      /non-negative safe integer/,
    );
  });

  it('keeps the recordsPerContributor option working', () => {
    const withoutRecords = estimatePostCycleRootCost(2, { recordsPerContributor: false });
    expect(withoutRecords.writeEntries).toBe(1);
    expect(withoutRecords.totalStroops).toBeLessThan(estimatePostCycleRootCost(2).totalStroops);
  });
});

describe('parseRepoSlug', () => {
  it('parses HTTP(S) GitHub URLs with trailing slashes, .git, queries, and fragments', () => {
    expect(parseRepoSlug('https://github.com/owner/repo')).toBe('owner/repo');
    expect(parseRepoSlug('https://github.com/owner/repo/')).toBe('owner/repo');
    expect(parseRepoSlug('https://github.com/owner/repo.git')).toBe('owner/repo');
    expect(parseRepoSlug('https://github.com/owner/repo.git/')).toBe('owner/repo');
    expect(parseRepoSlug('https://github.com/owner/repo?tab=readme-ov-file')).toBe('owner/repo');
    expect(parseRepoSlug('https://github.com/owner/repo#readme')).toBe('owner/repo');
    expect(parseRepoSlug('https://github.com/owner/repo.git/?ref=main#top')).toBe('owner/repo');
    expect(parseRepoSlug('http://www.github.com/owner/repo/')).toBe('owner/repo');
  });

  it('parses SSH and bare-slug forms', () => {
    expect(parseRepoSlug('git@github.com:owner/repo.git')).toBe('owner/repo');
    expect(parseRepoSlug('git@github.com:owner/repo')).toBe('owner/repo');
    expect(parseRepoSlug('ssh://git@github.com/owner/repo.git')).toBe('owner/repo');
    expect(parseRepoSlug('owner/repo')).toBe('owner/repo');
  });

  it('rejects non-GitHub hosts and malformed URLs', () => {
    expect(parseRepoSlug('https://gitlab.com/owner/repo')).toBeNull();
    expect(parseRepoSlug('https://notgithub.com/owner/repo')).toBeNull();
    expect(parseRepoSlug('https://github.com.evil.com/owner/repo')).toBeNull();
    expect(parseRepoSlug('git@gitlab.com:owner/repo.git')).toBeNull();
    expect(parseRepoSlug('git@notgithub.com:owner/repo.git')).toBeNull();
    expect(parseRepoSlug('https://github.com/owner/repo/issues/1')).toBeNull();
    expect(parseRepoSlug('https://github.com/owner/.git')).toBeNull();
    expect(parseRepoSlug('')).toBeNull();
  });

  it('rejects bare slugs with spaces, extra slashes, or URL metacharacters', () => {
    expect(parseRepoSlug('owner name/repo')).toBeNull();
    expect(parseRepoSlug('owner/na me')).toBeNull();
    expect(parseRepoSlug('owner/repo/extra')).toBeNull();
    expect(parseRepoSlug('owner/repo?tab=readme')).toBeNull();
    expect(parseRepoSlug('owner/repo#readme')).toBeNull();
    expect(parseRepoSlug('owner/repo%20name')).toBeNull();
    expect(parseRepoSlug('owner/repo:tag')).toBeNull();
    expect(parseRepoSlug('/owner/repo')).toBeNull();
    expect(parseRepoSlug('owner')).toBeNull();
    expect(parseRepoSlug('owner/..')).toBeNull();
    expect(parseRepoSlug('owner/.')).toBeNull();
  });
});
