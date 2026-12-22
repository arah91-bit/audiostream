import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { InstallationConfiguration } from './installation-configuration.js';

it('retains inactive provider settings in their original documents across owner edits and restarts', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'audiostream-config-'));
  const write = (name: string, content: unknown) => writeFileSync(join(directory, name), JSON.stringify(content));
  const read = (name: string) => JSON.parse(readFileSync(join(directory, name), 'utf8'));
  const settings = { listenerUrl: 'https://example.org', hardcoverEnabled: 'true' };
  const secrets = { sessionSecret: 'existing', hardcoverToken: 'private' };
  write('config.json', settings);
  write('secrets.json', secrets);
  write('.installation.last-valid.json', { values: { ...settings, ...secrets } });
  const reject = vi.fn();
  const open = () => new InstallationConfiguration(join(directory, 'test.db'), [
    { name: 'listenerUrl', parse: String },
    { name: 'sessionSecret', file: 'secrets.json', parse: String },
  ], reject);
  let configuration = open();
  try {
    await configuration.initialize();
    expect(configuration.snapshot()).toEqual({ listenerUrl: settings.listenerUrl, sessionSecret: 'existing' });
    expect(JSON.stringify(configuration.view())).not.toContain('hardcover');
    await expect(configuration.update({ hardcoverToken: 'changed' })).rejects.toThrow();
    await expect(configuration.update({ unknown: 'changed' })).rejects.toThrow();
    await configuration.update({ listenerUrl: 'https://books.example.org', sessionSecret: 'next' });
    expect(read('config.json')).toEqual({ ...settings, listenerUrl: 'https://books.example.org' });
    expect(read('secrets.json')).toEqual({ ...secrets, sessionSecret: 'next' });
    configuration.close();
    configuration = open();
    await configuration.initialize();
    expect(reject).not.toHaveBeenCalled();
    expect(configuration.snapshot().sessionSecret).toBe('next');
    write('config.json', { ...settings, hardcoverToken: 'misplaced' });
    await configuration.update({ listenerUrl: 'https://third.example.org' });
    expect(reject).toHaveBeenCalledWith(expect.objectContaining({ setting: 'hardcoverToken' }));
  } finally {
    configuration.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
