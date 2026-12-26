import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  loadCredentials,
  MissingCredentialError,
  resolveApiKey,
  resolveCredential,
  saveCredential,
} from './credentials.js';

let dir: string;

const cred = (
  over: Partial<{ apiKey: string; organizationName: string }> = {}
) => ({
  apiKey: 'ot_key_a',
  organizationName: 'Acme',
  scopes: ['transcriptions:read', 'transcriptions:write'],
  ...over,
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ot-cli-'));
});

describe('credential store', () => {
  it('keeps one key per org rather than one key', async () => {
    await saveCredential(dir, 'org-a', cred());
    await saveCredential(
      dir,
      'org-b',
      cred({ apiKey: 'ot_key_b', organizationName: 'Beta' })
    );

    const store = await loadCredentials(dir);

    expect(Object.keys(store.orgs).sort()).toEqual(['org-a', 'org-b']);
    expect(store.orgs['org-a']!.apiKey).toBe('ot_key_a');
    expect(store.orgs['org-b']!.apiKey).toBe('ot_key_b');
  });

  it('makes the first org logged into the default', async () => {
    await saveCredential(dir, 'org-a', cred());
    await saveCredential(dir, 'org-b', cred({ apiKey: 'ot_key_b' }));

    expect((await loadCredentials(dir)).defaultOrgId).toBe('org-a');
  });

  /**
   * The file holds live API keys. World-readable would be the kind of thing
   * nobody notices until it is in someone's dotfiles repo.
   */
  it('writes the file so only the owner can read it', async () => {
    await saveCredential(dir, 'org-a', cred());

    const info = await stat(join(dir, 'credentials.json'));
    // Windows does not model POSIX bits; assert where it means something.
    if (process.platform !== 'win32') {
      expect(info.mode & 0o777).toBe(0o600);
    }
    expect(
      JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf8')).version
    ).toBe(1);
  });

  it('returns an empty store rather than throwing when nothing is saved yet', async () => {
    const store = await loadCredentials(dir);

    expect(store.orgs).toEqual({});
    expect(store.defaultOrgId).toBeNull();
  });
});

describe('resolveCredential', () => {
  it('uses the named org when one is asked for', async () => {
    await saveCredential(dir, 'org-a', cred());
    await saveCredential(dir, 'org-b', cred({ apiKey: 'ot_key_b' }));

    const store = await loadCredentials(dir);

    expect(resolveCredential(store, { orgId: 'org-b' }).apiKey).toBe(
      'ot_key_b'
    );
  });

  /**
   * The whole reason the store is a map. `api_keys.organization_id` is fixed when
   * the key is minted, so a key for another org would authenticate happily and
   * act on the WRONG org — silently, and with a valid credential. Refusing is the
   * only safe answer.
   */
  it('refuses rather than falling back when the named org has no key', async () => {
    await saveCredential(dir, 'org-a', cred());
    const store = await loadCredentials(dir);

    expect(() => resolveCredential(store, { orgId: 'org-zzz' })).toThrow(
      MissingCredentialError
    );
    expect(() => resolveCredential(store, { orgId: 'org-zzz' })).toThrow(
      /ot login --org org-zzz/
    );
  });

  it('uses the only org when there is exactly one and none was named', async () => {
    await saveCredential(dir, 'org-a', cred());
    const store = await loadCredentials(dir);

    expect(resolveCredential(store, {}).apiKey).toBe('ot_key_a');
  });

  it('uses the default when several orgs are stored and none was named', async () => {
    await saveCredential(dir, 'org-a', cred());
    await saveCredential(dir, 'org-b', cred({ apiKey: 'ot_key_b' }));
    const store = await loadCredentials(dir);

    expect(resolveCredential(store, {}).apiKey).toBe('ot_key_a');
  });

  it('tells the user to log in when nothing is stored at all', async () => {
    const store = await loadCredentials(dir);

    expect(() => resolveCredential(store, {})).toThrow(/ot login/);
  });
});

describe('OT_API_KEY', () => {
  afterEach(() => vi.unstubAllEnvs());

  const resolve = async (orgId?: string) => {
    const warnings: string[] = [];
    const store = await loadCredentials(dir);
    const key = resolveApiKey(store, { orgId }, (line) => warnings.push(line));
    return { key, warnings };
  };

  it('is enough on its own, with the pasted newline removed', async () => {
    vi.stubEnv('OT_API_KEY', 'ot_env\n');

    expect(await resolve()).toEqual({ key: 'ot_env', warnings: [] });
  });

  it('beats the saved sign-in, and says so', async () => {
    await saveCredential(dir, 'org-a', cred());
    vi.stubEnv('OT_API_KEY', 'ot_env');

    const { key, warnings } = await resolve();

    expect(key).toBe('ot_env');
    expect(warnings).toEqual([expect.stringContaining('OT_API_KEY')]);
  });

  it('gives way to --org, and never stands in for a missing one', async () => {
    await saveCredential(dir, 'org-a', cred());
    vi.stubEnv('OT_API_KEY', 'ot_env');

    expect(await resolve('org-a')).toEqual({ key: 'ot_key_a', warnings: [] });
    await expect(resolve('org-b')).rejects.toThrow(MissingCredentialError);
  });

  it('counts as unset when blank', async () => {
    await saveCredential(dir, 'org-a', cred());
    vi.stubEnv('OT_API_KEY', '  ');

    expect((await resolve()).key).toBe('ot_key_a');
  });

  it('is refused without being printed when it cannot be a key', async () => {
    vi.stubEnv('OT_API_KEY', 'ot_secret and more');

    const error = await resolve().catch((e: unknown) => e as Error);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('OT_API_KEY');
    expect((error as Error).message).not.toContain('ot_secret');
  });
});
