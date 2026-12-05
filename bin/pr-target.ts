export function splitOwnerRepo(slug: string): { owner: string; repo: string } {
  const parts = slug.trim().split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid repository slug "${slug}". Expected "<owner>/<repo>".`);
  }
  return { owner: parts[0], repo: parts[1] };
}

export function parsePrTarget(
  target: string,
  repoFlag?: string,
): { owner: string; repo: string; prNumber: number } {
  const urlMatch = target.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/i);
  if (urlMatch?.[1] && urlMatch[2] && urlMatch[3]) {
    return {
      owner: urlMatch[1],
      repo: urlMatch[2],
      prNumber: Number(urlMatch[3]),
    };
  }

  const slugMatch = target.match(/^([^/\s]+)\/([^#\s]+)#(\d+)$/);
  if (slugMatch?.[1] && slugMatch[2] && slugMatch[3]) {
    return {
      owner: slugMatch[1],
      repo: slugMatch[2],
      prNumber: Number(slugMatch[3]),
    };
  }

  const prNum = Number(target);
  if (!Number.isInteger(prNum) || prNum <= 0) {
    throw new Error(
      `Invalid PR target "${target}". Provide a PR URL, owner/repo#123, or PR number with --repo.`,
    );
  }
  if (!repoFlag) {
    throw new Error('--repo <owner/name> is required when passing a bare PR number.');
  }
  const { owner, repo } = splitOwnerRepo(repoFlag);
  return { owner, repo, prNumber: prNum };
}
