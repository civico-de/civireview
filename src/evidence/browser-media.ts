import { constants, createWriteStream } from 'node:fs';
import { mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

const signatures = {
  '.png': Buffer.from('89504e470d0a1a0a', 'hex'),
  '.webm': Buffer.from('1a45dfa3', 'hex'),
};

/** Copy a completed capture from the browser runner's output, using a name chosen by the reviewer. */
export async function collectBrowserMedia(
  root: string,
  input: string | null | undefined,
  mediaDir: string,
  name: string,
): Promise<string | undefined> {
  const format = extname(name) as keyof typeof signatures;
  if (!input || !signatures[format] || extname(input).toLowerCase() !== format) return;
  const source = resolve(root, input);
  const fromRoot = relative(resolve(root), source);
  if (!fromRoot || fromRoot === '..' || fromRoot.startsWith('..' + sep) || basename(name) !== name)
    return;
  const canonicalRoot = await realpath(root);
  const canonical = await realpath(source).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return undefined;
  });
  if (canonical !== join(canonicalRoot, fromRoot)) return;

  const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1) return;
    const signature = signatures[format];
    const head = Buffer.alloc(signature.length);
    await file.read(head, 0, head.length, 0);
    if (!head.equals(signature)) return;
    await mkdir(mediaDir, { recursive: true });
    const dest = join(mediaDir, name);
    const temp = join(mediaDir, `.${randomUUID()}.tmp`);
    try {
      await pipeline(
        file.createReadStream({ start: 0, autoClose: false }),
        createWriteStream(temp, { flags: 'wx' }),
      );
      await rename(temp, dest);
    } finally {
      await rm(temp, { force: true });
    }
    return dest;
  } finally {
    await file.close();
  }
}
