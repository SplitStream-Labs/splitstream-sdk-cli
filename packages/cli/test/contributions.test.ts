import { describe, expect, it } from 'vitest';

import {
  countIssuesByContributor,
  estimateAllocations,
  extractClosingIssueRefs,
  parseRepoSlug,
  type MergedPullRequest,
} from '../src/contributions.js';
import { ADDRESS_A } from './fixtures.js';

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
    expect(parseRepoSlug('owner/..')).toBeNull();
    expect(parseRepoSlug('owner/.')).toBeNull();
  });
});
