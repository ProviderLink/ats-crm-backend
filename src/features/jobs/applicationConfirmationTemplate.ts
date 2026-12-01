import { buildApplicationThanks } from './applicationThanks';

/**
 * Builds the "thank you for applying" email from the template picked in
 * Settings, falling back to the built-in short message when no template is
 * picked or the picked one can't be used (deleted, switched off, or not an
 * application confirmation template).
 *
 * The client stays confidential until a candidate is hired, so a template's
 * {{clientName}} is filled with our own sender name, never the job's client.
 * Values put into the HTML body are escaped, and placeholders we don't fill
 * (interview details, for example) are removed rather than sent as "{{...}}".
 */

export interface ConfirmationTemplate {
  _id: unknown;
  subject: string;
  bodyHtml: string;
  bodyText: string;
  type: string;
  isActive: boolean;
}

export interface ConfirmationInput {
  /** settings.applicationConfirmation.templateId */
  templateId: unknown;
  /** Loads a template by id; resolves null when it doesn't exist. */
  loadTemplate: (id: string) => Promise<ConfirmationTemplate | null>;
  candidate: {
    firstName: string;
    lastName?: string;
    email: string;
    phone?: string;
  };
  jobTitle: string;
  senderName: string;
}

export interface ConfirmationMessage {
  subject: string;
  bodyHtml: string;
  bodyText: string;
  /** The template used, or null when the built-in message was used. */
  templateId: string | null;
}

const escHtml = (text: string) =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const fill = (
  text: string,
  values: Record<string, string>,
  escape: (s: string) => string
) =>
  text.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key)
      ? escape(values[key] ?? '')
      : ''
  );

const isObjectIdLike = (v: string) => /^[a-f0-9]{24}$/i.test(v);

/** The selected template when it is usable, otherwise null. */
export async function pickConfirmationTemplate(
  templateId: unknown,
  loadTemplate: ConfirmationInput['loadTemplate']
): Promise<ConfirmationTemplate | null> {
  if (templateId === null || templateId === undefined) return null;
  const id = String(templateId);
  if (!isObjectIdLike(id)) return null;
  const tpl = await loadTemplate(id);
  if (!tpl) return null;
  if (!tpl.isActive) return null;
  if (tpl.type !== 'application_confirmation') return null;
  if (!tpl.subject?.trim() || !tpl.bodyHtml?.trim()) return null;
  return tpl;
}

export async function buildApplicationConfirmation(
  input: ConfirmationInput
): Promise<ConfirmationMessage> {
  const { candidate, jobTitle, senderName } = input;
  let tpl: ConfirmationTemplate | null = null;
  try {
    tpl = await pickConfirmationTemplate(input.templateId, input.loadTemplate);
  } catch {
    tpl = null; // a lookup error must not stop the email: use the built-in one
  }

  if (!tpl) {
    return {
      ...buildApplicationThanks({
        firstName: candidate.firstName,
        jobTitle,
        senderName,
      }),
      templateId: null,
    };
  }

  const candidateName = [candidate.firstName, candidate.lastName]
    .filter(Boolean)
    .join(' ')
    .trim();
  const values: Record<string, string> = {
    candidateName,
    candidateEmail: candidate.email,
    candidatePhone: candidate.phone ?? '',
    jobTitle,
    senderName,
    companyName: senderName,
    // Confidential until hire: never the job's real client.
    clientName: senderName,
  };

  const subject = fill(tpl.subject, values, s => s)
    .replace(/[\r\n]+/g, ' ')
    .trim();
  const bodyHtml = fill(tpl.bodyHtml, values, escHtml);
  const bodyText = tpl.bodyText?.trim()
    ? fill(tpl.bodyText, values, s => s)
    : bodyHtml
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>/gi, '\n\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&')
        .trim();

  return { subject, bodyHtml, bodyText, templateId: String(tpl._id) };
}
