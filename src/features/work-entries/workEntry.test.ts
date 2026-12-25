import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createWorkEntrySchema,
  updateWorkEntrySchema,
} from './workEntry.routes';

const entry = {
  assignmentId: 'a1',
  entryDate: '2027-01-04',
  entryTime: '09:00',
  taskCategory: 'Scheduling',
  taskDescription: 'Booked visits',
  quantity: 5,
  timeSpent: 60,
};
const canCreate = (quantity: unknown) =>
  createWorkEntrySchema.safeParse({ ...entry, quantity }).success;

describe('work entry quantity', () => {
  it('is required to log work', () => {
    assert.equal(canCreate(5), true);
    assert.equal(canCreate(undefined), false);
    assert.equal(canCreate(null), false);
  });

  it('must be a whole number of 1 or more', () => {
    for (const bad of [0, -1, 1.5, '5']) assert.equal(canCreate(bad), false);
  });

  it('cannot be cleared by an edit, but may be left out of one', () => {
    const canEdit = (body: unknown) =>
      updateWorkEntrySchema.safeParse(body).success;
    assert.equal(canEdit({ quantity: null }), false);
    assert.equal(canEdit({ notes: 'Later' }), true);
  });
});
