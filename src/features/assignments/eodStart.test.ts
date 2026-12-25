import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { eodReportingStarted, reportsDueFrom } from './eodStart';

describe('EOD start day', () => {
  it('asks for no report before 1 January 2027', () => {
    assert.equal(eodReportingStarted('2026-12-31'), false);
    assert.equal(eodReportingStarted('2027-01-01'), true);
  });

  it('counts from the start day, or from a later hire', () => {
    assert.equal(reportsDueFrom('2026-08-30'), '2027-01-01');
    assert.equal(reportsDueFrom('2027-02-15'), '2027-02-15');
  });
});
