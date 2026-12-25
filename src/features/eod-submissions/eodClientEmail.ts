import { env } from '../../config/env';
import { sendEmail } from '../../shared/utils/email';
import logger from '../../shared/utils/logger';
import Assignment from '../assignments/assignment.model';
import Candidate from '../candidates/candidate.model';
import Client from '../clients/client.model';
import { wrapEmail } from '../interviews/interviewEmail.service';
import { hasBlocker } from '../scorecards/workActivity';
import Settings from '../settings/settings.model';
import { clientLoginProblem } from '../users/clientLogin';
import User from '../users/user.model';
import EodSubmission from './eodSubmission.model';
import type { EodWorkStatus, IEodSubmission } from './eodSubmission.types';

/**
 * The submitted EOD, emailed to the client. Off until switched on in the ATS
 * settings (`eodClientEmail.enabled`). What VAs type can hold patient details,
 * so it must stay off until sending that by email has been approved.
 */

const STATUS_LABELS: Record<EodWorkStatus, string> = {
  completed: 'Completed',
  in_progress: 'In progress',
  pending: 'Pending client input',
};

/** Text typed by a VA, made safe for HTML, keeping its line breaks. */
const esc = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\r?\n/g, '<br>');

const longDate = (dayKey: string): string =>
  new Date(`${dayKey}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });

const clock = (time: string): string => {
  const [h, m] = time.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

const duration = (minutes: number): string => {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h && `${h}h`, (m || !h) && `${m}m`].filter(Boolean).join(' ');
};

export interface ClientEodEmail {
  contactName: string;
  vaName: string;
  eod: Pick<
    IEodSubmission,
    | 'dateKey'
    | 'shiftStart'
    | 'shiftEnd'
    | 'hoursWorked'
    | 'summaryOfWork'
    | 'workEntries'
    | 'pendingTasks'
    | 'blockers'
    | 'clientNote'
  >;
}

/**
 * The email itself, and the only place to change its format. A draft until the
 * final one is given. The subject names no work, as it shows in notifications.
 */
export function buildClientEodEmail({ contactName, vaName, eod }: ClientEodEmail): {
  subject: string;
  html: string;
  text: string;
} {
  const date = longDate(eod.dateKey);
  const shift = `${clock(eod.shiftStart)} to ${clock(eod.shiftEnd)} (${eod.hoursWorked} hours)`;
  const work = eod.workEntries ?? [];
  const sections: [string, string][] = [
    ...(work.length === 0 && eod.summaryOfWork
      ? [['Work done', eod.summaryOfWork] as [string, string]]
      : []),
    ['Still pending', eod.pendingTasks],
    ['Blockers', hasBlocker(eod.blockers) ? eod.blockers! : 'None'],
    ...(eod.clientNote?.trim()
      ? [['Note for you', eod.clientNote] as [string, string]]
      : []),
  ];

  const heading = (title: string) =>
    `<h3 style="color:#1e293b;font-size:15px;margin:24px 0 8px 0">${title}</h3>`;
  const cell = 'padding:10px 8px;border-top:1px solid #e2e8f0;vertical-align:top;font-size:14px';
  const workTable =
    work.length === 0
      ? ''
      : `${heading('Work done')}
        <table width="100%" cellpadding="0" cellspacing="0">
          <tr>${['Task', 'Qty', 'Time', 'Status']
            .map(
              t =>
                `<th align="left" style="padding:0 8px 8px 8px;color:#64748b;font-size:12px;font-weight:500">${t}</th>`
            )
            .join('')}</tr>
          ${work
            .map(
              w => `<tr>
            <td style="${cell};color:#1e293b;word-break:break-word"><strong>${esc(w.task)}</strong><br><span style="color:#475569">${esc(w.description)}</span></td>
            <td style="${cell};color:#1e293b">${w.quantity}</td>
            <td style="${cell};color:#1e293b;white-space:nowrap">${duration(w.timeSpent)}</td>
            <td style="${cell};color:#475569">${STATUS_LABELS[w.status]}</td>
          </tr>`
            )
            .join('')}
        </table>`;

  return {
    subject: `Daily report from ${vaName}: ${date}`,
    html: wrapEmail(
      `<h2 style="color:#1e293b;font-size:20px;margin:0 0 8px 0">Daily report</h2>
      <p style="color:#475569;font-size:15px;line-height:1.6;margin:0 0 16px 0">
        Hello ${esc(contactName)},<br><br>
        Here is ${esc(vaName)}'s end of day report for ${date}.
      </p>
      <p style="color:#475569;font-size:14px;margin:0"><strong style="color:#1e293b">Shift:</strong> ${shift}</p>
      ${workTable}
      ${sections
        .map(
          ([title, text]) =>
            `${heading(title)}<p style="color:#475569;font-size:14px;line-height:1.6;margin:0;word-break:break-word">${esc(text)}</p>`
        )
        .join('')}`,
      env.COMPANY_NAME,
      { footer: false }
    ),
    text: [
      `Hello ${contactName},`,
      '',
      `Here is ${vaName}'s end of day report for ${date}.`,
      '',
      `Shift: ${shift}`,
      ...(work.length > 0
        ? [
            '',
            'Work done:',
            ...work.map(
              w =>
                `- ${w.task}: ${w.description} (quantity ${w.quantity}, ${duration(w.timeSpent)}, ${STATUS_LABELS[w.status].toLowerCase()})`
            ),
          ]
        : []),
      ...sections.flatMap(([title, text]) => ['', `${title}:`, text]),
    ].join('\n'),
  };
}

