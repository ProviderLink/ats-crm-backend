import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ConfirmationInput,
  ConfirmationTemplate,
  buildApplicationConfirmation,
} from './applicationConfirmationTemplate';

const ID = '64b7f0c2a1b2c3d4e5f60718';

const tpl = (over: Partial<ConfirmationTemplate> = {}): ConfirmationTemplate => ({
  _id: ID,
  subject: 'We received your application for {{jobTitle}}',
  bodyHtml:
    '<p>Dear {{candidateName}},</p><p>{{jobTitle}} at {{clientName}}.</p><p>{{senderName}}<br/>{{companyName}}</p>',
  bodyText: 'Dear {{candidateName}}, {{jobTitle}} at {{clientName}}. {{senderName}}',
  type: 'application_confirmation',
  isActive: true,
  ...over,
});

const input = (
  templateId: unknown,
  found: ConfirmationTemplate | null | Error,
  over: Partial<ConfirmationInput> = {}
): ConfirmationInput => ({
  templateId,
  loadTemplate: async id => {
    if (found instanceof Error) throw found;
    return found && String(found._id) === id ? found : null;
  },
  jobTitle: 'Nurse',
  senderName: 'Arista ATS',
  ...over,
});

const isBuiltIn = (m: { subject: string; templateId: string | null }) =>
  m.subject === 'Thank you for your application' && m.templateId === null;

test('uses the template picked in Settings', async () => {
  const m = await buildApplicationConfirmation(input(ID, tpl()));
  assert.equal(m.templateId, ID);
  assert.equal(m.subject, 'We received your application for Nurse');
  assert.match(m.bodyHtml, /<p>Dear,<\/p>/);
  assert.match(m.bodyText, /^Dear, Nurse at/);
});

test('works when the id is an ObjectId-like object', async () => {
  const oid = { toString: () => ID };
  const m = await buildApplicationConfirmation(input(oid, tpl()));
  assert.equal(m.templateId, ID);
});

test('never names the real client: clientName is our sender name', async () => {
  const m = await buildApplicationConfirmation(input(ID, tpl()));
  assert.match(m.bodyHtml, /Nurse at Arista ATS/);
  assert.match(m.bodyText, /Nurse at Arista ATS/);
});

test('no template picked: built-in message', async () => {
  assert.ok(isBuiltIn(await buildApplicationConfirmation(input(null, tpl()))));
  assert.ok(
    isBuiltIn(await buildApplicationConfirmation(input(undefined, tpl())))
  );
});

test('picked template was deleted: built-in message', async () => {
  assert.ok(isBuiltIn(await buildApplicationConfirmation(input(ID, null))));
});

test('picked template is switched off: built-in message', async () => {
  const m = await buildApplicationConfirmation(
    input(ID, tpl({ isActive: false }))
  );
  assert.ok(isBuiltIn(m));
});

test('picked template is another type (e.g. rejection): built-in message', async () => {
  const m = await buildApplicationConfirmation(
    input(ID, tpl({ type: 'rejection' }))
  );
  assert.ok(isBuiltIn(m));
});

test('picked template has an empty subject or body: built-in message', async () => {
  assert.ok(
    isBuiltIn(await buildApplicationConfirmation(input(ID, tpl({ subject: ' ' }))))
  );
  assert.ok(
    isBuiltIn(await buildApplicationConfirmation(input(ID, tpl({ bodyHtml: '' }))))
  );
});

test('malformed id or lookup error: built-in message, no throw', async () => {
  assert.ok(isBuiltIn(await buildApplicationConfirmation(input('nope', tpl()))));
  assert.ok(
    isBuiltIn(await buildApplicationConfirmation(input(ID, new Error('db down'))))
  );
});

test('candidate name, email and phone never appear', async () => {
  const m = await buildApplicationConfirmation(
    input(
      ID,
      tpl({
        subject: '{{candidateName}}, thanks for {{jobTitle}}',
        bodyHtml:
          '<p>Hi {{candidateName}}, {{candidateEmail}} {{candidatePhone}}</p>',
        bodyText: 'Hi {{candidateName}}, {{candidateEmail}}',
      })
    )
  );
  assert.equal(m.subject, 'thanks for Nurse');
  assert.equal(m.bodyHtml, '<p>Hi,</p>');
  assert.equal(m.bodyText, 'Hi,');
});

test('built-in message has no candidate name', async () => {
  const m = await buildApplicationConfirmation(input(null, null));
  assert.match(m.bodyText, /^Hello,\n\nThank you for applying for the Nurse position/);
});

test('values are escaped in the HTML body', async () => {
  const m = await buildApplicationConfirmation(
    input(ID, tpl({ bodyHtml: '<p>{{jobTitle}} / {{senderName}}</p>' }), {
      jobTitle: '<img src=x onerror=alert(1)>',
      senderName: '&"',
    })
  );
  assert.doesNotMatch(m.bodyHtml, /<img/);
  assert.match(m.bodyHtml, /&lt;img src=x onerror=alert\(1\)&gt; \/ &amp;&quot;/);
});

test('placeholders we do not fill are removed, not sent as {{...}}', async () => {
  const m = await buildApplicationConfirmation(
    input(
      ID,
      tpl({
        subject: 'Hi {{interviewDate}}there',
        bodyHtml: '<p>{{meetingLink}}{{ jobTitle }}</p>',
        bodyText: '{{unknownThing}}{{jobTitle}}',
      })
    )
  );
  assert.equal(m.subject, 'Hi there');
  assert.equal(m.bodyHtml, '<p>Nurse</p>');
  assert.equal(m.bodyText, 'Nurse');
});

test('template without a text body: text is made from the HTML', async () => {
  const m = await buildApplicationConfirmation(
    input(ID, tpl({ bodyText: '', bodyHtml: '<p>Hi {{candidateName}}</p><p>{{jobTitle}} &amp; thanks</p>' }))
  );
  assert.equal(m.bodyText, 'Hi\n\nNurse & thanks');
});

test('subject cannot carry line breaks', async () => {
  const m = await buildApplicationConfirmation(
    input(ID, tpl({ subject: 'Re: {{jobTitle}}' }), { jobTitle: 'A\r\nBcc: x@y.z' })
  );
  assert.doesNotMatch(m.subject, /[\r\n]/);
});
