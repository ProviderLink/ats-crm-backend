import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isSamePerson, matchAssignments } from './workCategoryMatch';

const row = (va: string, client: string) => ({ va, client, roleType: 'x', extra: [] });
const at = (id: string, va: string, client: string, contacts: string[] = []) => ({
  id, va, client, contacts,
});
const pairs = (r: ReturnType<typeof matchAssignments>) =>
  r.matched.map(m => [m.row.client, m.target.id]);

describe('matching typed names to assignments', () => {
  it('allows a missing middle name and one wrong letter', () => {
    assert.equal(isSamePerson('Cy Lee', 'Cy Lyn Lee'), true);
    assert.equal(isSamePerson('Ivy Manalata', 'Ivy Manalanta'), true);
    assert.equal(isSamePerson('Sam Sto. Tomas', 'Sam Sto. Thomas'), true);
    assert.equal(isSamePerson('Ana Cruz', 'Ana Reyes'), false);
    assert.equal(isSamePerson('Ana Cruz', 'Eva Cruz'), false);
  });

  it('goes by the VA alone when they have one assignment', () => {
    const r = matchAssignments([row('Ana Cruz', 'Dr. Who')], [at('1', 'Ana Cruz', 'Foot LLC')]);
    assert.deepEqual(pairs(r), [['Dr. Who', '1']]);
  });

  it('needs the client, or a contact of it, when they have several', () => {
    const targets = [
      at('1', 'Ana Cruz', 'Piper and Muse', ['Piper Hill']),
      at('2', 'Ana Cruz', 'Flagstaff Foot and Ankle', ['Anthony Rosales']),
    ];
    const r = matchAssignments(
      [row('Ana Cruz', 'Piper Hill'), row('Ana Cruz', 'Dr. Anthony Rosales entities'), row('Ana Cruz', 'Point Capital')],
      targets
    );
    assert.deepEqual(pairs(r), [['Piper Hill', '1'], ['Dr. Anthony Rosales entities', '2']]);
    assert.equal(r.unmatched[0].client, 'Point Capital');
  });

  it('does not put several lines on the only assignment a VA has', () => {
    const r = matchAssignments(
      [row('Ana Cruz', 'Piper Hill'), row('Ana Cruz', 'Point Capital')],
      [at('1', 'Ana Cruz', 'Piper and Muse')]
    );
    assert.deepEqual(pairs(r), [['Piper Hill', '1']]);
    assert.equal(r.unmatched.length, 1);
  });

  it('lists who is missing on either side', () => {
    const r = matchAssignments([row('Ana Cruz', 'A')], [at('9', 'Test Only', 'Test')]);
    assert.equal(r.unmatched.length, 1);
    assert.deepEqual(r.leftOver.map(t => t.id), ['9']);
  });
});