/**
 * Who gets a client's reports: the contact their CRM access is given to. Null
 * when the client is not active, or the address is really a staff member's,
 * a VA's or another client's, who must not receive this client's work.
 */
async function recipientFor(
  clientId: unknown
): Promise<{ email: string; name: string } | null> {
  const client = await Client.findById(clientId);
  if (!client || client.status !== 'active') return null;
  const contact = client.contacts?.find(c => c.isPrimary);
  const email = (contact?.email || client.email || '').trim().toLowerCase();
  if (!email) return null;

  const account = await User.findOne({ email });
  if (account) {
    const linkedClientExists = account.clientRef
      ? !!(await Client.exists({ _id: account.clientRef }))
      : false;
    if (clientLoginProblem(account, String(client._id), linkedClientExists))
      return null;
  }
  return { email, name: contact?.name || client.companyName };
}

/**
 * Email a report to its client, if that is switched on. Never throws: the
 * report is saved whether or not the email goes out.
 */
export async function emailEodToClient(eod: IEodSubmission): Promise<void> {
  try {
    const settings = await Settings.getSettings();
    if (settings.eodClientEmail?.enabled !== true) return;

    const recipient = await recipientFor(eod.clientId);
    if (!recipient) {
      logger.warn('EOD not emailed: the client has no usable contact email', {
        eodId: eod._id,
        clientId: eod.clientId,
      });
      return;
    }
    const [candidate, assignment] = await Promise.all([
      Candidate.findById(eod.candidateId).select('firstName lastName'),
      Assignment.findById(eod.assignmentId).select('accountManagerId'),
    ]);
    const manager = assignment
      ? await User.findOne({ _id: assignment.accountManagerId, isActive: true })
      : null;

    await sendEmail({
      to: [recipient.email],
      // The client's reply goes to someone who can act on it.
      ...(manager && { replyTo: manager.email }),
      ...buildClientEodEmail({
        contactName: recipient.name,
        vaName: candidate
          ? `${candidate.firstName} ${candidate.lastName}`.trim()
          : 'your VA',
        eod,
      }),
    });
    await EodSubmission.updateOne(
      { _id: eod._id },
      { $set: { clientEmailedAt: new Date() } },
      { timestamps: false }
    );
  } catch (error) {
    logger.error('Failed to email an EOD to the client', {
      eodId: eod._id,
      error: (error as Error).message,
    });
  }
}
