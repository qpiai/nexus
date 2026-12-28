import { compareVersions, updateFor, type ReleaseEntry } from '@/lib/releases';
import { deviceMayAccess } from '@/lib/device-access';

const e = (platform: string, version: string): ReleaseEntry => ({ file: `app-${platform}`, platform, version, size: 1, sha256: 'x', builtAt: '' , llamaCpp: 'b1' });

describe('versions', () => {
  it('compares numerically, ignoring suffixes', () => {
    expect(compareVersions('2.2.10', '2.2.9')).toBe(1);
    expect(compareVersions('2.2.3', '2.2.3')).toBe(0);
    expect(compareVersions('2.1.0-e2e', '2.2.0')).toBe(-1);
    expect(compareVersions('3', '2.9.9')).toBe(1);
  });
});
describe('updateFor', () => {
  const entries = [e('windows', '2.2.3'), e('linux', '2.2.3'), e('android', '1.4.0')];
  it('offers a newer build for the right platform only', () => {
    expect(updateFor('windows', '2.2.0', entries)?.version).toBe('2.2.3');
    expect(updateFor('win32', '2.2.0', entries)?.url).toBe('/releases/app-windows');
    expect(updateFor('android', '1.3.9', entries)?.platform).toBe('android');
    expect(updateFor('ios', '1.0.0', entries)).toBeNull();
  });
  it('offers nothing when current or newer, or when version is unknown', () => {
    expect(updateFor('windows', '2.2.3', entries)).toBeNull();
    expect(updateFor('windows', '2.3.0', entries)).toBeNull();
    expect(updateFor('windows', undefined, entries)).toBeNull();
  });
  it('two-part and three-part Android versions compare correctly', () => {
    const a = [e('android', '2.3.0')];
    expect(updateFor('android', '2.2', a)?.version).toBe('2.3.0');
    expect(updateFor('android', '2.3.0', a)).toBeNull();
    expect(compareVersions('2.10', '2.9')).toBe(1);
  });
  it('legacy Android 7.x installs are offered the 2.x builds', () => {
    const a = [e('android', '2.3.0')];
    expect(updateFor('android', '7.0', a)?.version).toBe('2.3.0');
    expect(updateFor('android', '7.1', a)?.version).toBe('2.3.0');
    expect(updateFor('android', '2.3.0', a)).toBeNull();
    expect(updateFor('android', '2.2.9', a)?.version).toBe('2.3.0');
    expect(updateFor('windows', '7.0', [e('windows', '2.2.6')])).toBeNull();   // only Android had the old numbering
  });
  it('device tokens may ask for updates', () => {
    expect(deviceMayAccess('/api/releases/latest')).toBe(true);
    expect(deviceMayAccess('/api/admin/users')).toBe(false);
  });
});

describe('updatableFrom', () => {
  const next = { ...e('android', '2.9.0'), updatableFrom: '2.8.0' };
  it('is not offered to installs signed with an older key', () => {
    expect(updateFor('android', '2.4.0', [next])).toBeNull();
  });
  it('is offered to installs on the new key', () => {
    expect(updateFor('android', '2.8.0', [next])?.version).toBe('2.9.0');
  });
});
