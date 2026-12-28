import { parseRange } from '@/lib/http-range';
describe('resumable downloads (HTTP Range)', () => {
  it('resumes from a byte offset to the end', () => expect(parseRange('bytes=1000-', 5000)).toEqual({ start: 1000, end: 4999 }));
  it('reads an explicit window and clamps the end', () => expect(parseRange('bytes=0-99999', 5000)).toEqual({ start: 0, end: 4999 }));
  it('supports suffix ranges', () => expect(parseRange('bytes=-500', 5000)).toEqual({ start: 4500, end: 4999 }));
  it('rejects ranges past the end and junk', () => {
    expect(parseRange('bytes=5000-', 5000)).toBeNull();
    expect(parseRange('bytes=10-5', 5000)).toBeNull();
    expect(parseRange('items=0-1', 5000)).toBeNull();
    expect(parseRange(null, 5000)).toBeNull();
  });
});
