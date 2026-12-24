import { CANCEL_ACTION, CONFIRM_ACTION } from '../../views/confirm-builder.js';
import { FEEDBACK_ACTION } from '../../views/feedback-builder.js';
import { GITLAB_MUTE_ACTION } from '../../views/gitlab-notify-builder.js';
import { HOLIDAY_DELETE_ACTION } from '../../views/holiday-builder.js';
import { APPROVE_ACTION, DENY_ACTION, SIGN_OUT_ACTION } from '../../views/mcp-oauth-approval-builder.js';
import { DISCARD_ACTION, SEND_ACTION } from '../../views/mcp-send-approval-builder.js';
import { PASSWORD_DELETE_ACTION, PASSWORD_SAVE_ACTION, PASSWORD_SHOW_ACTION } from '../../views/password-builder.js';
import {
  TRANSLATE_LANGUAGE_ACTION,
  TRANSLATE_MODAL_LANGUAGE_ACTION,
  TRANSLATE_STOP_ACTION,
} from '../../views/translation-builder.js';
import { handleTranslateModalLanguage } from '../shortcuts/translate-message.js';
import { handleConfirmDecision } from './confirm-buttons.js';
import { handleFeedbackButton } from './feedback-buttons.js';
import { handleGitlabMute } from './gitlab-buttons.js';
import { handleHolidayDelete } from './holiday-buttons.js';
import { handleMcpOAuthDecision, handleMcpSignOut } from './mcp-oauth-approval.js';
import { handleMcpSendDecision } from './mcp-send-approval.js';
import { handlePasswordDelete, handlePasswordSave, handlePasswordShow } from './password-buttons.js';
import { handleTranslateLanguage, handleTranslateStop } from './translate-buttons.js';

/**
 * Register action listeners with the Bolt app.
 * @param {import('@slack/bolt').App} app
 * @returns {void}
 */
export function register(app) {
  app.action(FEEDBACK_ACTION, handleFeedbackButton);
  app.action(CONFIRM_ACTION, handleConfirmDecision);
  app.action(CANCEL_ACTION, handleConfirmDecision);
  app.action(GITLAB_MUTE_ACTION, handleGitlabMute);
  app.action(HOLIDAY_DELETE_ACTION, handleHolidayDelete);
  app.action(APPROVE_ACTION, handleMcpOAuthDecision);
  app.action(DENY_ACTION, handleMcpOAuthDecision);
  app.action(SIGN_OUT_ACTION, handleMcpSignOut);
  app.action(SEND_ACTION, handleMcpSendDecision);
  app.action(DISCARD_ACTION, handleMcpSendDecision);
  app.action(TRANSLATE_LANGUAGE_ACTION, handleTranslateLanguage);
  app.action(TRANSLATE_STOP_ACTION, handleTranslateStop);
  app.action(TRANSLATE_MODAL_LANGUAGE_ACTION, handleTranslateModalLanguage);
  app.action(PASSWORD_SAVE_ACTION, handlePasswordSave);
  app.action(PASSWORD_SHOW_ACTION, handlePasswordShow);
  app.action(PASSWORD_DELETE_ACTION, handlePasswordDelete);
}
