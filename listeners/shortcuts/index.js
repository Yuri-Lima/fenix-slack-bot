import { ASK_SHORTCUT } from '../../views/ask-fenix-builder.js';
import { PASSWORD_SHORTCUT } from '../../views/password-builder.js';
import { TRANSLATE_SHORTCUT } from '../../views/translation-builder.js';
import { YOUTRACK_SHORTCUT } from '../../views/youtrack-ticket-builder.js';
import { handleAskFenixShortcut } from './ask-fenix.js';
import { handleSavePasswordShortcut } from './save-password.js';
import { handleTranslateShortcut } from './translate-message.js';
import { handleYouTrackShortcut } from './youtrack-ticket.js';

/**
 * Register shortcut listeners with the Bolt app.
 * @param {import('@slack/bolt').App} app
 * @returns {void}
 */
export function register(app) {
  app.shortcut(YOUTRACK_SHORTCUT, handleYouTrackShortcut);
  app.shortcut(TRANSLATE_SHORTCUT, handleTranslateShortcut);
  app.shortcut(PASSWORD_SHORTCUT, handleSavePasswordShortcut);
  app.shortcut(ASK_SHORTCUT, handleAskFenixShortcut);
}
