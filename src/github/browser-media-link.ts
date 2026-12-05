import { existsSync, readdirSync } from 'node:fs';

export function hasBrowserMedia(dir?: string): boolean {
  return Boolean(
    dir &&
    existsSync(dir) &&
    readdirSync(dir, { withFileTypes: true }).some(
      (file) => file.isFile() && /\.(?:png|webm)$/.test(file.name),
    ),
  );
}

export function browserMediaLink(url?: string): string | undefined {
  if (!url) return;
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+\/artifacts\/\d+$/.test(url)) {
    throw new Error('Expected a GitHub Actions artifact URL');
  }
  return `[View browser evidence](${url})`;
}
