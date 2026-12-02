import type { Emails, StaffReason } from './types.js'
import { plainEmail } from './util.js'

/** Why a request was left for staff, in the default staff email. */
const STAFF_REASONS: Record<StaffReason, string> = {
  waiting: 'Someone confirmed their email, and their sign-up request is waiting for a decision.',
  flagged: 'Someone confirmed their email, and their sign-up request is waiting for a decision. A check flagged it, so it wasn\'t approved automatically.',
  notApproved: 'Someone confirmed their email, and their sign-up request is waiting for a decision. The site\'s rule for automatic approval left it for a person.',
  failed: 'Someone confirmed their email, and their sign-up request is waiting for a decision. Approving it automatically didn\'t go through.',
}

/** Plain defaults. Sites pass their own, branded versions with `emails`. */
export const defaultEmails: Emails = {
  verify: ({ url, hours }) =>
    plainEmail('Confirm your email to finish signing up', [
      'Someone asked for an account with this email address. If that was you, confirm it here:',
      url,
      `The link works for ${hours} hours. If you didn't ask, you can ignore this email and nothing will happen.`,
    ]),
  pending: () =>
    plainEmail('Thanks, your request is in', [
      'Your email is confirmed and your request is waiting for a person to look at it.',
      'We\'ll email you as soon as it\'s decided. You don\'t need to do anything else.',
    ]),
  approved: ({ signInURL }) => plainEmail('You\'re in', ['Your account is ready. Sign in with the email and password you chose:', signInURL]),
  declined: ({ note }) =>
    plainEmail('About your account request', [
      'Thank you for asking. We can\'t open an account for you at the moment.',
      ...(note ? [note] : []),
      'Your request and the details you gave us will be deleted.',
    ]),
  alreadyHasAccount: ({ signInURL, resetURL, account }) =>
    account.status === 'pending'
      ? plainEmail('Your account request is already in', [
          'Someone asked for a new account with this email address, but a request for it is already waiting for a person to look at it.',
          'We\'ll email you as soon as it\'s decided. You don\'t need to do anything else.',
          'If you didn\'t ask, you can ignore this email.',
        ])
      : plainEmail('You already have an account', [
          'Someone asked for a new account with this email address, but you already have one.',
          `Sign in here: ${signInURL}`,
          `If you've forgotten your password, you can set a new one here: ${resetURL}`,
          'If you didn\'t ask, you can ignore this email.',
        ]),
  staffNotice: (notice) =>
    notice.about === 'signInHelp'
      ? plainEmail('Someone needs help signing in', ['Someone had trouble signing in more than once this week and asked for help. Open the request here:', notice.url, 'Tick Handled when you\'re done, and the request is deleted.'])
      : plainEmail('A sign-up request is waiting for you', [STAFF_REASONS[notice.reason], 'Open it to approve or decline:', notice.url]),
}
