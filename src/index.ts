export { signupPlugin } from './plugin.js'
export { currentMode, decide, pruneSignupRequests, readSignupRequest, RECEIVED, resendSignup, submitSignup, verifySignup, type RequestDetail, type SignupInput, type SubmitResult, type VerifyInput, type VerifyResult } from './flow.js'
export { droppedHelpCount, HELP_RECEIVED, needsSignInHelp, needsStepUp, recentFailureCount, recordSignInFailure, requestSignInHelp, SIGN_IN_FAILURE_DAYS, type HelpInput, type HelpResult } from './signInHelp.js'
export { defaultEmails } from './emails.js'
export { addressFromProxyHeaders, SignupError } from './util.js'
export type {
  Check,
  ConfirmCheck,
  CheckResult,
  Email,
  EmailContext,
  Emails,
  LimitKind,
  PageColors,
  RateLimit,
  RequestStatus,
  SignInHelpOptions,
  StaffNotice,
  StaffReason,
  StepUp,
  SignupMode,
  SignupPluginOptions,
  SignupStatus,
} from './types.js'
export { MODES } from './types.js'
