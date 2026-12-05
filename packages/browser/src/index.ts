export type { ActionSpace, TabInfo } from "./action-space.js";
export {
  buildActionSpace,
  guessSearchQuery,
  isBlockedPageUrl,
  isBotChallengeText,
  isResultTitle,
  isSearchResultsUrl,
  labelToAction,
  looksLikeResultList,
  searchResultLines,
  searchUrl,
  titlesFromElements,
} from "./action-space.js";
export type { RawAxNode } from "./ax.js";
export { AX_CONTROL_ROLES, formatAxSnapshot, isAxTextControl, parseAxTree } from "./ax.js";
export { BrowserAgent } from "./browser-agent.js";
export { BrowserProvider, CDP_RESULT_LIMIT } from "./browser-provider.js";
export type { CaptchaKind, CaptchaSignals, CaptchaSolveStatus } from "./captcha.js";
export {
  captchaFramePattern,
  classifyCaptcha,
  isSolvableCaptcha,
  parseGridAnswer,
  solveCaptchaInPage,
} from "./captcha.js";
export { CredentialVault } from "./credential-vault.js";
export { buildJudgeMessages, parseJudgement } from "./judge.js";
export type {
  AgentOutput,
  AxElement,
  AxSnapshot,
  BrowserAction,
  BrowserActionBlock,
  BrowserActionContext,
  BrowserActionDecision,
  BrowserActionOutcome,
  BrowserAgentConfig,
  BrowserAgentHooks,
  BrowserCheckpoint,
  BrowserControls,
  BrowserDialog,
  BrowserDownload,
  BrowserHookReturn,
  BrowserJudgement,
  BrowserLogger,
  BrowserPlanner,
  BrowserRunOpts,
  BrowserRunOutput,
  BrowserSetupContext,
  BrowserStep,
  BrowserStructuredError,
  DomElement,
  DomScrollContext,
  DomSnapshot,
  HumanizeConfig,
  PageInfo,
  SearchEngine,
  StealthConfig,
} from "./types.js";
