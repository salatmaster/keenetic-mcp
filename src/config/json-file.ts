import { readFile } from 'node:fs/promises';

/**
 * The object stored at `path`, or an empty one when the file does not exist.
 *
 * Anything else throws, a file that is unreadable or not a JSON object
 * included: the callers write the object back, so reading a broken file as
 * empty would replace every entry in it with the one being saved.
 */
export async function readJsonObject(path: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON (${(error as Error).message}). Fix it or move it aside.`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${path} must hold a JSON object. Fix it or move it aside.`);
  }
  return value as Record<string, unknown>;
}
