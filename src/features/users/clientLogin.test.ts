import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { clientLoginProblem } from './clientLogin';

describe('clientLoginProblem', () => {
  it("accepts the client's own login", () => {
    assert.equal(
      clientLoginProblem({ roles: ['client'], clientRef: 'a' }, 'a', true),
      null
    );
  });

  it('refuses staff and VA accounts', () => {
    for (const role of ['admin', 'recruiter', 'account_manager', 'va']) {
      const problem = clientLoginProblem({ roles: [role] }, 'a', false);
      assert.match(problem ?? '', /staff or VA account/);
    }
  });

  it("refuses another client's login", () => {
    const problem = clientLoginProblem(
      { roles: ['client'], clientRef: 'b' },
      'a',
      true
    );
    assert.match(problem ?? '', /another client/);
  });

  it('allows a login left behind by a deleted client, or never linked', () => {
    assert.equal(
      clientLoginProblem({ roles: ['client'], clientRef: 'b' }, 'a', false),
      null
    );
    assert.equal(
      clientLoginProblem({ roles: ['client'], clientRef: null }, 'a', false),
      null
    );
  });
});
