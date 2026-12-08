import { expect, it } from 'vitest';
import { confirmedRecording, spokarrDiscoveryCandidates } from './catalog.js';

it('accepts agreement on one selected ASIN and cast while preserving ambiguous or missing credits', () => {
  const recording = (narrators: string[]) => spokarrDiscoveryCandidates([{
    asin: 'B09MWP4277', title: 'The Primal Hunter', authors: ['Zogarth'], narrators,
  }])[0];
  const primary = recording(['Travis Baldree']);
  expect(confirmedRecording([primary, recording(['TRAVIS BALDREE'])])).toBe(primary);
  expect(confirmedRecording([primary, recording(['Different Reader'])])).toBeNull();
  expect(confirmedRecording([primary, recording([])])).toBeNull();
  expect(confirmedRecording([recording([]), recording([])])).toBeNull();
});
