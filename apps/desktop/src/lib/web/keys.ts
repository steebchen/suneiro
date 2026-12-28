/** sessionStorage: unsent drafts kept over a reload and while the user is on GitHub or a hosted page (phantomTransport.ts); never their text. */
export const DRAFTS_KEY = "suneiro.web.drafts";
/** sessionStorage: what billing.ts remembers meanwhile. It holds draft text, so signing out removes it. */
export const LEAVE_KEY = "suneiro.web.leave";
/** sessionStorage: the result of a hosted billing page, until the user is signed in (billing.ts). */
export const RESULT_KEY = "suneiro.web.billingResult";
/** sessionStorage: the plan the user picked on the website, until they are signed in (billing.ts). */
export const PLAN_KEY = "suneiro.web.plan";
