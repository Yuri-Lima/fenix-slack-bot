import { YOUTRACK_MODAL_CALLBACK } from '../shortcuts/youtrack-ticket.js';
import { handleYouTrackTicketModal } from './youtrack-ticket-modal.js';

/**
 * Register view listeners with the Bolt app.
 * @param {import('@slack/bolt').App} app
 * @returns {void}
 */
export function register(app) {
  app.view(YOUTRACK_MODAL_CALLBACK, handleYouTrackTicketModal);
}
