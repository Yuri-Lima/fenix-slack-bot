import { YOUTRACK_MODAL_CALLBACK } from '../shortcuts/youtrack-ticket.js';
import { ASK_MODAL_CALLBACK } from './ask-fenix-builder.js';
import { handleAskFenixModal } from './ask-fenix-modal.js';
import { PASSWORD_MODAL_CALLBACK } from './password-builder.js';
import { handlePasswordModal } from './password-modal.js';
import { handleYouTrackTicketModal } from './youtrack-ticket-modal.js';

/**
 * Register view listeners with the Bolt app.
 * @param {import('@slack/bolt').App} app
 * @returns {void}
 */
export function register(app) {
  app.view(YOUTRACK_MODAL_CALLBACK, handleYouTrackTicketModal);
  app.view(PASSWORD_MODAL_CALLBACK, handlePasswordModal);
  app.view(ASK_MODAL_CALLBACK, handleAskFenixModal);
}
