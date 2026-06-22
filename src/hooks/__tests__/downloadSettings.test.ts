import { initialAppSettings } from '@hooks/persisted/useSettings';

describe('download settings defaults', () => {
  it('defaults concurrency to 3', () => {
    expect(initialAppSettings.downloadConcurrency).toBe(3);
  });
  it('defaults delay to 250ms', () => {
    expect(initialAppSettings.downloadDelay).toBe(250);
  });
});
